import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  Brain,
  Calendar,
  CheckCircle2,
  CheckSquare,
  Download,
  Eye,
  FileLock2,
  Fingerprint,
  Lock,
  LogOut,
  Monitor,
  QrCode,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  ShoppingCart,
  Wifi,
  X,
} from 'lucide-react';
import type {
  Artifact,
  ArtifactUpdateSummary,
  BotWorkspace,
  CalendarUpdateSummary,
  ChatMessage,
  FamilyMember,
  HouseholdItem,
  MemoryEntry,
  Space,
  SpaceId,
  Suggestion,
  UndoableActionRef,
  VaultDocument,
} from '@family-os/shared';
import { hubClient, type BotRosterEntry } from '../api/hubClient';
import { ArtifactsPanel } from './ArtifactsPanel';
import { CalendarPanel } from './CalendarPanel';

export type MobileTab = 'inbox' | 'calendar' | 'artifacts' | 'chat' | 'spaces' | 'vault';

interface MobilePwaViewProps {
  member: FamilyMember & { effectivePermittedSpaces: SpaceId[] };
  members: FamilyMember[];
  pairedDeviceLabel: string | null;
  wsConnected: boolean;
  permittedSpaces: Space[];
  activeSpaceId: SpaceId;
  bots: BotRosterEntry[];
  activeBotId: string;
  workspace: BotWorkspace | null;
  items: HouseholdItem[];
  artifacts: Artifact[];
  selectedArtifactId: string | null;
  uncheckedGroceryCount: number;
  todayEventCount?: number;
  calendarRefreshSignal?: number;
  focusedCalendarEventId?: string | null;
  messages: ChatMessage[];
  memories: MemoryEntry[];
  undoableActions: UndoableActionRef[];
  messageArtifactUpdates?: Record<string, ArtifactUpdateSummary[]>;
  messageCalendarUpdates?: Record<string, CalendarUpdateSummary[]>;
  aclNotice: string | null;
  canSwitchToDesktop: boolean;
  onSelectSpace: (spaceId: SpaceId) => void;
  onSelectBot: (botId: string) => void;
  onSelectArtifact: (artifactId: string | null) => void;
  onRefreshArtifacts: () => Promise<void>;
  onFocusedCalendarEventHandled?: () => void;
  onSelectCalendarEvent?: (eventId: string) => void;
  onSendMessage: (content: string) => Promise<void>;
  onAddMemory: (title: string, content: string) => Promise<void>;
  onApproveAsk: (itemId: string, optionId: string, verifiedWithPin: boolean) => Promise<void>;
  onUndoAction: (auditId: string) => Promise<void>;
  onSwitchToDesktop?: () => void;
  onUnpair?: () => void;
}

