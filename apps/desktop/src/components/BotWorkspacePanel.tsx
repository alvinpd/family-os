import React, { useState } from 'react';
import {
  BookOpen,
  Brain,
  Calendar,
  PanelRightClose,
  PanelRightOpen,
  RotateCcw,
  Send,
  Shield,
  ShoppingCart,
  Sparkles,
} from 'lucide-react';
import type {
  ArtifactUpdateSummary,
  BotWorkspace,
  CalendarUpdateSummary,
  ChatMessage,
  FamilyMember,
  MemoryEntry,
  SpaceId,
  UndoableActionRef,
} from '@family-os/shared';
import {
  readInspectorSidebarOpen,
  writeInspectorSidebarOpen,
} from '../utils/inspectorSidebarPreference';

interface BotWorkspacePanelProps {
  member: FamilyMember;
  activeSpaceId: SpaceId;
  workspace: BotWorkspace | null;
  messages: ChatMessage[];
  memories: MemoryEntry[];
  undoableActions: UndoableActionRef[];
  messageArtifactUpdates?: Record<string, ArtifactUpdateSummary[]>;
  messageCalendarUpdates?: Record<string, CalendarUpdateSummary[]>;
  aclNotice: string | null;
  onSendMessage: (content: string) => Promise<void>;
  onAddMemory: (title: string, content: string) => Promise<void>;
  onUndoAction: (auditId: string) => Promise<void>;
  onOpenArtifact?: (artifactId: string) => void;
  onOpenCalendar?: (eventId?: string) => void;
}

type InspectorTab = 'soul' | 'memory_md' | 'sqlite_memory';

export const INSPECTOR_SIDEBAR_ID = 'bot-inspector-sidebar';

