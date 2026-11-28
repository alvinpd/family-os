import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  Circle,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShoppingCart,
  Unlock,
  Utensils,
} from 'lucide-react';
import type {
  FamilyMember,
  KioskDashboard,
  KioskElevationStatus,
} from '@family-os/shared';
import { PinModal } from './PinModal';

interface KioskViewProps {
  members: FamilyMember[];
  dashboard: KioskDashboard | null;
  elevation: KioskElevationStatus | null;
  loading: boolean;
  error: string | null;
  onToggleChore: (choreId: string, avatarMemberId: string) => Promise<void>;
  onElevate: (parentMemberId: string, pin: string) => Promise<void>;
  onEndElevation: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onExitKiosk: (targetMemberId: string) => void;
}

function formatCountdown(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const KioskView: React.FC<KioskViewProps> = ({
  members,
  dashboard,
  elevation,
  loading,
  error,
  onToggleChore,
  onElevate,
  onEndElevation,
  onRefresh,
  onExitKiosk,
}) => {
  const [selectedAvatarId, setSelectedAvatarId] = useState<string>('');
  const [showElevateModal, setShowElevateModal] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!selectedAvatarId && dashboard?.childAvatars.length) {
      setSelectedAvatarId(dashboard.childAvatars[0]!.id);
    }
  }, [dashboard, selectedAvatarId]);

  const parentMembers = members.filter((m) => m.role === 'parent');
  const elevatedRemainingMs =
    elevation?.active && elevation.expiresAt
      ? Math.max(0, Date.parse(elevation.expiresAt) - nowMs)
      : 0;
  const isElevated = Boolean(elevation?.active && elevatedRemainingMs > 0);

  // Auto-drop back to family:shared when the elevation timer expires
  useEffect(() => {
    if (elevation?.active && elevatedRemainingMs === 0) {
      void onEndElevation();
    }
  }, [elevation, elevatedRemainingMs, onEndElevation]);

  const visibleChores =
    dashboard?.chores.filter((c) => !selectedAvatarId || c.assignedMemberId === selectedAvatarId) ??
    [];

  const handleChoreTap = async (choreId: string, assignedMemberId: string) => {
    const avatarId = selectedAvatarId || assignedMemberId;
    setFeedback(null);
    try {
      await onToggleChore(choreId, avatarId);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Could not toggle chore.');
    }
  };

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-slate-950 text-slate-100">
      {/* Ambient Kiosk Header — strictly family:shared, no Settings access */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-slate-900/90 px-6 py-4">
        <div className="flex items-center gap-4">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-emerald-600 text-base font-bold text-white shadow">
            K
          </div>
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-lg font-bold text-white">Kitchen Kiosk Board</h1>
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-300">
                <ShieldCheck className="h-3.5 w-3.5" />
                {isElevated ? `Elevated: ${elevation?.parentDisplayName}` : 'family:shared ONLY'}
              </span>
            </div>
            <div className="text-xs text-slate-400">
              {new Date(nowMs).toLocaleDateString([], {
                weekday: 'long',
                month: 'short',
                day: 'numeric',
              })}{' '}
              ·{' '}
              {new Date(nowMs).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isElevated ? (
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-xl border border-amber-500/40 bg-amber-500/15 px-3 py-2 font-mono text-xs font-semibold text-amber-200">
                <Unlock className="h-3.5 w-3.5" />
                Parent Window: {formatCountdown(elevatedRemainingMs)}
              </span>
              <button
                type="button"
                onClick={() => void onEndElevation()}
                className="rounded-xl bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700"
              >
                Drop to Shared
              </button>
              {elevation?.parentMemberId && (
                <button
                  type="button"
                  onClick={() => onExitKiosk(elevation.parentMemberId!)}
                  className="rounded-xl bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
                >
                  Open Parent Hub
                </button>
              )}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setShowElevateModal(true)}
              className="inline-flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs font-semibold text-amber-200 hover:bg-amber-500/20"
            >
              <Lock className="h-3.5 w-3.5" />
              <span>Parent PIN Elevate (5m)</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void onRefresh()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>

          <select
            aria-label="Switch host profile"
            value="kiosk"
            onChange={(e) => {
              if (e.target.value !== 'kiosk') {
                onExitKiosk(e.target.value);
              }
            }}
            className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-300 focus:border-indigo-500 focus:outline-none"
          >
            <option value="kiosk">Profile: Kitchen Kiosk</option>
            {members
              .filter((m) => m.role !== 'kiosk')
              .map((m) => (
                <option key={m.id} value={m.id}>
                  Switch to {m.displayName} {m.requiresPin ? '🔒' : ''}
                </option>
              ))}
          </select>
        </div>
      </header>

      {(error || feedback) && (
        <div className="mx-6 mt-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-200">
          {error ?? feedback}
        </div>
      )}

      {/* Ambient Dashboard Grid */}
      <main className="grid flex-1 gap-5 overflow-y-auto p-6 lg:grid-cols-12">
        {/* Left: Today's Schedule + Dinner + Needs You Count */}
        <section className="space-y-4 lg:col-span-5">
          {/* Open Needs You (Shared Only) */}
          <div className="flex items-center justify-between rounded-2xl border border-amber-500/30 bg-amber-500/10 p-5">
            <div className="flex items-center gap-3">
              <ShieldAlert className="h-7 w-7 text-amber-300" />
              <div>
                <div className="text-xs font-semibold uppercase tracking-wider text-amber-300">
                  Shared Needs You
                </div>
                <div className="text-sm text-amber-100/90">
                  Pending approvals in <code className="font-mono">family:shared</code> only
                </div>
              </div>
            </div>
            <div className="text-3xl font-extrabold text-amber-200">
              {dashboard?.openNeedsYouCount ?? 0}
            </div>
          </div>

          {/* Tonight's Dinner Plan */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-emerald-300">
              <Utensils className="h-4 w-4" />
              <span>Dinner Plan</span>
            </div>
            <h2 className="mt-2 text-base font-bold text-white">
              {dashboard?.dinnerPlan.title ?? 'Loading dinner plan…'}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-slate-300">
              {dashboard?.dinnerPlan.details}
            </p>
          </div>

          {/* Today's Schedule */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-sky-300">
              <Calendar className="h-4 w-4" />
              <span>Today&apos;s Schedule</span>
            </div>
            <div className="mt-3 space-y-2">
              {!dashboard || dashboard.todaySchedule.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-xs text-slate-400">
                  No shared events scheduled today.
                </div>
              ) : (
                dashboard.todaySchedule.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/70 px-3.5 py-2.5 text-sm"
                  >
                    <span className="font-medium text-slate-100">{item.title}</span>
                    <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-xs text-sky-300">
                      {item.timeLabel}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </section>

        {/* Center: Avatar Tap Chore Check-Off */}
        <section className="flex flex-col rounded-2xl border border-slate-800 bg-slate-900/60 p-5 lg:col-span-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-white">Tap Avatar to Check Off Chores</h2>
            <span className="text-[11px] text-slate-400">Tier 1 Reversible</span>
          </div>

          <div className="mt-3 flex flex-wrap gap-2">
            {dashboard?.childAvatars.map((avatar) => {
              const active = avatar.id === selectedAvatarId;
              return (
                <button
                  key={avatar.id}
                  type="button"
                  onClick={() => setSelectedAvatarId(avatar.id)}
                  className={`flex items-center gap-2.5 rounded-2xl border px-4 py-2.5 text-sm font-bold transition ${
                    active
                      ? 'border-indigo-400 bg-indigo-600/25 text-white shadow'
                      : 'border-slate-800 bg-slate-950/70 text-slate-300 hover:bg-slate-800'
                  }`}
                >
                  <span
                    className="flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold text-white"
                    style={{ backgroundColor: avatar.avatarColor }}
                  >
                    {avatar.displayName.slice(0, 1)}
                  </span>
                  <span>{avatar.displayName}</span>
                  <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[11px] text-emerald-300">
                    {avatar.completedChores}/{avatar.completedChores + avatar.pendingChores}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="mt-4 flex-1 space-y-2.5 overflow-y-auto">
            {visibleChores.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
                No chores assigned to this avatar.
              </div>
            ) : (
              visibleChores.map((chore) => (
                <button
                  key={chore.id}
                  type="button"
                  onClick={() => void handleChoreTap(chore.id, chore.assignedMemberId)}
                  className={`flex w-full items-center gap-3 rounded-2xl border p-4 text-left transition ${
                    chore.completed
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                      : 'border-slate-800 bg-slate-950/80 text-white hover:bg-slate-800'
                  }`}
                >
                  {chore.completed ? (
                    <CheckCircle2 className="h-6 w-6 shrink-0 text-emerald-400" />
                  ) : (
                    <Circle className="h-6 w-6 shrink-0 text-slate-500" />
                  )}
                  <div className="flex-1">
                    <div className={`text-sm font-semibold ${chore.completed ? 'line-through opacity-75' : ''}`}>
                      {chore.title}
                    </div>
                    <div className="text-[11px] text-slate-400">+{chore.points} pts</div>
                  </div>
                </button>
              ))
            )}
          </div>
        </section>

        {/* Right: Grocery List & Privacy Notice */}
        <section className="flex flex-col gap-4 lg:col-span-3">
          <div className="flex-1 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-amber-300">
              <ShoppingCart className="h-4 w-4" />
              <span>Grocery List</span>
            </div>
            <ul className="mt-3 space-y-2">
              {!dashboard || dashboard.groceryList.length === 0 ? (
                <li className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-xs text-slate-400">
                  Grocery list is empty.
                </li>
              ) : (
                dashboard.groceryList.map((g) => (
                  <li
                    key={g.id}
                    className="rounded-xl border border-slate-800 bg-slate-950/70 px-3.5 py-2.5 text-sm text-slate-200"
                  >
                    • {g.text}
                  </li>
                ))
              )}
            </ul>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/40 p-4 text-[11px] leading-relaxed text-slate-400">
            <div className="mb-1 flex items-center gap-1.5 font-semibold text-slate-300">
              <AlertCircle className="h-3.5 w-3.5 text-emerald-400" />
              <span>Zero-Leakage Kiosk Guarantee</span>
            </div>
            Kitchen Kiosk is strictly clamped to <code className="font-mono">family:shared</code>,
            sets <code className="font-mono">Cache-Control: no-store</code>, disables settings,
            and never caches private or parents-only records.
          </div>
        </section>
      </main>

      <PinModal
        open={showElevateModal}
        mode="kiosk-elevate"
        member={parentMembers[0] ?? members[0]!}
        parentCandidates={parentMembers}
        onSubmit={async ({ pin, parentMemberId }) => {
          await onElevate(parentMemberId ?? parentMembers[0]?.id ?? 'mom', pin);
          setShowElevateModal(false);
        }}
        onClose={() => setShowElevateModal(false)}
      />
    </div>
  );
};
