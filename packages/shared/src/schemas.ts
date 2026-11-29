import { z } from 'zod';

/**
 * Household member roles ordered conceptually by trust/privilege.
 */
export const RoleSchema = z.enum(['parent', 'adult', 'teen', 'child', 'kiosk']);
export type Role = z.infer<typeof RoleSchema>;

/**
 * Space identifiers enforce strict data isolation across the household:
 * - `family:shared`          — Everyone in the household (including kiosk)
 * - `family:parents`         — Parents only (finances, adult admin)
 * - `member:<id>:private`    — Private to a single family member
 * - `custom:<slug>`          — Custom household space
 * - `kids:<slug>`            — Supervised kid spaces (e.g. `kids:study`)
 */
export const SPACE_ID_REGEX =
  /^(family:(shared|parents)|member:[a-z0-9_-]+:private|(custom|kids):[a-z0-9_-]+)$/;

export const SpaceIdSchema = z
  .string()
  .regex(
    SPACE_ID_REGEX,
    'Invalid SpaceId. Expected family:shared, family:parents, member:<id>:private, custom:<slug>, or kids:<slug>'
  );
export type SpaceId = z.infer<typeof SpaceIdSchema>;

export const SpaceKindSchema = z.enum(['shared', 'parents', 'private', 'custom', 'kids']);
export type SpaceKind = z.infer<typeof SpaceKindSchema>;

export const SpaceSchema = z.object({
  id: SpaceIdSchema,
  kind: SpaceKindSchema,
  name: z.string().min(1),
  description: z.string().default(''),
  ownerMemberId: z.string().min(1).nullable().optional(),
  allowedRoles: z.array(RoleSchema).default([]),
  createdAt: z.string().datetime().optional(),
});
export type Space = z.infer<typeof SpaceSchema>;

export const FamilyMemberSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/, 'Member ID must be lowercase alphanumeric/slug'),
  name: z.string().min(1),
  displayName: z.string().min(1),
  role: RoleSchema,
  avatarColor: z.string().default('#6366f1'),
  allowedSpaces: z.array(SpaceIdSchema).min(1),
  requiresPin: z.boolean().default(false),
  isSupervised: z.boolean().default(false),
  createdAt: z.string().datetime().optional(),
});
export type FamilyMember = z.infer<typeof FamilyMemberSchema>;

/**
 * Action risk tiers:
 * - 0: Read / Draft (no side effects)
 * - 1: Reversible Write (executes with 1-tap undo)
 * - 2: External / Moderate Risk (requires targeted `Needs You` approval)
 * - 3: Critical / Financial / Security (requires PIN/Biometric and/or dual-parent approval)
 */
export const ActionRiskTierSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
]);
export type ActionRiskTier = z.infer<typeof ActionRiskTierSchema>;

export const ConnectorScopeSchema = z.object({
  connector: z.string().min(1),
  scopes: z.array(z.string().min(1)).default([]),
  attenuation: z.record(z.string(), z.string()).default({}),
  denied_actions: z.array(z.string()).default([]),
});
export type ConnectorScope = z.infer<typeof ConnectorScopeSchema>;

export const AllowedMemberRuleSchema = z
  .string()
  .regex(
    /^(all|parent|adult|teen|child|kiosk|role:(parent|adult|teen|child|kiosk)|member:[a-z0-9_-]+)$/,
    'Allowed member rule must be "all", a role name, "role:<role>", or "member:<id>"'
  );
export type AllowedMemberRule = z.infer<typeof AllowedMemberRuleSchema>;

export const BotHandoffsSchema = z.object({
  can_message: z.array(z.string().min(1)).default([]),
  max_depth: z.number().int().min(1).max(6).default(3),
});
export type BotHandoffs = z.infer<typeof BotHandoffsSchema>;

export const ModelRouteSchema = z.object({
  primary: z.string().min(1),
  fallback: z.string().min(1).optional(),
  local_only: z.boolean().default(false),
});
export type ModelRoute = z.infer<typeof ModelRouteSchema>;

export const BotGuardrailsSchema = z.object({
  default_risk_tier: ActionRiskTierSchema.default(0),
  rules: z.array(z.string()).default([]),
  allowed_tools: z.array(z.string().min(1)).optional(),
});
export type BotGuardrails = z.infer<typeof BotGuardrailsSchema>;

export const BotManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/, 'Bot ID must be lowercase slug'),
  name: z.string().min(1),
  emoji: z.string().default('🤖'),
  description: z.string().default(''),
  max_clearance: z.array(SpaceIdSchema).min(1),
  allowed_members: z.array(AllowedMemberRuleSchema).min(1),
  connectors: z.array(ConnectorScopeSchema).default([]),
  handoffs: BotHandoffsSchema.default({ can_message: [], max_depth: 3 }),
  model_route: ModelRouteSchema,
  guardrails: BotGuardrailsSchema.default({ default_risk_tier: 0, rules: [] }),
});
export type BotManifest = z.infer<typeof BotManifestSchema>;

