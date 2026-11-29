import crypto from 'node:crypto';
import type {
  BotManifest,
  BotToolCall,
  ConfigurableProviderName,
  LlmProviderName,
  ModelRoute,
  SpaceId,
  UsageLogEntry,
} from '@family-os/shared';
import { parseCalendarIntent } from '../bots/calendar-intent.js';
import { parseGroceryRestockIntent } from '../bots/grocery-intent.js';
import type { PolicyRepository } from '../repository/policy-repository.js';
import type { SecretStore, StoredProviderConfig } from '../secrets/secret-store.js';

export class PrivacyBlockedError extends Error {
  public readonly statusCode = 403;
  public readonly botId: string;
  public readonly attemptedProvider: LlmProviderName;

  constructor(message: string, details: { botId: string; attemptedProvider: LlmProviderName }) {
    super(message);
    this.name = 'PrivacyBlockedError';
    this.botId = details.botId;
    this.attemptedProvider = details.attemptedProvider;
  }
}

export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
  };
}

export interface LlmConversationMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface LlmCompletionRequest {
  bot: BotManifest;
  memberId: string;
  memberDisplayName?: string;
  spaceId: SpaceId;
  systemPrompt: string;
  messages: LlmConversationMessage[];
  tools?: LlmToolDefinition[];
  maxTokens?: number;
  /**
   * Optional override for privacy enforcement; combined via logical OR with `bot.model_route.local_only`.
   */
  localOnly?: boolean;
  /**
   * Optional reference timestamp for deterministic scheduling intent parsing.
   */
  now?: Date;
}

export interface LlmCompletionResponse {
  provider: LlmProviderName;
  model: string;
  text: string;
  toolCalls: BotToolCall[];
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  usageLog?: UsageLogEntry;
  latencyMs: number;
}

export interface ResolvedRouteTarget {
  provider: LlmProviderName;
  model: string;
  config: StoredProviderConfig | null;
}

export interface LlmRouterOptions {
  fetchImpl?: typeof fetch;
  repository?: PolicyRepository;
}

const CLOUD_PROVIDERS = new Set<LlmProviderName>(['anthropic', 'openai', 'gemini']);

const MODEL_ALIAS_MAP: Record<string, string> = {
  'claude-sonnet-4': 'claude-sonnet-4-20250514',
};

/**
 * Parses a model route string like `"claude-sonnet-4"`, `"openai/gpt-4o"`, `"gemini-2.5-flash"`,
 * `"ollama/llama3.3"`, or `"mock/default"` into `{ provider, model }`.
 */
export function parseModelSpec(modelSpec: string): { provider: LlmProviderName; model: string } {
  const trimmed = modelSpec.trim();
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx > 0) {
    const prefix = trimmed.slice(0, slashIdx).toLowerCase();
    const rest = trimmed.slice(slashIdx + 1);
    if (
      prefix === 'anthropic' ||
      prefix === 'openai' ||
      prefix === 'gemini' ||
      prefix === 'ollama' ||
      prefix === 'mock'
    ) {
      return { provider: prefix, model: MODEL_ALIAS_MAP[rest] ?? rest };
    }
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('claude')) {
    return { provider: 'anthropic', model: MODEL_ALIAS_MAP[trimmed] ?? trimmed };
  }
  if (
    lower.startsWith('gpt-') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4')
  ) {
    return { provider: 'openai', model: trimmed };
  }
  if (lower.startsWith('gemini')) {
    return { provider: 'gemini', model: trimmed };
  }
  if (lower.startsWith('mock')) {
    return { provider: 'mock', model: trimmed };
  }
  return { provider: 'ollama', model: trimmed };
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function safeParseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { raw };
    }
  }
  return {};
}

/**
 * Multi-provider LLM Router powered by Node 24 native `fetch`.
 *
 * Supports:
 * - Anthropic Messages API
 * - OpenAI Chat Completions API
 * - Google Gemini GenerateContent API
 * - Ollama local `/api/chat` (`http://127.0.0.1:11434`)
 * - Deterministic `mock` fallback when unconfigured
 *
 * Strictly enforces `local_only: true` privacy policies — never sending prompts to
 * cloud providers when a bot requires local-only execution.
 */
export class LlmRouter {
  private readonly fetchImpl: typeof fetch;
  private readonly repository?: PolicyRepository;

