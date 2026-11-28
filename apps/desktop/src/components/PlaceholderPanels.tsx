import React from 'react';
import { Calendar, Home, Lock, Plug, Shield, Wallet, Zap } from 'lucide-react';

export const ConnectorsPlaceholderPanel: React.FC = () => {
  const connectors = [
    {
      name: 'Family & Work Calendars',
      icon: Calendar,
      status: 'Phase 2 · MCP Proxy',
      scope: 'work_calendar: freebusy_only',
      detail: 'Parents work calendars expose only busy/free windows to Family Scheduler.',
    },
    {
      name: 'Home Assistant / Smart Home',
      icon: Home,
      status: 'Phase 2 · Local LAN',
      scope: 'smart_locks: tier3_parents_only',
      detail: 'Lights and thermostat are Tier 1 reversible; door locks and alarm require Tier 3 PIN.',
    },
    {
      name: 'Bank Feed & Bills Vault',
      icon: Wallet,
      status: 'Phase 2 · Parents Only',
      scope: 'account_numbers: last4_only',
      detail: 'Encrypted via OS Keychain / Windows Credential Manager; accessible only inside family:parents.',
    },
  ];

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-4xl space-y-5">
        <div>
          <div className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
            <Plug className="h-3.5 w-3.5" />
            <span>Token-Isolated MCP Connectors</span>
          </div>
          <h1 className="mt-2 text-lg font-semibold text-white">Household Connectors</h1>
          <p className="text-xs text-slate-400">
            Credentials live in macOS Keychain / Windows Credential Manager and are attenuated per bot manifest before any tool executes.
          </p>
        </div>

        <div className="grid gap-4 md:grid-cols-3">
          {connectors.map((c) => {
            const Icon = c.icon;
            return (
              <div
                key={c.name}
                className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4"
              >
                <div className="flex items-center justify-between">
                  <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-800 text-indigo-300">
                    <Icon className="h-4 w-4" />
                  </div>
                  <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] text-slate-400">
                    {c.status}
                  </span>
                </div>
                <h2 className="mt-3 text-sm font-semibold text-white">{c.name}</h2>
                <p className="mt-1 text-xs leading-relaxed text-slate-400">{c.detail}</p>
                <div className="mt-3 inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[10px] text-amber-300">
                  <Shield className="h-3 w-3" />
                  {c.scope}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export const AutomationsPlaceholderPanel: React.FC = () => {
  const automations = [
    {
      title: 'Sunday 4 PM Weekly Meal & Grocery Prep',
      bot: 'home-chef → scheduler',
      tier: 'Tier 2 (parents:either)',
      desc: 'Checks late soccer/robotics nights, proposes 5 dinners, and opens a parent approval card for the grocery cart.',
    },
    {
      title: '9:30 PM Nightly Home Check',
      bot: 'home-ops',
      tier: 'Tier 1 comfort / Tier 3 locks',
      desc: 'Dims hallway lights and checks door sensors; alerts parents if any exterior door is unlocked.',
    },
    {
      title: 'Monthly Utility & Subscription Audit',
      bot: 'household-cfo',
      tier: 'family:parents only',
      desc: 'Flags bills >15% above baseline inside family:parents without ever surfacing financial figures to shared spaces.',
    },
  ];

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-4xl space-y-5">
        <div>
          <div className="inline-flex items-center gap-1.5 rounded-full bg-sky-500/10 px-2.5 py-0.5 text-[11px] font-medium text-sky-300">
            <Zap className="h-3.5 w-3.5" />
            <span>Durable SQLite Job Queue</span>
          </div>
          <h1 className="mt-2 text-lg font-semibold text-white">Household Automations</h1>
          <p className="text-xs text-slate-400">
            Scheduled jobs and event triggers run locally inside the embedded hub with full Space ACL & Risk Tier enforcement.
          </p>
        </div>

        <div className="space-y-3">
          {automations.map((auto) => (
            <div
              key={auto.title}
              className="flex items-start justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-900/60 p-4"
            >
              <div>
                <h2 className="text-sm font-semibold text-white">{auto.title}</h2>
                <p className="mt-1 text-xs text-slate-400">{auto.desc}</p>
                <div className="mt-2 flex items-center gap-2 text-[10px]">
                  <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-indigo-300">
                    {auto.bot}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-0.5 font-mono text-amber-300">
                    <Lock className="h-2.5 w-2.5" />
                    {auto.tier}
                  </span>
                </div>
              </div>
              <span className="shrink-0 rounded-full border border-slate-700 bg-slate-950 px-2.5 py-1 text-[10px] text-slate-400">
                Phase 3
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
