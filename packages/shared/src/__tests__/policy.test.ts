import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MEMBERS,
  canHandoffOnBehalfOf,
  canMemberAccessBot,
  canMemberApproveAsk,
  computeEffectiveSpaces,
  evaluateActionTier,
  isNeedsYouAskResolved,
  resolveMemberPermittedSpaces,
  type BotManifest,
  type FamilyMember,
  type InterBotEnvelope,
  type NeedsYouAsk,
} from '../index.js';

const mom = DEFAULT_MEMBERS.find((m) => m.id === 'mom')!;
const dad = DEFAULT_MEMBERS.find((m) => m.id === 'dad')!;
const maya = DEFAULT_MEMBERS.find((m) => m.id === 'maya')!;
const leo = DEFAULT_MEMBERS.find((m) => m.id === 'leo')!;
const kiosk = DEFAULT_MEMBERS.find((m) => m.id === 'kiosk')!;

const schedulerBot: BotManifest = {
  id: 'scheduler',
  name: 'Family Scheduler',
  emoji: '📅',
  description: 'Coordinates shared household schedules.',
  max_clearance: ['family:shared'],
  allowed_members: ['all'],
  connectors: [
    {
      connector: 'google-calendar',
      scopes: ['calendar.events'],
      attenuation: { work_calendar: 'freebusy_only' },
      denied_actions: ['delete_calendar'],
    },
  ],
  handoffs: { can_message: ['home-chef', 'home-ops', 'household-cfo'], max_depth: 3 },
  model_route: { primary: 'claude-sonnet-4', local_only: false },
  guardrails: { default_risk_tier: 1, rules: [] },
};

const cfoBot: BotManifest = {
  id: 'household-cfo',
  name: 'Household CFO',
  emoji: '💼',
  description: 'Parents-only financial & bills assistant.',
  max_clearance: ['family:parents'],
  allowed_members: ['parent'],
  connectors: [
    {
      connector: 'bank-feed',
      scopes: ['transactions:read'],
      attenuation: { account_numbers: 'last4_only' },
      denied_actions: ['wire_transfer_unapproved'],
    },
  ],
  handoffs: { can_message: ['scheduler'], max_depth: 2 },
  model_route: { primary: 'claude-sonnet-4', local_only: false },
  guardrails: { default_risk_tier: 2, rules: [] },
};

const tutorBot: BotManifest = {
  id: 'tutor',
  name: 'Study Tutor',
  emoji: '📚',
  description: 'Socratic homework tutor.',
  max_clearance: ['family:shared', 'kids:study'],
  allowed_members: ['all'],
  connectors: [],
  handoffs: { can_message: ['scheduler'], max_depth: 2 },
  model_route: { primary: 'claude-sonnet-4', local_only: false },
  guardrails: { default_risk_tier: 0, rules: ['Socratic hints only'] },
};

