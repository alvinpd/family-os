import React, { useCallback, useEffect, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  Clock,
  FolderSync,
  HardDriveDownload,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import type { BackupStatusResponse, FamilyMember } from '@family-os/shared';
import { hubClient } from '../api/hubClient';

interface BackupPanelProps {
  activeMember: FamilyMember;
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const BackupPanel: React.FC<BackupPanelProps> = ({ activeMember }) => {
  const [status, setStatus] = useState<BackupStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [targetDir, setTargetDir] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [cronExpr, setCronExpr] = useState('0 2 * * *');
  const [retentionCount, setRetentionCount] = useState(7);
  const [scheduledPassphrase, setScheduledPassphrase] = useState('');

  const [manualPassphrase, setManualPassphrase] = useState('');
  const [restorePath, setRestorePath] = useState('');
  const [restorePassphrase, setRestorePassphrase] = useState('');

  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isParent = activeMember.role === 'parent';

  const loadStatus = useCallback(async () => {
    if (!isParent) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const next = await hubClient.getBackupStatus(activeMember.id);
      setStatus(next);
      setTargetDir(next.config.targetDir);
      setEnabled(next.config.enabled);
      setCronExpr(next.config.cronExpr);
      setRetentionCount(next.config.retentionCount);
      if (!restorePath && next.archives[0]) {
        setRestorePath(next.archives[0].archivePath);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load backup status.');
    } finally {
      setLoading(false);
    }
  }, [activeMember.id, isParent, restorePath]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  if (!isParent) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div className="max-w-md rounded-2xl border border-amber-500/30 bg-amber-500/10 p-6 text-center">
          <Lock className="mx-auto h-8 w-8 text-amber-400" />
          <h2 className="mt-3 text-sm font-semibold text-amber-100">
            Parents-Only Encrypted Backup & Restore
          </h2>
          <p className="mt-1.5 text-xs text-amber-200/80">
            Full household archives contain all Spaces and secrets. Only Parents can run or restore
            encrypted backups.
          </p>
        </div>
      </div>
    );
  }

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy('config');
    setFeedback(null);
    setError(null);
    try {
      await hubClient.updateBackupConfig(activeMember.id, {
        targetDir: targetDir.trim(),
        enabled,
        cronExpr: cronExpr.trim() || '0 2 * * *',
        retentionCount,
        passphrase: scheduledPassphrase.trim() || undefined,
      });
      setScheduledPassphrase('');
      setFeedback('Saved backup folder, nightly schedule, and retention policy.');
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save backup configuration.');
    } finally {
      setBusy(null);
    }
  };

  const handleRunBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy('run');
    setFeedback(null);
    setError(null);
    try {
      const res = await hubClient.runBackupNow(activeMember.id, {
        passphrase: manualPassphrase.trim() || undefined,
        targetDir: targetDir.trim() || undefined,
        retentionCount,
      });
      setManualPassphrase('');
      setRestorePath(res.archivePath);
      setFeedback(
        `Encrypted backup "${res.filename}" created (${formatBytes(res.sizeBytes)}, ${res.fileCount} files).`
      );
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create encrypted backup.');
    } finally {
      setBusy(null);
    }
  };

  const handleVerifyArchive = async () => {
    if (!restorePath.trim() || !restorePassphrase.trim()) {
      setError('Archive path and passphrase are required to verify.');
      return;
    }
    setBusy('verify');
    setFeedback(null);
    setError(null);
    try {
      const res = await hubClient.verifyBackupArchive(
        activeMember.id,
        restorePath.trim(),
        restorePassphrase.trim()
      );
      setFeedback(
        `Verified archive integrity (${res.entryCount} entries, created ${new Date(res.createdAt).toLocaleString()}).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Archive verification failed.');
    } finally {
      setBusy(null);
    }
  };

  const handleRestore = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!restorePath.trim() || !restorePassphrase.trim()) {
      setError('Archive path and passphrase are required to restore.');
      return;
    }
    setBusy('restore');
    setFeedback(null);
    setError(null);
    try {
      const res = await hubClient.restoreBackupArchive(
        activeMember.id,
        restorePath.trim(),
        restorePassphrase.trim()
      );
      setRestorePassphrase('');
      setFeedback(
        `Restored ${res.restoredEntries} files cleanly. Safety copy of prior data saved at: ${res.safetyCopyDir}`
      );
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Restore failed.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-5xl space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Archive className="h-5 w-5 text-indigo-400" />
              <h1 className="text-lg font-semibold text-white">
                Encrypted Household Backup & Restore
              </h1>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              AES-256-GCM encrypted archives (scrypt key derivation) capturing{' '}
              <code className="font-mono text-slate-300">household.db</code> (online backup API),
              bots, vault blobs, and secrets into any synced folder or USB drive.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadStatus()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>

        {/* Last Backup Status Banner */}
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
            <div className="flex items-center gap-2 text-[11px] uppercase tracking-wider text-slate-400">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
              <span>Backup Status</span>
            </div>
            <div className="mt-1.5 flex items-center gap-2">
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  status?.lastBackupStatus === 'succeeded'
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : status?.lastBackupStatus === 'failed'
                      ? 'bg-rose-500/15 text-rose-300'
                      : 'bg-slate-800 text-slate-300'
                }`}
              >
                {status?.lastBackupStatus ?? 'never'}
              </span>
            </div>
            {status?.lastError && (
              <div className="mt-1 text-[11px] text-rose-300">{status.lastError}</div>
            )}
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
            <div className="flex items-center gap-2 text-[11px] uppercase tracking-wider text-slate-400">
              <Clock className="h-3.5 w-3.5 text-sky-400" />
              <span>Last Backup Time</span>
            </div>
            <div className="mt-1.5 text-sm font-semibold text-white">
              {status?.lastBackupAt ? new Date(status.lastBackupAt).toLocaleString() : 'Never run'}
            </div>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
            <div className="flex items-center gap-2 text-[11px] uppercase tracking-wider text-slate-400">
              <HardDriveDownload className="h-3.5 w-3.5 text-indigo-400" />
              <span>Last Archive Size</span>
            </div>
            <div className="mt-1.5 text-sm font-semibold text-white">
              {formatBytes(status?.lastBackupSizeBytes)}
            </div>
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

        <div className="grid gap-5 lg:grid-cols-2">
          {/* Manual Backup Now + Schedule Settings */}
          <div className="space-y-5">
            <form
              onSubmit={handleRunBackup}
              className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-5"
            >
              <div className="flex items-center gap-2">
                <HardDriveDownload className="h-4 w-4 text-indigo-400" />
                <h2 className="text-sm font-semibold text-white">Back Up Now</h2>
              </div>
              <p className="text-[11px] text-slate-400">
                Enter an encryption passphrase (or leave blank if a scheduled passphrase is saved in
                the encrypted secret store). Passphrases are never stored in plaintext.
              </p>
              <input
                type="password"
                value={manualPassphrase}
                onChange={(e) => setManualPassphrase(e.target.value)}
                placeholder={
                  status?.config.hasStoredPassphrase
                    ? 'Optional (uses encrypted stored passphrase if blank)'
                    : 'Backup encryption passphrase (required)'
                }
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={busy !== null}
                className="w-full rounded-lg bg-indigo-600 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {busy === 'run' ? 'Encrypting Archive…' : 'Back Up Now'}
              </button>
            </form>

            <form
              onSubmit={handleSaveConfig}
              className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-5"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <FolderSync className="h-4 w-4 text-emerald-400" />
                  <h2 className="text-sm font-semibold text-white">
                    Destination Folder & Nightly Schedule
                  </h2>
                </div>
                {status?.config.hasStoredPassphrase && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                    <CheckCircle2 className="h-3 w-3" />
                    Passphrase Encrypted
                  </span>
                )}
              </div>

              <label className="block space-y-1 text-[11px] text-slate-400">
                <span>Local Folder Path (iCloud Drive / OneDrive / Google Drive / USB)</span>
                <input
                  type="text"
                  value={targetDir}
                  onChange={(e) => setTargetDir(e.target.value)}
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </label>

              <div className="grid grid-cols-2 gap-3">
                <label className="block space-y-1 text-[11px] text-slate-400">
                  <span>Nightly Cron Schedule</span>
                  <input
                    type="text"
                    value={cronExpr}
                    onChange={(e) => setCronExpr(e.target.value)}
                    className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  />
                </label>
                <label className="block space-y-1 text-[11px] text-slate-400">
                  <span>Retention (keep last N)</span>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={retentionCount}
                    onChange={(e) => setRetentionCount(Number(e.target.value) || 7)}
                    className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                  />
                </label>
              </div>

              <label className="block space-y-1 text-[11px] text-slate-400">
                <span>Scheduled Passphrase (encrypted via AES-256-GCM SecretStore)</span>
                <input
                  type="password"
                  value={scheduledPassphrase}
                  onChange={(e) => setScheduledPassphrase(e.target.value)}
                  placeholder="Leave blank to keep existing"
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </label>

              <label className="flex items-center gap-2 text-xs text-slate-200">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-950 text-indigo-500"
                />
                <span>Enable nightly automated backup</span>
              </label>

              <button
                type="submit"
                disabled={busy !== null}
                className="w-full rounded-lg bg-slate-800 py-2 text-xs font-medium text-white hover:bg-slate-700 disabled:opacity-50"
              >
                {busy === 'config' ? 'Saving…' : 'Save Backup Schedule & Retention'}
              </button>
            </form>
          </div>

          {/* Archives List + Verified Restore */}
          <div className="space-y-5">
            <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
              <h2 className="text-sm font-semibold text-white">
                Available Encrypted Archives ({status?.archives.length ?? 0})
              </h2>
              <div className="mt-3 max-h-52 space-y-2 overflow-y-auto">
                {!status || status.archives.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-800 p-5 text-center text-xs text-slate-400">
                    No backup archives found in target folder yet.
                  </div>
                ) : (
                  status.archives.map((arch) => (
                    <button
                      key={arch.archivePath}
                      type="button"
                      onClick={() => setRestorePath(arch.archivePath)}
                      className={`flex w-full items-center justify-between rounded-xl border p-3 text-left text-xs transition ${
                        restorePath === arch.archivePath
                          ? 'border-indigo-500 bg-indigo-600/15 text-white'
                          : 'border-slate-800 bg-slate-950/70 text-slate-300 hover:bg-slate-800'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono font-semibold">{arch.filename}</div>
                        <div className="text-[10px] text-slate-400">
                          {new Date(arch.createdAt).toLocaleString()}
                        </div>
                      </div>
                      <span className="ml-2 shrink-0 font-mono text-[11px] text-emerald-300">
                        {formatBytes(arch.sizeBytes)}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>

            <form
              onSubmit={handleRestore}
              className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-5"
            >
              <div className="flex items-center gap-2">
                <RotateCcw className="h-4 w-4 text-amber-400" />
                <h2 className="text-sm font-semibold text-white">Verify & Restore Archive</h2>
              </div>
              <p className="text-[11px] text-slate-400">
                Verifies AES-256-GCM auth tag, manifest SHA-256 hashes, and SQLite integrity
                before replacing data, and preserves a full safety copy of current state.
              </p>

              <label className="block space-y-1 text-[11px] text-slate-400">
                <span>Archive File Path (.fosbak)</span>
                <input
                  type="text"
                  value={restorePath}
                  onChange={(e) => setRestorePath(e.target.value)}
                  placeholder="Select an archive above or paste full path…"
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </label>

              <label className="block space-y-1 text-[11px] text-slate-400">
                <span>Decryption Passphrase</span>
                <input
                  type="password"
                  value={restorePassphrase}
                  onChange={(e) => setRestorePassphrase(e.target.value)}
                  placeholder="Enter archive passphrase…"
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </label>

              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleVerifyArchive()}
                  className="flex-1 rounded-lg border border-slate-700 bg-slate-800 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  {busy === 'verify' ? 'Verifying…' : 'Verify Integrity'}
                </button>
                <button
                  type="submit"
                  disabled={busy !== null}
                  className="flex-1 rounded-lg bg-amber-600 py-2 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
                >
                  {busy === 'restore' ? 'Restoring…' : 'Restore Backup'}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};
