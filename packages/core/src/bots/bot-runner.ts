import crypto from 'node:crypto';
import {
  canMemberAccessBot,
  computeEffectiveSpaces,
  evaluateActionTier,
  isTutorHintModeRequired,
  NeedsYouTargetSchema,
  type AccessContext,
  type ActionRiskTier,
  type Artifact,
  type ArtifactItemInput,
  type ArtifactKind,
  type ArtifactUpdateSummary,
  type BotManifest,
  type BotToolCall,
  type ChatMessage,
  type FamilyMember,
  type HouseholdItem,
  type LlmProviderName,
  type MemoryEntry,
  type NeedsYouAsk,
  type NeedsYouOption,
  type NeedsYouTarget,
  type RealtimeEventType,
  type SpaceId,
  type UndoableActionRef,
  type UsageLogEntry,
} from '@family-os/shared';
import type { HubEventBus } from '../automations/event-bus.js';
import { parseGroceryRestockIntent } from './grocery-intent.js';
import type { BotWorkspaceLoader } from './workspace-loader.js';
import type { LlmRouter, LlmToolDefinition } from '../llm/llm-router.js';
import type { InterBotOrchestrator } from '../orchestration/inter-bot-orchestrator.js';
import {
  AccessDeniedError,
  type PolicyRepository,
} from '../repository/policy-repository.js';
import type { SupervisionManager } from '../security/supervision-manager.js';
import {
  buildTutorHintSystemPolicy,
  filterTutorResponse,
  isTutorToolAllowed,
} from '../tutor/tutor-guardrails.js';

export interface ExecutedToolResult {
  toolCallId: string;
  toolName: string;
  riskTier: ActionRiskTier;
  outcome: 'executed' | 'pending_approval' | 'denied';
  summary: string;
  auditId?: string;
  undoable?: UndoableActionRef;
  undoableActions?: UndoableActionRef[];
  item?: HouseholdItem;
  memory?: MemoryEntry;
  memories?: MemoryEntry[];
  artifact?: Artifact;
  artifacts?: Artifact[];
  artifactUpdate?: ArtifactUpdateSummary;
  artifactUpdates?: ArtifactUpdateSummary[];
}

export interface BotChatResult {
  userMessage: ChatMessage;
  botReply: ChatMessage;
  provider: LlmProviderName;
  model: string;
  effectiveSpaces: SpaceId[];
  toolResults: ExecutedToolResult[];
  createdItems: HouseholdItem[];
  createdMemories: MemoryEntry[];
  artifactUpdates: ArtifactUpdateSummary[];
  undoableActions: UndoableActionRef[];
  usage?: UsageLogEntry;
  guardrailTriggered?: {
    kind: 'tutor_hint_filter';
    reason: string;
  };
}

export interface BotRunnerEventSink {
  emitSpaceEvent(event: {
    type: RealtimeEventType;
    spaceId: SpaceId;
    payload: Record<string, unknown>;
  }): void;
}

export const INTERNAL_BOT_TOOLS: LlmToolDefinition[] = [
  {
    name: 'search_memory',
    description:
      'Tier 0 read-only search across memory entries strictly scoped to the active household Space.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword or phrase to search in space-scoped memories.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'remember_fact',
    description:
      'Tier 1 reversible write: save a concise memory entry into the active Space (supports 1-tap undo).',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short memory title.' },
        content: { type: 'string', description: 'Fact or note to remember.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'create_item',
    description:
      'Tier 1 reversible write: create a household task/item in the active Space (supports 1-tap undo).',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Item title.' },
        summary: { type: 'string', description: 'Item details.' },
        priority: {
          type: 'string',
          enum: ['low', 'normal', 'high', 'urgent'],
          description: 'Priority level.',
        },
      },
      required: ['title'],
    },
  },
  {
    name: 'request_approval',
    description:
      'Tier 2/3 approval gate: pause an external, financial, or sensitive action and create a targeted Needs You Approval Card.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Approval card title.' },
        question: { type: 'string', description: 'Clear approval question.' },
        details: { type: 'string', description: 'Supporting context.' },
        riskTier: { type: 'number', enum: [2, 3], description: '2 = moderate/external, 3 = critical/financial/security.' },
        target: {
          type: 'string',
          description: 'Approval target: parents:either, parents:both, or member:<id>.',
        },
        options: {
          type: 'array',
          description: 'Optional custom approval choices.',
          items: { type: 'object' },
        },
      },
      required: ['title', 'question'],
    },
  },
  {
    name: 'handoff_to_bot',
    description:
      'Delegate or hand off a request to another household bot while propagating on_behalf_of member identity and hop depth.',
    parameters: {
      type: 'object',
      properties: {
        toBotId: { type: 'string', description: 'Target bot ID (e.g. home-chef, home-ops, household-cfo).' },
        subject: { type: 'string', description: 'Short handoff subject.' },
        body: { type: 'string', description: 'Task or question details for the target bot.' },
        spaceId: { type: 'string', description: 'Optional target SpaceId (defaults to activeSpace).' },
        itemId: { type: 'string', description: 'Optional linked HouseholdItem ID to update with progress comments.' },
      },
      required: ['toBotId', 'subject', 'body'],
    },
  },
  {
    name: 'read_artifact',
    description:
      'Tier 0 read-only lookup of Space-scoped Household Artifacts (grocery_list, meal_plan, checklist, note).',
    parameters: {
      type: 'object',
      properties: {
        artifactId: { type: 'string', description: 'Optional exact artifact ID to read.' },
        kind: {
          type: 'string',
          enum: ['grocery_list', 'meal_plan', 'checklist', 'note'],
          description: 'Optional artifact kind to look up in the active Space.',
        },
      },
    },
  },
  {
    name: 'add_list_items',
    description:
      'Tier 1 reversible write: add one or more items to a Space-scoped grocery_list or checklist artifact with case-insensitive deduplication and 1-tap undo.',
    parameters: {
      type: 'object',
      properties: {
        artifactId: { type: 'string', description: 'Optional exact artifact ID. Omit to target by kind.' },
        kind: {
          type: 'string',
          enum: ['grocery_list', 'checklist'],
          description: 'Artifact kind when artifactId is omitted (defaults to grocery_list).',
        },
        items: {
          type: 'array',
          description: 'Items to add (strings or { text, category?, quantity? } objects).',
          items: { type: 'string' },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'toggle_list_item',
    description:
      'Tier 1 reversible write: check or uncheck an item in a Space-scoped grocery_list or checklist artifact (supports 1-tap undo).',
    parameters: {
      type: 'object',
      properties: {
        artifactId: { type: 'string', description: 'Optional exact artifact ID.' },
        kind: {
          type: 'string',
          enum: ['grocery_list', 'checklist'],
          description: 'Artifact kind when artifactId is omitted (defaults to grocery_list).',
        },
        itemId: { type: 'string', description: 'Item ID to update.' },
        text: { type: 'string', description: 'Exact item text to match if itemId is omitted.' },
        checked: { type: 'boolean', description: 'Target checked state (omitted toggles current state).' },
      },
    },
  },
];

const DEFAULT_APPROVAL_OPTIONS: NeedsYouOption[] = [
  { id: 'approve', label: 'Approve', style: 'primary' },
  { id: 'deny', label: 'Deny', style: 'danger' },
];

function parseApprovalOptions(raw: unknown): NeedsYouOption[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return DEFAULT_APPROVAL_OPTIONS;
  }
  const parsed: NeedsYouOption[] = [];
  for (const item of raw) {
    if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
      const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : '';
      if (id && label) {
        const style =
          obj.style === 'primary' || obj.style === 'danger' || obj.style === 'secondary'
            ? obj.style
            : 'secondary';
        parsed.push({
          id,
          label,
          description: typeof obj.description === 'string' ? obj.description : undefined,
          style,
        });
      }
    }
  }
  return parsed.length > 0 ? parsed : DEFAULT_APPROVAL_OPTIONS;
}

