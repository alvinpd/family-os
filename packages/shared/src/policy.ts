import type {
  AccessContext,
  ActionRiskTier,
  BotManifest,
  FamilyMember,
  InterBotEnvelope,
  NeedsYouAsk,
  NeedsYouTarget,
  QuietHours,
  Role,
  SpaceId,
} from './schemas.js';

export interface PolicyDecision {
  allowed: boolean;
  reason: string;
  effectiveSpaces: SpaceId[];
}

export interface ActionEvaluationInput {
  member: FamilyMember;
  bot: BotManifest;
  activeSpace: SpaceId;
  actionName: string;
  riskTier: ActionRiskTier;
  connector?: string;
  requiresDualParent?: boolean;
  verifiedWithPin?: boolean;
}

export interface ActionTierDecision {
  tier: ActionRiskTier;
  allowed: boolean;
  requiresApproval: boolean;
  approvalTarget: NeedsYouTarget | null;
  requiresBiometricOrPin: boolean;
  reversibleWithUndo: boolean;
  reason: string;
}

const PRIVATE_SPACE_REGEX = /^member:([a-z0-9_-]+):private$/;

/**
 * Resolves a member's effective permitted spaces after applying hard role ceilings.
 *
 * Security invariants enforced regardless of misconfiguration:
 * 1. `kiosk` is strictly locked to `family:shared`.
 * 2. `child` and `teen` can NEVER access `family:parents`.
 * 3. `adult` (non-parent) cannot access `family:parents`.
 * 4. `member:<id>:private` is strictly bound to `<id> === member.id`.
 */
export function resolveMemberPermittedSpaces(member: FamilyMember): SpaceId[] {
  if (member.role === 'kiosk') {
    return member.allowedSpaces.includes('family:shared') ? ['family:shared'] : [];
  }

  const permitted = new Set<SpaceId>();
  for (const spaceId of member.allowedSpaces) {
    if (spaceId === 'family:parents' && member.role !== 'parent') {
      continue;
    }

    const privateMatch = PRIVATE_SPACE_REGEX.exec(spaceId);
    if (privateMatch && privateMatch[1] !== member.id) {
      continue;
    }

    permitted.add(spaceId);
  }

  return Array.from(permitted);
}

/**
 * Checks whether a member matches a bot's `allowed_members` rules.
 */
function matchesAllowedMembers(member: FamilyMember, bot: BotManifest): boolean {
  for (const rule of bot.allowed_members) {
    if (rule === 'all') {
      return true;
    }
    if (rule === member.role || rule === `role:${member.role}`) {
      return true;
    }
    if (rule === `member:${member.id}`) {
      return true;
    }
  }
  return false;
}

/**
 * Determines whether a family member is allowed to interact with a given bot at all.
 * Requires both an `allowed_members` match AND at least one overlapping Space between
 * `bot.max_clearance` and `resolveMemberPermittedSpaces(member)`.
 */
export function canMemberAccessBot(
  member: FamilyMember,
  bot: BotManifest
): PolicyDecision {
  if (!matchesAllowedMembers(member, bot)) {
    return {
      allowed: false,
      reason: `Member "${member.id}" (${member.role}) is not permitted by bot "${bot.id}" allowed_members policy.`,
      effectiveSpaces: [],
    };
  }

  const memberSpaces = new Set(resolveMemberPermittedSpaces(member));
  const overlap = bot.max_clearance.filter((space) => memberSpaces.has(space));

  if (overlap.length === 0) {
    return {
      allowed: false,
      reason: `Member "${member.id}" (${member.role}) shares no permitted spaces with bot "${bot.id}" clearance [${bot.max_clearance.join(', ')}].`,
      effectiveSpaces: [],
    };
  }

  return {
    allowed: true,
    reason: `Member "${member.id}" may access bot "${bot.id}" in [${overlap.join(', ')}].`,
    effectiveSpaces: overlap,
  };
}

/**
 * Core zero-leakage formula:
 *   EffectiveSpaces = BotClearance ∩ MemberPermissions ∩ ActiveChatSpace
 *
 * Returns an empty array if the member cannot access the bot or if `activeSpace`
 * is outside either the bot's clearance or the member's role-bounded permissions.
 */
