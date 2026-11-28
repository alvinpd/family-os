import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Cpu,
  KeyRound,
  Lock,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type {
  ConfigurableProviderName,
  FamilyMember,
  MaskedProviderStatus,
  NetworkSettings,
  PairedDevice,
  UsageSummaryResponse,
} from '@family-os/shared';
import {
  hubClient,
  type CreatedPairingInviteResponse,
} from '../api/hubClient';

interface SettingsPairingPanelProps {
  activeMember: FamilyMember;
  members: FamilyMember[];
}

const PROVIDER_META: Record<
  ConfigurableProviderName,
  { title: string; subtitle: string; requiresKey: boolean; placeholderKey: string }
> = {
  anthropic: {
    title: 'Anthropic Claude',
    subtitle: 'Messages API (claude-sonnet-4, claude-3-5-haiku)',
    requiresKey: true,
    placeholderKey: 'sk-ant-api03-...',
  },
  openai: {
    title: 'OpenAI',
    subtitle: 'Chat Completions API (gpt-4o, gpt-4o-mini)',
    requiresKey: true,
    placeholderKey: 'sk-proj-...',
  },
  gemini: {
    title: 'Google Gemini',
    subtitle: 'GenerateContent API (gemini-2.5-flash, gemini-2.5-pro)',
    requiresKey: true,
    placeholderKey: 'AIza...',
  },
  ollama: {
    title: 'Ollama (Local Private AI)',
    subtitle: 'Local inference for local_only bots (zero cloud traffic)',
    requiresKey: false,
    placeholderKey: '',
  },
};

