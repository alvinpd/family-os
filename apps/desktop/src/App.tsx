import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BotWorkspace,
  ChatMessage,
  HouseholdItem,
  MemoryEntry,
  RealtimeEvent,
  SpaceId,
  UndoableActionRef,
} from '@family-os/shared';
import {
  clearDeviceToken,
  getStoredDeviceToken,
  hubClient,
  type HubBootstrapState,
} from './api/hubClient';
import { TopBar } from './components/TopBar';
import { LeftRail, type NavSection } from './components/LeftRail';
import { BotWorkspacePanel } from './components/BotWorkspacePanel';
import { ItemsInboxPanel } from './components/ItemsInboxPanel';
import { SettingsPairingPanel } from './components/SettingsPairingPanel';
import { MobilePwaView, PairingClaimScreen } from './components/MobilePwaView';
import { AutomationsPanel } from './components/AutomationsPanel';
import { FileVaultPanel } from './components/FileVaultPanel';
import { ConnectorsHandoffsPanel } from './components/ConnectorsHandoffsPanel';

function readInitialPairCode(): string | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  return params.get('pair');
}

function isMobileRoute(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.location.pathname.startsWith('/mobile') ||
    new URLSearchParams(window.location.search).get('mode') === 'mobile'
  );
}

export const App: React.FC = () => {
  const [pairCode, setPairCode] = useState<string | null>(() => readInitialPairCode());
  const [needsManualPair, setNeedsManualPair] = useState(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );
  const [forceDesktop, setForceDesktop] = useState(false);

  const [bootstrap, setBootstrap] = useState<HubBootstrapState | null>(null);
  const [activeBotId, setActiveBotId] = useState<string>('scheduler');
  const [activeSection, setActiveSection] = useState<NavSection>('bot');
  const [botWorkspace, setBotWorkspace] = useState<BotWorkspace | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [items, setItems] = useState<HouseholdItem[]>([]);
  const [openSuggestionsCount, setOpenSuggestionsCount] = useState(0);
  const [undoableActions, setUndoableActions] = useState<UndoableActionRef[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [aclNotice, setAclNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onResize = () => setIsNarrowViewport(window.innerWidth < 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const loadBootstrap = useCallback(async (memberId?: string, spaceId?: SpaceId) => {
    try {
      setError(null);
      setNeedsManualPair(false);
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
      const status = (err as { status?: number })?.status;
      if (status === 401) {
        clearDeviceToken();
        setNeedsManualPair(true);
        return;
      }
      setError(
        err instanceof Error
          ? `Could not connect to local @family-os/core hub (${err.message}). Start it with \`corepack pnpm hub\`.`
          : 'Could not connect to local @family-os/core hub.'
      );
    }
  }, []);

  useEffect(() => {
    if (!pairCode) {
      void loadBootstrap();
    }
  }, [loadBootstrap, pairCode]);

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
      const [nextItems, nextSuggestions] = await Promise.all([
        hubClient.listItems(activeMemberId, spaceBot, activeSpaceId),
        hubClient.listSuggestions(activeMemberId, activeSpaceId, 'open'),
      ]);
      setItems(nextItems);
      setOpenSuggestionsCount(nextSuggestions.length);
    } catch {
      setItems([]);
      setOpenSuggestionsCount(0);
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

  // Space-isolated live WebSocket subscription
  useEffect(() => {
    if (!bootstrap) return;
    const disconnect = hubClient.connectWebSocket(bootstrap.activeMemberId, {
      onStatusChange: setWsConnected,
      onEvent: (event: RealtimeEvent) => {
        if (event.type === 'hub:ready') return;
        if (event.spaceId && event.spaceId !== bootstrap.activeSpaceId) return;

        if (event.type === 'chat.message') {
          const payload = event.payload as {
            botId?: string;
            userMessage?: ChatMessage;
            botReply?: ChatMessage;
            message?: ChatMessage;
          };
          if (payload.botId && payload.botId !== activeBotId) return;
          setMessages((prev) => {
            const ids = new Set(prev.map((m) => m.id));
            const next = [...prev];
            for (const candidate of [payload.userMessage, payload.botReply, payload.message]) {
              if (candidate && !ids.has(candidate.id)) {
                ids.add(candidate.id);
                next.push(candidate);
              }
            }
            return next;
          });
        } else if (
          event.type === 'item.updated' ||
          event.type === 'item.needs_you' ||
          event.type === 'memory.changed' ||
          event.type === 'suggestion.updated' ||
          event.type === 'automation.triggered' ||
          event.type === 'vault.updated' ||
          event.type === 'orchestration.message'
        ) {
          void loadSpaceData();
        }
      },
    });

    return disconnect;
  }, [bootstrap, activeBotId, loadSpaceData]);

  const handleClaimPairing = async (code: string, deviceLabel?: string) => {
    await hubClient.claimPairingInvite(code, deviceLabel);
    setPairCode(null);
    setNeedsManualPair(false);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.delete('pair');
      window.history.replaceState({}, '', url.pathname + url.search);
    }
    await loadBootstrap();
  };

  const handleUnpair = () => {
    clearDeviceToken();
    setBootstrap(null);
    setNeedsManualPair(true);
  };

  const handleSelectMember = (memberId: string) => {
    if (activeSection === 'settings') {
      const target = bootstrap?.members.find((m) => m.id === memberId);
      if (target && target.role !== 'parent') {
        setActiveSection('bot');
      }
    }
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
    const res = await hubClient.sendMessage(
      bootstrap.activeMemberId,
      activeBotId,
      bootstrap.activeSpaceId,
      content
    );
    setMessages((prev) => {
      const ids = new Set(prev.map((m) => m.id));
      const next = [...prev];
      if (!ids.has(res.userMessage.id)) next.push(res.userMessage);
      if (!ids.has(res.botReply.id)) next.push(res.botReply);
      return next;
    });
    if (res.undoableActions?.length) {
      setUndoableActions((prev) => [...res.undoableActions, ...prev].slice(0, 8));
    }
    if (res.createdItems?.length || res.createdMemories?.length) {
      void loadSpaceData();
    }
  };

  const handleUndoAction = async (auditId: string) => {
    if (!bootstrap) return;
    await hubClient.undoAuditAction(bootstrap.activeMemberId, auditId);
    setUndoableActions((prev) =>
      prev.map((u) => (u.auditId === auditId ? { ...u, undone: true } : u))
    );
    void loadSpaceData();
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

  if (pairCode || needsManualPair) {
    return (
      <PairingClaimScreen
        initialCode={pairCode ?? ''}
        onClaim={handleClaimPairing}
      />
    );
  }

  if (error) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-slate-950 p-6 text-center">
        <div className="max-w-lg rounded-2xl border border-amber-500/30 bg-amber-500/10 p-5 text-xs text-amber-200">
          <div className="text-sm font-semibold text-amber-100">Waiting for Local Family OS Hub</div>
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
        Connecting to embedded Family OS Hub…
      </div>
    );
  }

  const isPairedMobile = bootstrap.authMode === 'bearer' || Boolean(getStoredDeviceToken());
  const useMobileUi = !forceDesktop && (isMobileRoute() || isNarrowViewport || isPairedMobile);

  if (useMobileUi) {
    return (
      <MobilePwaView
        member={activeMember}
        pairedDeviceLabel={bootstrap.pairedDevice?.deviceLabel ?? null}
        wsConnected={wsConnected}
        permittedSpaces={permittedSpaces}
        activeSpaceId={bootstrap.activeSpaceId}
        bots={bootstrap.bots}
        activeBotId={activeBotId}
        workspace={botWorkspace}
        items={items}
        messages={messages}
        memories={memories}
        undoableActions={undoableActions}
        aclNotice={aclNotice}
        canSwitchToDesktop={!isPairedMobile && !isNarrowViewport}
        onSelectSpace={handleSelectSpace}
        onSelectBot={handleSelectBot}
        onSendMessage={handleSendMessage}
        onAddMemory={handleAddMemory}
        onApproveAsk={handleApproveAsk}
        onUndoAction={handleUndoAction}
        onSwitchToDesktop={() => setForceDesktop(true)}
        onUnpair={handleUnpair}
      />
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
          memberRole={activeMember.role}
          permittedSpaces={permittedSpaces}
          activeSpaceId={bootstrap.activeSpaceId}
          bots={bootstrap.bots}
          activeBotId={activeBotId}
          activeSection={activeSection}
          needsYouCount={needsYouCount}
          openSuggestionsCount={openSuggestionsCount}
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
              undoableActions={undoableActions}
              aclNotice={aclNotice}
              onSendMessage={handleSendMessage}
              onAddMemory={handleAddMemory}
              onUndoAction={handleUndoAction}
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

          {activeSection === 'vault' && (
            <FileVaultPanel
              member={activeMember}
              permittedSpaces={permittedSpaces}
              activeSpaceId={bootstrap.activeSpaceId}
            />
          )}

          {activeSection === 'connectors' && (
            <ConnectorsHandoffsPanel
              member={activeMember}
              activeSpaceId={bootstrap.activeSpaceId}
              bots={bootstrap.bots}
              items={items}
              onRefreshItems={loadSpaceData}
            />
          )}

          {activeSection === 'automations' && (
            <AutomationsPanel
              member={activeMember}
              activeSpaceId={bootstrap.activeSpaceId}
              bots={bootstrap.bots}
              onRefreshItems={loadSpaceData}
              onSuggestionsChanged={setOpenSuggestionsCount}
            />
          )}

          {activeSection === 'settings' && (
            <SettingsPairingPanel
              activeMember={activeMember}
              members={bootstrap.members}
            />
          )}
        </main>
      </div>
    </div>
  );
};