export function computeEffectiveSpaces(ctx: AccessContext): SpaceId[] {
  const botAccess = canMemberAccessBot(ctx.member, ctx.bot);
  if (!botAccess.allowed) {
    return [];
  }

  const activeSet = new Set<SpaceId>([ctx.activeSpace]);
  return botAccess.effectiveSpaces.filter((space) => activeSet.has(space));
}

/**
 * Evaluates an inter-bot handoff carrying `on_behalf_of`.
 *
 * Zero-leakage invariants:
 * 1. `fromBot.handoffs.can_message` must explicitly allow `toBot.id`.
 * 2. Hop depth must not exceed `fromBot.handoffs.max_depth`.
 * 3. `on_behalf_of` member must satisfy `canMemberAccessBot(member, toBot)` — preventing
 *    a child or teen from proxy-querying a parents-only bot through a shared bot.
 * 4. `EffectiveSpaces` for `(onBehalfMember, toBot, envelope.activeSpace)` must be non-empty.
 */
export function canHandoffOnBehalfOf(
  envelope: InterBotEnvelope,
  fromBot: BotManifest,
  toBot: BotManifest,
  onBehalfMember: FamilyMember
): PolicyDecision {
  if (envelope.fromBotId !== fromBot.id || envelope.toBotId !== toBot.id) {
    return {
      allowed: false,
      reason: `Envelope bot IDs (${envelope.fromBotId} -> ${envelope.toBotId}) do not match provided manifests.`,
      effectiveSpaces: [],
    };
  }

  if (envelope.on_behalf_of !== onBehalfMember.id) {
    return {
      allowed: false,
      reason: `Envelope on_behalf_of ("${envelope.on_behalf_of}") does not match member "${onBehalfMember.id}".`,
      effectiveSpaces: [],
    };
  }

  if (!fromBot.handoffs.can_message.includes(toBot.id)) {
    return {
      allowed: false,
      reason: `Bot "${fromBot.id}" is not allowed to hand off to "${toBot.id}".`,
      effectiveSpaces: [],
    };
  }

  if (envelope.depth > fromBot.handoffs.max_depth) {
    return {
      allowed: false,
      reason: `Handoff depth ${envelope.depth} exceeds max_depth ${fromBot.handoffs.max_depth} for bot "${fromBot.id}".`,
      effectiveSpaces: [],
    };
  }

  const targetBotAccess = canMemberAccessBot(onBehalfMember, toBot);
  if (!targetBotAccess.allowed) {
    return {
      allowed: false,
      reason: `Inter-bot handoff denied for on_behalf_of="${onBehalfMember.id}" (${onBehalfMember.role}): ${targetBotAccess.reason}`,
      effectiveSpaces: [],
    };
  }

  const effectiveSpaces = computeEffectiveSpaces({
    member: onBehalfMember,
    bot: toBot,
    activeSpace: envelope.activeSpace,
  });

  if (effectiveSpaces.length === 0) {
    return {
      allowed: false,
      reason: `Inter-bot handoff denied: active space "${envelope.activeSpace}" is outside EffectiveSpaces for "${onBehalfMember.id}" on bot "${toBot.id}".`,
      effectiveSpaces: [],
    };
  }

  return {
    allowed: true,
    reason: `Inter-bot handoff "${fromBot.id}" -> "${toBot.id}" allowed on behalf of "${onBehalfMember.id}" in [${effectiveSpaces.join(', ')}].`,
    effectiveSpaces,
  };
}

/**
 * Checks if a bot's connector policy explicitly denies an action.
 */
function isConnectorActionDenied(
  bot: BotManifest,
  connectorName: string | undefined,
  actionName: string
): boolean {
  if (!connectorName) return false;
  const connector = bot.connectors.find((c) => c.connector === connectorName);
  if (!connector) return false;
  return connector.denied_actions.includes(actionName);
}

/**
 * Evaluates Action Risk Tiers (0-3) for a given member, bot, space, and action.
 */