export const BotWorkspaceSchema = z.object({
  manifest: BotManifestSchema,
  soulMd: z.string(),
  memoryMd: z.string(),
  skills: z.array(
    z.object({
      name: z.string(),
      content: z.string(),
    })
  ),
});
export type BotWorkspace = z.infer<typeof BotWorkspaceSchema>;

export const ItemStatusSchema = z.enum([
  'in_progress',
  'needs_you',
  'waiting',
  'done',
  'canceled',
]);
export type ItemStatus = z.infer<typeof ItemStatusSchema>;

export const NeedsYouTargetSchema = z
  .string()
  .regex(
    /^(parents:either|parents:both|member:[a-z0-9_-]+)$/,
    'Target must be "parents:either", "parents:both", or "member:<id>"'
  );
export type NeedsYouTarget = z.infer<typeof NeedsYouTargetSchema>;

export const NeedsYouOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  style: z.enum(['primary', 'secondary', 'danger']).default('secondary'),
});
export type NeedsYouOption = z.infer<typeof NeedsYouOptionSchema>;

export const NeedsYouApprovalSchema = z.object({
  memberId: z.string().min(1),
  optionId: z.string().min(1),
  approvedAt: z.string().datetime(),
  verifiedWithPin: z.boolean().default(false),
});
export type NeedsYouApproval = z.infer<typeof NeedsYouApprovalSchema>;

export const NeedsYouAskSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  details: z.string().optional(),
  target: NeedsYouTargetSchema,
  options: z.array(NeedsYouOptionSchema).min(1),
  riskTier: ActionRiskTierSchema.default(2),
  approvals: z.array(NeedsYouApprovalSchema).default([]),
  resolvedAt: z.string().datetime().nullable().optional(),
  selectedOptionId: z.string().min(1).nullable().optional(),
});
export type NeedsYouAsk = z.infer<typeof NeedsYouAskSchema>;

export const HouseholdItemSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().default(''),
  status: ItemStatusSchema,
  spaceId: SpaceIdSchema,
  botId: z.string().min(1),
  createdByMemberId: z.string().min(1),
  assignedMemberId: z.string().min(1).nullable().optional(),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  needsYou: NeedsYouAskSchema.nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type HouseholdItem = z.infer<typeof HouseholdItemSchema>;

export const ItemCommentSchema = z.object({
  id: z.string().min(1),
  itemId: z.string().min(1),
  spaceId: SpaceIdSchema,
  authorType: z.enum(['member', 'bot', 'system']),
  authorId: z.string().min(1),
  body: z.string().min(1),
  createdAt: z.string().datetime(),
});
export type ItemComment = z.infer<typeof ItemCommentSchema>;

