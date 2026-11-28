import React from 'react';
import { KeyRound, Lock, Monitor, Radio, ShieldCheck } from 'lucide-react';
import type { FamilyMember, SpaceId } from '@family-os/shared';

interface TopBarProps {
  members: Array<
    FamilyMember & { effectivePermittedSpaces: SpaceId[]; hasPin?: boolean }
  >;
  activeMember: FamilyMember & { effectivePermittedSpaces: SpaceId[]; hasPin?: boolean };
  activeSpaceId: SpaceId;
  hubUrl: string;
  runtimeLabel: string;
  hasActivePinSession?: boolean;
  onSelectMember: (memberId: string) => void;
  onLockSession?: () => void;
  onOpenKiosk?: () => void;
  onOpenChangePin?: () => void;
}

const SPACE_BADGE_STYLES: Record<string, string> = {
  'family:shared': 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  'family:parents': 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  'kids:study': 'bg-sky-500/15 text-sky-300 border-sky-500/30',
};

export const TopBar: React.FC<TopBarProps> = ({
  members,
  activeMember,
  activeSpaceId,
  hubUrl,
  runtimeLabel,
  hasActivePinSession = false,
  onSelectMember,
  onLockSession,
  onOpenKiosk,
  onOpenChangePin,
}) => {
  const spaceStyle =
    SPACE_BADGE_STYLES[activeSpaceId] ?? 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30';

  return (
    <header className="flex h-14 shrink-0 items-center justify-between border-b border-slate-800 bg-slate-900/90 px-4 backdrop-blur">
      {/* Brand + Clearance Badge */}
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-600 text-sm font-bold text-white shadow-sm shadow-indigo-500/30">
            FO
          </div>
          <div>
            <div className="text-sm font-semibold leading-tight text-slate-100">Family OS</div>
            <div className="text-[11px] leading-tight text-slate-400">{runtimeLabel}</div>
          </div>
        </div>

        <div className="h-5 w-px bg-slate-800" />

        <div
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${spaceStyle}`}
          title="Active Space Clearance (EffectiveSpaces = BotClearance ∩ MemberPermissions ∩ ActiveChatSpace)"
        >
          <ShieldCheck className="h-3.5 w-3.5" />
          <span>{activeSpaceId}</span>
        </div>
      </div>

      {/* Fast Profile Switcher */}
      <div className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-950/70 p-1">
        {members.map((member) => {
          const isActive = member.id === activeMember.id;
          return (
            <button
              key={member.id}
              type="button"
              onClick={() => onSelectMember(member.id)}
              className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                isActive
                  ? 'bg-slate-800 text-white shadow-sm ring-1 ring-slate-700'
                  : 'text-slate-400 hover:bg-slate-800/50 hover:text-slate-200'
              }`}
              title={`${member.displayName} (${member.role}) — Permitted: ${member.effectivePermittedSpaces.join(', ')}`}
            >
              <span
                className="h-2 w-2 rounded-full"
                style={{ backgroundColor: member.avatarColor }}
              />
              <span>{member.displayName}</span>
              {(member.hasPin || member.requiresPin) && (
                <Lock className="h-3 w-3 text-amber-400/80" />
              )}
            </button>
          );
        })}
      </div>

      {/* Embedded Hub Status + Quick Security Actions */}
      <div className="flex items-center gap-2">
        {activeMember.role !== 'kiosk' && onOpenChangePin && (
          <button
            type="button"
            onClick={onOpenChangePin}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
            title="Set or change your personal 4–8 digit PIN"
          >
            <KeyRound className="h-3 w-3 text-amber-400" />
            <span>PIN</span>
          </button>
        )}

        {hasActivePinSession && onLockSession && (
          <button
            type="button"
            onClick={onLockSession}
            className="inline-flex items-center gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/20"
            title="Lock host profile immediately back to family:shared"
          >
            <Lock className="h-3 w-3" />
            <span>Lock</span>
          </button>
        )}

        {onOpenKiosk && (
          <button
            type="button"
            onClick={onOpenKiosk}
            className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/20"
            title="Switch to Kitchen Kiosk ambient view (family:shared only)"
          >
            <Monitor className="h-3 w-3" />
            <span>Kiosk</span>
          </button>
        )}

        <div className="hidden items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-2.5 py-1 text-[11px] text-slate-400 xl:flex">
          <Radio className="h-3.5 w-3.5 text-emerald-400" />
          <span className="font-mono">{hubUrl.replace(/^http:\/\//, '')}</span>
        </div>
      </div>
    </header>
  );
};
