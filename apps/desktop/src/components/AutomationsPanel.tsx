import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Clock,
  Eye,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import type {
  Automation,
  AutomationKind,
  AutomationRun,
  FamilyMember,
  HubEventName,
  SpaceId,
  Suggestion,
} from '@family-os/shared';
import { hubClient, type BotRosterEntry } from '../api/hubClient';

interface AutomationsPanelProps {
  member: FamilyMember;
  activeSpaceId: SpaceId;
  bots: BotRosterEntry[];
  onRefreshItems: () => Promise<void> | void;
  onSuggestionsChanged?: (openCount: number) => void;
}

const HUB_EVENT_OPTIONS: HubEventName[] = [
  'vault.file_uploaded',
  'item.needs_you_created',
  'chat.mentioned',
  'connector.calendar_conflict',
  'connector.home_alert',
];

export const AutomationsPanel: React.FC<AutomationsPanelProps> = ({
  member,
  activeSpaceId,
  bots,
  onRefreshItems,
  onSuggestionsChanged,
}) => {
  const [automations, setAutomations] = useState<Automation[]>([]);
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [sweeping, setSweeping] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const spaceBots = useMemo(
    () => bots.filter((b) => b.accessible && b.effectiveSpaces.includes(activeSpaceId)),
    [bots, activeSpaceId]
  );

  // Create form state
  const [name, setName] = useState('');
  const [kind, setKind] = useState<AutomationKind>('event');
  const [botId, setBotId] = useState<string>(spaceBots[0]?.manifest.id ?? 'scheduler');
  const [triggerEvent, setTriggerEvent] = useState<HubEventName>('vault.file_uploaded');
  const [cronExpr, setCronExpr] = useState('0 9 * * 0');
  const [deadlineAt, setDeadlineAt] = useState(() =>
    new Date(Date.now() + 86_400_000).toISOString().slice(0, 16)
  );
  const [prompt, setPrompt] = useState('');
  const [once, setOnce] = useState(false);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (spaceBots.length > 0 && !spaceBots.some((b) => b.manifest.id === botId)) {
      setBotId(spaceBots[0]!.manifest.id);
    }
  }, [spaceBots, botId]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [autoList, runList, suggList] = await Promise.all([
        hubClient.listAutomations(member.id, activeSpaceId),
        hubClient.listAutomationRuns(member.id),
        hubClient.listSuggestions(member.id, activeSpaceId),
      ]);
      setAutomations(autoList);
      setRuns(runList.filter((r) => r.spaceId === activeSpaceId));
      setSuggestions(suggList);
      onSuggestionsChanged?.(suggList.filter((s) => s.status === 'open').length);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load automations.');
    } finally {
      setLoading(false);
    }
  }, [member.id, activeSpaceId, onSuggestionsChanged]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleRunLookAround = async () => {
    setSweeping(true);
    setFeedback(null);
    setError(null);
    try {
      const res = await hubClient.runLookAround(member.id, activeSpaceId);
      setFeedback(
        `Read-only Look-Around sweep finished in ${activeSpaceId} (${res.created} new suggestion(s)).`
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Look-Around sweep failed.');
    } finally {
      setSweeping(false);
    }
  };

  const handlePromote = async (sugg: Suggestion) => {
    setFeedback(null);
    setError(null);
    try {
      const res = await hubClient.promoteSuggestion(member.id, sugg.id);
      setFeedback(`Promoted "${sugg.title}" into Item ${res.item.id}.`);
      await Promise.all([loadAll(), Promise.resolve(onRefreshItems())]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not promote suggestion.');
    }
  };

  const handleDismiss = async (sugg: Suggestion) => {
    setFeedback(null);
    setError(null);
    try {
      await hubClient.dismissSuggestion(member.id, sugg.id);
      setFeedback(`Dismissed "${sugg.title}".`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not dismiss suggestion.');
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !prompt.trim() || !botId) return;
    setCreating(true);
    setFeedback(null);
    setError(null);
    try {
      await hubClient.createAutomation(member.id, {
        name: name.trim(),
        kind,
        botId,
        spaceId: activeSpaceId,
        triggerEvent: kind === 'event' || kind === 'wait' ? triggerEvent : undefined,
        cronExpr: kind === 'cron' ? cronExpr.trim() : undefined,
        deadlineAt:
          kind === 'wait' && deadlineAt ? new Date(deadlineAt).toISOString() : undefined,
        prompt: prompt.trim(),
        enabled: true,
        once: kind === 'wait' ? true : once,
      });
      setName('');
      setPrompt('');
      setFeedback(`Created ${kind} automation in ${activeSpaceId}.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create automation.');
    } finally {
      setCreating(false);
    }
  };

  const handleToggle = async (auto: Automation) => {
    setFeedback(null);
    setError(null);
    try {
      await hubClient.updateAutomation(member.id, auto.id, { enabled: !auto.enabled });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to toggle automation.');
    }
  };

  const handleTriggerNow = async (auto: Automation) => {
    setFeedback(null);
    setError(null);
    try {
      const run = await hubClient.triggerAutomation(member.id, auto.id);
      setFeedback(`Triggered "${auto.name}" (${run.status}).`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to trigger automation.');
    }
  };

  const handleDelete = async (auto: Automation) => {
    setFeedback(null);
    setError(null);
    try {
      await hubClient.deleteAutomation(member.id, auto.id);
      setFeedback(`Deleted automation "${auto.name}".`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete automation.');
    }
  };

  const openSuggestions = suggestions.filter((s) => s.status === 'open');
  const resolvedSuggestions = suggestions.filter((s) => s.status !== 'open');

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-5xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="inline-flex items-center gap-1.5 rounded-full bg-sky-500/10 px-2.5 py-0.5 text-[11px] font-medium text-sky-300">
              <Zap className="h-3.5 w-3.5" />
              <span>Event Bus · Cron · Deadline Waits · Read-Only Look-Around</span>
            </div>
            <h1 className="mt-2 text-lg font-semibold text-white">
              Proactive Automations & Look-Around
            </h1>
            <p className="text-xs text-slate-400">
              Strictly scoped to{' '}
              <span className="font-mono text-slate-200">{activeSpaceId}</span> for{' '}
              <span className="font-medium text-slate-200">{member.displayName}</span>.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleRunLookAround()}
              disabled={sweeping}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              <Eye className="h-3.5 w-3.5" />
              <span>{sweeping ? 'Sweeping…' : 'Run Look-Around (Read-Only)'}</span>
            </button>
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

        {/* Section 1: Read-Only Look-Around Suggestions */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
              <Sparkles className="h-4 w-4 text-amber-400" />
              <span>Look-Around Suggestions ({openSuggestions.length} open)</span>
            </div>
            <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[10px] font-medium text-emerald-300">
              Read-Only Mode (zero write tools)
            </span>
          </div>

          {openSuggestions.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
              No open suggestions in <span className="font-mono text-slate-200">{activeSpaceId}</span>.
              Click <strong>Run Look-Around</strong> to sweep items, Vault expiry metadata, and attenuated calendar conflicts.
            </div>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {openSuggestions.map((sugg) => (
                <div
                  key={sugg.id}
                  className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-slate-900/60 p-4"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 text-[10px]">
                      <span className="rounded-full bg-indigo-500/15 px-2 py-0.5 font-mono text-indigo-300">
                        source: {sugg.source}
                      </span>
                      <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-slate-400">
                        {sugg.botId} · {sugg.priority}
                      </span>
                    </div>
                    <h3 className="mt-2 text-sm font-semibold text-white">{sugg.title}</h3>
                    <p className="mt-1 text-xs text-slate-300">{sugg.summary}</p>
                    {sugg.rationale && (
                      <p className="mt-1 text-[11px] text-slate-500">{sugg.rationale}</p>
                    )}
                  </div>

                  {member.role !== 'kiosk' && (
                    <div className="mt-3 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handlePromote(sugg)}
                        className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
                      >
                        <ArrowUpRight className="h-3.5 w-3.5" />
                        <span>Promote to Item</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDismiss(sugg)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
                      >
                        <X className="h-3.5 w-3.5" />
                        <span>Dismiss</span>
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {resolvedSuggestions.length > 0 && (
            <div className="flex flex-wrap gap-2 text-[11px] text-slate-400">
              {resolvedSuggestions.slice(0, 6).map((s) => (
                <span
                  key={s.id}
                  className="rounded-full border border-slate-800 bg-slate-900/50 px-2.5 py-0.5"
                >
                  {s.status}: {s.title}
                </span>
              ))}
            </div>
          )}
        </section>

        {/* Section 2: Automations List + Create Form */}
        <section className="grid gap-5 lg:grid-cols-3">
          <div className="space-y-3 lg:col-span-2">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
              <Clock className="h-4 w-4 text-sky-400" />
              <span>Configured Automations ({automations.length})</span>
            </div>

            {automations.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
                No automations in {activeSpaceId} yet.
              </div>
            ) : (
              <div className="space-y-3">
                {automations.map((auto) => (
                  <div
                    key={auto.id}
                    className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-sm font-semibold text-white">{auto.name}</h3>
                          <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-sky-300">
                            {auto.kind}
                          </span>
                          {auto.once && (
                            <span className="rounded bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] text-amber-300">
                              --once
                            </span>
                          )}
                          <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-indigo-300">
                            {auto.botId}
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-slate-300">{auto.prompt}</p>
                        <div className="mt-2 flex flex-wrap gap-2 font-mono text-[10px] text-slate-400">
                          {auto.triggerEvent && <span>event: {auto.triggerEvent}</span>}
                          {auto.cronExpr && <span>cron: {auto.cronExpr}</span>}
                          {auto.deadlineAt && (
                            <span>by: {new Date(auto.deadlineAt).toLocaleString()}</span>
                          )}
                        </div>
                      </div>

                      {member.role !== 'kiosk' && (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleToggle(auto)}
                            className={`rounded-lg px-2.5 py-1 text-[11px] font-medium ${
                              auto.enabled
                                ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40'
                                : 'bg-slate-800 text-slate-400'
                            }`}
                          >
                            {auto.enabled ? 'Enabled' : 'Paused'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleTriggerNow(auto)}
                            title="Run now"
                            className="rounded-lg bg-slate-800 p-1.5 text-slate-200 hover:bg-indigo-600"
                          >
                            <Play className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDelete(auto)}
                            title="Delete"
                            className="rounded-lg bg-slate-800 p-1.5 text-slate-400 hover:bg-rose-500/20 hover:text-rose-300"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Create Automation Form */}
          <form
            onSubmit={handleCreate}
            className="space-y-3 self-start rounded-2xl border border-slate-800 bg-slate-900/60 p-4"
          >
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              <Plus className="h-4 w-4 text-indigo-400" />
              <span>New Automation / Wait</span>
            </div>

            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Name (e.g. Receipt Scan)"
              disabled={member.role === 'kiosk'}
              className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            />

            <div className="grid grid-cols-2 gap-2">
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as AutomationKind)}
                disabled={member.role === 'kiosk'}
                className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              >
                <option value="event">Event Trigger</option>
                <option value="wait">Deadline Wait (--once --by)</option>
                <option value="cron">Cron Schedule</option>
              </select>

              <select
                value={botId}
                onChange={(e) => setBotId(e.target.value)}
                disabled={member.role === 'kiosk'}
                className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              >
                {spaceBots.map((b) => (
                  <option key={b.manifest.id} value={b.manifest.id}>
                    {b.manifest.name}
                  </option>
                ))}
              </select>
            </div>

            {(kind === 'event' || kind === 'wait') && (
              <select
                value={triggerEvent}
                onChange={(e) => setTriggerEvent(e.target.value as HubEventName)}
                disabled={member.role === 'kiosk'}
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              >
                {HUB_EVENT_OPTIONS.map((ev) => (
                  <option key={ev} value={ev}>
                    {ev}
                  </option>
                ))}
              </select>
            )}

            {kind === 'cron' && (
              <input
                type="text"
                value={cronExpr}
                onChange={(e) => setCronExpr(e.target.value)}
                placeholder="0 9 * * 0 or @every 30m"
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              />
            )}

            {kind === 'wait' && (
              <label className="block space-y-1 text-[11px] text-slate-400">
                <span>Deadline (--by)</span>
                <input
                  type="datetime-local"
                  value={deadlineAt}
                  onChange={(e) => setDeadlineAt(e.target.value)}
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </label>
            )}

            <textarea
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Bot prompt to execute within EffectiveSpaces…"
              disabled={member.role === 'kiosk'}
              className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
            />

            {kind !== 'wait' && (
              <label className="flex items-center gap-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={once}
                  onChange={(e) => setOnce(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-950 text-indigo-500"
                />
                <span>Run once and auto-disable (--once)</span>
              </label>
            )}

            <button
              type="submit"
              disabled={creating || member.role === 'kiosk' || !name.trim() || !prompt.trim()}
              className="w-full rounded-lg bg-indigo-600 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
            >
              {creating ? 'Creating…' : 'Create Automation'}
            </button>
          </form>
        </section>

        {/* Section 3: Recent Automation Runs */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
          <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-slate-400">
            Recent Automation Runs ({runs.length})
          </h2>
          {runs.length === 0 ? (
            <div className="text-xs text-slate-500">No automation runs recorded yet in {activeSpaceId}.</div>
          ) : (
            <div className="space-y-2">
              {runs.slice(0, 10).map((run) => (
                <div
                  key={run.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <span className="font-mono text-indigo-300">{run.botId}</span>
                    <span className="mx-1.5 text-slate-600">·</span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                      triggered_by: {run.triggeredBy}
                    </span>
                    <p className="mt-1 truncate text-slate-300">{run.output}</p>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      run.status === 'succeeded'
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'bg-rose-500/20 text-rose-300'
                    }`}
                  >
                    {run.status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