/**
 * Live Bot Runtime powering `POST /api/chat`.
 *
 * - Enforces `canMemberAccessBot` + `EffectiveSpaces = BotClearance ∩ MemberPermissions ∩ ActiveChatSpace`.
 * - Constructs system context from `SOUL.md`, `MEMORY.md`, and strictly space-scoped `memory_entries`.
 * - Evaluates every structured LLM tool call through `evaluateActionTier` (Tier 0 / 1 / 2 / 3).
 */
export class BotRunner {
  private orchestrator?: InterBotOrchestrator;
  private eventBus?: HubEventBus;
  private supervisionManager?: SupervisionManager;
  private readonly clock: () => Date;

  constructor(
    private readonly repository: PolicyRepository,
    private readonly botLoader: BotWorkspaceLoader,
    private readonly llmRouter: LlmRouter,
    private readonly eventSink?: BotRunnerEventSink,
    options?: { clock?: () => Date }
  ) {
    this.clock = options?.clock ?? (() => new Date());
  }

  attachOrchestrator(orchestrator: InterBotOrchestrator): void {
    this.orchestrator = orchestrator;
  }

  attachEventBus(eventBus: HubEventBus): void {
    this.eventBus = eventBus;
  }

  attachSupervisionManager(manager: SupervisionManager): void {
    this.supervisionManager = manager;
  }