export const SettingsPairingPanel: React.FC<SettingsPairingPanelProps> = ({
  activeMember,
  members,
}) => {
  const [providers, setProviders] = useState<MaskedProviderStatus[]>([]);
  const [usage, setUsage] = useState<UsageSummaryResponse | null>(null);
  const [network, setNetwork] = useState<NetworkSettings | null>(null);
  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Per-provider draft inputs
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [urlDrafts, setUrlDrafts] = useState<Record<string, string>>({});
  const [modelDrafts, setModelDrafts] = useState<Record<string, string>>({});
  const [savingProvider, setSavingProvider] = useState<string | null>(null);

  // QR Pairing state
  const [pairMemberId, setPairMemberId] = useState<string>(
    members.find((m) => m.id !== activeMember.id)?.id ?? activeMember.id
  );
  const [deviceLabel, setDeviceLabel] = useState<string>("Maya's Phone");
  const [activeInvite, setActiveInvite] = useState<CreatedPairingInviteResponse | null>(null);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [togglingLan, setTogglingLan] = useState(false);

  const isParent = activeMember.role === 'parent';

  const loadAll = useCallback(async () => {
    if (!isParent) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [provList, usageRes, netRes, devList] = await Promise.all([
        hubClient.getProviders(activeMember.id),
        hubClient.getUsageSummary(activeMember.id),
        hubClient.getNetworkSettings(activeMember.id),
        hubClient.listPairedDevices(activeMember.id),
      ]);
      setProviders(provList);
      setUsage(usageRes);
      setNetwork(netRes);
      setDevices(devList);

      const nextUrls: Record<string, string> = {};
      const nextModels: Record<string, string> = {};
      for (const p of provList) {
        nextUrls[p.provider] = p.baseUrl;
        nextModels[p.provider] = p.defaultModel;
      }
      setUrlDrafts(nextUrls);
      setModelDrafts(nextModels);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load parent settings.');
    } finally {
      setLoading(false);
    }
  }, [activeMember.id, isParent]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  if (!isParent) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div className="max-w-md rounded-2xl border border-amber-500/30 bg-amber-500/10 p-6 text-center">
          <Lock className="mx-auto h-8 w-8 text-amber-400" />
          <h2 className="mt-3 text-sm font-semibold text-amber-100">
            Parents-Only Settings & Device Pairing
          </h2>
          <p className="mt-1.5 text-xs leading-relaxed text-amber-200/80">
            Encrypted LLM API keys, LAN sharing, and QR pairing codes are restricted to Parent
            profiles (HTTP 403 enforced by the hub). Switch to Mom or Dad in the top bar.
          </p>
        </div>
      </div>
    );
  }

  const handleSaveProvider = async (provider: ConfigurableProviderName) => {
    setSavingProvider(provider);
    setFeedback(null);
    setError(null);
    try {
      const saved = await hubClient.saveProvider(activeMember.id, provider, {
        apiKey: keyDrafts[provider]?.trim() || undefined,
        baseUrl: urlDrafts[provider]?.trim() || undefined,
        defaultModel: modelDrafts[provider]?.trim() || undefined,
        enabled: true,
      });
      setProviders((prev) => prev.map((p) => (p.provider === provider ? saved : p)));
      setKeyDrafts((prev) => ({ ...prev, [provider]: '' }));
      setFeedback(`Encrypted and saved ${PROVIDER_META[provider].title} configuration.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to save ${provider}.`);
    } finally {
      setSavingProvider(null);
    }
  };

  const handleDeleteProvider = async (provider: ConfigurableProviderName) => {
    setSavingProvider(provider);
    setFeedback(null);
    setError(null);
    try {
      const updated = await hubClient.deleteProvider(activeMember.id, provider);
      setProviders(updated);
      setFeedback(`Removed ${PROVIDER_META[provider].title} credentials from encrypted vault.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to remove ${provider}.`);
    } finally {
      setSavingProvider(null);
    }
  };

  const handleToggleLan = async () => {
    if (!network) return;
    setTogglingLan(true);
    setFeedback(null);
    setError(null);
    try {
      const updated = await hubClient.setLanSharing(
        activeMember.id,
        !network.lanSharingEnabled
      );
      setNetwork(updated);
      setActiveInvite(null);
      setFeedback(
        updated.lanSharingEnabled
          ? `LAN Sharing enabled on 0.0.0.0:${updated.port} (Pairing URL: ${updated.pairingBaseUrl}).`
          : `Switched back to Local-Only mode (127.0.0.1:${updated.port}).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update LAN sharing.');
    } finally {
      setTogglingLan(false);
    }
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deviceLabel.trim()) return;
    setCreatingInvite(true);
    setFeedback(null);
    setError(null);
    try {
      const invite = await hubClient.createPairingInvite(
        activeMember.id,
        pairMemberId,
        deviceLabel.trim()
      );
      setActiveInvite(invite);
      setFeedback(`Generated 10-minute single-use QR invite for ${deviceLabel.trim()}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create pairing invite.');
    } finally {
      setCreatingInvite(false);
    }
  };

  const handleRevokeDevice = async (device: PairedDevice) => {
    setFeedback(null);
    setError(null);
    try {
      const revoked = await hubClient.revokePairedDevice(activeMember.id, device.id);
      setDevices((prev) => prev.map((d) => (d.id === revoked.id ? revoked : d)));
      setFeedback(`Revoked "${device.deviceLabel}" immediately (HTTP & WebSocket disconnected).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke device.');
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-5xl space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-indigo-400" />
              <h1 className="text-lg font-semibold text-white">
                Parents Settings, Encrypted AI Vault & QR Pairing
              </h1>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              API keys are encrypted at rest with AES-256-GCM in{' '}
              <code className="font-mono text-slate-300">~/.family-os/secrets.enc.json</code> and
              never returned in plaintext.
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

        {/* Section 1: AI Providers Vault */}
        <section className="space-y-3">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
            <KeyRound className="h-4 w-4 text-indigo-400" />
            <span>AI Providers (Encrypted Secret Store)</span>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            {providers.map((prov) => {
              const meta = PROVIDER_META[prov.provider];
              const isSaving = savingProvider === prov.provider;
              return (
                <div
                  key={prov.provider}
                  className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-semibold text-white">{meta.title}</h3>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                            prov.configured
                              ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30'
                              : 'bg-slate-800 text-slate-400'
                          }`}
                        >
                          {prov.configured ? 'Configured' : 'Mock Fallback'}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-slate-400">{meta.subtitle}</p>
                    </div>

                    {prov.configured && (
                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() => void handleDeleteProvider(prov.provider)}
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                        title={`Remove ${meta.title}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  {prov.maskedKey && (
                    <div className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 font-mono text-[11px] text-emerald-300">
                      <CheckCircle2 className="h-3 w-3" />
                      <span>Stored key: {prov.maskedKey}</span>
                    </div>
                  )}

                  <div className="mt-3 space-y-2 text-xs">
                    {meta.requiresKey && (
                      <input
                        type="password"
                        value={keyDrafts[prov.provider] ?? ''}
                        onChange={(e) =>
                          setKeyDrafts((prev) => ({ ...prev, [prov.provider]: e.target.value }))
                        }
                        placeholder={
                          prov.configured
                            ? 'Enter new API key to rotate…'
                            : meta.placeholderKey
                        }
                        className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                      />
                    )}
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        value={urlDrafts[prov.provider] ?? prov.baseUrl}
                        onChange={(e) =>
                          setUrlDrafts((prev) => ({ ...prev, [prov.provider]: e.target.value }))
                        }
                        placeholder="Base URL"
                        className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-[11px] text-slate-200 focus:border-indigo-500 focus:outline-none"
                      />
                      <input
                        type="text"
                        value={modelDrafts[prov.provider] ?? prov.defaultModel}
                        onChange={(e) =>
                          setModelDrafts((prev) => ({
                            ...prev,
                            [prov.provider]: e.target.value,
                          }))
                        }
                        placeholder="Default model"
                        className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-[11px] text-slate-200 focus:border-indigo-500 focus:outline-none"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={isSaving}
                      onClick={() => void handleSaveProvider(prov.provider)}
                      className="w-full rounded-lg bg-indigo-600 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
                    >
                      {isSaving ? 'Encrypting…' : `Save ${meta.title}`}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Section 2: LAN Sharing & QR Device Pairing */}
        <section className="grid gap-5 lg:grid-cols-2">
          {/* LAN Sharing + Invite Generator */}
          <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                {network?.lanSharingEnabled ? (
                  <Wifi className="h-4 w-4 text-emerald-400" />
                ) : (
                  <WifiOff className="h-4 w-4 text-slate-400" />
                )}
                <h2 className="text-sm font-semibold text-white">LAN Sharing & QR Pairing</h2>
              </div>

              <button
                type="button"
                disabled={togglingLan || !network}
                onClick={() => void handleToggleLan()}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  network?.lanSharingEnabled
                    ? 'bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-500/40 hover:bg-emerald-500/30'
                    : 'bg-slate-800 text-slate-200 hover:bg-slate-700'
                }`}
              >
                {network?.lanSharingEnabled ? 'LAN Shared (0.0.0.0)' : 'Local-Only (127.0.0.1)'}
              </button>
            </div>

            {network && (
              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-[11px] text-slate-300">
                <div>
                  Bind mode:{' '}
                  <span className="font-mono text-indigo-300">{network.bindMode}</span> (
                  <span className="font-mono">{network.host}:{network.port}</span>)
                </div>
                <div className="mt-1">
                  Mobile PWA Base URL:{' '}
                  <span className="font-mono text-emerald-300">{network.pairingBaseUrl}/mobile</span>
                </div>
              </div>
            )}

            <form onSubmit={handleCreateInvite} className="space-y-3">
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="block space-y-1 text-[11px] text-slate-400">
                  <span>Family Member / Kiosk</span>
                  <select
                    value={pairMemberId}
                    onChange={(e) => setPairMemberId(e.target.value)}
                    className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  >
                    {members.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.displayName} ({m.role})
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block space-y-1 text-[11px] text-slate-400">
                  <span>Device Label</span>
                  <input
                    type="text"
                    value={deviceLabel}
                    onChange={(e) => setDeviceLabel(e.target.value)}
                    placeholder="e.g. Maya's iPhone"
                    className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  />
                </label>
              </div>

              <button
                type="submit"
                disabled={creatingInvite || !deviceLabel.trim()}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                <QrCode className="h-4 w-4" />
                <span>{creatingInvite ? 'Generating QR…' : 'Generate QR Pairing Card'}</span>
              </button>
            </form>

            {activeInvite && (
              <div className="rounded-xl border border-indigo-500/30 bg-slate-950 p-4">
                <div className="flex flex-col items-center gap-3 sm:flex-row">
                  <div
                    className="h-40 w-40 shrink-0 overflow-hidden rounded-xl bg-white p-1.5 shadow"
                    dangerouslySetInnerHTML={{ __html: activeInvite.qrSvg }}
                  />
                  <div className="min-w-0 flex-1 space-y-1.5 text-xs">
                    <div className="font-semibold text-white">
                      {activeInvite.invite.deviceLabel} →{' '}
                      <span className="text-indigo-300">{activeInvite.invite.memberId}</span>
                    </div>
                    <div className="text-[11px] text-slate-400">
                      Single-use code (expires{' '}
                      {new Date(activeInvite.invite.expiresAt).toLocaleTimeString()}):
                    </div>
                    <div className="rounded-lg bg-slate-900 px-2.5 py-1.5 font-mono text-sm font-bold tracking-wider text-emerald-300">
                      {activeInvite.code}
                    </div>
                    <div className="truncate font-mono text-[10px] text-slate-400">
                      {activeInvite.pairingUrl}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Paired Devices List */}
          <div className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
            <div className="flex items-center gap-2">
              <Smartphone className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-semibold text-white">
                Paired Devices ({devices.filter((d) => !d.revokedAt).length} active)
              </h2>
            </div>

            {devices.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
                No phones, tablets, or kiosks paired yet. Generate a QR Pairing Card to add one.
              </div>
            ) : (
              <div className="space-y-2">
                {devices.map((dev) => {
                  const isRevoked = Boolean(dev.revokedAt);
                  return (
                    <div
                      key={dev.id}
                      className={`flex items-center justify-between gap-3 rounded-xl border p-3 text-xs ${
                        isRevoked
                          ? 'border-slate-800/60 bg-slate-950/40 opacity-60'
                          : 'border-slate-800 bg-slate-950/80'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-semibold text-slate-100">
                            {dev.deviceLabel}
                          </span>
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300">
                            {dev.memberId}
                          </span>
                        </div>
                        <div className="mt-0.5 text-[10px] text-slate-500">
                          {isRevoked
                            ? `Revoked ${new Date(dev.revokedAt!).toLocaleString()}`
                            : `Last seen: ${dev.lastSeenAt ? new Date(dev.lastSeenAt).toLocaleString() : 'Never'}`}
                        </div>
                      </div>

                      {!isRevoked ? (
                        <button
                          type="button"
                          onClick={() => void handleRevokeDevice(dev)}
                          className="shrink-0 rounded-lg bg-rose-500/15 px-2.5 py-1 text-[11px] font-medium text-rose-300 ring-1 ring-rose-500/30 hover:bg-rose-500/25"
                        >
                          Revoke
                        </button>
                      ) : (
                        <span className="text-[10px] font-medium text-rose-400">Revoked</span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Section 3: Per-Bot Token Usage Summary */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-emerald-400" />
              <h2 className="text-sm font-semibold text-white">Per-Bot Token Usage</h2>
            </div>
            {usage && (
              <div className="flex items-center gap-3 text-xs text-slate-400">
                <span>
                  Requests: <strong className="text-slate-100">{usage.totalRequests}</strong>
                </span>
                <span>
                  Tokens: <strong className="text-slate-100">{usage.totalTokens.toLocaleString()}</strong>
                </span>
              </div>
            )}
          </div>

          {!usage || usage.bots.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-800 p-5 text-center text-xs text-slate-400">
              No LLM requests recorded yet. Send a chat message to any bot to log usage.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                  <tr>
                    <th className="py-2 pr-3">Bot</th>
                    <th className="py-2 pr-3">Requests</th>
                    <th className="py-2 pr-3">Prompt Tokens</th>
                    <th className="py-2 pr-3">Completion</th>
                    <th className="py-2 pr-3">Total Tokens</th>
                    <th className="py-2">Providers</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 text-slate-200">
                  {usage.bots.map((row) => (
                    <tr key={row.botId}>
                      <td className="py-2 pr-3 font-mono text-indigo-300">
                        <span className="inline-flex items-center gap-1.5">
                          <Cpu className="h-3.5 w-3.5" />
                          {row.botId}
                        </span>
                      </td>
                      <td className="py-2 pr-3">{row.requestCount}</td>
                      <td className="py-2 pr-3">{row.promptTokens.toLocaleString()}</td>
                      <td className="py-2 pr-3">{row.completionTokens.toLocaleString()}</td>
                      <td className="py-2 pr-3 font-semibold">{row.totalTokens.toLocaleString()}</td>
                      <td className="py-2 font-mono text-[11px] text-slate-400">
                        {Object.entries(row.providers)
                          .map(([p, c]) => `${p} (${c})`)
                          .join(', ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
