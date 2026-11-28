import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRightLeft,
  Calendar,
  Fingerprint,
  FolderInput,
  Home,
  Lock,
  Plug,
  RefreshCw,
  Send,
  Shield,
  Trash2,
} from 'lucide-react';
import type {
  ConnectorId,
  ConnectorInvocationResult,
  FamilyMember,
  HouseholdItem,
  InterBotMessageRecord,
  MaskedConnectorStatus,
  SpaceId,
} from '@family-os/shared';
import { hubClient, type BotRosterEntry } from '../api/hubClient';

interface ConnectorsHandoffsPanelProps {
  member: FamilyMember;
  activeSpaceId: SpaceId;
  bots: BotRosterEntry[];
  items: HouseholdItem[];
  onRefreshItems: () => Promise<void> | void;
}

const CONNECTOR_ICONS: Record<ConnectorId, React.ComponentType<{ className?: string }>> = {
  calendar: Calendar,
  'home-assistant': Home,
  'local-inbox': FolderInput,
};

export const ConnectorsHandoffsPanel: React.FC<ConnectorsHandoffsPanelProps> = ({
  member,
  activeSpaceId,
  bots,
  items,
  onRefreshItems,
}) => {
  const isParent = member.role === 'parent';
  const [connectors, setConnectors] = useState<MaskedConnectorStatus[]>([]);
  const [handoffs, setHandoffs] = useState<InterBotMessageRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Connector setup drafts (parents-only)
  const [baseUrls, setBaseUrls] = useState<Record<string, string>>({});
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [watchDir, setWatchDir] = useState('');
  const [targetSpaceId, setTargetSpaceId] = useState<SpaceId>('family:parents');

  // Gateway invocation test bench
  const accessibleBots = useMemo(() => bots.filter((b) => b.accessible), [bots]);
  const [invokeBotId, setInvokeBotId] = useState<string>(
    accessibleBots[0]?.manifest.id ?? 'scheduler'
  );
  const [invokeConnectorId, setInvokeConnectorId] = useState<ConnectorId>('calendar');
  const [invokeToolName, setInvokeToolName] = useState<string>('list_events');
  const [verifiedWithPin, setVerifiedWithPin] = useState(false);
  const [invokeResult, setInvokeResult] = useState<ConnectorInvocationResult | null>(null);

  // Inter-bot handoff composer
  const [fromBotId, setFromBotId] = useState<string>('scheduler');
  const [toBotId, setToBotId] = useState<string>('home-chef');
  const [linkedItemId, setLinkedItemId] = useState<string>('');
  const [handoffSubject, setHandoffSubject] = useState('Coordinate dinner & schedule');
  const [handoffBody, setHandoffBody] = useState(
    'Plan a quick meal around Wednesday 4:30 PM soccer pickup.'
  );
  const [sendingHandoff, setSendingHandoff] = useState(false);

  useEffect(() => {
    if (
      accessibleBots.length > 0 &&
      !accessibleBots.some((b) => b.manifest.id === invokeBotId)
    ) {
      setInvokeBotId(accessibleBots[0]!.manifest.id);
    }
  }, [accessibleBots, invokeBotId]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const messages = await hubClient.listOrchestrationMessages(member.id, activeSpaceId);
      setHandoffs(messages);

      if (isParent) {
        const connList = await hubClient.listConnectors(member.id);
        setConnectors(connList);
        const nextUrls: Record<string, string> = {};
        for (const c of connList) {
          nextUrls[c.id] = c.baseUrl;
          if (c.id === 'local-inbox') {
            setWatchDir(c.watchDir ?? '');
            if (c.targetSpaceId) setTargetSpaceId(c.targetSpaceId);
          }
        }
        setBaseUrls(nextUrls);
      } else {
        setConnectors([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load connectors.');
    } finally {
      setLoading(false);
    }
  }, [member.id, activeSpaceId, isParent]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSaveConnector = async (connectorId: ConnectorId) => {
    setFeedback(null);
    setError(null);
    try {
      const updated = await hubClient.saveConnector(member.id, {
        connectorId,
        enabled: true,
        baseUrl: baseUrls[connectorId]?.trim() || undefined,
        apiToken: tokens[connectorId]?.trim() || undefined,
        watchDir: connectorId === 'local-inbox' ? watchDir.trim() || undefined : undefined,
        targetSpaceId: connectorId === 'local-inbox' ? targetSpaceId : undefined,
      });
      setTokens((prev) => ({ ...prev, [connectorId]: '' }));
      setConnectors((prev) => prev.map((c) => (c.id === connectorId ? updated : c)));
      setFeedback(`Saved encrypted configuration for "${connectorId}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save connector.');
    }
  };

  const handleDeleteConnector = async (connectorId: ConnectorId) => {
    setFeedback(null);
    setError(null);
    try {
      const next = await hubClient.deleteConnector(member.id, connectorId);
      setConnectors(next);
      setFeedback(`Removed credentials for "${connectorId}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete connector.');
    }
  };

  const handleInvoke = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setError(null);
    try {
      const args: Record<string, unknown> = {};
      if (invokeConnectorId === 'home-assistant' && invokeToolName.includes('.')) {
        const domain = invokeToolName.split('.', 1)[0]!;
        args.entity_id =
          domain === 'lock'
            ? 'lock.front_door'
            : domain === 'climate'
              ? 'climate.main_thermostat'
              : domain === 'alarm_control_panel'
                ? 'alarm_control_panel.home_security'
                : 'light.living_room';
      }
      const res = await hubClient.invokeConnectorTool(
        member.id,
        invokeBotId,
        activeSpaceId,
        invokeConnectorId,
        invokeToolName,
        args,
        verifiedWithPin
      );
      setInvokeResult(res);
      if (res.approvalItem) {
        await onRefreshItems();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Connector invocation failed.');
    }
  };

  const handleSendHandoff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!handoffSubject.trim() || !handoffBody.trim()) return;
    setSendingHandoff(true);
    setFeedback(null);
    setError(null);
    try {
      const res = await hubClient.sendOrchestrationMessage(member.id, {
        fromBotId,
        toBotId,
        spaceId: activeSpaceId,
        subject: handoffSubject.trim(),
        body: handoffBody.trim(),
        itemId: linkedItemId || undefined,
      });
      setFeedback(
        `Handoff ${res.message.fromBotId} → ${res.message.toBotId} completed (on_behalf_of=${res.message.onBehalfOfMemberId}, depth=${res.message.depth}).`
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Inter-bot handoff denied.');
      await loadAll();
    } finally {
      setSendingHandoff(false);
    }
  };

  const botAttenuations = useMemo(() => {
    const badges: Array<{ botId: string; connector: string; rules: string[] }> = [];
    for (const entry of bots) {
      for (const c of entry.manifest.connectors) {
        const pairs = Object.entries(c.attenuation).map(([k, v]) => `${k}: ${v}`);
        if (pairs.length > 0) {
          badges.push({
            botId: entry.manifest.id,
            connector: c.connector,
            rules: pairs,
          });
        }
      }
    }
    return badges;
  }, [bots]);

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-5xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
              <Plug className="h-3.5 w-3.5" />
              <span>Token-Isolated MCP Gateway & ACL-Propagating Handoffs</span>
            </div>
            <h1 className="mt-2 text-lg font-semibold text-white">
              Connectors & Inter-Bot Orchestration
            </h1>
            <p className="text-xs text-slate-400">
              Secrets stay encrypted inside <code className="font-mono">SecretStore</code>;
              scope attenuations and <code className="font-mono">on_behalf_of</code> ACLs are enforced at the gateway.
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

        {/* Active Bot Manifest Attenuation Badges */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900/50 p-4">
          <div className="mb-2.5 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
            <Shield className="h-4 w-4 text-amber-400" />
            <span>Gateway Scope Attenuation Policies (bot.yaml)</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {botAttenuations.map((b) => (
              <div
                key={`${b.botId}-${b.connector}`}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 text-[11px]"
              >
                <span className="font-mono text-indigo-300">{b.botId}</span>
                <span className="text-slate-600">/</span>
                <span className="text-slate-300">{b.connector}:</span>
                <span className="font-mono text-amber-300">{b.rules.join(', ')}</span>
              </div>
            ))}
          </div>
        </section>

        {/* Parents-Only Connector Setup */}
        {!isParent ? (
          <div className="flex items-center gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200">
            <Lock className="h-5 w-5 shrink-0 text-amber-400" />
            <div>
              <strong>Parents-Only Connector Credentials:</strong> Viewing or configuring
              connector OAuth tokens & folder watchers requires a Parent profile (HTTP 403
              enforced). You can still test permitted scoped invocations below.
            </div>
          </div>
        ) : (
          <section className="grid gap-4 md:grid-cols-3">
            {connectors.map((c) => {
              const Icon = CONNECTOR_ICONS[c.id];
              return (
                <div
                  key={c.id}
                  className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-slate-900/60 p-4"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-slate-800 text-indigo-300">
                        <Icon className="h-4 w-4" />
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300">
                          {c.mode}
                        </span>
                        {c.configured && (
                          <button
                            type="button"
                            onClick={() => void handleDeleteConnector(c.id)}
                            className="rounded p-1 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                            title="Remove connector config"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    <h2 className="mt-2.5 text-sm font-semibold text-white">{c.name}</h2>
                    <p className="mt-1 text-[11px] text-slate-400">{c.description}</p>

                    <div className="mt-2 flex flex-wrap gap-1">
                      {c.attenuationBadges.map((badge) => (
                        <span
                          key={badge}
                          className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300"
                        >
                          {badge}
                        </span>
                      ))}
                    </div>

                    {c.maskedToken && (
                      <div className="mt-2 font-mono text-[10px] text-emerald-300">
                        Token: {c.maskedToken}
                      </div>
                    )}
                  </div>

                  <div className="mt-3 space-y-2 text-xs">
                    {c.id === 'local-inbox' ? (
                      <>
                        <input
                          type="text"
                          value={watchDir}
                          onChange={(e) => setWatchDir(e.target.value)}
                          placeholder="Local watch folder path…"
                          className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-[11px] text-slate-100"
                        />
                        <input
                          type="text"
                          value={targetSpaceId}
                          onChange={(e) => setTargetSpaceId(e.target.value as SpaceId)}
                          placeholder="family:parents"
                          className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-[11px] text-slate-100"
                        />
                      </>
                    ) : (
                      <>
                        <input
                          type="text"
                          value={baseUrls[c.id] ?? c.baseUrl}
                          onChange={(e) =>
                            setBaseUrls((prev) => ({ ...prev, [c.id]: e.target.value }))
                          }
                          placeholder="Endpoint URL"
                          className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-[11px] text-slate-100"
                        />
                        <input
                          type="password"
                          value={tokens[c.id] ?? ''}
                          onChange={(e) =>
                            setTokens((prev) => ({ ...prev, [c.id]: e.target.value }))
                          }
                          placeholder={c.configured ? 'Rotate secret token…' : 'Bearer / API token…'}
                          className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-[11px] text-slate-100"
                        />
                      </>
                    )}

                    <button
                      type="button"
                      onClick={() => void handleSaveConnector(c.id)}
                      className="w-full rounded-lg bg-indigo-600 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
                    >
                      Save Encrypted Config
                    </button>
                  </div>
                </div>
              );
            })}
          </section>
        )}

        {/* Scoped Tool Invocation & Inter-Bot Handoffs */}
        <section className="grid gap-5 lg:grid-cols-2">
          {/* Connector Gateway Test Bench */}
          <form
            onSubmit={handleInvoke}
            className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-4"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <Shield className="h-4 w-4 text-emerald-400" />
                <span>Invoke Scoped Connector Tool</span>
              </div>
              <span className="font-mono text-[10px] text-slate-400">{activeSpaceId}</span>
            </div>

            <div className="grid grid-cols-3 gap-2 text-xs">
              <select
                value={invokeBotId}
                onChange={(e) => setInvokeBotId(e.target.value)}
                className="rounded-lg border border-slate-800 bg-slate-950 px-2 py-1.5 text-slate-100"
              >
                {accessibleBots.map((b) => (
                  <option key={b.manifest.id} value={b.manifest.id}>
                    {b.manifest.id}
                  </option>
                ))}
              </select>

              <select
                value={invokeConnectorId}
                onChange={(e) => {
                  const next = e.target.value as ConnectorId;
                  setInvokeConnectorId(next);
                  setInvokeToolName(
                    next === 'calendar'
                      ? 'list_events'
                      : next === 'home-assistant'
                        ? 'light.turn_on'
                        : 'status'
                  );
                }}
                className="rounded-lg border border-slate-800 bg-slate-950 px-2 py-1.5 text-slate-100"
              >
                <option value="calendar">calendar</option>
                <option value="home-assistant">home-assistant</option>
                <option value="local-inbox">local-inbox</option>
              </select>

              <select
                value={invokeToolName}
                onChange={(e) => setInvokeToolName(e.target.value)}
                className="rounded-lg border border-slate-800 bg-slate-950 px-2 py-1.5 font-mono text-slate-100"
              >
                {invokeConnectorId === 'calendar' && (
                  <>
                    <option value="list_events">list_events</option>
                    <option value="check_conflicts">check_conflicts</option>
                  </>
                )}
                {invokeConnectorId === 'home-assistant' && (
                  <>
                    <option value="get_states">get_states</option>
                    <option value="light.turn_on">light.turn_on (T1)</option>
                    <option value="climate.set_temperature">climate.set_temperature (T1)</option>
                    <option value="lock.unlock">lock.unlock (T3)</option>
                    <option value="alarm_control_panel.alarm_disarm">alarm_disarm (T3)</option>
                  </>
                )}
                {invokeConnectorId === 'local-inbox' && (
                  <>
                    <option value="status">status</option>
                    <option value="scan_now">scan_now</option>
                  </>
                )}
              </select>
            </div>

            {isParent && (
              <label className="flex items-center gap-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={verifiedWithPin}
                  onChange={(e) => setVerifiedWithPin(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-950 text-indigo-500"
                />
                <Fingerprint className="h-3.5 w-3.5 text-amber-400" />
                <span>Verify with PIN / Biometric (Tier 3)</span>
              </label>
            )}

            <button
              type="submit"
              className="w-full rounded-lg bg-slate-800 py-2 text-xs font-medium text-white hover:bg-indigo-600"
            >
              Execute via Gateway
            </button>

            {invokeResult && (
              <div className="space-y-1.5 rounded-xl border border-slate-800 bg-slate-950 p-3 text-[11px]">
                <div className="flex items-center justify-between">
                  <span
                    className={`font-semibold ${
                      invokeResult.outcome === 'allowed'
                        ? 'text-emerald-300'
                        : invokeResult.outcome === 'pending_approval'
                          ? 'text-amber-300'
                          : 'text-rose-300'
                    }`}
                  >
                    {invokeResult.outcome.toUpperCase()} (Tier {invokeResult.riskTier})
                  </span>
                  {invokeResult.attenuated && (
                    <span className="font-mono text-amber-300">
                      {invokeResult.appliedAttenuations.join(', ')}
                    </span>
                  )}
                </div>
                <p className="text-slate-300">{invokeResult.reason}</p>
                {invokeResult.data !== undefined && (
                  <pre className="max-h-40 overflow-auto rounded bg-slate-900 p-2 font-mono text-[10px] text-slate-300">
                    {JSON.stringify(invokeResult.data, null, 2)}
                  </pre>
                )}
              </div>
            )}
          </form>

          {/* Inter-Bot Orchestration Handoffs */}
          <div className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <ArrowRightLeft className="h-4 w-4 text-sky-400" />
                <span>ACL-Propagating Inter-Bot Handoffs</span>
              </div>
              <span className="font-mono text-[10px] text-indigo-300">
                on_behalf_of: {member.id}
              </span>
            </div>

            <form onSubmit={handleSendHandoff} className="space-y-2 text-xs">
              <div className="grid grid-cols-2 gap-2">
                <select
                  value={fromBotId}
                  onChange={(e) => setFromBotId(e.target.value)}
                  className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-slate-100"
                >
                  {bots.map((b) => (
                    <option key={b.manifest.id} value={b.manifest.id}>
                      from: {b.manifest.id}
                    </option>
                  ))}
                </select>
                <select
                  value={toBotId}
                  onChange={(e) => setToBotId(e.target.value)}
                  className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-slate-100"
                >
                  {bots.map((b) => (
                    <option key={b.manifest.id} value={b.manifest.id}>
                      to: {b.manifest.id}
                    </option>
                  ))}
                </select>
              </div>

              <select
                value={linkedItemId}
                onChange={(e) => setLinkedItemId(e.target.value)}
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-slate-100"
              >
                <option value="">No linked item</option>
                {items.map((it) => (
                  <option key={it.id} value={it.id}>
                    Link item: {it.title}
                  </option>
                ))}
              </select>

              <input
                type="text"
                value={handoffSubject}
                onChange={(e) => setHandoffSubject(e.target.value)}
                placeholder="Handoff subject"
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-slate-100"
              />
              <textarea
                rows={2}
                value={handoffBody}
                onChange={(e) => setHandoffBody(e.target.value)}
                placeholder="Handoff instructions…"
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-slate-100"
              />
              <button
                type="submit"
                disabled={sendingHandoff}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-indigo-600 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                <span>{sendingHandoff ? 'Delegating…' : 'Send ACL-Scoped Handoff'}</span>
              </button>
            </form>

            <div className="max-h-56 space-y-2 overflow-y-auto pt-1">
              {handoffs.length === 0 ? (
                <div className="text-xs text-slate-500">
                  No inter-bot handoffs recorded in {activeSpaceId} yet.
                </div>
              ) : (
                handoffs.map((msg) => (
                  <div
                    key={msg.id}
                    className="rounded-xl border border-slate-800 bg-slate-950/70 p-2.5 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-indigo-300">
                        {msg.fromBotId} → {msg.toBotId} (depth {msg.depth})
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          msg.status === 'completed'
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : 'bg-rose-500/20 text-rose-300'
                        }`}
                      >
                        {msg.status}
                      </span>
                    </div>
                    <div className="mt-1 font-medium text-slate-200">{msg.subject}</div>
                    {msg.responseBody && (
                      <p className="mt-1 line-clamp-2 text-slate-400">{msg.responseBody}</p>
                    )}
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
