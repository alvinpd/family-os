import React, { useState } from 'react';
import {
  BookOpen,
  Calendar,
  CheckCircle2,
  Circle,
  Clock,
  KeyRound,
  Monitor,
  Send,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type {
  BotWorkspace,
  ChatMessage,
  Chore,
  ChildLimits,
  FamilyMember,
  SpaceId,
} from '@family-os/shared';
import type { BotRosterEntry } from '../api/hubClient';

interface KidModeViewProps {
  member: FamilyMember;
  members: Array<FamilyMember & { effectivePermittedSpaces: SpaceId[] }>;
  activeSpaceId: SpaceId;
  permittedSpaces: Array<{ id: SpaceId; name: string }>;
  bots: BotRosterEntry[];
  activeBotId: string;
  workspace: BotWorkspace | null;
  messages: ChatMessage[];
  chores: Chore[];
  todaySchedule: Array<{ id: string; title: string; timeLabel: string }>;
  limitStatus: {
    limits: ChildLimits;
    messagesUsedToday: number;
    remainingMessages: number | null;
    inQuietHours: boolean;
  } | null;
  onSelectMember: (memberId: string) => void;
  onSelectSpace: (spaceId: SpaceId) => void;
  onSelectBot: (botId: string) => void;
  onSendMessage: (content: string) => Promise<void>;
  onToggleChore: (choreId: string) => Promise<void>;
  onOpenKiosk: () => void;
  onOpenChangePin: () => void;
}

export const KidModeView: React.FC<KidModeViewProps> = ({
  member,
  members,
  activeSpaceId,
  permittedSpaces,
  bots,
  activeBotId,
  workspace,
  messages,
  chores,
  todaySchedule,
  limitStatus,
  onSelectMember,
  onSelectSpace,
  onSelectBot,
  onSendMessage,
  onToggleChore,
  onOpenKiosk,
  onOpenChangePin,
}) => {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);

  const allowedBots = bots.filter((b) => b.accessible);
  const myChores = chores.filter((c) => c.assignedMemberId === member.id);
  const remaining = limitStatus?.remainingMessages;
  const cap = limitStatus?.limits.dailyMessageCap;
  const inQuietHours = limitStatus?.inQuietHours ?? false;
  const cappedOut = remaining !== null && remaining !== undefined && remaining <= 0;

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const content = draft.trim();
    if (!content || sending) return;
    setSending(true);
    setChatError(null);
    try {
      await onSendMessage(content);
      setDraft('');
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Message blocked.');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-slate-950 text-slate-100">
      {/* Kid-Friendly Top Bar with Big Profile Targets */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-slate-900/90 px-5 py-3">
        <div className="flex items-center gap-3">
          <div
            className="flex h-11 w-11 items-center justify-center rounded-2xl text-lg font-bold text-white shadow"
            style={{ backgroundColor: member.avatarColor }}
          >
            {member.name.slice(0, 1).toUpperCase()}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-base font-bold text-white">Hi, {member.name}!</h1>
              <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/15 px-2.5 py-0.5 text-xs font-medium text-sky-200">
                <ShieldCheck className="h-3.5 w-3.5" />
                Kid-Safe Mode
              </span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-3 text-xs text-slate-400">
              <span>Space: {activeSpaceId}</span>
              {cap !== null && cap !== undefined && (
                <span>
                  Messages left today:{' '}
                  <strong className={cappedOut ? 'text-rose-300' : 'text-emerald-300'}>
                    {remaining} / {cap}
                  </strong>
                </span>
              )}
              {inQuietHours && (
                <span className="inline-flex items-center gap-1 text-amber-300">
                  <Clock className="h-3.5 w-3.5" />
                  Quiet Hours ({limitStatus?.limits.quietHours.startTime}–
                  {limitStatus?.limits.quietHours.endTime})
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onOpenChangePin}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700"
          >
            <KeyRound className="h-4 w-4 text-amber-300" />
            <span>My PIN</span>
          </button>
          <button
            type="button"
            onClick={onOpenKiosk}
            className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/15 px-3 py-2 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25"
          >
            <Monitor className="h-4 w-4" />
            <span>Kitchen Board</span>
          </button>
          <select
            aria-label="Switch profile"
            value={member.id}
            onChange={(e) => onSelectMember(e.target.value)}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-semibold text-slate-200 focus:border-indigo-500 focus:outline-none"
          >
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                Switch to: {m.displayName}
              </option>
            ))}
          </select>
        </div>
      </header>

      <div className="grid flex-1 gap-4 overflow-hidden p-4 lg:grid-cols-12">
        {/* Left: Allowed Bots & Spaces (Big Kid-Friendly Targets) */}
        <section className="flex flex-col gap-4 overflow-y-auto lg:col-span-3">
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-400">
              My Spaces
            </h2>
            <div className="mt-2.5 grid gap-2">
              {permittedSpaces.map((sp) => (
                <button
                  key={sp.id}
                  type="button"
                  onClick={() => onSelectSpace(sp.id)}
                  className={`flex items-center justify-between rounded-xl px-3.5 py-3 text-left text-sm font-semibold transition ${
                    sp.id === activeSpaceId
                      ? 'bg-indigo-600 text-white shadow'
                      : 'bg-slate-950/70 text-slate-300 hover:bg-slate-800'
                  }`}
                >
                  <span>{sp.name}</span>
                  <span className="font-mono text-[10px] opacity-75">{sp.id}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-400">
              My Allowed Helpers
            </h2>
            <div className="mt-2.5 grid gap-2.5">
              {allowedBots.map((entry) => {
                const isSelected = entry.manifest.id === activeBotId;
                return (
                  <button
                    key={entry.manifest.id}
                    type="button"
                    onClick={() => onSelectBot(entry.manifest.id)}
                    className={`flex items-center gap-3 rounded-2xl border p-3.5 text-left transition ${
                      isSelected
                        ? 'border-indigo-500 bg-indigo-600/20 text-white'
                        : 'border-slate-800 bg-slate-950/70 text-slate-200 hover:bg-slate-800/80'
                    }`}
                  >
                    <span className="text-2xl">{entry.manifest.emoji}</span>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-bold">{entry.manifest.name}</div>
                      {entry.manifest.id === 'tutor' && (
                        <div className="mt-0.5 inline-flex items-center gap-1 text-[11px] font-medium text-sky-300">
                          <Sparkles className="h-3 w-3" />
                          Socratic Hint Mode
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        {/* Center: Simplified Helper Chat */}
        <section className="flex flex-col overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/50 lg:col-span-5">
          <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
            <div className="flex items-center gap-3">
              <span className="text-2xl">{workspace?.manifest.emoji ?? '🤖'}</span>
              <div>
                <h2 className="text-base font-bold text-white">
                  {workspace?.manifest.name ?? activeBotId}
                </h2>
                <p className="text-xs text-slate-400">
                  {activeBotId === 'tutor'
                    ? 'Guides you with helpful hints step by step!'
                    : workspace?.manifest.description}
                </p>
              </div>
            </div>
            {activeBotId === 'tutor' && (
              <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/40 bg-sky-500/15 px-3 py-1 text-xs font-semibold text-sky-200">
                <BookOpen className="h-3.5 w-3.5" />
                Hints Only
              </span>
            )}
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto p-4">
            {messages.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-800 p-8 text-center text-sm text-slate-400">
                Ask {workspace?.manifest.name ?? activeBotId} a question to get started!
              </div>
            ) : (
              messages.map((msg) => {
                const isMe = msg.senderType === 'member';
                return (
                  <div
                    key={msg.id}
                    className={`flex flex-col ${isMe ? 'items-end' : 'items-start'}`}
                  >
                    <div
                      className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed ${
                        isMe
                          ? 'bg-indigo-600 text-white'
                          : 'border border-slate-800 bg-slate-950 text-slate-100'
                      }`}
                    >
                      <p className="whitespace-pre-wrap">{msg.content}</p>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {chatError && (
            <div className="mx-4 mb-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs font-medium text-amber-200">
              {chatError}
            </div>
          )}

          <form onSubmit={handleSend} className="border-t border-slate-800 p-3.5">
            <div className="flex items-center gap-2 rounded-2xl border border-slate-700 bg-slate-950 p-2">
              <input
                type="text"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                disabled={sending || inQuietHours || cappedOut}
                placeholder={
                  inQuietHours
                    ? 'Quiet hours active — bots are resting.'
                    : cappedOut
                      ? 'Daily message limit reached for today.'
                      : `Ask ${workspace?.manifest.name ?? 'helper'}…`
                }
                className="flex-1 bg-transparent px-2 text-sm text-white placeholder:text-slate-500 focus:outline-none disabled:opacity-50"
              />
              <button
                type="submit"
                disabled={!draft.trim() || sending || inQuietHours || cappedOut}
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-indigo-500 disabled:opacity-40"
              >
                <Send className="h-4 w-4" />
                <span>Send</span>
              </button>
            </div>
          </form>
        </section>

        {/* Right: My Chores & Today's Schedule */}
        <section className="flex flex-col gap-4 overflow-y-auto lg:col-span-4">
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-white">My Chores</h2>
              <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-300">
                {myChores.filter((c) => c.completed).length}/{myChores.length} Done
              </span>
            </div>

            <div className="mt-3 space-y-2.5">
              {myChores.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-xs text-slate-400">
                  No chores assigned right now!
                </div>
              ) : (
                myChores.map((chore) => (
                  <button
                    key={chore.id}
                    type="button"
                    onClick={() => void onToggleChore(chore.id)}
                    className={`flex w-full items-center gap-3 rounded-2xl border p-3.5 text-left transition ${
                      chore.completed
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                        : 'border-slate-800 bg-slate-950/70 text-slate-100 hover:bg-slate-800'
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
                      <div className="text-[11px] text-slate-400">+{chore.points} pts · Tap to toggle</div>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
            <div className="flex items-center gap-2">
              <Calendar className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-bold text-white">Today&apos;s Family Schedule</h2>
            </div>

            <div className="mt-3 space-y-2">
              {todaySchedule.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-xs text-slate-400">
                  Nothing scheduled on the shared family board yet.
                </div>
              ) : (
                todaySchedule.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/70 px-3.5 py-2.5 text-xs"
                  >
                    <span className="font-semibold text-slate-100">{item.title}</span>
                    <span className="shrink-0 rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-sky-300">
                      {item.timeLabel}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