export const BotWorkspacePanel: React.FC<BotWorkspacePanelProps> = ({
  member,
  activeSpaceId,
  workspace,
  messages,
  memories,
  undoableActions,
  messageArtifactUpdates,
  messageCalendarUpdates,
  aclNotice,
  onSendMessage,
  onAddMemory,
  onUndoAction,
  onOpenArtifact,
  onOpenCalendar,
}) => {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('soul');
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() =>
    readInspectorSidebarOpen()
  );
  const [newMemTitle, setNewMemTitle] = useState('');
  const [newMemContent, setNewMemContent] = useState('');

  const handleToggleInspector = () => {
    const next = !inspectorOpen;
    setInspectorOpen(next);
    writeInspectorSidebarOpen(next);
  };

  if (!workspace) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-sm text-slate-400">
        {aclNotice ?? 'Select an accessible bot from the roster.'}
      </div>
    );
  }

  const { manifest } = workspace;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      await onSendMessage(text);
      setDraft('');
    } finally {
      setSending(false);
    }
  };

  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newMemTitle.trim() || !newMemContent.trim()) return;
    await onAddMemory(newMemTitle.trim(), newMemContent.trim());
    setNewMemTitle('');
    setNewMemContent('');
  };

  return (
    <div className="flex min-w-0 flex-1 overflow-hidden">
      {/* Main Chat Pane */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Bot Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-slate-900/40 px-5 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-800 text-xl">
              {manifest.emoji}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="truncate text-sm font-semibold text-white">{manifest.name}</h1>
                <span className="shrink-0 rounded-md bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                  {manifest.model_route.primary}
                </span>
              </div>
              <p className="truncate text-xs text-slate-400">{manifest.description}</p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
            {manifest.max_clearance.length > 0 && (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  {manifest.max_clearance.map((space) => (
                    <span
                      key={space}
                      className="rounded-md border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[10px] text-slate-300"
                    >
                      {space}
                    </span>
                  ))}
                </div>
                <div
                  className="hidden h-4 w-px bg-slate-800 sm:block"
                  aria-hidden="true"
                />
              </>
            )}

            <button
              type="button"
              onClick={handleToggleInspector}
              aria-expanded={inspectorOpen}
              aria-controls={INSPECTOR_SIDEBAR_ID}
              aria-label={
                inspectorOpen
                  ? 'Hide panel: Soul, Memory, and Space DB'
                  : 'Show panel: Soul, Memory, and Space DB'
              }
              title={
                inspectorOpen
                  ? 'Hide Soul / Memory / Space panel'
                  : 'Show Soul / Memory / Space panel'
              }
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 py-1 text-[11px] font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 ${
                inspectorOpen
                  ? 'border-slate-700/80 bg-slate-900 text-slate-300 hover:border-slate-600 hover:bg-slate-800 hover:text-white'
                  : 'border-indigo-500/40 bg-indigo-500/10 text-indigo-200 hover:border-indigo-400/60 hover:bg-indigo-500/20 hover:text-white'
              }`}
            >
              {inspectorOpen ? (
                <>
                  <PanelRightClose className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                  <span>Hide panel</span>
                </>
              ) : (
                <>
                  <PanelRightOpen className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
                  <span>Show panel</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Messages */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
          {aclNotice && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
              {aclNotice}
            </div>
          )}

          {messages.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
              No messages yet in <span className="font-mono text-slate-200">{activeSpaceId}</span>.
              Say hello to {manifest.name}!
            </div>
          ) : (
            messages.map((msg) => {
              const isUser = msg.senderType === 'member';
              return (
                <div
                  key={msg.id}
                  className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                >
                  <div
                    className={`max-w-[82%] rounded-2xl px-4 py-2.5 text-xs leading-relaxed ${
                      isUser
                        ? 'bg-indigo-600 text-white'
                        : 'border border-slate-800 bg-slate-900 text-slate-200'
                    }`}
                  >
                    <div className="mb-1 flex items-center gap-2 text-[10px] opacity-70">
                      <span className="font-semibold">
                        {isUser ? msg.senderId : manifest.name}
                      </span>
                      <span className="font-mono">{msg.spaceId}</span>
                    </div>
                    <p className="whitespace-pre-wrap">{msg.content}</p>
                  </div>
                  {!isUser &&
                  (messageArtifactUpdates?.[msg.id]?.length ||
                    messageCalendarUpdates?.[msg.id]?.length) ? (
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {messageArtifactUpdates?.[msg.id]?.map((upd) => {
                        const changeSummary =
                          upd.addedItems.length > 0
                            ? upd.addedItems.map((item) => `+${item}`).join(', ')
                            : upd.toggledItems?.length
                              ? `toggled ${upd.toggledItems.join(', ')}`
                              : 'updated';
                        return (
                          <button
                            key={`${msg.id}_${upd.artifactId}`}
                            type="button"
                            onClick={() => onOpenArtifact?.(upd.artifactId)}
                            className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-200 transition hover:bg-emerald-500/20"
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
                            onClick={() => onOpenCalendar?.(cal.eventId)}
                            className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-1 text-[11px] font-medium text-sky-200 transition hover:bg-sky-500/20"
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
            })
          )}
        </div>

        {/* 1-Tap Undo Bar for Tier 1 Reversible Bot Actions */}
        {undoableActions.filter((u) => !u.undone && u.spaceId === activeSpaceId).length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t border-slate-800/80 bg-slate-900/60 px-4 py-2">
            <span className="text-[11px] font-medium text-slate-400">Tier 1 Reversible:</span>
            {undoableActions
              .filter((u) => !u.undone && u.spaceId === activeSpaceId)
              .map((u) => (
                <button
                  key={u.auditId}
                  type="button"
                  onClick={() => void onUndoAction(u.auditId)}
                  className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-200 hover:bg-amber-500/20"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>{u.label}</span>
                </button>
              ))}
          </div>
        )}

        {/* Composer */}
        <form
          onSubmit={handleSubmit}
          className="border-t border-slate-800 bg-slate-900/50 p-3"
        >
          <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 focus-within:border-indigo-500/60">
            <input
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={`Message ${manifest.name} as ${member.displayName} in ${activeSpaceId}…`}
              disabled={Boolean(aclNotice) || sending}
              className="flex-1 bg-transparent text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={!draft.trim() || Boolean(aclNotice) || sending}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-40"
            >
              <Send className="h-3.5 w-3.5" />
              <span>Send</span>
            </button>
          </div>
        </form>
      </div>

      {/* Right Inspector: SOUL.md, MEMORY.md, Space-Scoped SQLite Memories */}
      <aside
        id={INSPECTOR_SIDEBAR_ID}
        aria-label="Bot inspector: Soul, Memory, and Space DB"
        aria-hidden={!inspectorOpen}
        inert={!inspectorOpen}
        className={`flex shrink-0 flex-col overflow-hidden bg-slate-900/30 transition-[width,opacity,border-color] duration-200 ease-in-out motion-reduce:transition-none ${
          inspectorOpen
            ? 'w-80 border-l border-slate-800 opacity-100 xl:w-96'
            : 'pointer-events-none w-0 border-l-0 border-transparent opacity-0'
        }`}
      >
        <div className="flex min-h-0 w-80 flex-1 flex-col overflow-hidden xl:w-96">
          <div className="flex shrink-0 gap-1 border-b border-slate-800 p-2">
            <button
              type="button"
              onClick={() => setInspectorTab('soul')}
              className={`flex flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1.5 py-1.5 text-xs font-medium transition ${
                inspectorTab === 'soul'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0" />
              <span>SOUL.md</span>
            </button>
            <button
              type="button"
              onClick={() => setInspectorTab('memory_md')}
              className={`flex flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1.5 py-1.5 text-xs font-medium transition ${
                inspectorTab === 'memory_md'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <BookOpen className="h-3.5 w-3.5 shrink-0" />
              <span>MEMORY.md</span>
            </button>
            <button
              type="button"
              onClick={() => setInspectorTab('sqlite_memory')}
              className={`flex flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1.5 py-1.5 text-xs font-medium transition ${
                inspectorTab === 'sqlite_memory'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Brain className="h-3.5 w-3.5 shrink-0" />
              <span>Space DB ({memories.length})</span>
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-4 text-xs">
          {inspectorTab === 'soul' && (
            <div className="space-y-4">
              <pre className="whitespace-pre-wrap rounded-xl border border-slate-800 bg-slate-950/70 p-3 font-sans text-xs leading-relaxed text-slate-300">
                {workspace.soulMd}
              </pre>
              <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-slate-300">
                  <Shield className="h-3.5 w-3.5 text-indigo-400" />
                  <span>Manifest Guardrails (bot.yaml)</span>
                </div>
                <ul className="space-y-1.5 text-[11px] text-slate-400">
                  <li>
                    <strong className="text-slate-200">Default Risk Tier:</strong> T
                    {manifest.guardrails.default_risk_tier}
                  </li>
                  <li>
                    <strong className="text-slate-200">Allowed Handoffs:</strong>{' '}
                    {manifest.handoffs.can_message.length > 0
                      ? manifest.handoffs.can_message.join(', ')
                      : 'None'}
                  </li>
                  {manifest.guardrails.rules.map((rule) => (
                    <li key={rule} className="leading-snug">
                      • {rule}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {inspectorTab === 'memory_md' && (
            <pre className="whitespace-pre-wrap rounded-xl border border-slate-800 bg-slate-950/70 p-3 font-sans text-xs leading-relaxed text-slate-300">
              {workspace.memoryMd}
            </pre>
          )}

          {inspectorTab === 'sqlite_memory' && (
            <div className="space-y-3">
              <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-3 py-2 text-[11px] text-emerald-300">
                Filtered strictly by SQL{' '}
                <code className="font-mono">WHERE space_id IN ({activeSpaceId})</code>.
              </div>

              {memories.map((entry) => (
                <div
                  key={entry.id}
                  className="rounded-xl border border-slate-800 bg-slate-950/70 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-100">{entry.title}</span>
                    <span className="font-mono text-[10px] text-slate-500">
                      {entry.spaceId}
                    </span>
                  </div>
                  <p className="mt-1 text-slate-300">{entry.content}</p>
                </div>
              ))}

              {!aclNotice && (
                <form
                  onSubmit={handleAddMemory}
                  className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3"
                >
                  <div className="text-[11px] font-semibold text-slate-300">
                    Add Space-Scoped Note
                  </div>
                  <input
                    type="text"
                    value={newMemTitle}
                    onChange={(e) => setNewMemTitle(e.target.value)}
                    placeholder="Title"
                    className="w-full rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                  />
                  <textarea
                    rows={2}
                    value={newMemContent}
                    onChange={(e) => setNewMemContent(e.target.value)}
                    placeholder={`Stored strictly inside ${activeSpaceId}…`}
                    className="w-full rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="w-full rounded-lg bg-slate-800 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                  >
                    Save to {activeSpaceId}
                  </button>
                </form>
              )}
            </div>
          )}
          </div>
        </div>
      </aside>
    </div>
  );
};
