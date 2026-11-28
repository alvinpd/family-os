import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BotWorkspace,
  ChatMessage,
  HouseholdItem,
  MemoryEntry,
  SpaceId,
} from '@family-orca/shared';
import { hubClient, type HubBootstrapState } from './api/hubClient';
import { TopBar } from './components/TopBar';
import { LeftRail, type NavSection } from './components/LeftRail';
import { BotWorkspacePanel } from './components/BotWorkspacePanel';
import { ItemsInboxPanel } from './components/ItemsInboxPanel';
import {
  AutomationsPlaceholderPanel,
  ConnectorsPlaceholderPanel,
} from './components/PlaceholderPanels';

export const App: React.FC = () => {
  const [bootstrap, setBootstrap] = useState<HubBootstrapState | null>(null);
  const [activeBotId, setActiveBotId] = useState<string>('scheduler');
  const [activeSection, setActiveSection] = useState<NavSection>('bot');
  const [botWorkspace, setBotWorkspace] = useState<BotWorkspace | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [items, setItems] = useState<HouseholdItem[]>([]);
  const [aclNotice, setAclNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadBootstrap = useCallback(async (memberId?: string, spaceId?: SpaceId) => {
    try {
      setError(null);
      const next = await hubClient.getBootstrapState(memberId, spaceId);
      setBootstrap(next);

      const accessibleForSpace = next.bots.filter(
        (b) => b.accessible && b.effectiveSpaces.includes(next.activeSpaceId)
      );
      const anyAccessible = next.bots.filter((b) => b.accessible);

      setActiveBotId((prev) => {
        if (accessibleForSpace.some((b) => b.manifest.id === prev)) {
          return prev;
        }
        return (
          accessibleForSpace[0]?.manifest.id ??
          anyAccessible[0]?.manifest.id ??
          'scheduler'
        );
      });
    } catch (err) {
      setError(
        err instanceof Error
          ? `Could not connect to local @family-orca/core hub (${err.message}). Start it with \`corepack pnpm hub\`.`
          : 'Could not connect to local @family-orca/core hub.'
      );
    }
  }, []);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  const activeMember = useMemo(() => {
    if (!bootstrap) return null;
    return (
      bootstrap.members.find((m) => m.id === bootstrap.activeMemberId) ??
      bootstrap.members[0] ??
      null
    );
  }, [bootstrap]);

  const permittedSpaces = useMemo(() => {
    if (!bootstrap || !activeMember) return [];
    const allowed = new Set(activeMember.effectivePermittedSpaces);
    return bootstrap.spaces.filter((s) => allowed.has(s.id));
  }, [bootstrap, activeMember]);

  const loadSpaceData = useCallback(async () => {
    if (!bootstrap || !activeMember) return;
    const { activeMemberId, activeSpaceId } = bootstrap;
    const botEntry = bootstrap.bots.find((b) => b.manifest.id === activeBotId);

    const spaceBot =
      bootstrap.bots.find(
        (b) => b.accessible && b.effectiveSpaces.includes(activeSpaceId)
      )?.manifest.id ?? activeBotId;

    try {
      const nextItems = await hubClient.listItems(activeMemberId, spaceBot, activeSpaceId);
      setItems(nextItems);
    } catch {
      setItems([]);
    }

    if (!botEntry || !botEntry.accessible) {
      setBotWorkspace(null);
      setMessages([]);
      setMemories([]);
      setAclNotice(
        botEntry?.reason ??
          `Bot "${activeBotId}" is not accessible for ${activeMember.displayName}.`
      );
      return;
    }

    try {
      const ws = await hubClient.getBotWorkspace(activeMemberId, activeBotId);
      setBotWorkspace(ws);

      if (!botEntry.effectiveSpaces.includes(activeSpaceId)) {
        setMessages([]);
        setMemories([]);
        setAclNotice(
          `${ws.manifest.name} is cleared for [${botEntry.effectiveSpaces.join(', ')}], not "${activeSpaceId}". Switch Spaces in the left rail to chat.`
        );
        return;
      }

      setAclNotice(null);
      const [nextMessages, nextMemories] = await Promise.all([
        hubClient.listMessages(activeMemberId, activeBotId, activeSpaceId),
        hubClient.listMemories(activeMemberId, activeBotId, activeSpaceId),
      ]);
      setMessages(nextMessages);
      setMemories(nextMemories);
    } catch (err) {
      setAclNotice(err instanceof Error ? err.message : 'Access denied by Space ACL.');
      setMessages([]);
      setMemories([]);
    }
  }, [bootstrap, activeMember, activeBotId]);

  useEffect(() => {
    void loadSpaceData();
  }, [loadSpaceData]);

  const handleSelectMember = (memberId: string) => {
    void loadBootstrap(memberId, bootstrap?.activeSpaceId);
  };

  const handleSelectSpace = (spaceId: SpaceId) => {
    if (!bootstrap) return;
    void loadBootstrap(bootstrap.activeMemberId, spaceId);
  };

  const handleSelectBot = (botId: string) => {
    setActiveBotId(botId);
    setActiveSection('bot');
    const entry = bootstrap?.bots.find((b) => b.manifest.id === botId);
    if (
      bootstrap &&
      entry &&
      entry.accessible &&
      !entry.effectiveSpaces.includes(bootstrap.activeSpaceId) &&
      entry.effectiveSpaces[0]
    ) {
      void loadBootstrap(bootstrap.activeMemberId, entry.effectiveSpaces[0]);
    }
  };

  const handleSendMessage = async (content: string) => {
    if (!bootstrap) return;
    const { userMessage, botReply } = await hubClient.sendMessage(
      bootstrap.activeMemberId,
      activeBotId,
      bootstrap.activeSpaceId,
      content
    );
    setMessages((prev) => [...prev, userMessage, botReply]);
  };

  const handleAddMemory = async (title: string, content: string) => {
    if (!bootstrap) return;
    const created = await hubClient.addMemory(
      bootstrap.activeMemberId,
      activeBotId,
      bootstrap.activeSpaceId,
      title,
      content
    );
    setMemories((prev) => [created, ...prev]);
  };

  const handleApproveAsk = async (
    itemId: string,
    optionId: string,
    verifiedWithPin: boolean
  ) => {
    if (!bootstrap) return;
    const spaceBot =
      bootstrap.bots.find(
        (b) => b.accessible && b.effectiveSpaces.includes(bootstrap.activeSpaceId)
      )?.manifest.id ?? activeBotId;

    const updated = await hubClient.approveNeedsYou(
      bootstrap.activeMemberId,
      spaceBot,
      bootstrap.activeSpaceId,
      itemId,
      optionId,
      verifiedWithPin
    );
    setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
  };

  if (error) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-slate-950 p-6 text-center">
        <div className="max-w-lg rounded-2xl border border-amber-500/30 bg-amber-500/10 p-5 text-xs text-amber-200">
          <div className="text-sm font-semibold text-amber-100">Waiting for Local Family Orca Hub</div>
          <p className="mt-2 leading-relaxed">{error}</p>
          <button
            type="button"
            onClick={() => void loadBootstrap()}
            className="mt-4 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
          >
            Retry Connection
          </button>
        </div>
      </div>
    );
  }

  if (!bootstrap || !activeMember) {
    return (
      <div className="flex h-screen items-center justify-center bg-slate-950 text-xs text-slate-400">
        Connecting to embedded Family Orca Hub…
      </div>
    );
  }

  const needsYouCount = items.filter((item) => item.status === 'needs_you').length;

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-slate-950 text-slate-100">
      <TopBar
        members={bootstrap.members}
        activeMember={activeMember}
        activeSpaceId={bootstrap.activeSpaceId}
        hubUrl={bootstrap.hubUrl}
        runtimeLabel={bootstrap.runtimeLabel}
        onSelectMember={handleSelectMember}
      />

      <div className="flex flex-1 overflow-hidden">
        <LeftRail
          permittedSpaces={permittedSpaces}
          activeSpaceId={bootstrap.activeSpaceId}
          bots={bootstrap.bots}
          activeBotId={activeBotId}
          activeSection={activeSection}
          needsYouCount={needsYouCount}
          onSelectSpace={handleSelectSpace}
          onSelectBot={handleSelectBot}
          onSelectSection={setActiveSection}
        />

        <main className="flex flex-1 overflow-hidden bg-slate-950">
          {activeSection === 'bot' && (
            <BotWorkspacePanel
              member={activeMember}
              activeSpaceId={bootstrap.activeSpaceId}
              workspace={botWorkspace}
              messages={messages}
              memories={memories}
              aclNotice={aclNotice}
              onSendMessage={handleSendMessage}
              onAddMemory={handleAddMemory}
            />
          )}

          {activeSection === 'items' && (
            <ItemsInboxPanel
              member={activeMember}
              activeSpaceId={bootstrap.activeSpaceId}
              items={items}
              onApproveAsk={handleApproveAsk}
            />
          )}

          {activeSection === 'connectors' && <ConnectorsPlaceholderPanel />}
          {activeSection === 'automations' && <AutomationsPlaceholderPanel />}
        </main>
      </div>
    </div>
  );
};