export const ChatMessageSchema = z.object({
  id: z.string().min(1),
  spaceId: SpaceIdSchema,
  botId: z.string().min(1),
  senderType: z.enum(['member', 'bot', 'system']),
  senderId: z.string().min(1),
  content: z.string().min(1),
  createdAt: z.string().datetime(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const MemoryEntrySchema = z.object({
  id: z.string().min(1),
  spaceId: SpaceIdSchema,
  botId: z.string().min(1),
  createdByMemberId: z.string().min(1),
  title: z.string().min(1),
  content: z.string().min(1),
  tags: z.array(z.string()).default([]),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type MemoryEntry = z.infer<typeof MemoryEntrySchema>;

export const InterBotEnvelopeSchema = z.object({
  id: z.string().min(1),
  fromBotId: z.string().min(1),
  toBotId: z.string().min(1),
  on_behalf_of: z.string().min(1),
  activeSpace: SpaceIdSchema,
  depth: z.number().int().min(1).default(1),
  intent: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().datetime(),
});
export type InterBotEnvelope = z.infer<typeof InterBotEnvelopeSchema>;

export const AuditLogEntrySchema = z.object({
  id: z.string().min(1),
  timestamp: z.string().datetime(),
  actorMemberId: z.string().min(1),
  botId: z.string().nullable().optional(),
  spaceId: SpaceIdSchema.nullable().optional(),
  action: z.string().min(1),
  outcome: z.enum(['allowed', 'denied', 'pending_approval', 'error']),
  riskTier: ActionRiskTierSchema.default(0),
  reason: z.string().default(''),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type AuditLogEntry = z.infer<typeof AuditLogEntrySchema>;

export const JobRecordSchema = z.object({
  id: z.string().min(1),
  spaceId: SpaceIdSchema,
  botId: z.string().min(1),
  jobType: z.string().min(1),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'canceled']),
  runAt: z.string().datetime(),
  payload: z.record(z.string(), z.unknown()).default({}),
  lastError: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type JobRecord = z.infer<typeof JobRecordSchema>;

export interface AccessContext {
  member: FamilyMember;
  bot: BotManifest;
  activeSpace: SpaceId;
}

// ============================================================================
// Phase 2: Multi-Provider LLM Router, Usage Logging, Secret Store & Pairing
// ============================================================================

export const ConfigurableProviderNameSchema = z.enum([
  'anthropic',
  'openai',
  'gemini',
  'ollama',
]);
export type ConfigurableProviderName = z.infer<typeof ConfigurableProviderNameSchema>;

export const LlmProviderNameSchema = z.enum([
  'anthropic',
  'openai',
  'gemini',
  'ollama',
  'mock',
]);
export type LlmProviderName = z.infer<typeof LlmProviderNameSchema>;

export const DEFAULT_PROVIDER_ENDPOINTS: Record<ConfigurableProviderName, string> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com',
  gemini: 'https://generativelanguage.googleapis.com',
  ollama: 'http://127.0.0.1:11434',
};

export const DEFAULT_PROVIDER_MODELS: Record<ConfigurableProviderName, string> = {
  anthropic: 'claude-sonnet-4-20250514',
  openai: 'gpt-4o-mini',
  gemini: 'gemini-2.5-flash',
  ollama: 'llama3.3',
};

export const ProviderConfigInputSchema = z.object({
  provider: ConfigurableProviderNameSchema,
  apiKey: z.string().optional(),
  baseUrl: z.string().url().optional(),
  defaultModel: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
});
export type ProviderConfigInput = z.infer<typeof ProviderConfigInputSchema>;

export const MaskedProviderStatusSchema = z.object({
  provider: ConfigurableProviderNameSchema,
  configured: z.boolean(),
  enabled: z.boolean(),
  baseUrl: z.string(),
  defaultModel: z.string(),
  maskedKey: z.string().nullable(),
  updatedAt: z.string().datetime().nullable(),
});
export type MaskedProviderStatus = z.infer<typeof MaskedProviderStatusSchema>;

export const UsageLogEntrySchema = z.object({
  id: z.string().min(1),
  timestamp: z.string().datetime(),
  botId: z.string().min(1),
  memberId: z.string().min(1),
  spaceId: SpaceIdSchema,
  provider: LlmProviderNameSchema,
  model: z.string().min(1),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  latencyMs: z.number().int().nonnegative(),
});
export type UsageLogEntry = z.infer<typeof UsageLogEntrySchema>;

export const BotUsageSummarySchema = z.object({
  botId: z.string().min(1),
  requestCount: z.number().int().nonnegative(),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  providers: z.record(z.string(), z.number().int().nonnegative()),
});
export type BotUsageSummary = z.infer<typeof BotUsageSummarySchema>;

export const UsageSummaryResponseSchema = z.object({
  totalRequests: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  bots: z.array(BotUsageSummarySchema),
});
export type UsageSummaryResponse = z.infer<typeof UsageSummaryResponseSchema>;

export const BotToolNameSchema = z.enum([
  'search_memory',
  'remember_fact',
  'create_item',
  'request_approval',
  'handoff_to_bot',
  'add_list_items',
  'toggle_list_item',
  'read_artifact',
  'create_calendar_event',
  'list_calendar_events',
]);
export type BotToolName = z.infer<typeof BotToolNameSchema>;

export const BotToolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).default({}),
});
export type BotToolCall = z.infer<typeof BotToolCallSchema>;

export const UndoableActionRefSchema = z.object({
  auditId: z.string().min(1),
  action: z.string().min(1),
  label: z.string().min(1),
  spaceId: SpaceIdSchema,
  undone: z.boolean().default(false),
});
export type UndoableActionRef = z.infer<typeof UndoableActionRefSchema>;

export const PairingInviteCreateInputSchema = z.object({
  memberId: z.string().regex(/^[a-z0-9_-]+$/),
  deviceLabel: z.string().min(1).max(80),
});
export type PairingInviteCreateInput = z.infer<typeof PairingInviteCreateInputSchema>;

export const PairingInviteRecordSchema = z.object({
  id: z.string().min(1),
  codeHint: z.string().min(1),
  memberId: z.string().min(1),
  deviceLabel: z.string().min(1),
  createdByMemberId: z.string().min(1),
  expiresAt: z.string().datetime(),
  consumedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});
export type PairingInviteRecord = z.infer<typeof PairingInviteRecordSchema>;

export const PairedDeviceSchema = z.object({
  id: z.string().min(1),
  memberId: z.string().min(1),
  deviceLabel: z.string().min(1),
  createdByMemberId: z.string().min(1),
  lastSeenAt: z.string().datetime().nullable(),
  revokedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});
export type PairedDevice = z.infer<typeof PairedDeviceSchema>;

export const NetworkSettingsSchema = z.object({
  lanSharingEnabled: z.boolean(),
  host: z.string(),
  port: z.number().int().positive(),
  bindMode: z.enum(['local-only', 'lan']),
  lanIp: z.string().nullable(),
  pairingBaseUrl: z.string(),
});
export type NetworkSettings = z.infer<typeof NetworkSettingsSchema>;

export const RealtimeEventTypeSchema = z.enum([
  'hub:ready',
  'chat.message',
  'item.updated',
  'item.needs_you',
  'memory.changed',
  'artifact.updated',
  'calendar.updated',
  'automation.triggered',
  'suggestion.updated',
  'vault.updated',
  'orchestration.message',
  'security.locked',
  'chore.updated',
  'backup.completed',
]);
export type RealtimeEventType = z.infer<typeof RealtimeEventTypeSchema>;

export const RealtimeEventSchema = z.object({
  type: RealtimeEventTypeSchema,
  spaceId: SpaceIdSchema.optional(),
  payload: z.record(z.string(), z.unknown()),
  timestamp: z.string().datetime(),
});
export type RealtimeEvent = z.infer<typeof RealtimeEventSchema>;

// ============================================================================
// Phase 3: Automations, Look-Around Suggestions, Encrypted Vault, Connectors & Inter-Bot Orchestration
// ============================================================================

export const AutomationKindSchema = z.enum(['event', 'cron', 'wait']);
export type AutomationKind = z.infer<typeof AutomationKindSchema>;

export const HubEventNameSchema = z.enum([
  'vault.file_uploaded',
  'item.needs_you_created',
  'chat.mentioned',
  'connector.calendar_conflict',
  'connector.home_alert',
]);
export type HubEventName = z.infer<typeof HubEventNameSchema>;

export const AutomationSchema = z.object({
  id: z.string().min(1),
  kind: AutomationKindSchema,
  botId: z.string().min(1),
  spaceId: SpaceIdSchema,
  createdByMemberId: z.string().min(1),
  name: z.string().min(1),
  triggerEvent: HubEventNameSchema.nullable().optional(),
  cronExpr: z.string().nullable().optional(),
  deadlineAt: z.string().datetime().nullable().optional(),
  prompt: z.string().min(1),
  enabled: z.boolean(),
  once: z.boolean(),
  lastRunAt: z.string().datetime().nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Automation = z.infer<typeof AutomationSchema>;

export const AutomationCreateInputSchema = z.object({
  kind: AutomationKindSchema,
  botId: z.string().min(1),
  spaceId: SpaceIdSchema,
  name: z.string().min(1),
  triggerEvent: HubEventNameSchema.nullable().optional(),
  cronExpr: z.string().min(1).nullable().optional(),
  deadlineAt: z.string().datetime().nullable().optional(),
  prompt: z.string().min(1),
  enabled: z.boolean().default(true),
  once: z.boolean().optional(),
});
export type AutomationCreateInput = z.infer<typeof AutomationCreateInputSchema>;

export const AutomationUpdateInputSchema = z.object({
  name: z.string().min(1).optional(),
  triggerEvent: HubEventNameSchema.nullable().optional(),
  cronExpr: z.string().min(1).nullable().optional(),
  deadlineAt: z.string().datetime().nullable().optional(),
  prompt: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  once: z.boolean().optional(),
});
export type AutomationUpdateInput = z.infer<typeof AutomationUpdateInputSchema>;

export const AutomationTriggeredBySchema = z.enum(['event', 'deadline', 'cron', 'manual']);
export type AutomationTriggeredBy = z.infer<typeof AutomationTriggeredBySchema>;

export const AutomationRunOutcomeSchema = z.enum(['succeeded', 'failed', 'skipped']);
export type AutomationRunOutcome = z.infer<typeof AutomationRunOutcomeSchema>;

export const AutomationRunSchema = z.object({
  id: z.string().min(1),
  automationId: z.string().min(1),
  botId: z.string().min(1),
  spaceId: SpaceIdSchema,
  triggeredBy: AutomationTriggeredBySchema,
  eventName: z.string().nullable().optional(),
  status: AutomationRunOutcomeSchema,
  output: z.string().default(''),
  metadata: z.record(z.string(), z.unknown()).default({}),
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable().optional(),
});
export type AutomationRun = z.infer<typeof AutomationRunSchema>;

export const SuggestionStatusSchema = z.enum(['open', 'dismissed', 'promoted']);
export type SuggestionStatus = z.infer<typeof SuggestionStatusSchema>;

export const SuggestionSourceSchema = z.enum(['items', 'vault', 'calendar', 'look_around']);
export type SuggestionSource = z.infer<typeof SuggestionSourceSchema>;

export const SuggestionSchema = z.object({
  id: z.string().min(1),
  spaceId: SpaceIdSchema,
  botId: z.string().min(1),
  source: SuggestionSourceSchema,
  title: z.string().min(1),
  summary: z.string().default(''),
  rationale: z.string().default(''),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  status: SuggestionStatusSchema,
  promotedItemId: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Suggestion = z.infer<typeof SuggestionSchema>;

export const VaultDocumentSchema = z.object({
  id: z.string().min(1),
  spaceId: SpaceIdSchema,
  uploadedBy: z.string().min(1),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().min(1),
  encryptedRelPath: z.string().min(1),
  extractedText: z.string().default(''),
  tags: z.array(z.string()).default([]),
  metadata: z.record(z.string(), z.unknown()).default({}),
  snippet: z.string().optional(),
  createdAt: z.string().datetime(),
});
export type VaultDocument = z.infer<typeof VaultDocumentSchema>;

export const VaultUploadInputSchema = z.object({
  filename: z.string().min(1),
  mimeType: z.string().min(1).default('text/plain'),
  spaceId: SpaceIdSchema,
  contentBase64: z.string().min(1),
  tags: z.array(z.string()).default([]),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type VaultUploadInput = z.infer<typeof VaultUploadInputSchema>;

export const ConnectorIdSchema = z.enum(['calendar', 'home-assistant', 'local-inbox']);
export type ConnectorId = z.infer<typeof ConnectorIdSchema>;

export const ConnectorConfigInputSchema = z.object({
  connectorId: ConnectorIdSchema,
  enabled: z.boolean().default(true),
  baseUrl: z.string().optional(),
  apiToken: z.string().optional(),
  username: z.string().optional(),
  watchDir: z.string().optional(),
  targetSpaceId: SpaceIdSchema.optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
});
export type ConnectorConfigInput = z.infer<typeof ConnectorConfigInputSchema>;

export const MaskedConnectorStatusSchema = z.object({
  id: ConnectorIdSchema,
  name: z.string().min(1),
  description: z.string(),
  configured: z.boolean(),
  enabled: z.boolean(),
  mode: z.enum(['live', 'mock']),
  baseUrl: z.string(),
  maskedToken: z.string().nullable(),
  watchDir: z.string().nullable().optional(),
  targetSpaceId: SpaceIdSchema.nullable().optional(),
  attenuationBadges: z.array(z.string()).default([]),
  availableTools: z.array(z.string()).default([]),
  updatedAt: z.string().datetime().nullable(),
});
export type MaskedConnectorStatus = z.infer<typeof MaskedConnectorStatusSchema>;

export const ConnectorInvocationResultSchema = z.object({
  connectorId: ConnectorIdSchema,
  toolName: z.string().min(1),
  outcome: z.enum(['allowed', 'pending_approval', 'denied']),
  riskTier: ActionRiskTierSchema,
  attenuated: z.boolean(),
  appliedAttenuations: z.array(z.string()).default([]),
  reason: z.string(),
  data: z.unknown().optional(),
  approvalItem: HouseholdItemSchema.optional(),
  auditId: z.string().optional(),
});
export type ConnectorInvocationResult = z.infer<typeof ConnectorInvocationResultSchema>;

export const InterBotMessageKindSchema = z.enum(['handoff', 'request', 'reply', 'notification']);
export type InterBotMessageKind = z.infer<typeof InterBotMessageKindSchema>;

export const InterBotMessageStatusSchema = z.enum(['completed', 'denied', 'failed']);
export type InterBotMessageStatus = z.infer<typeof InterBotMessageStatusSchema>;

export const InterBotMessageRecordSchema = z.object({
  id: z.string().min(1),
  fromBotId: z.string().min(1),
  toBotId: z.string().min(1),
  onBehalfOfMemberId: z.string().min(1),
  spaceId: SpaceIdSchema,
  kind: InterBotMessageKindSchema,
  subject: z.string().min(1),
  body: z.string().min(1),
  itemId: z.string().nullable().optional(),
  depth: z.number().int().min(1),
  status: InterBotMessageStatusSchema,
  responseBody: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
});
export type InterBotMessageRecord = z.infer<typeof InterBotMessageRecordSchema>;

// ============================================================================
// Phase 4: Host Security (PINs & Sessions), Kid Supervision, Kiosk & Encrypted Backup
// ============================================================================

export const PinSchema = z
  .string()
  .regex(/^\d{4,8}$/, 'PIN must be 4 to 8 digits');
export type PinValue = z.infer<typeof PinSchema>;

export const HostSecuritySettingsSchema = z.object({
  idleTimeoutMs: z.number().int().min(50).default(300_000),
  tier3FreshPinWindowMs: z.number().int().min(50).default(60_000),
  maxFailedAttempts: z.number().int().min(1).max(20).default(5),
  lockoutBaseMs: z.number().int().min(50).default(300_000),
});
export type HostSecuritySettings = z.infer<typeof HostSecuritySettingsSchema>;

export const MemberPinStatusSchema = z.object({
  memberId: z.string().min(1),
  hasPin: z.boolean(),
  requiresPin: z.boolean(),
  failedAttempts: z.number().int().nonnegative(),
  lockedUntil: z.string().datetime().nullable(),
  updatedAt: z.string().datetime().nullable(),
});
export type MemberPinStatus = z.infer<typeof MemberPinStatusSchema>;

export const HostSessionStatusSchema = z.object({
  sessionId: z.string().nullable(),
  memberId: z.string().min(1),
  role: RoleSchema,
  locked: z.boolean(),
  effectiveClearance: z.array(SpaceIdSchema),
  unlockedAt: z.string().datetime().nullable(),
  lastActivityAt: z.string().datetime().nullable(),
  expiresAt: z.string().datetime().nullable(),
  pinVerifiedAt: z.string().datetime().nullable(),
  freshPinExpiresAt: z.string().datetime().nullable(),
  idleTimeoutMs: z.number().int().positive(),
  tier3FreshPinWindowMs: z.number().int().positive(),
  reason: z.string().optional(),
});
export type HostSessionStatus = z.infer<typeof HostSessionStatusSchema>;

export const QuietHoursSchema = z.object({
  enabled: z.boolean().default(false),
  startTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM 24-hour time')
    .default('21:00'),
  endTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM 24-hour time')
    .default('07:00'),
});
export type QuietHours = z.infer<typeof QuietHoursSchema>;

export const ChildLimitsSchema = z.object({
  memberId: z.string().min(1),
  allowedBots: z.array(z.string().min(1)).nullable().default(null),
  quietHours: QuietHoursSchema.default({
    enabled: false,
    startTime: '21:00',
    endTime: '07:00',
  }),
  dailyMessageCap: z.number().int().min(1).max(1000).nullable().default(null),
  tutorHintMode: z.boolean().default(true),
  updatedByMemberId: z.string().nullable().optional(),
  updatedAt: z.string().datetime().nullable().optional(),
});
export type ChildLimits = z.infer<typeof ChildLimitsSchema>;

export const ChildLimitsUpdateInputSchema = z.object({
  allowedBots: z.array(z.string().min(1)).nullable().optional(),
  quietHours: QuietHoursSchema.optional(),
  dailyMessageCap: z.number().int().min(1).max(1000).nullable().optional(),
  tutorHintMode: z.boolean().optional(),
});
export type ChildLimitsUpdateInput = z.infer<typeof ChildLimitsUpdateInputSchema>;

export const StudySessionSummarySchema = z.object({
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime(),
  durationMinutes: z.number().nonnegative(),
  messageCount: z.number().int().nonnegative(),
  topics: z.array(z.string()),
});
export type StudySessionSummary = z.infer<typeof StudySessionSummarySchema>;

export const StudentStudySummarySchema = z.object({
  memberId: z.string().min(1),
  displayName: z.string().min(1),
  role: RoleSchema,
  sessionCount: z.number().int().nonnegative(),
  totalMinutes: z.number().nonnegative(),
  messageCount: z.number().int().nonnegative(),
  topics: z.array(z.string()),
  hintInterventions: z.number().int().nonnegative(),
  sessions: z.array(StudySessionSummarySchema),
});
export type StudentStudySummary = z.infer<typeof StudentStudySummarySchema>;

export const WeeklyStudySummarySchema = z.object({
  windowDays: z.number().int().positive(),
  fromIso: z.string().datetime(),
  toIso: z.string().datetime(),
  totalSessions: z.number().int().nonnegative(),
  totalMinutes: z.number().nonnegative(),
  students: z.array(StudentStudySummarySchema),
});
export type WeeklyStudySummary = z.infer<typeof WeeklyStudySummarySchema>;

export const ChoreSchema = z.object({
  id: z.string().min(1),
  spaceId: SpaceIdSchema,
  title: z.string().min(1),
  assignedMemberId: z.string().min(1),
  completed: z.boolean(),
  completedAt: z.string().datetime().nullable(),
  completedByMemberId: z.string().nullable(),
  dueDate: z.string().nullable(),
  points: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Chore = z.infer<typeof ChoreSchema>;

export const KioskElevationStatusSchema = z.object({
  active: z.boolean(),
  sessionId: z.string().nullable(),
  parentMemberId: z.string().nullable(),
  parentDisplayName: z.string().nullable(),
  elevatedAt: z.string().datetime().nullable(),
  expiresAt: z.string().datetime().nullable(),
  remainingMs: z.number().int().nonnegative(),
  clearance: z.array(SpaceIdSchema),
  reason: z.string().optional(),
});
export type KioskElevationStatus = z.infer<typeof KioskElevationStatusSchema>;

export const KioskDashboardSchema = z.object({
  clearance: z.array(SpaceIdSchema),
  generatedAt: z.string().datetime(),
  todaySchedule: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      timeLabel: z.string(),
      source: z.enum(['calendar', 'item']),
    })
  ),
  dinnerPlan: z.object({
    title: z.string(),
    details: z.string(),
    updatedAt: z.string().datetime().nullable(),
  }),
  chores: z.array(ChoreSchema),
  groceryList: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
    })
  ),
  openNeedsYouCount: z.number().int().nonnegative(),
  childAvatars: z.array(
    z.object({
      id: z.string(),
      displayName: z.string(),
      avatarColor: z.string(),
      role: RoleSchema,
      pendingChores: z.number().int().nonnegative(),
      completedChores: z.number().int().nonnegative(),
    })
  ),
  elevation: KioskElevationStatusSchema.nullable(),
});
export type KioskDashboard = z.infer<typeof KioskDashboardSchema>;

export const BackupConfigSchema = z.object({
  targetDir: z.string(),
  enabled: z.boolean(),
  cronExpr: z.string().min(1).default('0 2 * * *'),
  retentionCount: z.number().int().min(1).max(100).default(7),
  hasStoredPassphrase: z.boolean(),
  updatedAt: z.string().datetime().nullable(),
});
export type BackupConfig = z.infer<typeof BackupConfigSchema>;

export const BackupArchiveInfoSchema = z.object({
  filename: z.string().min(1),
  archivePath: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
});
export type BackupArchiveInfo = z.infer<typeof BackupArchiveInfoSchema>;

export const BackupStatusResponseSchema = z.object({
  config: BackupConfigSchema,
  lastBackupAt: z.string().datetime().nullable(),
  lastBackupSizeBytes: z.number().int().nonnegative().nullable(),
  lastBackupStatus: z.enum(['never', 'succeeded', 'failed']),
  lastBackupPath: z.string().nullable(),
  lastError: z.string().nullable(),
  archives: z.array(BackupArchiveInfoSchema),
});
export type BackupStatusResponse = z.infer<typeof BackupStatusResponseSchema>;

export const BackupRunResultSchema = z.object({
  archivePath: z.string().min(1),
  filename: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  deletedBackups: z.array(z.string()),
});
export type BackupRunResult = z.infer<typeof BackupRunResultSchema>;

export const BackupRestoreResultSchema = z.object({
  restored: z.boolean(),
  archivePath: z.string().min(1),
  safetyCopyDir: z.string().min(1),
  restoredEntries: z.number().int().nonnegative(),
  restoredAt: z.string().datetime(),
});
export type BackupRestoreResult = z.infer<typeof BackupRestoreResultSchema>;

// ============================================================================
// Phase 5: Space-Scoped Household Artifacts (Grocery List, Meal Plan, Checklists, Notes)
// ============================================================================

export const ArtifactKindSchema = z.enum(['grocery_list', 'meal_plan', 'checklist', 'note']);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

export const ChecklistItemSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  category: z.string().min(1).optional(),
  quantity: z.string().min(1).optional(),
  checked: z.boolean().default(false),
  addedBy: z.string().min(1),
  addedAt: z.string().datetime(),
});
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

export const MealPlanDaySchema = z.object({
  day: z.string().min(1),
  meal: z.string().min(1),
  notes: z.string().optional(),
});
export type MealPlanDay = z.infer<typeof MealPlanDaySchema>;

export const ArtifactContentSchema = z.object({
  items: z.array(ChecklistItemSchema).optional(),
  markdown: z.string().optional(),
  days: z.array(MealPlanDaySchema).optional(),
});
export type ArtifactContent = z.infer<typeof ArtifactContentSchema>;

export const ArtifactSchema = z.object({
  id: z.string().min(1),
  spaceId: SpaceIdSchema,
  kind: ArtifactKindSchema,
  title: z.string().min(1),
  ownerBotId: z.string().min(1),
  content: ArtifactContentSchema,
  version: z.number().int().min(1).default(1),
  updatedByMemberId: z.string().min(1),
  updatedByBotId: z.string().nullable().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const ArtifactUpdateSummarySchema = z.object({
  artifactId: z.string().min(1),
  spaceId: SpaceIdSchema,
  title: z.string().min(1),
  kind: ArtifactKindSchema,
  addedItems: z.array(z.string()).default([]),
  dedupedItems: z.array(z.string()).optional(),
  toggledItems: z.array(z.string()).optional(),
  viaBotId: z.string().optional(),
});
export type ArtifactUpdateSummary = z.infer<typeof ArtifactUpdateSummarySchema>;

export const ArtifactCreateInputSchema = z.object({
  spaceId: SpaceIdSchema,
  kind: ArtifactKindSchema,
  title: z.string().min(1),
  ownerBotId: z.string().min(1).optional(),
  content: ArtifactContentSchema.optional(),
  markdown: z.string().optional(),
});
export type ArtifactCreateInput = z.infer<typeof ArtifactCreateInputSchema>;

export const ArtifactUpdateInputSchema = z.object({
  title: z.string().min(1).optional(),
  content: ArtifactContentSchema.optional(),
  markdown: z.string().optional(),
});
export type ArtifactUpdateInput = z.infer<typeof ArtifactUpdateInputSchema>;

export const ArtifactItemInputSchema = z.union([
  z.string().min(1),
  z.object({
    text: z.string().min(1),
    category: z.string().min(1).optional(),
    quantity: z.string().min(1).optional(),
  }),
]);
export type ArtifactItemInput = z.infer<typeof ArtifactItemInputSchema>;

export const ArtifactAddItemsInputSchema = z.object({
  items: z.array(ArtifactItemInputSchema).min(1),
});
export type ArtifactAddItemsInput = z.infer<typeof ArtifactAddItemsInputSchema>;

export const ArtifactUpdateItemInputSchema = z.object({
  checked: z.boolean().optional(),
  text: z.string().min(1).optional(),
  quantity: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
});
export type ArtifactUpdateItemInput = z.infer<typeof ArtifactUpdateItemInputSchema>;

// ============================================================================
// Phase 6: Shared Family Calendar (Space-Scoped Events, Free/Busy & Conflicts)
// ============================================================================

export const CalendarEventCategorySchema = z.enum([
  'family',
  'school',
  'sports',
  'medical',
  'work_busy',
  'personal',
]);
export type CalendarEventCategory = z.infer<typeof CalendarEventCategorySchema>;

export const CalendarEventSourceSchema = z.enum([
  'local',
  'scheduler_bot',
  'work_freebusy',
  'connector',
]);
export type CalendarEventSource = z.infer<typeof CalendarEventSourceSchema>;

const IsoDatetimeWithOffsetSchema = z.string().datetime({ offset: true });

export const CalendarEventSchema = z.object({
  id: z.string().min(1),
  spaceId: SpaceIdSchema,
  title: z.string().min(1),
  description: z.string().optional(),
  location: z.string().optional(),
  startAt: IsoDatetimeWithOffsetSchema,
  endAt: IsoDatetimeWithOffsetSchema,
  allDay: z.boolean().default(false),
  memberIds: z.array(z.string().min(1)).default([]),
  category: CalendarEventCategorySchema,
  source: CalendarEventSourceSchema,
  attenuated: z.boolean().optional(),
  createdByMemberId: z.string().min(1),
  createdByBotId: z.string().min(1).optional(),
  createdAt: IsoDatetimeWithOffsetSchema,
  updatedAt: IsoDatetimeWithOffsetSchema,
});
export type CalendarEvent = z.infer<typeof CalendarEventSchema>;

export const CalendarConflictSchema = z.object({
  eventAId: z.string().min(1),
  eventBId: z.string().min(1),
  overlapStart: IsoDatetimeWithOffsetSchema,
  overlapEnd: IsoDatetimeWithOffsetSchema,
  memberIds: z.array(z.string().min(1)).default([]),
});
export type CalendarConflict = z.infer<typeof CalendarConflictSchema>;

export const CalendarUpdateSummarySchema = z.object({
  eventId: z.string().min(1),
  title: z.string().min(1),
  startAt: IsoDatetimeWithOffsetSchema,
  endAt: IsoDatetimeWithOffsetSchema,
  spaceId: SpaceIdSchema,
});
export type CalendarUpdateSummary = z.infer<typeof CalendarUpdateSummarySchema>;

export const CalendarEventCreateInputSchema = z
  .object({
    spaceId: SpaceIdSchema,
    title: z.string().min(1, 'Event title is required'),
    description: z.string().optional(),
    location: z.string().optional(),
    startAt: IsoDatetimeWithOffsetSchema,
    endAt: IsoDatetimeWithOffsetSchema,
    allDay: z.boolean().default(false),
    memberIds: z.array(z.string().min(1)).default([]),
    category: CalendarEventCategorySchema.default('family'),
    source: CalendarEventSourceSchema.optional(),
  })
  .refine((data) => Date.parse(data.endAt) > Date.parse(data.startAt), {
    message: 'endAt must be after startAt',
    path: ['endAt'],
  });
export type CalendarEventCreateInput = z.infer<typeof CalendarEventCreateInputSchema>;

export const CalendarEventUpdateInputSchema = z.object({
  spaceId: SpaceIdSchema.optional(),
  title: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  location: z.string().nullable().optional(),
  startAt: IsoDatetimeWithOffsetSchema.optional(),
  endAt: IsoDatetimeWithOffsetSchema.optional(),
  allDay: z.boolean().optional(),
  memberIds: z.array(z.string().min(1)).optional(),
  category: CalendarEventCategorySchema.optional(),
});
export type CalendarEventUpdateInput = z.infer<typeof CalendarEventUpdateInputSchema>;