  async runChat(input: {
    member: FamilyMember;
    botId: string;
    activeSpace: SpaceId;
    content: string;
    localOnlyOverride?: boolean;
    handoffDepth?: number;
    readOnly?: boolean;
    now?: Date;
  }): Promise<BotChatResult> {
    const currentNow = input.now ?? this.clock();
    const workspace = this.botLoader.loadBot(input.botId);
    const bot = workspace.manifest;
    const ctx: AccessContext = {
      member: input.member,
      bot,
      activeSpace: input.activeSpace,
    };

    // 1. Verify bot access and compute EffectiveSpaces
    const botAccess = canMemberAccessBot(input.member, bot);
    if (!botAccess.allowed) {
      this.repository.recordAudit({
        actorMemberId: input.member.id,
        botId: bot.id,
        spaceId: input.activeSpace,
        action: 'chat:run',
        outcome: 'denied',
        riskTier: 0,
        reason: botAccess.reason,
      });
      throw new AccessDeniedError(botAccess.reason, {
        actorMemberId: input.member.id,
        botId: bot.id,
        spaceId: input.activeSpace,
      });
    }

    const effectiveSpaces = computeEffectiveSpaces(ctx);
    if (effectiveSpaces.length === 0) {
      const reason = `Space "${input.activeSpace}" is outside EffectiveSpaces for member "${input.member.id}" and bot "${bot.id}".`;
      this.repository.recordAudit({
        actorMemberId: input.member.id,
        botId: bot.id,
        spaceId: input.activeSpace,
        action: 'chat:run',
        outcome: 'denied',
        riskTier: 0,
        reason,
      });
      throw new AccessDeniedError(reason, {
        actorMemberId: input.member.id,
        botId: bot.id,
        spaceId: input.activeSpace,
      });
    }

    // 1b. Enforce parent-configured child/teen limits (allowed bots, quiet hours, daily message cap)
    this.supervisionManager?.enforceChatLimits(input.member, bot.id, currentNow);

    // 2. Persist user message strictly in activeSpace
    const userMessage = this.repository.addMessage(ctx, {
      senderType: 'member',
      senderId: input.member.id,
      content: input.content,
      createdAt: currentNow.toISOString(),
    });

    if (this.eventBus) {
      const mentions = Array.from(
        new Set(
          (input.content.match(/@([a-z0-9_-]+)/gi) ?? []).map((m) =>
            m.slice(1).toLowerCase()
          )
        )
      );
      const knownBots = this.botLoader.getManifestMap();
      for (const mentionedBotId of mentions) {
        if (mentionedBotId !== bot.id && knownBots.has(mentionedBotId)) {
          await this.eventBus.emit('chat.mentioned', {
            spaceId: input.activeSpace,
            fromBotId: bot.id,
            mentionedBotId,
            memberId: input.member.id,
            messageId: userMessage.id,
            content: input.content,
          });
        }
      }
    }

    // 3. Build system context strictly from SOUL.md, MEMORY.md, and PolicyRepository memories & artifacts
    const scopedMemories = this.repository.listMemoryEntries(ctx, false);
    const scopedArtifacts = this.repository.listArtifacts(ctx);
    const tutorHintMode =
      bot.id === 'tutor' &&
      (this.supervisionManager
        ? this.supervisionManager.isTutorHintModeActive(input.member)
        : isTutorHintModeRequired(input.member.role));

    // Enforce code-level tool allowlist for Tutor & manifest-configured allowed_tools
    let availableTools = input.readOnly ? [] : INTERNAL_BOT_TOOLS;
    if (!input.readOnly && bot.id === 'tutor') {
      availableTools = availableTools.filter((t) => isTutorToolAllowed(t.name));
    }
    if (!input.readOnly && bot.guardrails.allowed_tools) {
      const manifestAllowed = new Set(bot.guardrails.allowed_tools);
      availableTools = availableTools.filter((t) => manifestAllowed.has(t.name));
    }

    let systemPrompt = this.buildSystemPrompt(
      bot,
      workspace.soulMd,
      workspace.memoryMd,
      bot.guardrails.rules,
      input.member,
      effectiveSpaces,
      scopedMemories,
      scopedArtifacts,
      availableTools
    );
    if (tutorHintMode) {
      systemPrompt = `${systemPrompt}\n\n${buildTutorHintSystemPolicy(input.member)}`;
    }

    const history = this.repository.listMessages(ctx, 20).map((m) => ({
      role: (m.senderType === 'member' ? 'user' : 'assistant') as 'user' | 'assistant',
      content: m.content,
    }));

    // 4. Invoke Multi-Provider LLM Router
    const completion = await this.llmRouter.complete({
      bot,
      memberId: input.member.id,
      memberDisplayName: input.member.displayName,
      spaceId: input.activeSpace,
      systemPrompt,
      messages: history,
      tools: availableTools,
      localOnly: input.localOnlyOverride,
    });

    // 4b. Safety-net natural-language grocery capture for both live LLM and mock mode
    const toolCallsToExecute: BotToolCall[] = [...completion.toolCalls];
    const availableToolNames = new Set(availableTools.map((t) => t.name));
    const alreadyHandledGrocery = toolCallsToExecute.some(
      (tc) =>
        tc.name === 'add_list_items' ||
        (tc.name === 'handoff_to_bot' && tc.arguments?.toBotId === 'home-chef')
    );

    if (!input.readOnly && bot.id !== 'tutor' && !alreadyHandledGrocery) {
      const parsedGrocery = parseGroceryRestockIntent(input.content);
      if (parsedGrocery.matched && parsedGrocery.items.length > 0) {
        if (bot.id === 'home-chef' && availableToolNames.has('add_list_items')) {
          toolCallsToExecute.push({
            id: `tc_auto_grocery_${crypto.randomUUID().slice(0, 6)}`,
            name: 'add_list_items',
            arguments: {
              kind: 'grocery_list',
              items: parsedGrocery.items,
            },
          });
        } else if (
          bot.handoffs.can_message.includes('home-chef') &&
          availableToolNames.has('handoff_to_bot') &&
          (input.handoffDepth ?? 0) === 0 &&
          this.botLoader.getManifestMap().has('home-chef')
        ) {
          toolCallsToExecute.push({
            id: `tc_auto_handoff_${crypto.randomUUID().slice(0, 6)}`,
            name: 'handoff_to_bot',
            arguments: {
              toBotId: 'home-chef',
              subject: 'Add pantry restock items to Shared Grocery List',
              body: `Add ${parsedGrocery.items.join(' and ')} to the Shared Grocery List (original request: "${input.content}")`,
              spaceId: 'family:shared',
            },
          });
        }
      }
    }

    // 5. Evaluate and execute structured tool calls gated by evaluateActionTier
    const toolResults: ExecutedToolResult[] = [];
    const createdItems: HouseholdItem[] = [];
    const createdMemories: MemoryEntry[] = [];
    const artifactUpdates: ArtifactUpdateSummary[] = [];
    const undoableActions: UndoableActionRef[] = [];

    for (const call of toolCallsToExecute) {
      const toolResult = await this.executeToolCall(ctx, call, {
        handoffDepth: input.handoffDepth ?? 0,
        readOnly: input.readOnly ?? false,
      });
      toolResults.push(toolResult);
      if (toolResult.item) createdItems.push(toolResult.item);
      if (toolResult.memory) createdMemories.push(toolResult.memory);
      if (toolResult.undoable) undoableActions.push(toolResult.undoable);
      if (toolResult.undoableActions?.length) {
        undoableActions.push(...toolResult.undoableActions);
      }
      if (toolResult.artifactUpdate) artifactUpdates.push(toolResult.artifactUpdate);
      if (toolResult.artifactUpdates?.length) {
        artifactUpdates.push(...toolResult.artifactUpdates);
      }
    }

    // 6. Compose final assistant reply incorporating tool execution outcomes + Tutor hint filter
    let rawReplyText = completion.text.trim();
    let guardrailTriggered: BotChatResult['guardrailTriggered'];

    if (bot.id === 'tutor' && tutorHintMode && rawReplyText.length > 0) {
      const filtered = filterTutorResponse({
        userPrompt: input.content,
        replyText: rawReplyText,
        member: input.member,
        hintMode: true,
      });
      if (filtered.filtered) {
        rawReplyText = filtered.text;
        guardrailTriggered = {
          kind: 'tutor_hint_filter',
          reason: filtered.matchedRule ?? 'hint_mode',
        };
        this.repository.recordAudit({
          actorMemberId: input.member.id,
          botId: bot.id,
          spaceId: input.activeSpace,
          action: 'tutor:answer_filtered',
          outcome: 'denied',
          riskTier: 0,
          reason: `Study Tutor hint-mode policy filtered direct solution (${guardrailTriggered.reason}).`,
          metadata: { matchedRule: guardrailTriggered.reason },
        });
      }
    }

    let replyContent = rawReplyText;
    if (toolResults.length > 0) {
      const summaryLines = toolResults.map((r) => `• ${r.summary}`);
      if (replyContent.length > 0) {
        replyContent = `${replyContent}\n\n${summaryLines.join('\n')}`;
      } else {
        replyContent = summaryLines.join('\n');
      }
    }
    if (!replyContent) {
      replyContent = `[${bot.name} · ${input.activeSpace}] Done.`;
    }

    const botReply = this.repository.addMessage(ctx, {
      senderType: 'bot',
      senderId: bot.id,
      content: replyContent,
      createdAt: currentNow.toISOString(),
    });

    // 7. Broadcast space-isolated real-time event
    this.eventSink?.emitSpaceEvent({
      type: 'chat.message',
      spaceId: input.activeSpace,
      payload: {
        botId: bot.id,
        spaceId: input.activeSpace,
        userMessage,
        botReply,
        provider: completion.provider,
        model: completion.model,
        artifactUpdates,
        undoableActions,
      },
    });

    return {
      userMessage,
      botReply,
      provider: completion.provider,
      model: completion.model,
      effectiveSpaces,
      toolResults,
      createdItems,
      createdMemories,
      artifactUpdates,
      undoableActions,
      usage: completion.usageLog,
      ...(guardrailTriggered ? { guardrailTriggered } : {}),
    };
  }

