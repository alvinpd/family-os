import crypto from 'node:crypto';
import {
  canMemberAccessBot,
  computeEffectiveSpaces,
  evaluateActionTier,
  isTutorHintModeRequired,
  NeedsYouTargetSchema,
  type AccessContext,
  type ActionRiskTier,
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
  item?: HouseholdItem;
  memory?: MemoryEntry;
  memories?: MemoryEntry[];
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

    // 3. Build system context strictly from SOUL.md, MEMORY.md, and PolicyRepository memories
    const scopedMemories = this.repository.listMemoryEntries(ctx, false);
    const tutorHintMode =
      bot.id === 'tutor' &&
      (this.supervisionManager
        ? this.supervisionManager.isTutorHintModeActive(input.member)
        : isTutorHintModeRequired(input.member.role));

    let systemPrompt = this.buildSystemPrompt(
      workspace.soulMd,
      workspace.memoryMd,
      bot.guardrails.rules,
      input.member,
      effectiveSpaces,
      scopedMemories
    );
    if (tutorHintMode) {
      systemPrompt = `${systemPrompt}\n\n${buildTutorHintSystemPolicy(input.member)}`;
    }

    const history = this.repository.listMessages(ctx, 20).map((m) => ({
      role: (m.senderType === 'member' ? 'user' : 'assistant') as 'user' | 'assistant',
      content: m.content,
    }));

    // Enforce code-level tool allowlist for Tutor & manifest-configured allowed_tools
    let availableTools = input.readOnly ? [] : INTERNAL_BOT_TOOLS;
    if (!input.readOnly && bot.id === 'tutor') {
      availableTools = availableTools.filter((t) => isTutorToolAllowed(t.name));
    }
    if (!input.readOnly && bot.guardrails.allowed_tools) {
      const manifestAllowed = new Set(bot.guardrails.allowed_tools);
      availableTools = availableTools.filter((t) => manifestAllowed.has(t.name));
    }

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

    // 5. Evaluate and execute structured tool calls gated by evaluateActionTier
    const toolResults: ExecutedToolResult[] = [];
    const createdItems: HouseholdItem[] = [];
    const createdMemories: MemoryEntry[] = [];
    const undoableActions: UndoableActionRef[] = [];

    for (const call of completion.toolCalls) {
      const toolResult = await this.executeToolCall(ctx, call, {
        handoffDepth: input.handoffDepth ?? 0,
        readOnly: input.readOnly ?? false,
      });
      toolResults.push(toolResult);
      if (toolResult.item) createdItems.push(toolResult.item);
      if (toolResult.memory) createdMemories.push(toolResult.memory);
      if (toolResult.undoable) undoableActions.push(toolResult.undoable);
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
      undoableActions,
      usage: completion.usageLog,
      ...(guardrailTriggered ? { guardrailTriggered } : {}),
    };
  }

  private buildSystemPrompt(
    soulMd: string,
    memoryMd: string,
    guardrails: string[],
    member: FamilyMember,
    effectiveSpaces: SpaceId[],
    scopedMemories: MemoryEntry[]
  ): string {
    const memoryBlock =
      scopedMemories.length > 0
        ? scopedMemories
            .slice(0, 20)
            .map((m) => `- [${m.spaceId}] ${m.title}: ${m.content}`)
            .join('\n')
        : '(No space-scoped SQLite memories yet.)';

    const guardrailBlock =
      guardrails.length > 0 ? guardrails.map((r) => `- ${r}`).join('\n') : '- None';

    return [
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
    ].join('\n');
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

    if (runtime.readOnly && call.name !== 'search_memory') {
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
