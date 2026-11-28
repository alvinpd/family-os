import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Fingerprint,
  Lock,
  ShieldAlert,
} from 'lucide-react';
import type { FamilyMember, HouseholdItem, SpaceId } from '@family-os/shared';
import { PinModal } from './PinModal';

interface ItemsInboxPanelProps {
  member: FamilyMember;
  activeSpaceId: SpaceId;
  items: HouseholdItem[];
  hasConfiguredPin?: boolean;
  onApproveAsk: (
    itemId: string,
    optionId: string,
    verifiedWithPin: boolean,
    pin?: string
  ) => Promise<void>;
}

const STATUS_BADGE: Record<HouseholdItem['status'], string> = {
  needs_you: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
  in_progress: 'bg-sky-500/20 text-sky-300 border-sky-500/40',
  waiting: 'bg-slate-700/60 text-slate-300 border-slate-600',
  done: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
  canceled: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
};

export const ItemsInboxPanel: React.FC<ItemsInboxPanelProps> = ({
  member,
  activeSpaceId,
  items,
  hasConfiguredPin = false,
  onApproveAsk,
}) => {
  const [pinVerified, setPinVerified] = useState(false);
  const [pendingStepUp, setPendingStepUp] = useState<{
    item: HouseholdItem;
    optionId: string;
  } | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);

  const handleVote = async (item: HouseholdItem, optionId: string) => {
    if (item.needsYou?.riskTier === 3 && hasConfiguredPin) {
      setPendingStepUp({ item, optionId });
      return;
    }
    setFeedback(null);
    setBusyItemId(item.id);
    try {
      await onApproveAsk(item.id, optionId, pinVerified);
      setFeedback(`Recorded "${optionId}" for "${item.title}" as ${member.displayName}.`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Approval blocked by policy.');
    } finally {
      setBusyItemId(null);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-4xl space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold text-white">Household Items Inbox</h1>
            <p className="text-xs text-slate-400">
              Showing items strictly scoped to{' '}
              <span className="font-mono text-slate-200">{activeSpaceId}</span> for{' '}
              <span className="font-medium text-slate-200">{member.displayName}</span>.
            </p>
          </div>

          {member.role === 'parent' && (
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 text-xs text-slate-200">
              <input
                type="checkbox"
                checked={pinVerified}
                onChange={(e) => setPinVerified(e.target.checked)}
                className="rounded border-slate-700 bg-slate-950 text-indigo-500 focus:ring-indigo-500"
              />
              <Fingerprint className="h-4 w-4 text-amber-400" />
              <span>Simulate Biometric / PIN Verified (for Tier 3)</span>
            </label>
          )}
        </div>

        {feedback && (
          <div className="rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-4 py-2.5 text-xs text-indigo-200">
            {feedback}
          </div>
        )}

        {items.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-800 p-10 text-center text-xs text-slate-400">
            No items in <span className="font-mono text-slate-200">{activeSpaceId}</span>.
          </div>
        ) : (
          <div className="space-y-4">
            {items.map((item) => {
              const ask = item.needsYou;
              const isParentRequired =
                ask && (ask.target === 'parents:either' || ask.target === 'parents:both');
              const memberIsBlocked = Boolean(isParentRequired && member.role !== 'parent');

              return (
                <div
                  key={item.id}
                  className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5 shadow-sm"
                >
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${STATUS_BADGE[item.status]}`}
                        >
                          {item.status === 'needs_you' && <AlertCircle className="h-3 w-3" />}
                          {item.status === 'done' && <CheckCircle2 className="h-3 w-3" />}
                          {item.status === 'in_progress' && <Clock className="h-3 w-3" />}
                          {item.status.replace('_', ' ')}
                        </span>
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                          {item.spaceId}
                        </span>
                        <span className="text-[11px] text-slate-500">via {item.botId}</span>
                      </div>
                      <h2 className="mt-2 text-sm font-semibold text-white">{item.title}</h2>
                      <p className="mt-1 text-xs leading-relaxed text-slate-400">{item.summary}</p>
                    </div>
                  </div>

                  {/* Interactive Needs You Approval Card */}
                  {ask && (
                    <div className="mt-4 rounded-xl border border-amber-500/30 bg-slate-950/80 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-xs font-semibold text-amber-200">
                          <ShieldAlert className="h-4 w-4 text-amber-400" />
                          <span>{ask.question}</span>
                        </div>
                        <div className="flex items-center gap-1.5 text-[10px]">
                          <span className="rounded bg-amber-500/15 px-2 py-0.5 font-mono text-amber-300">
                            Tier {ask.riskTier}
                          </span>
                          <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-slate-300">
                            target: {ask.target}
                          </span>
                        </div>
                      </div>

                      {ask.details && (
                        <p className="mt-1.5 text-xs text-slate-400">{ask.details}</p>
                      )}

                      {ask.approvals.length > 0 && (
                        <div className="mt-2.5 flex flex-wrap gap-1.5">
                          {ask.approvals.map((a) => (
                            <span
                              key={`${a.memberId}-${a.approvedAt}`}
                              className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[10px] text-emerald-300"
                            >
                              <CheckCircle2 className="h-3 w-3" />
                              {a.memberId} selected "{a.optionId}"
                              {a.verifiedWithPin ? ' (PIN verified)' : ''}
                            </span>
                          ))}
                        </div>
                      )}

                      {ask.resolvedAt ? (
                        <div className="mt-3 text-xs font-medium text-emerald-400">
                          Resolved — selected option:{' '}
                          <span className="font-mono">{ask.selectedOptionId}</span>
                        </div>
                      ) : memberIsBlocked ? (
                        <div className="mt-3 flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/80 px-3 py-2 text-xs text-slate-400">
                          <Lock className="h-3.5 w-3.5 text-amber-400" />
                          <span>
                            Parent approval required ({ask.target}). Switch to Mom or Dad in the top bar to approve.
                          </span>
                        </div>
                      ) : (
                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          {ask.options.map((option) => {
                            const styleClass =
                              option.style === 'primary'
                                ? 'bg-indigo-600 text-white hover:bg-indigo-500'
                                : option.style === 'danger'
                                  ? 'bg-rose-600/20 text-rose-200 ring-1 ring-rose-500/40 hover:bg-rose-600/30'
                                  : 'bg-slate-800 text-slate-200 hover:bg-slate-700';
                            return (
                              <button
                                key={option.id}
                                type="button"
                                disabled={busyItemId === item.id}
                                onClick={() => void handleVote(item, option.id)}
                                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 ${styleClass}`}
                              >
                                {option.label}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <PinModal
        open={Boolean(pendingStepUp)}
        mode="step-up"
        member={member}
        onSubmit={async ({ pin }) => {
          if (!pendingStepUp) return;
          const { item, optionId } = pendingStepUp;
          await onApproveAsk(item.id, optionId, true, pin);
          setFeedback(`Recorded PIN-verified "${optionId}" for "${item.title}" as ${member.displayName}.`);
          setPendingStepUp(null);
        }}
        onClose={() => setPendingStepUp(null)}
      />
    </div>
  );
};