  private buildSystemPrompt(
    bot: { id: string; handoffs: { can_message: string[] } },
    soulMd: string,
    memoryMd: string,
    guardrails: string[],
    member: FamilyMember,
    effectiveSpaces: SpaceId[],
    scopedMemories: MemoryEntry[],
    scopedArtifacts: Artifact[],
    availableTools: LlmToolDefinition[]
  ): string {
    const memoryBlock =
      scopedMemories.length > 0
        ? scopedMemories
            .slice(0, 20)
            .map((m) => `- [${m.spaceId}] ${m.title}: ${m.content}`)
            .join('\n')
        : '(No space-scoped SQLite memories yet.)';

    const artifactBlock =
      scopedArtifacts.length > 0
        ? scopedArtifacts
            .slice(0, 12)
            .map((art) => {
              if (art.content.items) {
                const unchecked = art.content.items
                  .filter((i) => !i.checked)
                  .map((i) => i.text)
                  .slice(0, 10);
                return `- [${art.spaceId}] ${art.title} (${art.kind}, id=${art.id}): ${unchecked.length > 0 ? unchecked.join(', ') : '(all items checked)'}`;
              }
              if (art.content.days) {
                return `- [${art.spaceId}] ${art.title} (${art.kind}, id=${art.id}): ${art.content.days.map((d) => `${d.day}: ${d.meal}`).slice(0, 5).join('; ')}`;
              }
              return `- [${art.spaceId}] ${art.title} (${art.kind}, id=${art.id})`;
            })
            .join('\n')
        : '(No space-scoped household artifacts yet.)';

    const guardrailBlock =
      guardrails.length > 0 ? guardrails.map((r) => `- ${r}`).join('\n') : '- None';

    const toolNames = new Set(availableTools.map((t) => t.name));
    const toolGuidance: string[] = [];
    if (toolNames.has('read_artifact')) {
      toolGuidance.push('- Use `read_artifact` (Tier 0) to inspect Household Artifacts (grocery_list, meal_plan, checklist, note).');
    }
    if (toolNames.has('add_list_items')) {
      toolGuidance.push(
        bot.id === 'home-chef'
          ? '- When a family member says they are out of groceries or pantry staples (e.g. "no more milk and coffee"), immediately call `add_list_items` with `kind: "grocery_list"` and the item names.'
          : '- Use `add_list_items` (Tier 1 reversible) to append items to a checklist or grocery_list artifact.'
      );
    }
    if (toolNames.has('toggle_list_item')) {
      toolGuidance.push('- Use `toggle_list_item` (Tier 1 reversible) to check or uncheck checklist/grocery items.');
    }
    if (toolNames.has('handoff_to_bot') && bot.id !== 'home-chef' && bot.handoffs.can_message.includes('home-chef')) {
      toolGuidance.push(
        '- When a family member asks to restock groceries or mentions running out of pantry/kitchen items (e.g. "no more milk and coffee", "we\'re out of eggs"), immediately delegate to Home Chef via `handoff_to_bot` (`toBotId: "home-chef"`, `spaceId: "family:shared"`).'
      );
    }

    const lines = [
      soulMd.trim(),
      '',
      '## Bot Working Memory (MEMORY.md)',
      memoryMd.trim() || '(Empty)',
      '',
      '## Active Zero-Leakage Session',
      `- Member: ${member.displayName} (id=${member.id}, role=${member.role})`,
      `- EffectiveSpaces: ${effectiveSpaces.join(', ')}`,
      '- You MUST operate strictly within EffectiveSpaces and never claim access to other spaces.',
      '',
      '## Guardrails',
      guardrailBlock,
      '',
      '## Space-Scoped Household Memory (SQLite)',
      memoryBlock,
      '',
      '## Space-Scoped Household Artifacts',
      artifactBlock,
    ];

    if (toolGuidance.length > 0) {
      lines.push('', '## Artifact & Handoff Tool Guidance', ...toolGuidance);
    }

    return lines.join('\n');
  }