export function evaluateActionTier(input: ActionEvaluationInput): ActionTierDecision {
  const {
    member,
    bot,
    activeSpace,
    actionName,
    riskTier,
    connector,
    requiresDualParent = false,
    verifiedWithPin = false,
  } = input;

  const effectiveSpaces = computeEffectiveSpaces({ member, bot, activeSpace });
  if (effectiveSpaces.length === 0) {
    return {
      tier: riskTier,
      allowed: false,
      requiresApproval: false,
      approvalTarget: null,
      requiresBiometricOrPin: false,
      reversibleWithUndo: false,
      reason: `Access denied: member "${member.id}" cannot execute "${actionName}" with bot "${bot.id}" in space "${activeSpace}".`,
    };
  }

  if (isConnectorActionDenied(bot, connector, actionName)) {
    return {
      tier: riskTier,
      allowed: false,
      requiresApproval: false,
      approvalTarget: null,
      requiresBiometricOrPin: false,
      reversibleWithUndo: false,
      reason: `Connector "${connector}" explicitly denies action "${actionName}" for bot "${bot.id}".`,
    };
  }

  // Tier 0: Read / Draft — always allowed within EffectiveSpaces
  if (riskTier === 0) {
    return {
      tier: 0,
      allowed: true,
      requiresApproval: false,
      approvalTarget: null,
      requiresBiometricOrPin: false,
      reversibleWithUndo: false,
      reason: `Tier 0 (Read/Draft) action "${actionName}" allowed immediately.`,
    };
  }

  // Tier 1: Reversible write + 1-tap undo
  if (riskTier === 1) {
    if (member.role === 'kiosk') {
      return {
        tier: 1,
        allowed: false,
        requiresApproval: true,
        approvalTarget: 'parents:either',
        requiresBiometricOrPin: false,
        reversibleWithUndo: true,
        reason: `Kiosk profile cannot directly commit Tier 1 write "${actionName}"; requires parent approval.`,
      };
    }

    return {
      tier: 1,
      allowed: true,
      requiresApproval: false,
      approvalTarget: null,
      requiresBiometricOrPin: false,
      reversibleWithUndo: true,
      reason: `Tier 1 (Reversible Write) action "${actionName}" allowed with 1-tap undo.`,
    };
  }

  // Tier 2: Requires Parent `Needs You` Approval Card
  if (riskTier === 2) {
    const isPersonalPrivate = activeSpace === `member:${member.id}:private`;
    const target: NeedsYouTarget = isPersonalPrivate
      ? `member:${member.id}`
      : 'parents:either';

    return {
      tier: 2,
      allowed: false,
      requiresApproval: true,
      approvalTarget: target,
      requiresBiometricOrPin: false,
      reversibleWithUndo: false,
      reason: `Tier 2 action "${actionName}" requires Needs You approval from "${target}".`,
    };
  }

  // Tier 3: Critical (smart locks, bank transfers, security/ACL changes)
  // Permanently blocked from direct execution by child, teen, kiosk, or non-parent adult.
  if (member.role !== 'parent') {
    return {
      tier: 3,
      allowed: false,
      requiresApproval: false,
      approvalTarget: null,
      requiresBiometricOrPin: true,
      reversibleWithUndo: false,
      reason: `Tier 3 critical action "${actionName}" is strictly restricted to parents (blocked for ${member.role}).`,
    };
  }

  const approvalTarget: NeedsYouTarget = requiresDualParent
    ? 'parents:both'
    : 'parents:either';

  if (requiresDualParent) {
    return {
      tier: 3,
      allowed: false,
      requiresApproval: true,
      approvalTarget: 'parents:both',
      requiresBiometricOrPin: true,
      reversibleWithUndo: false,
      reason: `Tier 3 action "${actionName}" requires PIN/Biometric verification and dual-parent approval (parents:both).`,
    };
  }

  if (!verifiedWithPin) {
    return {
      tier: 3,
      allowed: false,
      requiresApproval: true,
      approvalTarget,
      requiresBiometricOrPin: true,
      reversibleWithUndo: false,
      reason: `Tier 3 action "${actionName}" requires Biometric/PIN confirmation before execution.`,
    };
  }

  return {
    tier: 3,
    allowed: true,
    requiresApproval: false,
    approvalTarget: null,
    requiresBiometricOrPin: true,
    reversibleWithUndo: false,
    reason: `Tier 3 action "${actionName}" authorized by PIN-verified parent "${member.id}".`,
  };
}

