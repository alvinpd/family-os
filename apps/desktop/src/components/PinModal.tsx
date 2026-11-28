import React, { useEffect, useState } from 'react';
import { Fingerprint, KeyRound, Lock, ShieldCheck, X } from 'lucide-react';
import type { FamilyMember } from '@family-os/shared';
import { hubClient, type BiometricAvailability } from '../api/hubClient';

export type PinModalMode = 'unlock' | 'step-up' | 'kiosk-elevate' | 'change-pin';

interface PinModalProps {
  open: boolean;
  mode: PinModalMode;
  member: FamilyMember;
  requireCurrentPin?: boolean;
  parentCandidates?: FamilyMember[];
  initialParentId?: string;
  onSubmit: (payload: {
    pin: string;
    currentPin?: string;
    parentMemberId?: string;
  }) => Promise<void>;
  onClose: () => void;
}

export const PinModal: React.FC<PinModalProps> = ({
  open,
  mode,
  member,
  requireCurrentPin = false,
  parentCandidates = [],
  initialParentId,
  onSubmit,
  onClose,
}) => {
  const [pin, setPin] = useState('');
  const [currentPin, setCurrentPin] = useState('');
  const [parentId, setParentId] = useState<string>(
    initialParentId ?? parentCandidates[0]?.id ?? 'mom'
  );
  const [biometric, setBiometric] = useState<BiometricAvailability | null>(null);
  const [bioMessage, setBioMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setPin('');
    setCurrentPin('');
    setError(null);
    setBioMessage(null);
    setParentId(initialParentId ?? parentCandidates[0]?.id ?? 'mom');
    void hubClient.getBiometricAvailability().then(setBiometric);
  }, [open, initialParentId, parentCandidates]);

  if (!open) return null;

  const title =
    mode === 'unlock'
      ? `Unlock ${member.displayName}`
      : mode === 'step-up'
        ? 'Tier 3 PIN Confirmation Required'
        : mode === 'kiosk-elevate'
          ? 'Parent PIN Elevation (5 min)'
          : `Change PIN for ${member.displayName}`;

  const subtitle =
    mode === 'unlock'
      ? `Enter ${member.displayName}'s 4–8 digit PIN to unlock ${member.role === 'parent' ? 'Parents & Private' : 'personal'} clearance.`
      : mode === 'step-up'
        ? 'Critical Tier 3 actions require fresh PIN verification.'
        : mode === 'kiosk-elevate'
          ? 'Temporarily elevate this Kitchen Kiosk to a parent session, then automatically drop back to family:shared.'
          : 'PINs are stored only as salted scrypt hashes and never in plaintext.';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^\d{4,8}$/.test(pin.trim())) {
      setError('PIN must be 4 to 8 digits.');
      return;
    }
    if (mode === 'change-pin' && requireCurrentPin && !/^\d{4,8}$/.test(currentPin.trim())) {
      setError('Enter your current 4–8 digit PIN.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit({
        pin: pin.trim(),
        currentPin: currentPin.trim() || undefined,
        parentMemberId: mode === 'kiosk-elevate' ? parentId : undefined,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'PIN verification failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleTestBiometric = async () => {
    const res = await hubClient.requestBiometricVerification(title);
    setBioMessage(res.message);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30">
              {mode === 'step-up' ? <ShieldCheck className="h-5 w-5" /> : <Lock className="h-5 w-5" />}
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white">{title}</h2>
              <p className="mt-0.5 text-[11px] leading-relaxed text-slate-400">{subtitle}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-5 space-y-3">
          {mode === 'kiosk-elevate' && parentCandidates.length > 0 && (
            <label className="block space-y-1 text-xs text-slate-300">
              <span>Parent Profile</span>
              <select
                value={parentId}
                onChange={(e) => setParentId(e.target.value)}
                className="w-full rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none"
              >
                {parentCandidates.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.displayName} ({p.name})
                  </option>
                ))}
              </select>
            </label>
          )}

          {mode === 'change-pin' && requireCurrentPin && (
            <label className="block space-y-1 text-xs text-slate-300">
              <span>Current PIN</span>
              <input
                type="password"
                inputMode="numeric"
                pattern="\d{4,8}"
                value={currentPin}
                onChange={(e) => setCurrentPin(e.target.value)}
                placeholder="4–8 digits"
                className="w-full rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-sm tracking-widest text-white focus:border-indigo-500 focus:outline-none"
              />
            </label>
          )}

          <label className="block space-y-1 text-xs text-slate-300">
            <span>{mode === 'change-pin' ? 'New PIN (4–8 digits)' : 'PIN (4–8 digits)'}</span>
            <input
              type="password"
              inputMode="numeric"
              autoFocus
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              placeholder="••••"
              className="w-full rounded-xl border border-slate-800 bg-slate-950 px-3 py-2.5 font-mono text-base tracking-[0.35em] text-white focus:border-indigo-500 focus:outline-none"
            />
          </label>

          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}

          {bioMessage && (
            <div className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-[11px] text-slate-300">
              {bioMessage}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-2">
            {mode !== 'change-pin' && (
              <button
                type="button"
                onClick={() => void handleTestBiometric()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-[11px] text-slate-400 hover:text-slate-200"
                title={biometric?.reason ?? 'OS Biometric Stub'}
              >
                <Fingerprint className="h-3.5 w-3.5 text-indigo-400" />
                <span>{biometric?.provider ?? 'OS Biometrics'} (Stub)</span>
              </button>
            )}

            <div className="ml-auto flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-slate-800 px-3.5 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                <KeyRound className="h-3.5 w-3.5" />
                <span>
                  {submitting
                    ? 'Verifying…'
                    : mode === 'change-pin'
                      ? 'Save PIN'
                      : 'Verify PIN'}
                </span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