  private async executeToolCall(
    ctx: AccessContext,
    call: BotToolCall,
    runtime: { handoffDepth: number; readOnly: boolean }
  ): Promise<ExecutedToolResult> {
    const args = call.arguments ?? {};

    if (
      (ctx.bot.id === 'tutor' && !isTutorToolAllowed(call.name)) ||
      (ctx.bot.guardrails.allowed_tools && !ctx.bot.guardrails.allowed_tools.includes(call.name))
    ) {
      const reason = `Tool "${call.name}" is blocked by bot "${ctx.bot.id}" tool restriction policy.`;
      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: ctx.bot.id === 'tutor' ? 'tutor:tool_blocked' : `tool:${call.name}:blocked`,
        outcome: 'denied',
        riskTier: 2,
        reason,
        metadata: { toolCallId: call.id, toolName: call.name },
      });
      return {
        toolCallId: call.id,
        toolName: call.name,
        riskTier: 2,
        outcome: 'denied',
        summary: reason,
        auditId: audit.id,
      };
    }

    if (runtime.readOnly && call.name !== 'search_memory' && call.name !== 'read_artifact') {
      return {
        toolCallId: call.id,
        toolName: call.name,
        riskTier: 1,
        outcome: 'denied',
        summary: `Blocked tool "${call.name}" in strictly read-only mode.`,
      };
    }

    // Inter-bot handoff with ACL propagation (`on_behalf_of` + hop depth)
    if (call.name === 'handoff_to_bot') {
      const toBotId = String(args.toBotId ?? '').trim();
      const subject = String(args.subject ?? `Handoff from ${ctx.bot.id}`).trim();
      const body = String(args.body ?? subject).trim();
      const targetSpace = (
        typeof args.spaceId === 'string' && args.spaceId.trim()
          ? args.spaceId.trim()
          : ctx.activeSpace
      ) as SpaceId;
      const itemId = typeof args.itemId === 'string' && args.itemId.trim() ? args.itemId.trim() : undefined;

      if (!this.orchestrator) {
        return {
          toolCallId: call.id,
          toolName: call.name,
          riskTier: 1,
          outcome: 'denied',
          summary: 'Inter-bot orchestrator is not attached.',
        };
      }

      try {
        const res = await this.orchestrator.send({
          fromBotId: ctx.bot.id,
          toBotId,
          onBehalfOfMemberId: ctx.member.id,
          spaceId: targetSpace,
          kind: 'handoff',
          subject,
          body,
          itemId,
          depth: runtime.handoffDepth + 1,
        });
        return {
          toolCallId: call.id,
          toolName: call.name,
          riskTier: 1,
          outcome: 'executed',
          summary: `Handed off to ${toBotId} (depth=${res.message.depth}, space=${targetSpace}): ${res.botReply.content}`,
          artifactUpdates: res.artifactUpdates,
          undoableActions: res.undoableActions,
        };
      } catch (err) {
        return {
          toolCallId: call.id,
          toolName: call.name,
          riskTier: 2,
          outcome: 'denied',
          summary: `Handoff to ${toBotId} denied: ${err instanceof Error ? err.message : 'Access denied'}`,
        };
      }
    }

    // Tier 0: read_artifact
    if (call.name === 'read_artifact') {
      const decision = evaluateActionTier({
        member: ctx.member,
        bot: ctx.bot,
        activeSpace: ctx.activeSpace,
        actionName: 'read_artifact',
        riskTier: 0,
      });

      if (!decision.allowed) {
        const audit = this.repository.recordAudit({
          actorMemberId: ctx.member.id,
          botId: ctx.bot.id,
          spaceId: ctx.activeSpace,
          action: 'tool:read_artifact',
          outcome: 'denied',
          riskTier: 0,
          reason: decision.reason,
        });
        return {
          toolCallId: call.id,
          toolName: call.name,
          riskTier: 0,
          outcome: 'denied',
          summary: `Blocked read_artifact: ${decision.reason}`,
          auditId: audit.id,
        };
      }

      const artifactId =
        typeof args.artifactId === 'string' && args.artifactId.trim()
          ? args.artifactId.trim()
          : undefined;
      const kind =
        args.kind === 'grocery_list' ||
        args.kind === 'meal_plan' ||
        args.kind === 'checklist' ||
        args.kind === 'note'
          ? (args.kind as ArtifactKind)
          : undefined;

      let matched: Artifact[] = [];
      if (artifactId) {
        const found = this.repository.getArtifact(ctx, artifactId);
        if (found) matched = [found];
      } else if (kind) {
        const found = this.repository.findArtifactByKind(ctx, kind);
        if (found) matched = [found];
      } else {
        matched = this.repository.listArtifacts(ctx);
      }

      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: 'tool:read_artifact',
        outcome: 'allowed',
        riskTier: 0,
        reason: `Read ${matched.length} artifact(s) in "${ctx.activeSpace}".`,
        metadata: { artifactId: artifactId ?? null, kind: kind ?? null, count: matched.length },
      });

      const summary =
        matched.length === 0
          ? `No matching artifacts found in ${ctx.activeSpace}.`
          : matched
              .map((art) => {
                if (art.content.items) {
                  const unchecked = art.content.items.filter((i) => !i.checked);
                  const checkedCount = art.content.items.length - unchecked.length;
                  const listPreview =
                    unchecked.length > 0 ? unchecked.map((i) => i.text).join(', ') : 'none remaining';
                  return `${art.title} (${art.spaceId}): ${listPreview}${checkedCount > 0 ? ` [${checkedCount} checked]` : ''}`;
                }
                if (art.content.days) {
                  return `${art.title} (${art.spaceId}): ${art.content.days.map((d) => `${d.day}: ${d.meal}`).join(' | ')}`;
                }
                return `${art.title} (${art.spaceId}): ${(art.content.markdown ?? '').slice(0, 120)}`;
              })
              .join('\n');

      return {
        toolCallId: call.id,
        toolName: call.name,
        riskTier: 0,
        outcome: 'executed',
        summary,
        auditId: audit.id,
        artifact: matched[0],
        artifacts: matched,
      };
    }

    // Tier 1: add_list_items (reversible write + 1-tap undo)
    if (call.name === 'add_list_items') {
      const decision = evaluateActionTier({
        member: ctx.member,
        bot: ctx.bot,
        activeSpace: ctx.activeSpace,
        actionName: 'add_list_items',
        riskTier: 1,
      });

      const rawItemsInput = Array.isArray(args.items)
        ? args.items
        : typeof args.item === 'string' && args.item.trim()
          ? [args.item.trim()]
          : [];
      const normalizedInputs: ArtifactItemInput[] = [];
      for (const entry of rawItemsInput) {
        if (typeof entry === 'string' && entry.trim()) {
          normalizedInputs.push(entry.trim());
        } else if (entry && typeof entry === 'object') {
          const obj = entry as Record<string, unknown>;
          if (typeof obj.text === 'string' && obj.text.trim()) {
            normalizedInputs.push({
              text: obj.text.trim(),
              ...(typeof obj.category === 'string' && obj.category.trim()
                ? { category: obj.category.trim() }
                : {}),
              ...(typeof obj.quantity === 'string' && obj.quantity.trim()
                ? { quantity: obj.quantity.trim() }
                : {}),
            });
          }
        }
      }

      const previewLabel = normalizedInputs
        .map((i) => (typeof i === 'string' ? i : i.text))
        .join(', ');

      if (decision.requiresApproval) {
        return await this.createApprovalCardForTool(ctx, call, {
          title: `Approve List Update: ${previewLabel || 'Items'}`,
          question: `Add ${previewLabel || 'items'} to list in ${ctx.activeSpace}?`,
          details: `Requested by ${ctx.member.displayName} via ${ctx.bot.name}.`,
          riskTier: 1,
          target: decision.approvalTarget ?? 'parents:either',
        });
      }

      if (!decision.allowed) {
        const audit = this.repository.recordAudit({
          actorMemberId: ctx.member.id,
          botId: ctx.bot.id,
          spaceId: ctx.activeSpace,
          action: 'tool:add_list_items',
          outcome: 'denied',
          riskTier: 1,
          reason: decision.reason,
        });
        return {
          toolCallId: call.id,
          toolName: call.name,
          riskTier: 1,
          outcome: 'denied',
          summary: `Denied add_list_items: ${decision.reason}`,
          auditId: audit.id,
        };
      }

      const artifactId =
        typeof args.artifactId === 'string' && args.artifactId.trim()
          ? args.artifactId.trim()
          : undefined;
      const targetKind: 'grocery_list' | 'checklist' =
        args.kind === 'checklist' ? 'checklist' : 'grocery_list';

      let target = artifactId
        ? this.repository.getArtifact(ctx, artifactId)
        : this.repository.findArtifactByKind(ctx, targetKind);

      if (!target) {
        if (artifactId) {
          return {
            toolCallId: call.id,
            toolName: call.name,
            riskTier: 1,
            outcome: 'denied',
            summary: `Artifact "${artifactId}" was not found in active space ${ctx.activeSpace}.`,
          };
        }
        target = this.repository.createArtifact(ctx, {
          kind: targetKind,
          title: targetKind === 'grocery_list' ? 'Shared Grocery List' : 'Shared Checklist',
          ownerBotId: ctx.bot.id,
          updatedByBotId: ctx.bot.id,
        });
      }

      const addResult = this.repository.addArtifactItemsWithAudit(
        ctx,
        target.id,
        normalizedInputs,
        {
          addedBy: `${ctx.bot.name} · ${ctx.member.displayName}`,
          updatedByBotId: ctx.bot.id,
        }
      );

      const addedTexts = addResult.addedItems.map((i) => i.text);
      if (addResult.addedItems.length > 0) {
        this.eventSink?.emitSpaceEvent({
          type: 'artifact.updated',
          spaceId: addResult.artifact.spaceId,
          payload: {
            action: 'items_added',
            artifact: addResult.artifact,
            addedItems: addedTexts,
            dedupedItems: addResult.dedupedItems,
            auditId: addResult.auditEntry?.id,
          },
        });
      }

      const artifactUpdate: ArtifactUpdateSummary = {
        artifactId: addResult.artifact.id,
        spaceId: addResult.artifact.spaceId,
        title: addResult.artifact.title,
        kind: addResult.artifact.kind,
        addedItems: addedTexts,
        ...(addResult.dedupedItems.length > 0 ? { dedupedItems: addResult.dedupedItems } : {}),
        viaBotId: ctx.bot.id,
      };

      const summaryParts: string[] = [];
      if (addedTexts.length > 0) {
        summaryParts.push(
          `Added ${addedTexts.join(', ')} to "${addResult.artifact.title}" in ${addResult.artifact.spaceId} (Tier 1 reversible — 1-tap undo available).`
        );
      }
      if (addResult.dedupedItems.length > 0) {
        summaryParts.push(
          `Already on "${addResult.artifact.title}": ${addResult.dedupedItems.join(', ')}.`
        );
      }
      if (summaryParts.length === 0) {
        summaryParts.push(`No new items added to "${addResult.artifact.title}".`);
      }

      return {
        toolCallId: call.id,
        toolName: call.name,
        riskTier: 1,
        outcome: 'executed',
        summary: summaryParts.join(' '),
        auditId: addResult.auditEntry?.id,
        artifact: addResult.artifact,
        artifactUpdate,
        ...(addResult.auditEntry
          ? {
              undoable: {
                auditId: addResult.auditEntry.id,
                action: 'artifacts:add_items',
                label: `Undo adding ${addedTexts.join(', ')} to "${addResult.artifact.title}"`,
                spaceId: addResult.artifact.spaceId,
                undone: false,
              },
            }
          : {}),
      };
    }

    // Tier 1: toggle_list_item (reversible write + 1-tap undo)
    if (call.name === 'toggle_list_item') {
      const decision = evaluateActionTier({
        member: ctx.member,
        bot: ctx.bot,
        activeSpace: ctx.activeSpace,
        actionName: 'toggle_list_item',
        riskTier: 1,
      });

      const lookup =
        (typeof args.itemId === 'string' && args.itemId.trim()) ||
        (typeof args.text === 'string' && args.text.trim()) ||
        '';

      if (decision.requiresApproval) {
        return await this.createApprovalCardForTool(ctx, call, {
          title: `Approve List Toggle: ${lookup || 'Item'}`,
          question: `Toggle item "${lookup}" in ${ctx.activeSpace}?`,
          riskTier: 1,
          target: decision.approvalTarget ?? 'parents:either',
        });
      }

      if (!decision.allowed) {
        const audit = this.repository.recordAudit({
          actorMemberId: ctx.member.id,
          botId: ctx.bot.id,
          spaceId: ctx.activeSpace,
          action: 'tool:toggle_list_item',
          outcome: 'denied',
          riskTier: 1,
          reason: decision.reason,
        });
        return {
          toolCallId: call.id,
          toolName: call.name,
          riskTier: 1,
          outcome: 'denied',
          summary: `Denied toggle_list_item: ${decision.reason}`,
          auditId: audit.id,
        };
      }

      const artifactId =
        typeof args.artifactId === 'string' && args.artifactId.trim()
          ? args.artifactId.trim()
          : undefined;
      const targetKind: 'grocery_list' | 'checklist' =
        args.kind === 'checklist' ? 'checklist' : 'grocery_list';
      const target = artifactId
        ? this.repository.getArtifact(ctx, artifactId)
        : this.repository.findArtifactByKind(ctx, targetKind);

      if (!target) {
        return {
          toolCallId: call.id,
          toolName: call.name,
          riskTier: 1,
          outcome: 'denied',
          summary: `No ${targetKind} artifact found in ${ctx.activeSpace}.`,
        };
      }

      try {
        const toggleResult = this.repository.toggleArtifactItemWithAudit(
          ctx,
          target.id,
          lookup,
          typeof args.checked === 'boolean' ? { checked: args.checked } : undefined,
          { updatedByBotId: ctx.bot.id }
        );

        this.eventSink?.emitSpaceEvent({
          type: 'artifact.updated',
          spaceId: toggleResult.artifact.spaceId,
          payload: {
            action: 'item_toggled',
            artifact: toggleResult.artifact,
            item: toggleResult.item,
            auditId: toggleResult.auditEntry.id,
          },
        });

        const artifactUpdate: ArtifactUpdateSummary = {
          artifactId: toggleResult.artifact.id,
          spaceId: toggleResult.artifact.spaceId,
          title: toggleResult.artifact.title,
          kind: toggleResult.artifact.kind,
          addedItems: [],
          toggledItems: [toggleResult.item.text],
          viaBotId: ctx.bot.id,
        };

        return {
          toolCallId: call.id,
          toolName: call.name,
          riskTier: 1,
          outcome: 'executed',
          summary: `Marked "${toggleResult.item.text}" as ${toggleResult.item.checked ? 'checked' : 'unchecked'} on "${toggleResult.artifact.title}" (Tier 1 reversible).`,
          auditId: toggleResult.auditEntry.id,
          artifact: toggleResult.artifact,
          artifactUpdate,
          undoable: {
            auditId: toggleResult.auditEntry.id,
            action: 'artifacts:update_item',
            label: `Undo toggle "${toggleResult.item.text}"`,
            spaceId: toggleResult.artifact.spaceId,
            undone: false,
          },
        };
      } catch (err) {
        return {
          toolCallId: call.id,
          toolName: call.name,
          riskTier: 1,
          outcome: 'denied',
          summary: err instanceof Error ? err.message : 'Could not toggle list item.',
        };
      }
    }

    // Tier 0: search_memory
    if (call.name === 'search_memory') {
      const decision = evaluateActionTier({
        member: ctx.member,
        bot: ctx.bot,
        activeSpace: ctx.activeSpace,
        actionName: 'search_memory',
        riskTier: 0,
      });

      if (!decision.allowed) {
        const audit = this.repository.recordAudit({
          actorMemberId: ctx.member.id,
          botId: ctx.bot.id,
          spaceId: ctx.activeSpace,
          action: 'tool:search_memory',
          outcome: 'denied',
          riskTier: 0,
          reason: decision.reason,
        });
        return {
          toolCallId: call.id,
          toolName: call.name,
          riskTier: 0,
          outcome: 'denied',
          summary: `Blocked search_memory: ${decision.reason}`,
          auditId: audit.id,
        };
      }

      const query = String(args.query ?? '').trim();
      const matches = this.repository.searchMemoryEntries(ctx, query);
      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: 'tool:search_memory',
        outcome: 'allowed',
        riskTier: 0,
        reason: `Searched space-scoped memory for "${query}" (${matches.length} match(es)).`,
        metadata: { query, matchCount: matches.length },
      });

      return {
        toolCallId: call.id,
        toolName: call.name,
        riskTier: 0,
        outcome: 'executed',
        summary: `Searched ${ctx.activeSpace} memories for "${query}" (${matches.length} match${matches.length === 1 ? '' : 'es'}).`,
        auditId: audit.id,
        memories: matches,
      };
    }

    // Tier 1: remember_fact (reversible write + 1-tap undo)
    if (call.name === 'remember_fact') {
      const decision = evaluateActionTier({
        member: ctx.member,
        bot: ctx.bot,
        activeSpace: ctx.activeSpace,
        actionName: 'remember_fact',
        riskTier: 1,
      });

      const title = String(args.title ?? 'Household Note').trim() || 'Household Note';
      const content = String(args.content ?? '').trim() || title;
      const tags = Array.isArray(args.tags) ? args.tags.map(String) : [];

      if (decision.requiresApproval) {
        return await this.createApprovalCardForTool(ctx, call, {
          title: `Approve Memory Note: ${title}`,
          question: `Save note "${title}" to ${ctx.activeSpace}?`,
          details: content,
          riskTier: 1,
          target: decision.approvalTarget ?? 'parents:either',
        });
      }

      if (!decision.allowed) {
        const audit = this.repository.recordAudit({
          actorMemberId: ctx.member.id,
          botId: ctx.bot.id,
          spaceId: ctx.activeSpace,
          action: 'tool:remember_fact',
          outcome: 'denied',
          riskTier: 1,
          reason: decision.reason,
        });
        return {
          toolCallId: call.id,
          toolName: call.name,
          riskTier: 1,
          outcome: 'denied',
          summary: `Denied remember_fact: ${decision.reason}`,
          auditId: audit.id,
        };
      }

      const { entry, auditEntry } = this.repository.addMemoryEntryWithAudit(ctx, {
        title,
        content,
        tags,
      });

      this.eventSink?.emitSpaceEvent({
        type: 'memory.changed',
        spaceId: entry.spaceId,
        payload: { action: 'created', entry, auditId: auditEntry.id },
      });

      return {
        toolCallId: call.id,
        toolName: call.name,
        riskTier: 1,
        outcome: 'executed',
        summary: `Saved memory "${entry.title}" in ${entry.spaceId} (Tier 1 reversible — 1-tap undo available).`,
        auditId: auditEntry.id,
        memory: entry,
        undoable: {
          auditId: auditEntry.id,
          action: 'memory:create',
          label: `Undo memory "${entry.title}"`,
          spaceId: entry.spaceId,
          undone: false,
        },
      };
    }

    // Tier 1: create_item (reversible write + 1-tap undo)
    if (call.name === 'create_item') {
      const decision = evaluateActionTier({
        member: ctx.member,
        bot: ctx.bot,
        activeSpace: ctx.activeSpace,
        actionName: 'create_item',
        riskTier: 1,
      });

      const title = String(args.title ?? 'Household Task').trim() || 'Household Task';
      const summary = typeof args.summary === 'string' ? args.summary : '';
      const rawPriority = args.priority;
      const priority =
        rawPriority === 'low' ||
        rawPriority === 'normal' ||
        rawPriority === 'high' ||
        rawPriority === 'urgent'
          ? rawPriority
          : 'normal';

      if (decision.requiresApproval) {
        return await this.createApprovalCardForTool(ctx, call, {
          title: `Approve New Item: ${title}`,
          question: `Create household item "${title}" in ${ctx.activeSpace}?`,
          details: summary,
          riskTier: 1,
          target: decision.approvalTarget ?? 'parents:either',
        });
      }

      if (!decision.allowed) {
        const audit = this.repository.recordAudit({
          actorMemberId: ctx.member.id,
          botId: ctx.bot.id,
          spaceId: ctx.activeSpace,
          action: 'tool:create_item',
          outcome: 'denied',
          riskTier: 1,
          reason: decision.reason,
        });
        return {
          toolCallId: call.id,
          toolName: call.name,
          riskTier: 1,
          outcome: 'denied',
          summary: `Denied create_item: ${decision.reason}`,
          auditId: audit.id,
        };
      }

      const { item, auditEntry } = this.repository.createItemWithAudit(ctx, {
        title,
        summary,
        priority,
        status: 'in_progress',
      });

      this.eventSink?.emitSpaceEvent({
        type: 'item.updated',
        spaceId: item.spaceId,
        payload: { action: 'created', item, auditId: auditEntry.id },
      });

      return {
        toolCallId: call.id,
        toolName: call.name,
        riskTier: 1,
        outcome: 'executed',
        summary: `Created item "${item.title}" in ${item.spaceId} (Tier 1 reversible — 1-tap undo available).`,
        auditId: auditEntry.id,
        item,
        undoable: {
          auditId: auditEntry.id,
          action: 'items:create',
          label: `Undo item "${item.title}"`,
          spaceId: item.spaceId,
          undone: false,
        },
      };
    }

    // Tier 2 / Tier 3: request_approval or any other high-risk tool -> pause & create Needs You card
    const requestedTier: ActionRiskTier = args.riskTier === 3 ? 3 : 2;
    const requestedTargetRaw = typeof args.target === 'string' ? args.target : undefined;
    const parsedTarget = requestedTargetRaw
      ? NeedsYouTargetSchema.safeParse(requestedTargetRaw)
      : null;
    const requiresDualParent =
      requestedTier === 3 && parsedTarget?.success && parsedTarget.data === 'parents:both';

    const decision = evaluateActionTier({
      member: ctx.member,
      bot: ctx.bot,
      activeSpace: ctx.activeSpace,
      actionName: call.name,
      riskTier: requestedTier,
      requiresDualParent,
    });

    if (!decision.allowed && !decision.requiresApproval) {
      // E.g. non-parent attempting Tier 3 critical action
      const audit = this.repository.recordAudit({
        actorMemberId: ctx.member.id,
        botId: ctx.bot.id,
        spaceId: ctx.activeSpace,
        action: `tool:${call.name}`,
        outcome: 'denied',
        riskTier: requestedTier,
        reason: decision.reason,
        metadata: { toolCallId: call.id, arguments: args },
      });
      return {
        toolCallId: call.id,
        toolName: call.name,
        riskTier: requestedTier,
        outcome: 'denied',
        summary: `Blocked Tier ${requestedTier} action "${call.name}": ${decision.reason}`,
        auditId: audit.id,
      };
    }

    const effectiveTarget: NeedsYouTarget =
      (parsedTarget?.success ? parsedTarget.data : null) ??
      decision.approvalTarget ??
      'parents:either';

    return await this.createApprovalCardForTool(ctx, call, {
      title: String(args.title ?? `Approval required: ${call.name}`).trim(),
      question: String(
        args.question ?? `Approve Tier ${requestedTier} action "${call.name}"?`
      ).trim(),
      details: typeof args.details === 'string' ? args.details : undefined,
      riskTier: requestedTier,
      target: effectiveTarget,
      options: parseApprovalOptions(args.options),
    });
  }

  private async createApprovalCardForTool(
    ctx: AccessContext,
    call: BotToolCall,
    spec: {
      title: string;
      question: string;
      details?: string;
      riskTier: ActionRiskTier;
      target: NeedsYouTarget;
      options?: NeedsYouOption[];
    }
  ): Promise<ExecutedToolResult> {
    const ask: NeedsYouAsk = {
      id: `ask_${crypto.randomUUID().slice(0, 8)}`,
      question: spec.question,
      details: spec.details,
      target: spec.target,
      options: spec.options ?? DEFAULT_APPROVAL_OPTIONS,
      riskTier: spec.riskTier,
      approvals: [],
    };

    const { item, auditEntry } = this.repository.createItemWithAudit(ctx, {
      title: spec.title,
      summary: spec.details ?? spec.question,
      status: 'needs_you',
      priority: spec.riskTier >= 3 ? 'urgent' : 'high',
      needsYou: ask,
    });

    this.eventSink?.emitSpaceEvent({
      type: 'item.needs_you',
      spaceId: item.spaceId,
      payload: { item, ask, auditId: auditEntry.id },
    });

    if (this.eventBus) {
      await this.eventBus.emit('item.needs_you_created', {
        itemId: item.id,
        spaceId: item.spaceId,
        botId: ctx.bot.id,
        title: item.title,
        riskTier: spec.riskTier,
        target: ask.target,
      });
    }

    return {
      toolCallId: call.id,
      toolName: call.name,
      riskTier: spec.riskTier,
      outcome: 'pending_approval',
      summary: `Paused Tier ${spec.riskTier} action and created Needs You approval card "${item.title}" (target: ${ask.target}).`,
      auditId: auditEntry.id,
      item,
    };
  }
}