/**
 * Checks whether a member is allowed to approve a targeted `NeedsYouAsk`.
 */
export function canMemberApproveAsk(
  member: FamilyMember,
  ask: NeedsYouAsk,
  verifiedWithPin = false
): { allowed: boolean; reason: string } {
  if (ask.resolvedAt) {
    return { allowed: false, reason: 'This Needs You request is already resolved.' };
  }

  if (ask.riskTier === 3 && !verifiedWithPin) {
    return {
      allowed: false,
      reason: 'Tier 3 approvals require PIN or Biometric verification.',
    };
  }

  if (ask.target === 'parents:either' || ask.target === 'parents:both') {
    if (member.role !== 'parent') {
      return {
        allowed: false,
        reason: `Approval target "${ask.target}" requires a parent role (member "${member.id}" is "${member.role}").`,
      };
    }

    if (ask.approvals.some((a) => a.memberId === member.id)) {
      return {
        allowed: false,
        reason: `Member "${member.id}" has already recorded an approval for this request.`,
      };
    }

    return { allowed: true, reason: `Parent "${member.id}" may approve "${ask.target}".` };
  }

  // Targeted to specific member: `member:<id>`
  const expectedMemberId = ask.target.slice('member:'.length);
  if (member.id !== expectedMemberId) {
    return {
      allowed: false,
      reason: `Approval is targeted specifically to "${ask.target}", not "${member.id}".`,
    };
  }

  return { allowed: true, reason: `Targeted member "${member.id}" may approve.` };
}

/**
 * Determines whether a `NeedsYouAsk` has collected enough matching approvals to resolve.
 */
export function isNeedsYouAskResolved(
  ask: NeedsYouAsk,
  parentCount = 2
): boolean {
  if (ask.resolvedAt) return true;
  if (ask.approvals.length === 0) return false;

  if (ask.target === 'parents:either' || ask.target.startsWith('member:')) {
    return ask.approvals.length >= 1;
  }

  if (ask.target === 'parents:both') {
    const required = Math.max(1, Math.min(2, parentCount));
    const uniqueApproversByOption = new Map<string, Set<string>>();
    for (const approval of ask.approvals) {
      const set = uniqueApproversByOption.get(approval.optionId) ?? new Set<string>();
      set.add(approval.memberId);
      uniqueApproversByOption.set(approval.optionId, set);
      if (set.size >= required) {
        return true;
      }
    }
    return false;
  }

  return false;
}

/**
 * Determines whether Socratic hint mode must be enforced for the given member role.
 * - `child`: always forced on in code.
 * - `teen`: controlled by parent-configurable `configuredHintMode` (default true).
 * - `parent` / `adult` / `kiosk`: false.
 */
export function isTutorHintModeRequired(role: Role, configuredHintMode = true): boolean {
  if (role === 'child') return true;
  if (role === 'teen') return Boolean(configuredHintMode);
  return false;
}

function parseClockMinutes(hhmm: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!match) return null;
  const hours = Number.parseInt(match[1]!, 10);
  const mins = Number.parseInt(match[2]!, 10);
  return hours * 60 + mins;
}

/**
 * Checks whether `now` (in local time) falls inside a quiet hours window.
 * Handles both same-day windows (e.g. 13:00 -> 15:00) and overnight wraparound (e.g. 21:00 -> 07:00).
 */
export function isWithinQuietHours(quietHours: QuietHours, now: Date): boolean {
  if (!quietHours.enabled) return false;
  const start = parseClockMinutes(quietHours.startTime);
  const end = parseClockMinutes(quietHours.endTime);
  if (start === null || end === null || start === end) {
    return false;
  }
  const current = now.getHours() * 60 + now.getMinutes();
  if (start < end) {
    return current >= start && current < end;
  }
  return current >= start || current < end;
}
