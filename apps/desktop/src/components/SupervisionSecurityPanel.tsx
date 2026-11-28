import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Clock,
  Fingerprint,
  KeyRound,
  Lock,
  RefreshCw,
  Shield,
  Users,
} from 'lucide-react';
import type {
  ChildLimits,
  FamilyMember,
  HostSecuritySettings,
  MemberPinStatus,
  WeeklyStudySummary,
} from '@family-os/shared';
import {
  hubClient,
  type BiometricAvailability,
  type BotRosterEntry,
} from '../api/hubClient';

interface SupervisionSecurityPanelProps {
  activeMember: FamilyMember;
  members: FamilyMember[];
  bots: BotRosterEntry[];
  onSecurityChanged?: () => void;
}

const ALL_BOT_OPTIONS = ['scheduler', 'home-chef', 'tutor', 'home-ops'];

export const SupervisionSecurityPanel: React.FC<SupervisionSecurityPanelProps> = ({
  activeMember,
  members,
  bots,
  onSecurityChanged,
}) => {
  const [pinStatuses, setPinStatuses] = useState<MemberPinStatus[]>([]);
  const [secSettings, setSecSettings] = useState<HostSecuritySettings | null>(null);
  const [biometric, setBiometric] = useState<BiometricAvailability | null>(null);
  const [limitsList, setLimitsList] = useState<ChildLimits[]>([]);
  const [studySummary, setStudySummary] = useState<WeeklyStudySummary | null>(null);

  const [pinTargetId, setPinTargetId] = useState('mom');
  const [newPin, setNewPin] = useState('');
  const [idleMinutes, setIdleMinutes] = useState(5);
  const [tier3Seconds, setTier3Seconds] = useState(60);

  const [editingChildId, setEditingChildId] = useState('leo');
  const [childDraft, setChildDraft] = useState<ChildLimits | null>(null);

  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isParent = activeMember.role === 'parent';

  const loadAll = useCallback(async () => {
    if (!isParent) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [pins, settings, limits, summary, bio] = await Promise.all([
        hubClient.listPinStatuses(activeMember.id),
        hubClient.getSecuritySettings(activeMember.id),
        hubClient.listSupervisionLimits(activeMember.id),
        hubClient.getWeeklyStudySummary(activeMember.id),
        hubClient.getBiometricAvailability(),
      ]);
      setPinStatuses(pins);
      setSecSettings(settings);
      setIdleMinutes(Math.max(1, Math.round(settings.idleTimeoutMs / 60_000)));
      setTier3Seconds(Math.max(5, Math.round(settings.tier3FreshPinWindowMs / 1000)));
      setLimitsList(limits);
      setStudySummary(summary);
      setBiometric(bio);
      const selected = limits.find((l) => l.memberId === editingChildId) ?? limits[0] ?? null;
      if (selected) {
        setEditingChildId(selected.memberId);
        setChildDraft(selected);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load security & supervision settings.');
    } finally {
      setLoading(false);
    }
  }, [activeMember.id, isParent, editingChildId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  if (!isParent) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div className="max-w-md rounded-2xl border border-amber-500/30 bg-amber-500/10 p-6 text-center">
          <Lock className="mx-auto h-8 w-8 text-amber-400" />
          <h2 className="mt-3 text-sm font-semibold text-amber-100">
            Parents-Only Security & Kids Oversight
          </h2>
          <p className="mt-1.5 text-xs text-amber-200/80">
            PIN management, child limits, and weekly study summaries are restricted to parents.
          </p>
        </div>
      </div>
    );
  }

  const handleSetPin = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setError(null);
    try {
      await hubClient.setMemberPin(activeMember.id, {
        targetMemberId: pinTargetId,
        pin: newPin.trim(),
      });
      setNewPin('');
      setFeedback(`Updated salted scrypt PIN for "${pinTargetId}".`);
      await loadAll();
      onSecurityChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to set PIN.');
    }
  };

  const handleSaveSecuritySettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setError(null);
    try {
      const updated = await hubClient.updateSecuritySettings(activeMember.id, {
        idleTimeoutMs: Math.max(1, idleMinutes) * 60_000,
        tier3FreshPinWindowMs: Math.max(5, tier3Seconds) * 1000,
      });
      setSecSettings(updated);
      setFeedback('Updated host idle auto-lock & Tier 3 fresh PIN window.');
      onSecurityChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save security settings.');
    }
  };

  const handleSaveChildLimits = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!childDraft) return;
    setFeedback(null);
    setError(null);
    try {
      const saved = await hubClient.updateSupervisionLimits(
        activeMember.id,
        childDraft.memberId,
        {
          allowedBots: childDraft.allowedBots,
          quietHours: childDraft.quietHours,
          dailyMessageCap: childDraft.dailyMessageCap,
          tutorHintMode: childDraft.tutorHintMode,
        }
      );
      setLimitsList((prev) => prev.map((l) => (l.memberId === saved.memberId ? saved : l)));
      setChildDraft(saved);
      setFeedback(`Saved supervision limits for "${saved.memberId}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save child limits.');
    }
  };

  const botOptions = bots.length > 0 ? bots.map((b) => b.manifest.id).filter((id) => id !== 'household-cfo') : ALL_BOT_OPTIONS;

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-5xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Shield className="h-5 w-5 text-indigo-400" />
              <h1 className="text-lg font-semibold text-white">
                Host Security, Kid Supervision & Study Summary
              </h1>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Manage salted scrypt PINs, idle auto-lock clearance, kid bot/quiet-hour limits, and
              weekly Socratic study reports.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>

        {feedback && (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
            {feedback}
          </div>
        )}
        {error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
            {error}
          </div>
        )}

        {/* Section 1: PINs + Idle Auto-Lock + Biometric Stub */}
        <div className="grid gap-5 lg:grid-cols-2">
          <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-amber-400" />
              <h2 className="text-sm font-semibold text-white">Per-Member PINs (scrypt)</h2>
            </div>

            <div className="space-y-1.5">
              {pinStatuses.map((ps) => {
                const m = members.find((mem) => mem.id === ps.memberId);
                return (
                  <div
                    key={ps.memberId}
                    className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs"
                  >
                    <div>
                      <span className="font-semibold text-slate-100">
                        {m?.displayName ?? ps.memberId}
                      </span>{' '}
                      <span className="font-mono text-[10px] text-slate-500">({m?.role})</span>
                    </div>
                    <div className="flex items-center gap-2">
                      {ps.lockedUntil && (
                        <span className="rounded bg-rose-500/15 px-2 py-0.5 text-[10px] text-rose-300">
                          Locked
                        </span>
                      )}
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          ps.hasPin
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-slate-800 text-slate-400'
                        }`}
                      >
                        {ps.hasPin ? 'PIN Set' : 'No PIN'}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>

            <form onSubmit={handleSetPin} className="grid gap-2 sm:grid-cols-3">
              <select
                value={pinTargetId}
                onChange={(e) => setPinTargetId(e.target.value)}
                className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
              >
                {members
                  .filter((m) => m.role !== 'kiosk')
                  .map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName}
                    </option>
                  ))}
              </select>
              <input
                type="password"
                inputMode="numeric"
                value={newPin}
                onChange={(e) => setNewPin(e.target.value)}
                placeholder="New 4–8 digit PIN"
                className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100"
              />
              <button
                type="submit"
                className="rounded-lg bg-indigo-600 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
              >
                Set / Reset PIN
              </button>
            </form>
          </div>

          <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-semibold text-white">
                Idle Auto-Lock & Tier 3 Step-Up
              </h2>
            </div>

            <form onSubmit={handleSaveSecuritySettings} className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <label className="block space-y-1 text-[11px] text-slate-400">
                  <span>Idle Auto-Lock (minutes)</span>
                  <input
                    type="number"
                    min={1}
                    max={120}
                    value={idleMinutes}
                    onChange={(e) => setIdleMinutes(Number(e.target.value) || 5)}
                    className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-white"
                  />
                </label>
                <label className="block space-y-1 text-[11px] text-slate-400">
                  <span>Tier 3 Fresh PIN (seconds)</span>
                  <input
                    type="number"
                    min={5}
                    max={600}
                    value={tier3Seconds}
                    onChange={(e) => setTier3Seconds(Number(e.target.value) || 60)}
                    className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-white"
                  />
                </label>
              </div>
              {secSettings && (
                <div className="text-[11px] text-slate-400">
                  Rate limit: locks after {secSettings.maxFailedAttempts} failed PIN attempts (
                  {Math.round(secSettings.lockoutBaseMs / 1000)}s base backoff).
                </div>
              )}
              <button
                type="submit"
                className="w-full rounded-lg bg-slate-800 py-2 text-xs font-medium text-white hover:bg-slate-700"
              >
                Save Security Timers
              </button>
            </form>

            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs">
              <div className="flex items-center gap-2 font-semibold text-slate-200">
                <Fingerprint className="h-4 w-4 text-indigo-400" />
                <span>{biometric?.provider ?? 'Windows Hello / Touch ID'} Hook</span>
              </div>
              <p className="mt-1 text-[11px] text-slate-400">
                {biometric?.reason ?? 'Tauri biometric command stub ready for future OS integration.'}
              </p>
            </div>
          </div>
        </div>

        {/* Section 2: Per-Child Supervision Limits */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-emerald-400" />
              <h2 className="text-sm font-semibold text-white">Kid & Teen Supervision Limits</h2>
            </div>

            <div className="flex gap-1.5">
              {limitsList.map((lim) => {
                const m = members.find((mem) => mem.id === lim.memberId);
                return (
                  <button
                    key={lim.memberId}
                    type="button"
                    onClick={() => {
                      setEditingChildId(lim.memberId);
                      setChildDraft(lim);
                    }}
                    className={`rounded-lg px-3 py-1 text-xs font-semibold ${
                      editingChildId === lim.memberId
                        ? 'bg-indigo-600 text-white'
                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    {m?.displayName ?? lim.memberId}
                  </button>
                );
              })}
            </div>
          </div>

          {childDraft && (
            <form onSubmit={handleSaveChildLimits} className="mt-4 space-y-4 text-xs">
              <div>
                <div className="mb-1.5 text-[11px] font-medium text-slate-400">
                  Allowed Bots (leave all checked or restrict specific helpers)
                </div>
                <div className="flex flex-wrap gap-2">
                  {botOptions.map((botId) => {
                    const checked =
                      childDraft.allowedBots === null || childDraft.allowedBots.includes(botId);
                    return (
                      <label
                        key={botId}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-slate-200"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            const currentSet = new Set(childDraft.allowedBots ?? botOptions);
                            if (e.target.checked) currentSet.add(botId);
                            else currentSet.delete(botId);
                            const nextArr = Array.from(currentSet);
                            setChildDraft({
                              ...childDraft,
                              allowedBots: nextArr.length === botOptions.length ? null : nextArr,
                            });
                          }}
                        />
                        <span className="font-mono">{botId}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-4">
                <label className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2">
                  <input
                    type="checkbox"
                    checked={childDraft.quietHours.enabled}
                    onChange={(e) =>
                      setChildDraft({
                        ...childDraft,
                        quietHours: { ...childDraft.quietHours, enabled: e.target.checked },
                      })
                    }
                  />
                  <span>Quiet Hours</span>
                </label>
                <label className="block space-y-1 text-[11px] text-slate-400">
                  <span>Start (HH:MM)</span>
                  <input
                    type="text"
                    value={childDraft.quietHours.startTime}
                    onChange={(e) =>
                      setChildDraft({
                        ...childDraft,
                        quietHours: { ...childDraft.quietHours, startTime: e.target.value },
                      })
                    }
                    className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white"
                  />
                </label>
                <label className="block space-y-1 text-[11px] text-slate-400">
                  <span>End (HH:MM)</span>
                  <input
                    type="text"
                    value={childDraft.quietHours.endTime}
                    onChange={(e) =>
                      setChildDraft({
                        ...childDraft,
                        quietHours: { ...childDraft.quietHours, endTime: e.target.value },
                      })
                    }
                    className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-white"
                  />
                </label>
                <label className="block space-y-1 text-[11px] text-slate-400">
                  <span>Daily Message Cap</span>
                  <input
                    type="number"
                    min={1}
                    max={1000}
                    value={childDraft.dailyMessageCap ?? ''}
                    placeholder="Unlimited"
                    onChange={(e) =>
                      setChildDraft({
                        ...childDraft,
                        dailyMessageCap: e.target.value ? Number(e.target.value) : null,
                      })
                    }
                    className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="inline-flex items-center gap-2 text-xs text-slate-200">
                  <input
                    type="checkbox"
                    checked={
                      members.find((m) => m.id === childDraft.memberId)?.role === 'child'
                        ? true
                        : childDraft.tutorHintMode
                    }
                    disabled={members.find((m) => m.id === childDraft.memberId)?.role === 'child'}
                    onChange={(e) =>
                      setChildDraft({ ...childDraft, tutorHintMode: e.target.checked })
                    }
                  />
                  <span>
                    Study Tutor Socratic Hint Mode{' '}
                    {members.find((m) => m.id === childDraft.memberId)?.role === 'child'
                      ? '(always forced on for child role)'
                      : '(optional for teen)'}
                  </span>
                </label>

                <button
                  type="submit"
                  className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
                >
                  Save {childDraft.memberId} Limits
                </button>
              </div>
            </form>
          )}
        </section>

        {/* Section 3: Parents-Only Weekly Study Summary */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <BookOpen className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-semibold text-white">
                Weekly Study Summary (Parents-Only · kids:study)
              </h2>
            </div>
            {studySummary && (
              <div className="flex gap-4 text-xs text-slate-400">
                <span>
                  Sessions: <strong className="text-white">{studySummary.totalSessions}</strong>
                </span>
                <span>
                  Time: <strong className="text-white">{studySummary.totalMinutes} min</strong>
                </span>
              </div>
            )}
          </div>

          <div className="mt-4 grid gap-4 md:grid-cols-2">
            {studySummary?.students.map((st) => (
              <div
                key={st.memberId}
                className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 text-xs"
              >
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold text-white">{st.displayName}</span>
                  <span className="font-mono text-[11px] text-sky-300">
                    {st.sessionCount} sessions · {st.totalMinutes} min
                  </span>
                </div>
                <div className="mt-2 text-[11px] text-slate-400">
                  Messages: {st.messageCount} · Hint-mode blocks: {st.hintInterventions}
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {st.topics.length === 0 ? (
                    <span className="text-[11px] text-slate-500">No study topics recorded yet</span>
                  ) : (
                    st.topics.map((topic) => (
                      <span
                        key={topic}
                        className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-300"
                      >
                        {topic}
                      </span>
                    ))
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
};
