import React from 'react';
import {
  Archive,
  Bot,
  Calendar,
  CheckSquare,
  FileLock2,
  FolderLock,
  Layers,
  Lock,
  Plug,
  Settings,
  Shield,
  ShoppingCart,
  Zap,
} from 'lucide-react';
import type { Role, Space, SpaceId } from '@family-os/shared';
import type { BotRosterEntry } from '../api/hubClient';

export type NavSection =
  | 'bot'
  | 'items'
  | 'calendar'
  | 'artifacts'
  | 'automations'
  | 'vault'
  | 'connectors'
  | 'supervision'
  | 'backup'
  | 'settings';

interface LeftRailProps {
  memberRole: Role;
  permittedSpaces: Space[];
  activeSpaceId: SpaceId;
  bots: BotRosterEntry[];
  activeBotId: string;
  activeSection: NavSection;
  needsYouCount: number;
  todayEventCount?: number;
  uncheckedGroceryCount?: number;
  openSuggestionsCount?: number;
  onSelectSpace: (spaceId: SpaceId) => void;
  onSelectBot: (botId: string) => void;
  onSelectSection: (section: NavSection) => void;
}

export const LeftRail: React.FC<LeftRailProps> = ({
  memberRole,
  permittedSpaces,
  activeSpaceId,
  bots,
  activeBotId,
  activeSection,
  needsYouCount,
  todayEventCount = 0,
  uncheckedGroceryCount = 0,
  openSuggestionsCount = 0,
  onSelectSpace,
  onSelectBot,
  onSelectSection,
}) => {
  const accessibleBots = bots.filter((b) => b.accessible);
  const restrictedBots = bots.filter((b) => !b.accessible);

  return (
    <aside className="flex w-68 shrink-0 flex-col border-r border-slate-800 bg-slate-900/50">
      <div className="flex-1 space-y-5 overflow-y-auto p-3">
        {/* Spaces */}
        <section>
          <div className="mb-1.5 flex items-center gap-1.5 px-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <Layers className="h-3.5 w-3.5" />
            <span>Spaces</span>
          </div>
          <div className="space-y-1">
            {permittedSpaces.map((space) => {
              const isSelected = space.id === activeSpaceId;
              return (
                <button
                  key={space.id}
                  type="button"
                  onClick={() => onSelectSpace(space.id)}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                    isSelected
                      ? 'bg-indigo-600/20 text-indigo-200 ring-1 ring-indigo-500/40'
                      : 'text-slate-300 hover:bg-slate-800/70'
                  }`}
                >
                  <span className="flex items-center gap-2 truncate">
                    {space.kind === 'parents' || space.kind === 'private' ? (
                      <FolderLock className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                    ) : (
                      <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
                    )}
                    <span className="truncate font-medium">{space.name}</span>
                  </span>
                  <span className="ml-2 font-mono text-[10px] text-slate-500">
                    {space.kind}
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Household Navigation */}
        <section>
          <div className="mb-1.5 px-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Household Hub
          </div>
          <div className="space-y-1">
            <button
              type="button"
              onClick={() => onSelectSection('items')}
              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                activeSection === 'items'
                  ? 'bg-slate-800 text-white ring-1 ring-slate-700'
                  : 'text-slate-300 hover:bg-slate-800/60'
              }`}
            >
              <span className="flex items-center gap-2">
                <CheckSquare className="h-3.5 w-3.5 text-indigo-400" />
                <span>Items Inbox</span>
              </span>
              {needsYouCount > 0 && (
                <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-300 ring-1 ring-amber-500/40">
                  {needsYouCount} Needs You
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => onSelectSection('calendar')}
              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                activeSection === 'calendar'
                  ? 'bg-slate-800 text-white ring-1 ring-slate-700'
                  : 'text-slate-300 hover:bg-slate-800/60'
              }`}
            >
              <span className="flex items-center gap-2">
                <Calendar className="h-3.5 w-3.5 text-sky-400" />
                <span>Calendar</span>
              </span>
              {todayEventCount > 0 && (
                <span
                  aria-label={`${todayEventCount} events today`}
                  className="rounded-full bg-sky-500/20 px-2 py-0.5 text-[10px] font-semibold text-sky-300 ring-1 ring-sky-500/40"
                >
                  {todayEventCount} Today
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => onSelectSection('artifacts')}
              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                activeSection === 'artifacts'
                  ? 'bg-slate-800 text-white ring-1 ring-slate-700'
                  : 'text-slate-300 hover:bg-slate-800/60'
              }`}
            >
              <span className="flex items-center gap-2">
                <ShoppingCart className="h-3.5 w-3.5 text-emerald-400" />
                <span>Artifacts</span>
              </span>
              {uncheckedGroceryCount > 0 && (
                <span
                  aria-label={`${uncheckedGroceryCount} grocery items`}
                  className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 ring-1 ring-emerald-500/40"
                >
                  {uncheckedGroceryCount}
                </span>
              )}
            </button>

            {memberRole === 'parent' && (
              <>
                <button
                  type="button"
                  onClick={() => onSelectSection('supervision')}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                    activeSection === 'supervision'
                      ? 'bg-slate-800 text-white ring-1 ring-slate-700'
                      : 'text-slate-300 hover:bg-slate-800/60'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <Shield className="h-3.5 w-3.5 text-sky-400" />
                    <span>Security & Kids</span>
                  </span>
                  <span className="text-[10px] text-amber-400/90">Parents</span>
                </button>

                <button
                  type="button"
                  onClick={() => onSelectSection('backup')}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                    activeSection === 'backup'
                      ? 'bg-slate-800 text-white ring-1 ring-slate-700'
                      : 'text-slate-300 hover:bg-slate-800/60'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <Archive className="h-3.5 w-3.5 text-emerald-400" />
                    <span>Encrypted Backup</span>
                  </span>
                  <span className="text-[10px] text-amber-400/90">Parents</span>
                </button>

                <button
                  type="button"
                  onClick={() => onSelectSection('settings')}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                    activeSection === 'settings'
                      ? 'bg-slate-800 text-white ring-1 ring-slate-700'
                      : 'text-slate-300 hover:bg-slate-800/60'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <Settings className="h-3.5 w-3.5 text-amber-400" />
                    <span>Pairing & Settings</span>
                  </span>
                  <span className="text-[10px] text-amber-400/90">Parents</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => onSelectSection('vault')}
              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                activeSection === 'vault'
                  ? 'bg-slate-800 text-white ring-1 ring-slate-700'
                  : 'text-slate-300 hover:bg-slate-800/60'
              }`}
            >
              <span className="flex items-center gap-2">
                <FileLock2 className="h-3.5 w-3.5 text-amber-400" />
                <span>File Vault</span>
              </span>
              <span className="text-[10px] text-slate-400">FTS5</span>
            </button>

            <button
              type="button"
              onClick={() => onSelectSection('connectors')}
              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                activeSection === 'connectors'
                  ? 'bg-slate-800 text-white ring-1 ring-slate-700'
                  : 'text-slate-300 hover:bg-slate-800/60'
              }`}
            >
              <span className="flex items-center gap-2">
                <Plug className="h-3.5 w-3.5 text-emerald-400" />
                <span>Connectors & Handoffs</span>
              </span>
              <span className="text-[10px] text-slate-400">MCP</span>
            </button>

            <button
              type="button"
              onClick={() => onSelectSection('automations')}
              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                activeSection === 'automations'
                  ? 'bg-slate-800 text-white ring-1 ring-slate-700'
                  : 'text-slate-300 hover:bg-slate-800/60'
              }`}
            >
              <span className="flex items-center gap-2">
                <Zap className="h-3.5 w-3.5 text-sky-400" />
                <span>Automations</span>
              </span>
              {openSuggestionsCount > 0 ? (
                <span className="rounded-full bg-sky-500/20 px-2 py-0.5 text-[10px] font-semibold text-sky-300 ring-1 ring-sky-500/40">
                  {openSuggestionsCount} Ideas
                </span>
              ) : (
                <span className="text-[10px] text-emerald-400/90">Live</span>
              )}
            </button>
          </div>
        </section>

        {/* Bot Roster */}
        <section>
          <div className="mb-1.5 flex items-center gap-1.5 px-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <Bot className="h-3.5 w-3.5" />
            <span>Bot Roster</span>
          </div>
          <div className="space-y-1">
            {accessibleBots.map((entry) => {
              const isSelected = activeSection === 'bot' && entry.manifest.id === activeBotId;
              const inActiveSpace = entry.effectiveSpaces.includes(activeSpaceId);
              return (
                <button
                  key={entry.manifest.id}
                  type="button"
                  onClick={() => onSelectBot(entry.manifest.id)}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                    isSelected
                      ? 'bg-slate-800 text-white ring-1 ring-slate-700'
                      : 'text-slate-300 hover:bg-slate-800/60'
                  }`}
                >
                  <span className="flex items-center gap-2 truncate">
                    <span>{entry.manifest.emoji}</span>
                    <span className="truncate font-medium">{entry.manifest.name}</span>
                  </span>
                  {!inActiveSpace && (
                    <span
                      className="ml-1 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400"
                      title={`Cleared for: ${entry.effectiveSpaces.join(', ')}`}
                    >
                      {entry.effectiveSpaces[0]?.split(':')[1]}
                    </span>
                  )}
                </button>
              );
            })}

            {restrictedBots.length > 0 && (
              <div className="pt-2">
                <div className="mb-1 px-2 text-[10px] font-medium uppercase tracking-wider text-slate-500">
                  Restricted by ACL
                </div>
                {restrictedBots.map((entry) => (
                  <div
                    key={entry.manifest.id}
                    className="flex items-center justify-between rounded-lg px-2.5 py-1.5 text-xs text-slate-500 opacity-70"
                    title={entry.reason}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <span>{entry.manifest.emoji}</span>
                      <span className="truncate">{entry.manifest.name}</span>
                    </span>
                    <Lock className="h-3 w-3 shrink-0 text-amber-500/70" />
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>
    </aside>
  );
};