  constructor(
    private readonly secretStore: SecretStore,
    options: LlmRouterOptions = {}
  ) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.repository = options.repository;
  }

  /**
   * Resolves the target provider & model for a bot's `model_route`, strictly enforcing
   * `local_only` privacy policy.
   */
  resolveRoute(
    botId: string,
    route: ModelRoute,
    localOnlyOverride = false
  ): ResolvedRouteTarget {
    const enforceLocalOnly = Boolean(route.local_only || localOnlyOverride);
    const primary = parseModelSpec(route.primary);
    const fallback = route.fallback ? parseModelSpec(route.fallback) : null;

    if (enforceLocalOnly) {
      // Strictly forbid any cloud provider!
      const ollamaCfg = this.secretStore.getProviderConfig('ollama');
      const ollamaEnabled = Boolean(ollamaCfg && ollamaCfg.enabled && ollamaCfg.baseUrl);

      if (primary.provider === 'ollama') {
        if (ollamaEnabled) {
          return { provider: 'ollama', model: primary.model, config: ollamaCfg };
        }
        throw new PrivacyBlockedError(
          `Privacy policy blocked execution for bot "${botId}" (local_only=true): Ollama is not configured or enabled.`,
          { botId, attemptedProvider: 'ollama' }
        );
      }

      if (fallback && fallback.provider === 'ollama') {
        if (ollamaEnabled) {
          return { provider: 'ollama', model: fallback.model, config: ollamaCfg };
        }
        throw new PrivacyBlockedError(
          `Privacy policy blocked cloud provider "${primary.provider}" for local_only bot "${botId}", and local Ollama fallback is not configured.`,
          { botId, attemptedProvider: primary.provider }
        );
      }

      throw new PrivacyBlockedError(
        `Privacy policy blocked cloud provider "${primary.provider}" for local_only bot "${botId}". Configure an Ollama local model route to run this bot privately.`,
        { botId, attemptedProvider: primary.provider }
      );
    }

    // Standard routing (local_only = false)
    const candidates: Array<{ provider: LlmProviderName; model: string }> = [primary];
    if (fallback) candidates.push(fallback);

    for (const candidate of candidates) {
      if (candidate.provider === 'mock') {
        return { provider: 'mock', model: candidate.model, config: null };
      }
      const cfg = this.getActiveProviderConfig(candidate.provider);
      if (cfg) {
        return { provider: candidate.provider, model: candidate.model, config: cfg };
      }
    }

    // Check if ANY provider is configured & enabled as a general fallback
    const order: ConfigurableProviderName[] = ['anthropic', 'openai', 'gemini', 'ollama'];
    for (const provider of order) {
      const cfg = this.getActiveProviderConfig(provider);
      if (cfg) {
        return { provider, model: cfg.defaultModel, config: cfg };
      }
    }

    // Deterministic offline mock fallback when no providers are configured yet
    return {
      provider: 'mock',
      model: `mock/${primary.model}`,
      config: null,
    };
  }

  private getActiveProviderConfig(
    provider: ConfigurableProviderName
  ): StoredProviderConfig | null {
    const cfg = this.secretStore.getProviderConfig(provider);
    if (!cfg || !cfg.enabled) return null;
    if (provider !== 'ollama' && (!cfg.apiKey || cfg.apiKey.trim().length === 0)) {
      return null;
    }
    return cfg;
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const enforceLocalOnly = Boolean(request.bot.model_route.local_only || request.localOnly);
    const target = this.resolveRoute(
      request.bot.id,
      request.bot.model_route,
      enforceLocalOnly
    );

    // Defense-in-depth second assertion before ANY network call
    if (enforceLocalOnly && CLOUD_PROVIDERS.has(target.provider)) {
      throw new PrivacyBlockedError(
        `Privacy policy refused cloud call to "${target.provider}" for local_only bot "${request.bot.id}".`,
        { botId: request.bot.id, attemptedProvider: target.provider }
      );
    }

    const startMs = Date.now();
    let result: Omit<LlmCompletionResponse, 'usageLog' | 'latencyMs'>;

    if (target.provider === 'mock') {
      result = this.runDeterministicMock(request, target.model);
    } else if (target.provider === 'anthropic') {
      result = await this.callAnthropic(request, target.config!, target.model);
    } else if (target.provider === 'openai') {
      result = await this.callOpenAi(request, target.config!, target.model);
    } else if (target.provider === 'gemini') {
      result = await this.callGemini(request, target.config!, target.model);
    } else {
      result = await this.callOllama(request, target.config!, target.model);
    }

    const latencyMs = Math.max(1, Date.now() - startMs);
    let usageLog: UsageLogEntry | undefined;
    if (this.repository) {
      usageLog = this.repository.recordUsage({
        botId: request.bot.id,
        memberId: request.memberId,
        spaceId: request.spaceId,
        provider: result.provider,
        model: result.model,
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        totalTokens: result.usage.totalTokens,
        latencyMs,
      });
    }

    return {
      ...result,
      usageLog,
      latencyMs,
    };
  }

  // ---------------------------------------------------------------------------
  // Anthropic Messages API
  // ---------------------------------------------------------------------------

  private async callAnthropic(
    request: LlmCompletionRequest,
    config: StoredProviderConfig,
    model: string
  ): Promise<Omit<LlmCompletionResponse, 'usageLog' | 'latencyMs'>> {
    const body: Record<string, unknown> = {
      model,
      max_tokens: request.maxTokens ?? 1024,
      system: request.systemPrompt,
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
    };

    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }

    const res = await this.fetchImpl(`${config.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': config.apiKey ?? '',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Anthropic API error (${res.status}): ${errText.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      model?: string;
      content?: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: unknown;
      }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    const textParts: string[] = [];
    const toolCalls: BotToolCall[] = [];

    for (const block of data.content ?? []) {
      if (block.type === 'text' && block.text) {
        textParts.push(block.text);
      } else if (block.type === 'tool_use' && block.name) {
        toolCalls.push({
          id: block.id ?? `tc_${crypto.randomUUID().slice(0, 8)}`,
          name: block.name,
          arguments: safeParseJsonObject(block.input),
        });
      }
    }

    const promptTokens = data.usage?.input_tokens ?? estimateTokens(request.systemPrompt);
    const completionTokens = data.usage?.output_tokens ?? estimateTokens(textParts.join('\n'));

    return {
      provider: 'anthropic',
      model: data.model ?? model,
      text: textParts.join('\n').trim(),
      toolCalls,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // OpenAI Chat Completions API
  // ---------------------------------------------------------------------------

  private async callOpenAi(
    request: LlmCompletionRequest,
    config: StoredProviderConfig,
    model: string
  ): Promise<Omit<LlmCompletionResponse, 'usageLog' | 'latencyMs'>> {
    const messages = [
      { role: 'system', content: request.systemPrompt },
      ...request.messages.map((m) => ({ role: m.role, content: m.content })),
    ];

    const body: Record<string, unknown> = {
      model,
      messages,
      max_tokens: request.maxTokens ?? 1024,
    };

    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    const res = await this.fetchImpl(`${config.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.apiKey ?? ''}`,
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`OpenAI API error (${res.status}): ${errText.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      model?: string;
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: unknown };
          }>;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };

    const msg = data.choices?.[0]?.message;
    const text = (msg?.content ?? '').trim();
    const toolCalls: BotToolCall[] = (msg?.tool_calls ?? [])
      .filter((tc) => Boolean(tc.function?.name))
      .map((tc) => ({
        id: tc.id ?? `tc_${crypto.randomUUID().slice(0, 8)}`,
        name: tc.function!.name!,
        arguments: safeParseJsonObject(tc.function!.arguments),
      }));

    const promptTokens = data.usage?.prompt_tokens ?? estimateTokens(request.systemPrompt);
    const completionTokens = data.usage?.completion_tokens ?? estimateTokens(text);
    const totalTokens = data.usage?.total_tokens ?? promptTokens + completionTokens;

    return {
      provider: 'openai',
      model: data.model ?? model,
      text,
      toolCalls,
      usage: { promptTokens, completionTokens, totalTokens },
    };
  }

  // ---------------------------------------------------------------------------
  // Google Gemini GenerateContent API
  // ---------------------------------------------------------------------------

  private async callGemini(
    request: LlmCompletionRequest,
    config: StoredProviderConfig,
    model: string
  ): Promise<Omit<LlmCompletionResponse, 'usageLog' | 'latencyMs'>> {
    const body: Record<string, unknown> = {
      systemInstruction: {
        parts: [{ text: request.systemPrompt }],
      },
      contents: request.messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
    };

    if (request.tools && request.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }

    const endpoint = `${config.baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.apiKey ?? '')}`;
    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini API error (${res.status}): ${errText.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name?: string; args?: unknown };
          }>;
        };
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      };
    };

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const textParts: string[] = [];
    const toolCalls: BotToolCall[] = [];

    for (const part of parts) {
      if (part.text) {
        textParts.push(part.text);
      }
      if (part.functionCall?.name) {
        toolCalls.push({
          id: `tc_${crypto.randomUUID().slice(0, 8)}`,
          name: part.functionCall.name,
          arguments: safeParseJsonObject(part.functionCall.args),
        });
      }
    }

    const promptTokens =
      data.usageMetadata?.promptTokenCount ?? estimateTokens(request.systemPrompt);
    const completionTokens =
      data.usageMetadata?.candidatesTokenCount ?? estimateTokens(textParts.join('\n'));
    const totalTokens =
      data.usageMetadata?.totalTokenCount ?? promptTokens + completionTokens;

    return {
      provider: 'gemini',
      model,
      text: textParts.join('\n').trim(),
      toolCalls,
      usage: { promptTokens, completionTokens, totalTokens },
    };
  }

  // ---------------------------------------------------------------------------
  // Ollama Local /api/chat
  // ---------------------------------------------------------------------------

  private async callOllama(
    request: LlmCompletionRequest,
    config: StoredProviderConfig,
    model: string
  ): Promise<Omit<LlmCompletionResponse, 'usageLog' | 'latencyMs'>> {
    const messages = [
      { role: 'system', content: request.systemPrompt },
      ...request.messages.map((m) => ({ role: m.role, content: m.content })),
    ];

    const body: Record<string, unknown> = {
      model,
      stream: false,
      messages,
    };

    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    const res = await this.fetchImpl(`${config.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Ollama API error (${res.status}): ${errText.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      model?: string;
      message?: {
        content?: string;
        tool_calls?: Array<{
          id?: string;
          function?: { name?: string; arguments?: unknown };
        }>;
      };
      prompt_eval_count?: number;
      eval_count?: number;
    };

    const text = (data.message?.content ?? '').trim();
    const toolCalls: BotToolCall[] = (data.message?.tool_calls ?? [])
      .filter((tc) => Boolean(tc.function?.name))
      .map((tc) => ({
        id: tc.id ?? `tc_${crypto.randomUUID().slice(0, 8)}`,
        name: tc.function!.name!,
        arguments: safeParseJsonObject(tc.function!.arguments),
      }));

    const promptTokens = data.prompt_eval_count ?? estimateTokens(request.systemPrompt);
    const completionTokens = data.eval_count ?? estimateTokens(text);

    return {
      provider: 'ollama',
      model: data.model ?? model,
      text,
      toolCalls,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Deterministic Offline Mock Fallback
  // ---------------------------------------------------------------------------

  private runDeterministicMock(
    request: LlmCompletionRequest,
    model: string
  ): Omit<LlmCompletionResponse, 'usageLog' | 'latencyMs'> {
    const latestUserMsg =
      [...request.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const lower = latestUserMsg.toLowerCase();
    const toolCalls: BotToolCall[] = [];
    const allowedToolNames = new Set((request.tools ?? []).map((t) => t.name));
    let overrideText: string | null = null;
    const displayName = request.memberDisplayName ?? request.memberId;

    // Deterministic intent detection for structured internal tools
    if (
      allowedToolNames.has('remember_fact') &&
      (/\bremember\b/.test(lower) || /\bsave note\b/.test(lower))
    ) {
      const cleaned = latestUserMsg
        .replace(/^(please\s+)?(remember|save note)(\s+that)?\s*:?\s*/i, '')
        .trim();
      toolCalls.push({
        id: `tc_mock_mem_${crypto.randomUUID().slice(0, 6)}`,
        name: 'remember_fact',
        arguments: {
          title: cleaned.slice(0, 48) || 'Household Note',
          content: cleaned || latestUserMsg,
          tags: [request.bot.id, 'chat'],
        },
      });
    } else if (
      allowedToolNames.has('create_item') &&
      (/\bcreate item\b/.test(lower) || /\badd task\b/.test(lower) || /\badd todo\b/.test(lower))
    ) {
      const cleaned = latestUserMsg
        .replace(/^(please\s+)?(create item|add task|add todo)\s*:?\s*/i, '')
        .trim();
      toolCalls.push({
        id: `tc_mock_item_${crypto.randomUUID().slice(0, 6)}`,
        name: 'create_item',
        arguments: {
          title: cleaned.slice(0, 80) || 'Follow-up Item',
          summary: `Created from chat with ${request.bot.name} in ${request.spaceId}.`,
          priority: 'normal',
        },
      });
    } else if (
      allowedToolNames.has('request_approval') &&
      (/\bapprove\b/.test(lower) ||
        /\bpay\b/.test(lower) ||
        /\border\b/.test(lower) ||
        /\btransfer\b/.test(lower) ||
        /\bunlock\b/.test(lower))
    ) {
      const isTier3 = /\btransfer\b/.test(lower) || /\bunlock\b/.test(lower);
      toolCalls.push({
        id: `tc_mock_apr_${crypto.randomUUID().slice(0, 6)}`,
        name: 'request_approval',
        arguments: {
          title: `${request.bot.name} Approval: ${latestUserMsg.slice(0, 60)}`,
          question: `Approve action requested by ${request.memberDisplayName ?? request.memberId}: "${latestUserMsg.slice(0, 100)}"?`,
          details: `Triggered in ${request.spaceId} via ${request.bot.name}.`,
          riskTier: isTier3 ? 3 : 2,
          target: isTier3 ? 'parents:both' : 'parents:either',
        },
      });
    } else if (
      allowedToolNames.has('search_memory') &&
      (/\bsearch memory\b/.test(lower) || /\bwhat do you know about\b/.test(lower))
    ) {
      const query = latestUserMsg
        .replace(/^(search memory|what do you know about)\s*:?\s*/i, '')
        .replace(/[?!.]+$/, '')
        .trim();
      toolCalls.push({
        id: `tc_mock_search_${crypto.randomUUID().slice(0, 6)}`,
        name: 'search_memory',
        arguments: { query: query || latestUserMsg.slice(0, 40) },
      });
    } else if (
      allowedToolNames.has('handoff_to_bot') &&
      /\bhandoff\s+to\s+([a-z0-9_-]+)\b/i.test(latestUserMsg)
    ) {
      const match = /\bhandoff\s+to\s+([a-z0-9_-]+)(?:\s*:\s*(.+))?/i.exec(latestUserMsg);
      const toBotId = match?.[1]?.toLowerCase() ?? 'home-chef';
      const detail = match?.[2]?.trim() || latestUserMsg;
      toolCalls.push({
        id: `tc_mock_handoff_${crypto.randomUUID().slice(0, 6)}`,
        name: 'handoff_to_bot',
        arguments: {
          toBotId,
          subject: `Handoff to ${toBotId}`,
          body: detail,
        },
      });
    } else if (
      allowedToolNames.has('read_artifact') &&
      /(?:show|what(?:'s| is)\s+on|read|check)\s+(?:the\s+)?(?:shared\s+)?(?:grocery|groceries|meal\s*plan|checklist|bills)\b/i.test(
        lower
      )
    ) {
      const kind = /meal\s*plan/i.test(lower)
        ? 'meal_plan'
        : /checklist|bills/i.test(lower)
          ? 'checklist'
          : 'grocery_list';
      toolCalls.push({
        id: `tc_mock_read_art_${crypto.randomUUID().slice(0, 6)}`,
        name: 'read_artifact',
        arguments: { kind },
      });
    } else {
      let calendarHandled = false;
      if (request.bot.id === 'scheduler') {
        const calIntent = parseCalendarIntent(
          latestUserMsg,
          request.now ?? new Date(),
          request.memberId
        );
        if (
          calIntent.matched &&
          calIntent.action === 'create' &&
          allowedToolNames.has('create_calendar_event')
        ) {
          calendarHandled = true;
          toolCalls.push({
            id: `tc_mock_cal_create_${crypto.randomUUID().slice(0, 6)}`,
            name: 'create_calendar_event',
            arguments: {
              title: calIntent.title,
              startAt: calIntent.startAt,
              endAt: calIntent.endAt,
              allDay: calIntent.allDay,
              category: calIntent.category,
              memberIds: calIntent.memberIds,
              ...(calIntent.location ? { location: calIntent.location } : {}),
            },
          });
          const startDate = new Date(calIntent.startAt);
          const dateLabel = startDate.toLocaleDateString([], {
            weekday: 'short',
            month: 'short',
            day: 'numeric',
          });
          const timeLabel = calIntent.allDay
            ? 'All Day'
            : startDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          overrideText = `[${request.bot.name} · ${request.spaceId}] Scheduled "${calIntent.title}" for ${dateLabel} at ${timeLabel} (Tier 1 reversible — 1-tap undo available).`;
        } else if (
          calIntent.matched &&
          calIntent.action === 'list' &&
          allowedToolNames.has('list_calendar_events')
        ) {
          calendarHandled = true;
          toolCalls.push({
            id: `tc_mock_cal_list_${crypto.randomUUID().slice(0, 6)}`,
            name: 'list_calendar_events',
            arguments: {
              from: calIntent.from,
              to: calIntent.to,
            },
          });
          overrideText = `[${request.bot.name} · ${request.spaceId}] Here is the ${request.spaceId} calendar for ${calIntent.rangeLabel}:`;
        }
      }

      if (!calendarHandled && request.bot.id !== 'tutor') {
        const groceryIntent = parseGroceryRestockIntent(latestUserMsg);
        if (groceryIntent.matched && groceryIntent.items.length > 0) {
          if (request.bot.id === 'home-chef' && allowedToolNames.has('add_list_items')) {
            toolCalls.push({
              id: `tc_mock_grocery_${crypto.randomUUID().slice(0, 6)}`,
              name: 'add_list_items',
              arguments: {
                kind: 'grocery_list',
                items: groceryIntent.items,
              },
            });
            overrideText = `[${request.bot.name} · ${request.spaceId}] Got it, ${displayName}! I updated the Shared Grocery List with ${groceryIntent.items.join(' and ')}.`;
          } else if (
            request.bot.handoffs.can_message.includes('home-chef') &&
            allowedToolNames.has('handoff_to_bot')
          ) {
            toolCalls.push({
              id: `tc_mock_handoff_grocery_${crypto.randomUUID().slice(0, 6)}`,
              name: 'handoff_to_bot',
              arguments: {
                toBotId: 'home-chef',
                subject: 'Add pantry restock items to Shared Grocery List',
                body: `Add ${groceryIntent.items.join(' and ')} to the Shared Grocery List`,
                spaceId: 'family:shared',
              },
            });
            overrideText = `[${request.bot.name} · ${request.spaceId}] Got it, ${displayName}! I handed this off to Home Chef to add ${groceryIntent.items.join(' and ')} to the Shared Grocery List.`;
          }
        }
      }
    }

    let text: string;
    if (overrideText) {
      text = overrideText;
    } else if (request.bot.id === 'tutor') {
      text = `Great question, ${displayName}! Let's work through it step by step (Socratic mode — hints only): what is the first known fact or clue in "${latestUserMsg.slice(0, 80)}"?`;
    } else if (request.bot.id === 'household-cfo') {
      text = `[Parents-Only · ${request.spaceId}] Noted for ${displayName}: "${latestUserMsg.slice(0, 80)}". All financial movements remain gated behind Tier 2/3 Needs You approvals.`;
    } else if (request.bot.id === 'home-ops') {
      text = `[Home Ops · ${request.spaceId}] Comfort controls are Tier 1 reversible; exterior locks stay strictly Tier 3 parents-only. Ready to assist with "${latestUserMsg.slice(0, 80)}".`;
    } else {
      text = `[${request.bot.name} · ${request.spaceId}] Got it, ${displayName}! I processed "${latestUserMsg.slice(0, 80)}" strictly within ${request.spaceId}.`;
    }

    const promptTokens = estimateTokens(
      request.systemPrompt + request.messages.map((m) => m.content).join('\n')
    );
    const completionTokens = estimateTokens(text + JSON.stringify(toolCalls));

    return {
      provider: 'mock',
      model,
      text,
      toolCalls,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
    };
  }
}