export const MobilePwaView: React.FC<MobilePwaViewProps> = ({
  member,
  members,
  pairedDeviceLabel,
  wsConnected,
  permittedSpaces,
  activeSpaceId,
  bots,
  activeBotId,
  workspace,
  items,
  artifacts,
  selectedArtifactId,
  uncheckedGroceryCount,
  todayEventCount = 0,
  calendarRefreshSignal = 0,
  focusedCalendarEventId,
  messages,
  memories,
  undoableActions,
  messageArtifactUpdates,
  messageCalendarUpdates,
  aclNotice,
  canSwitchToDesktop,
  onSelectSpace,
  onSelectBot,
  onSelectArtifact,
  onRefreshArtifacts,
  onFocusedCalendarEventHandled,
  onSelectCalendarEvent,
  onSendMessage,
  onAddMemory,
  onApproveAsk,
  onUndoAction,
  onSwitchToDesktop,
  onUnpair,
}) => {
  const [tab, setTab] = useState<MobileTab>('inbox');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [pinVerified, setPinVerified] = useState(false);
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [vaultQuery, setVaultQuery] = useState('');
  const [vaultDocs, setVaultDocs] = useState<VaultDocument[]>([]);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);

  const loadMobilePhase3 = useCallback(async () => {
    try {
      const [docs, suggs] = await Promise.all([
        hubClient.listVaultDocuments(member.id, {
          spaceId: activeSpaceId,
          query: vaultQuery,
        }),
        hubClient.listSuggestions(member.id, activeSpaceId, 'open'),
      ]);
      setVaultDocs(docs);
      setSuggestions(suggs);
    } catch {
      // Ignore transient errors in mobile subview
    }
  }, [member.id, activeSpaceId, vaultQuery]);

  useEffect(() => {
    if (tab === 'vault') {
      void loadMobilePhase3();
    }
  }, [tab, loadMobilePhase3]);

  const accessibleBots = bots.filter((b) => b.accessible);
  const needsYouCount = items.filter((it) => it.status === 'needs_you').length;

  const handleChatSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    setNotice(null);
    try {
      await onSendMessage(text);
      setDraft('');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Message failed.');
    } finally {
      setSending(false);
    }
  };

  const handleAddMemorySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memTitle.trim() || !memContent.trim()) return;
    try {
      await onAddMemory(memTitle.trim(), memContent.trim());
      setMemTitle('');
      setMemContent('');
      setNotice(`Saved memory to ${activeSpaceId}.`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Could not save memory.');
    }
  };

  return (
    <div className="flex h-screen flex-col bg-slate-950 text-slate-100">
      {/* Mobile Header with Profile Badge */}
      <header className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-slate-900/95 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white"
            style={{ backgroundColor: member.avatarColor }}
          >
            {member.displayName.slice(0, 2).toUpperCase()}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-xs font-semibold text-white">
                {member.displayName}
              </span>
              <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] uppercase text-slate-300">
                {member.role}
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-[10px] text-slate-400">
              <Wifi
                className={`h-3 w-3 ${wsConnected ? 'text-emerald-400' : 'text-amber-400'}`}
              />
              <span className="truncate font-mono">
                {pairedDeviceLabel ?? activeSpaceId}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {canSwitchToDesktop && onSwitchToDesktop && (
            <button
              type="button"
              onClick={onSwitchToDesktop}
              className="rounded-lg border border-slate-800 bg-slate-900 p-1.5 text-slate-300 hover:bg-slate-800"
              title="Desktop View"
            >
              <Monitor className="h-3.5 w-3.5" />
            </button>
          )}
          {pairedDeviceLabel && onUnpair && (
            <button
              type="button"
              onClick={onUnpair}
              className="rounded-lg border border-slate-800 bg-slate-900 p-1.5 text-rose-300 hover:bg-rose-500/15"
              title="Unpair Device"
            >
              <LogOut className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </header>

      {/* Space Pill Selector */}
      <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-slate-800/80 bg-slate-950 px-3 py-2">
        <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
        {permittedSpaces.map((sp) => (
          <button
            key={sp.id}
            type="button"
            onClick={() => onSelectSpace(sp.id)}
            className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
              sp.id === activeSpaceId
                ? 'bg-indigo-600 text-white'
                : 'bg-slate-900 text-slate-400 hover:text-slate-200'
            }`}
          >
            {sp.name}
          </button>
        ))}
      </div>

      {notice && (
        <div className="mx-3 mt-2 rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-3 py-1.5 text-[11px] text-indigo-200">
          {notice}
        </div>
      )}

      {/* Main Content */}
      <main className="flex flex-1 flex-col overflow-hidden">
        {/* TAB 1: INBOX (Needs You 1-tap Approve / Deny) */}
        {tab === 'inbox' && (
          <div className="flex-1 space-y-3 overflow-y-auto p-3.5">
            {member.role === 'parent' && (
              <label className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-900/80 px-3 py-2 text-xs text-slate-200">
                <input
                  type="checkbox"
                  checked={pinVerified}
                  onChange={(e) => setPinVerified(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-950 text-indigo-500"
                />
                <Fingerprint className="h-4 w-4 text-amber-400" />
                <span>PIN / Biometric Verified (Tier 3)</span>
              </label>
            )}

            {items.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-800 p-8 text-center text-xs text-slate-400">
                No items in <span className="font-mono text-slate-200">{activeSpaceId}</span>.
              </div>
            ) : (
              items.map((item) => {
                const ask = item.needsYou;
                const parentRequired =
                  ask && (ask.target === 'parents:either' || ask.target === 'parents:both');
                const blocked = Boolean(parentRequired && member.role !== 'parent');

                return (
                  <div
                    key={item.id}
                    className="rounded-2xl border border-slate-800 bg-slate-900/70 p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-[10px]">
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-semibold uppercase ${
                          item.status === 'needs_you'
                            ? 'bg-amber-500/20 text-amber-300'
                            : item.status === 'done'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-sky-500/20 text-sky-300'
                        }`}
                      >
                        {item.status === 'needs_you' && <AlertCircle className="h-3 w-3" />}
                        {item.status === 'done' && <CheckCircle2 className="h-3 w-3" />}
                        {item.status.replace('_', ' ')}
                      </span>
                      <span className="font-mono text-slate-500">{item.spaceId}</span>
                    </div>

                    <h3 className="mt-1.5 text-sm font-semibold text-white">{item.title}</h3>
                    {item.summary && (
                      <p className="mt-1 text-xs text-slate-400">{item.summary}</p>
                    )}

                    {ask && (
                      <div className="mt-3 rounded-xl border border-amber-500/30 bg-slate-950/90 p-3">
                        <div className="text-xs font-semibold text-amber-200">{ask.question}</div>
                        <div className="mt-1 font-mono text-[10px] text-slate-400">
                          Tier {ask.riskTier} · target: {ask.target}
                        </div>

                        {ask.resolvedAt ? (
                          <div className="mt-2 text-xs font-medium text-emerald-400">
                            Resolved: {ask.selectedOptionId}
                          </div>
                        ) : blocked ? (
                          <div className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-400">
                            <Lock className="h-3.5 w-3.5 text-amber-400" />
                            <span>Parent approval required ({ask.target})</span>
                          </div>
                        ) : (
                          <div className="mt-2.5 flex flex-wrap gap-2">
                            {ask.options.map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={async () => {
                                  setNotice(null);
                                  try {
                                    await onApproveAsk(item.id, opt.id, pinVerified);
                                    setNotice(`Recorded "${opt.label}".`);
                                  } catch (err) {
                                    setNotice(
                                      err instanceof Error ? err.message : 'Approval blocked.'
                                    );
                                  }
                                }}
                                className={`flex-1 rounded-lg px-3 py-2 text-xs font-semibold ${
                                  opt.style === 'primary'
                                    ? 'bg-indigo-600 text-white'
                                    : opt.style === 'danger'
                                      ? 'bg-rose-600/20 text-rose-200 ring-1 ring-rose-500/40'
                                      : 'bg-slate-800 text-slate-200'
                                }`}
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* TAB 2: SHARED FAMILY CALENDAR */}
        {tab === 'calendar' && (
          <CalendarPanel
            member={member}
            members={members}
            permittedSpaces={permittedSpaces}
            activeSpaceId={activeSpaceId}
            refreshSignal={calendarRefreshSignal}
            focusedEventId={focusedCalendarEventId}
            onFocusedEventHandled={onFocusedCalendarEventHandled}
            onUndoAction={onUndoAction}
            compact={true}
          />
        )}

        {/* TAB 3: HOUSEHOLD ARTIFACTS */}
        {tab === 'artifacts' && (
          <ArtifactsPanel
            member={member}
            permittedSpaces={permittedSpaces}
            activeSpaceId={activeSpaceId}
            artifacts={artifacts}
            selectedArtifactId={selectedArtifactId}
            onSelectArtifact={onSelectArtifact}
            onArtifactsChanged={onRefreshArtifacts}
            onUndoAction={onUndoAction}
            compact={true}
          />
        )}

        {/* TAB 3: BOTS CHAT */}
        {tab === 'chat' && (
          <div className="flex flex-1 flex-col overflow-hidden">
            {/* Bot Picker Strip */}
            <div className="flex shrink-0 gap-1.5 overflow-x-auto border-b border-slate-800 bg-slate-900/40 px-3 py-2">
              {accessibleBots.map((entry) => (
                <button
                  key={entry.manifest.id}
                  type="button"
                  onClick={() => onSelectBot(entry.manifest.id)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium ${
                    entry.manifest.id === activeBotId
                      ? 'bg-slate-800 text-white ring-1 ring-slate-700'
                      : 'text-slate-400 hover:bg-slate-900'
                  }`}
                >
                  <span>{entry.manifest.emoji}</span>
                  <span>{entry.manifest.name}</span>
                </button>
              ))}
            </div>

            <div className="flex-1 space-y-2.5 overflow-y-auto p-3.5">
              {aclNotice && (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                  {aclNotice}
                </div>
              )}

              {messages.map((msg) => {
                const isUser = msg.senderType === 'member';
                return (
                  <div
                    key={msg.id}
                    className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                  >
                    <div
                      className={`max-w-[88%] rounded-2xl px-3.5 py-2 text-xs leading-relaxed ${
                        isUser
                          ? 'bg-indigo-600 text-white'
                          : 'border border-slate-800 bg-slate-900 text-slate-200'
                      }`}
                    >
                      <div className="mb-0.5 text-[10px] opacity-70">
                        {isUser ? msg.senderId : (workspace?.manifest.name ?? msg.senderId)} ·{' '}
                        <span className="font-mono">{msg.spaceId}</span>
                      </div>
                      <p className="whitespace-pre-wrap">{msg.content}</p>
                    </div>
                    {!isUser &&
                    (messageArtifactUpdates?.[msg.id]?.length ||
                      messageCalendarUpdates?.[msg.id]?.length) ? (
                      <div className="mt-1 flex flex-wrap gap-1.5">
                        {messageArtifactUpdates?.[msg.id]?.map((upd) => {
                          const changeSummary =
                            upd.addedItems.length > 0
                              ? upd.addedItems.map((it) => `+${it}`).join(', ')
                              : upd.toggledItems?.length
                                ? `toggled ${upd.toggledItems.join(', ')}`
                                : 'updated';
                          return (
                            <button
                              key={`${msg.id}_${upd.artifactId}`}
                              type="button"
                              onClick={() => {
                                onSelectArtifact(upd.artifactId);
                                setTab('artifacts');
                              }}
                              className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[10px] font-medium text-emerald-200"
                            >
                              <ShoppingCart className="h-3 w-3 text-emerald-400" />
                              <span>
                                {upd.title} ({changeSummary}) · Open
                              </span>
                            </button>
                          );
                        })}
                        {messageCalendarUpdates?.[msg.id]?.map((cal) => {
                          const whenLabel = new Date(cal.startAt).toLocaleString([], {
                            month: 'short',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          });
                          return (
                            <button
                              key={`${msg.id}_cal_${cal.eventId}`}
                              type="button"
                              onClick={() => {
                                onSelectCalendarEvent?.(cal.eventId);
                                setTab('calendar');
                              }}
                              className="inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-0.5 text-[10px] font-medium text-sky-200"
                            >
                              <Calendar className="h-3 w-3 text-sky-400" />
                              <span>
                                Calendar Updated: {cal.title} ({whenLabel}) · Open
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}

              {undoableActions.filter((u) => !u.undone).length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {undoableActions
                    .filter((u) => !u.undone)
                    .map((u) => (
                      <button
                        key={u.auditId}
                        type="button"
                        onClick={() => void onUndoAction(u.auditId)}
                        className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-200"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>{u.label}</span>
                      </button>
                    ))}
                </div>
              )}
            </div>

            <form
              onSubmit={handleChatSubmit}
              className="shrink-0 border-t border-slate-800 bg-slate-900/70 p-2.5"
            >
              <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950 px-3 py-2">
                <input
                  type="text"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  disabled={Boolean(aclNotice) || sending}
                  placeholder={`Message ${workspace?.manifest.name ?? 'bot'}…`}
                  className="flex-1 bg-transparent text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={!draft.trim() || Boolean(aclNotice) || sending}
                  className="rounded-lg bg-indigo-600 p-2 text-white disabled:opacity-40"
                >
                  <Send className="h-3.5 w-3.5" />
                </button>
              </div>
            </form>
          </div>
        )}

        {/* TAB 3: SPACES / MEMORY */}
        {tab === 'spaces' && (
          <div className="flex-1 space-y-3 overflow-y-auto p-3.5">
            <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-3 py-2 text-[11px] text-emerald-300">
              Space-isolated memories strictly in <span className="font-mono">{activeSpaceId}</span>
            </div>

            {memories.map((m) => (
              <div
                key={m.id}
                className="rounded-xl border border-slate-800 bg-slate-900/70 p-3 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-white">{m.title}</span>
                  <span className="font-mono text-[10px] text-slate-500">{m.spaceId}</span>
                </div>
                <p className="mt-1 text-slate-300">{m.content}</p>
              </div>
            ))}

            {!aclNotice && (
              <form
                onSubmit={handleAddMemorySubmit}
                className="space-y-2 rounded-xl border border-slate-800 bg-slate-900/60 p-3"
              >
                <div className="text-xs font-semibold text-slate-200">
                  Add Note to {activeSpaceId}
                </div>
                <input
                  type="text"
                  value={memTitle}
                  onChange={(e) => setMemTitle(e.target.value)}
                  placeholder="Title"
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
                <textarea
                  rows={2}
                  value={memContent}
                  onChange={(e) => setMemContent(e.target.value)}
                  placeholder="Content…"
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
                <button
                  type="submit"
                  className="w-full rounded-lg bg-indigo-600 py-2 text-xs font-medium text-white"
                >
                  Save Memory
                </button>
              </form>
            )}
          </div>
        )}
        {/* TAB 4: VAULT & LOOK-AROUND */}
        {tab === 'vault' && (
          <div className="flex-1 space-y-3 overflow-y-auto p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-white">
                Encrypted Vault & Look-Around ({activeSpaceId})
              </div>
              <button
                type="button"
                onClick={async () => {
                  try {
                    const res = await hubClient.runLookAround(member.id, activeSpaceId);
                    setNotice(`Look-Around found ${res.created} idea(s).`);
                    await loadMobilePhase3();
                  } catch (err) {
                    setNotice(err instanceof Error ? err.message : 'Sweep failed.');
                  }
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white"
              >
                <Eye className="h-3 w-3" />
                <span>Look-Around</span>
              </button>
            </div>

            {suggestions.map((s) => (
              <div
                key={s.id}
                className="rounded-xl border border-amber-500/30 bg-slate-900/70 p-3 text-xs"
              >
                <div className="font-semibold text-white">{s.title}</div>
                <p className="mt-0.5 text-slate-400">{s.summary}</p>
                {member.role !== 'kiosk' && (
                  <div className="mt-2 flex gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        await hubClient.promoteSuggestion(member.id, s.id);
                        setNotice(`Promoted "${s.title}".`);
                        await loadMobilePhase3();
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] text-white"
                    >
                      <ArrowUpRight className="h-3 w-3" />
                      <span>Promote</span>
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await hubClient.dismissSuggestion(member.id, s.id);
                        await loadMobilePhase3();
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-800 px-2.5 py-1 text-[11px] text-slate-300"
                    >
                      <X className="h-3 w-3" />
                      <span>Dismiss</span>
                    </button>
                  </div>
                )}
              </div>
            ))}

            <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-900 px-3 py-2">
              <Search className="h-3.5 w-3.5 text-slate-400" />
              <input
                type="text"
                value={vaultQuery}
                onChange={(e) => setVaultQuery(e.target.value)}
                placeholder={`FTS5 search in ${activeSpaceId}…`}
                className="flex-1 bg-transparent text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
              />
            </div>

            {vaultDocs.map((doc) => (
              <div
                key={doc.id}
                className="flex items-start justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/70 p-3 text-xs"
              >
                <div className="min-w-0">
                  <div className="truncate font-semibold text-white">{doc.filename}</div>
                  <p className="mt-0.5 line-clamp-2 text-[11px] text-slate-400">
                    {doc.snippet ?? doc.extractedText}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    const { blob, filename } = await hubClient.downloadVaultDocument(
                      member.id,
                      doc.id,
                      doc.filename
                    );
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = filename;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    URL.revokeObjectURL(url);
                  }}
                  className="shrink-0 rounded-lg bg-slate-800 p-1.5 text-slate-200"
                >
                  <Download className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </main>

      {/* Bottom Tab Navigation */}
      <nav className="grid shrink-0 grid-cols-6 border-t border-slate-800 bg-slate-900/95 pb-safe">
        <button
          type="button"
          onClick={() => setTab('inbox')}
          className={`flex flex-col items-center gap-1 py-2.5 text-[11px] font-medium ${
            tab === 'inbox' ? 'text-indigo-400' : 'text-slate-400'
          }`}
        >
          <span className="relative">
            <CheckSquare className="h-4 w-4" />
            {needsYouCount > 0 && (
              <span className="absolute -right-2.5 -top-1.5 rounded-full bg-amber-500 px-1 text-[9px] font-bold text-slate-950">
                {needsYouCount}
              </span>
            )}
          </span>
          <span>Inbox</span>
        </button>

        <button
          type="button"
          onClick={() => setTab('calendar')}
          className={`flex flex-col items-center gap-1 py-2.5 text-[11px] font-medium ${
            tab === 'calendar' ? 'text-indigo-400' : 'text-slate-400'
          }`}
        >
          <span className="relative">
            <Calendar className="h-4 w-4" />
            {todayEventCount > 0 && (
              <span className="absolute -right-2.5 -top-1.5 rounded-full bg-sky-500 px-1 text-[9px] font-bold text-slate-950">
                {todayEventCount}
              </span>
            )}
          </span>
          <span>Calendar</span>
        </button>

        <button
          type="button"
          onClick={() => setTab('artifacts')}
          className={`flex flex-col items-center gap-1 py-2.5 text-[11px] font-medium ${
            tab === 'artifacts' ? 'text-indigo-400' : 'text-slate-400'
          }`}
        >
          <span className="relative">
            <ShoppingCart className="h-4 w-4" />
            {uncheckedGroceryCount > 0 && (
              <span className="absolute -right-2.5 -top-1.5 rounded-full bg-emerald-500 px-1 text-[9px] font-bold text-slate-950">
                {uncheckedGroceryCount}
              </span>
            )}
          </span>
          <span>Artifacts</span>
        </button>

        <button
          type="button"
          onClick={() => setTab('chat')}
          className={`flex flex-col items-center gap-1 py-2.5 text-[11px] font-medium ${
            tab === 'chat' ? 'text-indigo-400' : 'text-slate-400'
          }`}
        >
          <Bot className="h-4 w-4" />
          <span>Bots Chat</span>
        </button>

        <button
          type="button"
          onClick={() => setTab('spaces')}
          className={`flex flex-col items-center gap-1 py-2.5 text-[11px] font-medium ${
            tab === 'spaces' ? 'text-indigo-400' : 'text-slate-400'
          }`}
        >
          <Brain className="h-4 w-4" />
          <span>Spaces</span>
        </button>

        <button
          type="button"
          onClick={() => setTab('vault')}
          className={`flex flex-col items-center gap-1 py-2.5 text-[11px] font-medium ${
            tab === 'vault' ? 'text-indigo-400' : 'text-slate-400'
          }`}
        >
          <FileLock2 className="h-4 w-4" />
          <span>Vault</span>
        </button>
      </nav>
    </div>
  );
};

interface PairingClaimScreenProps {
  initialCode: string;
  onClaim: (code: string, deviceLabel?: string) => Promise<void>;
}

export const PairingClaimScreen: React.FC<PairingClaimScreenProps> = ({
  initialCode,
  onClaim,
}) => {
  const [code, setCode] = useState(initialCode);
  const [label, setLabel] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await onClaim(code.trim(), label.trim() || undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pairing code could not be claimed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-950 p-5 text-slate-100">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-sm space-y-4 rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl"
      >
        <div className="flex items-center gap-2.5">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-600 text-white">
            <QrCode className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-sm font-semibold text-white">Pair with Family OS Hub</h1>
            <p className="text-[11px] text-slate-400">
              Single-use encrypted device token pairing
            </p>
          </div>
        </div>

        {error && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {error}
          </div>
        )}

        <label className="block space-y-1 text-xs text-slate-300">
          <span>Pairing Code</span>
          <input
            type="text"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="XXXX-XXXX-XXXX"
            className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-sm tracking-wider text-emerald-300 focus:border-indigo-500 focus:outline-none"
          />
        </label>

        <label className="block space-y-1 text-xs text-slate-300">
          <span>Device Name (optional override)</span>
          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="e.g. Mom's iPhone"
            className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
          />
        </label>

        <button
          type="submit"
          disabled={submitting || !code.trim()}
          className="w-full rounded-lg bg-indigo-600 py-2.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          {submitting ? 'Pairing Device…' : 'Pair This Device'}
        </button>
      </form>
    </div>
  );
};