describe('Access Control Policy Evaluator', () => {
  it('enforces hard role ceilings even on misconfigured member records', () => {
    const misconfiguredChild: FamilyMember = {
      ...leo,
      allowedSpaces: ['family:shared', 'family:parents', 'member:mom:private', 'member:leo:private'],
    };

    const resolved = resolveMemberPermittedSpaces(misconfiguredChild);
    expect(resolved).toEqual(['family:shared', 'member:leo:private']);
    expect(resolved).not.toContain('family:parents');
    expect(resolved).not.toContain('member:mom:private');

    const misconfiguredKiosk: FamilyMember = {
      ...kiosk,
      allowedSpaces: ['family:shared', 'family:parents', 'kids:study'],
    };
    expect(resolveMemberPermittedSpaces(misconfiguredKiosk)).toEqual(['family:shared']);
  });

  it('prevents one parent from reading another parent private space', () => {
    const dadWithMomsPrivate: FamilyMember = {
      ...dad,
      allowedSpaces: [...dad.allowedSpaces, 'member:mom:private'],
    };
    expect(resolveMemberPermittedSpaces(dadWithMomsPrivate)).not.toContain('member:mom:private');
  });

  it('computes EffectiveSpaces = BotClearance ∩ MemberPermissions ∩ ActiveChatSpace', () => {
    // Parent + CFO in family:parents => allowed
    expect(
      computeEffectiveSpaces({ member: mom, bot: cfoBot, activeSpace: 'family:parents' })
    ).toEqual(['family:parents']);

    // Parent + CFO in family:shared => empty (cannot leak parents-only bot into shared space)
    expect(
      computeEffectiveSpaces({ member: mom, bot: cfoBot, activeSpace: 'family:shared' })
    ).toEqual([]);

    // Parent + Scheduler in family:parents => empty (bot lacks parents clearance)
    expect(
      computeEffectiveSpaces({ member: mom, bot: schedulerBot, activeSpace: 'family:parents' })
    ).toEqual([]);

    // Child + Tutor in kids:study => allowed
    expect(
      computeEffectiveSpaces({ member: leo, bot: tutorBot, activeSpace: 'kids:study' })
    ).toEqual(['kids:study']);

    // Child + CFO => always denied
    expect(canMemberAccessBot(leo, cfoBot).allowed).toBe(false);
    expect(canMemberAccessBot(maya, cfoBot).allowed).toBe(false);
    expect(canMemberAccessBot(kiosk, cfoBot).allowed).toBe(false);
  });

  it('denies on_behalf_of inter-bot handoff when a child or teen targets a parents-only bot', () => {
    const childEnvelope: InterBotEnvelope = {
      id: 'env-1',
      fromBotId: 'scheduler',
      toBotId: 'household-cfo',
      on_behalf_of: leo.id,
      activeSpace: 'family:parents',
      depth: 1,
      intent: 'Check household bank balance',
      payload: {},
      createdAt: new Date().toISOString(),
    };

    const childDecision = canHandoffOnBehalfOf(childEnvelope, schedulerBot, cfoBot, leo);
    expect(childDecision.allowed).toBe(false);
    expect(childDecision.effectiveSpaces).toEqual([]);
    expect(childDecision.reason).toContain('denied');

    const parentEnvelope: InterBotEnvelope = {
      ...childEnvelope,
      id: 'env-2',
      on_behalf_of: mom.id,
    };

    const parentDecision = canHandoffOnBehalfOf(parentEnvelope, schedulerBot, cfoBot, mom);
    expect(parentDecision.allowed).toBe(true);
    expect(parentDecision.effectiveSpaces).toEqual(['family:parents']);
  });

  it('denies inter-bot handoffs exceeding max_depth or unlisted targets', () => {
    const deepEnvelope: InterBotEnvelope = {
      id: 'env-deep',
      fromBotId: 'scheduler',
      toBotId: 'household-cfo',
      on_behalf_of: mom.id,
      activeSpace: 'family:parents',
      depth: 5,
      intent: 'Deep chain',
      payload: {},
      createdAt: new Date().toISOString(),
    };
    expect(canHandoffOnBehalfOf(deepEnvelope, schedulerBot, cfoBot, mom).allowed).toBe(false);

    const unlistedEnvelope: InterBotEnvelope = {
      id: 'env-unlisted',
      fromBotId: 'tutor',
      toBotId: 'household-cfo',
      on_behalf_of: mom.id,
      activeSpace: 'family:parents',
      depth: 1,
      intent: 'Unlisted target',
      payload: {},
      createdAt: new Date().toISOString(),
    };
    expect(canHandoffOnBehalfOf(unlistedEnvelope, tutorBot, cfoBot, mom).allowed).toBe(false);
  });

  it('evaluates Action Risk Tiers T0, T1, T2, and T3 accurately', () => {
    // T0: Read/Draft
    const t0 = evaluateActionTier({
      member: leo,
      bot: tutorBot,
      activeSpace: 'kids:study',
      actionName: 'give_math_hint',
      riskTier: 0,
    });
    expect(t0.allowed).toBe(true);
    expect(t0.requiresApproval).toBe(false);

    // T1: Reversible write with 1-tap undo
    const t1 = evaluateActionTier({
      member: maya,
      bot: schedulerBot,
      activeSpace: 'family:shared',
      actionName: 'add_soccer_practice',
      riskTier: 1,
    });
    expect(t1.allowed).toBe(true);
    expect(t1.reversibleWithUndo).toBe(true);

    // T1 on kiosk requires parent approval
    const t1Kiosk = evaluateActionTier({
      member: kiosk,
      bot: schedulerBot,
      activeSpace: 'family:shared',
      actionName: 'add_event',
      riskTier: 1,
    });
    expect(t1Kiosk.allowed).toBe(false);
    expect(t1Kiosk.approvalTarget).toBe('parents:either');

    // T2: Requires Needs You approval card
    const t2 = evaluateActionTier({
      member: mom,
      bot: cfoBot,
      activeSpace: 'family:parents',
      actionName: 'pay_utility_bill',
      riskTier: 2,
    });
    expect(t2.allowed).toBe(false);
    expect(t2.requiresApproval).toBe(true);
    expect(t2.approvalTarget).toBe('parents:either');

    // T3: Blocked for teen/child completely
    const t3Child = evaluateActionTier({
      member: leo,
      bot: schedulerBot,
      activeSpace: 'family:shared',
      actionName: 'unlock_front_door',
      riskTier: 3,
    });
    expect(t3Child.allowed).toBe(false);
    expect(t3Child.requiresApproval).toBe(false);
    expect(t3Child.requiresBiometricOrPin).toBe(true);

    // T3: Parent without PIN requires confirmation; with PIN allowed
    const t3NoPin = evaluateActionTier({
      member: mom,
      bot: cfoBot,
      activeSpace: 'family:parents',
      actionName: 'approve_transfer',
      riskTier: 3,
      verifiedWithPin: false,
    });
    expect(t3NoPin.allowed).toBe(false);
    expect(t3NoPin.requiresBiometricOrPin).toBe(true);

    const t3WithPin = evaluateActionTier({
      member: mom,
      bot: cfoBot,
      activeSpace: 'family:parents',
      actionName: 'approve_transfer',
      riskTier: 3,
      verifiedWithPin: true,
    });
    expect(t3WithPin.allowed).toBe(true);

    // T3: Dual parent always requires parents:both approval
    const t3Dual = evaluateActionTier({
      member: mom,
      bot: cfoBot,
      activeSpace: 'family:parents',
      actionName: 'wire_savings_transfer',
      riskTier: 3,
      requiresDualParent: true,
      verifiedWithPin: true,
    });
    expect(t3Dual.allowed).toBe(false);
    expect(t3Dual.approvalTarget).toBe('parents:both');
  });

  it('enforces targeted NeedsYouAsk approval rules (parents:either, parents:both, member:<id>)', () => {
    const dualAsk: NeedsYouAsk = {
      id: 'ask-1',
      question: 'Approve $650 summer camp deposit?',
      target: 'parents:both',
      riskTier: 3,
      options: [
        { id: 'approve', label: 'Approve Deposit', style: 'primary' },
        { id: 'decline', label: 'Decline', style: 'danger' },
      ],
      approvals: [],
    };

    // Child cannot approve
    expect(canMemberApproveAsk(leo, dualAsk, true).allowed).toBe(false);
    // Parent without PIN cannot approve T3
    expect(canMemberApproveAsk(mom, dualAsk, false).allowed).toBe(false);
    // Parent with PIN can approve
    expect(canMemberApproveAsk(mom, dualAsk, true).allowed).toBe(true);

    dualAsk.approvals.push({
      memberId: mom.id,
      optionId: 'approve',
      approvedAt: new Date().toISOString(),
      verifiedWithPin: true,
    });
    // Still waiting for second parent
    expect(isNeedsYouAskResolved(dualAsk, 2)).toBe(false);
    // Same parent cannot approve twice
    expect(canMemberApproveAsk(mom, dualAsk, true).allowed).toBe(false);

    // Second parent approves
    expect(canMemberApproveAsk(dad, dualAsk, true).allowed).toBe(true);
    dualAsk.approvals.push({
      memberId: dad.id,
      optionId: 'approve',
      approvedAt: new Date().toISOString(),
      verifiedWithPin: true,
    });
    expect(isNeedsYouAskResolved(dualAsk, 2)).toBe(true);
  });
});
