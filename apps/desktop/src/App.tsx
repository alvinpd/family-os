import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Artifact,
  ArtifactUpdateSummary,
  BotWorkspace,
  CalendarUpdateSummary,
  ChatMessage,
  ChildLimits,
  Chore,
  FamilyMember,
  HouseholdItem,
  KioskDashboard,
  KioskElevationStatus,
  MemoryEntry,
  RealtimeEvent,
  SpaceId,
  UndoableActionRef,
} from '@family-os/shared';
import {
  clearDeviceToken,
  getHostSessionToken,
  getStoredDeviceToken,
  hubClient,
  setHostSessionToken,
  setKioskElevationToken,
  type HubBootstrapState,
} from './api/hubClient';
import { TopBar } from './components/TopBar';
import { LeftRail, type NavSection } from './components/LeftRail';
import { ArtifactsPanel } from './components/ArtifactsPanel';
import { BotWorkspacePanel } from './components/BotWorkspacePanel';
import { CalendarPanel } from './components/CalendarPanel';
import { ItemsInboxPanel } from './components/ItemsInboxPanel';
import { SettingsPairingPanel } from './components/SettingsPairingPanel';
import { MobilePwaView, PairingClaimScreen } from './components/MobilePwaView';
import { AutomationsPanel } from './components/AutomationsPanel';
import { FileVaultPanel } from './components/FileVaultPanel';
import { ConnectorsHandoffsPanel } from './components/ConnectorsHandoffsPanel';
import { SupervisionSecurityPanel } from './components/SupervisionSecurityPanel';
import { BackupPanel } from './components/BackupPanel';
import { KidModeView } from './components/KidModeView';
import { KioskView } from './components/KioskView';
import { PinModal } from './components/PinModal';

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

function isInitialKioskRoute(): boolean {
  if (typeof window === 'undefined') return false;
  return new URLSearchParams(window.location.search).get('mode') === 'kiosk';
}

export const App: React.FC = () => {
  const [pairCode, setPairCode] = useState<string | null>(() => readInitialPairCode());
  const [needsManualPair, setNeedsManualPair] = useState(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );
  const [forceDesktop, setForceDesktop] = useState(false);
  const [forceKiosk, setForceKiosk] = useState(() => isInitialKioskRoute());

  const [bootstrap, setBootstrap] = useState<HubBootstrapState | null>(null);
  const [activeBotId, setActiveBotId] = useState<string>('scheduler');
  const [activeSection, setActiveSection] = useState<NavSection>('bot');
  const [botWorkspace, setBotWorkspace] = useState<BotWorkspace | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [items, setItems] = useState<HouseholdItem[]>([]);
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const [messageArtifactUpdates, setMessageArtifactUpdates] = useState<
    Record<string, ArtifactUpdateSummary[]>
  >({});
  const [messageCalendarUpdates, setMessageCalendarUpdates] = useState<
    Record<string, CalendarUpdateSummary[]>
  >({});
  const [todayEventCount, setTodayEventCount] = useState(0);
  const [calendarRefreshSignal, setCalendarRefreshSignal] = useState(0);
  const [focusedCalendarEventId, setFocusedCalendarEventId] = useState<string | null>(null);
  const [openSuggestionsCount, setOpenSuggestionsCount] = useState(0);
  const [undoableActions, setUndoableActions] = useState<UndoableActionRef[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [aclNotice, setAclNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Phase 4 state: PIN modal, Kid mode data, Kitchen Kiosk dashboard + elevation
  const [pinModal, setPinModal] = useState<{
    mode: 'unlock' | 'change-pin';
    member: FamilyMember & { hasPin?: boolean };
    requireCurrentPin?: boolean;
  } | null>(null);
  const [kioskDashboard, setKioskDashboard] = useState<KioskDashboard | null>(null);
  const [kioskElevation, setKioskElevation] = useState<KioskElevationStatus | null>(null);
  const [kioskLoading, setKioskLoading] = useState(false);
  const [kioskError, setKioskError] = useState<string | null>(null);
  const [kidChores, setKidChores] = useState<Chore[]>([]);
  const [kidLimitStatus, setKidLimitStatus] = useState<{
    limits: ChildLimits;
    messagesUsedToday: number;
    remainingMessages: number | null;
    inQuietHours: boolean;
  } | null>(null);
  const idleTimerRef = useRef<number | null>(null);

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

  const refreshArtifacts = useCallback(
    async (memberIdOverride?: string) => {
      const targetMemberId = memberIdOverride ?? bootstrap?.activeMemberId;
      if (!targetMemberId) return;
      try {
        const nextArtifacts = await hubClient.listArtifacts(targetMemberId);
        setArtifacts(nextArtifacts);
      } catch {
        setArtifacts([]);
      }
    },
    [bootstrap?.activeMemberId]
  );

  const refreshTodayCalendarCount = useCallback(
    async (memberIdOverride?: string) => {
      const targetMemberId = memberIdOverride ?? bootstrap?.activeMemberId;
      if (!targetMemberId) return;
      try {
        const now = new Date();
        const from = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
          0,
          0,
          0,
          0
        ).toISOString();
        const to = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
          23,
          59,
          59,
          999
        ).toISOString();
        const res = await hubClient.listCalendarEvents(targetMemberId, {
          from,
          to,
          includeWorkFreeBusy: false,
        });
        setTodayEventCount(res.events.length);
      } catch {
        setTodayEventCount(0);
      }
    },
    [bootstrap?.activeMemberId]
  );

  const loadSpaceData = useCallback(async () => {
    if (!bootstrap || !activeMember) return;
    const { activeMemberId, activeSpaceId } = bootstrap;

    if (activeMember.role === 'kiosk' || forceKiosk) {
      setKioskLoading(true);
      setKioskError(null);
      try {
        const dash = await hubClient.getKioskDashboard('kiosk');
        setKioskDashboard(dash);
        setKioskElevation(dash.elevation);
      } catch (err) {
        setKioskError(err instanceof Error ? err.message : 'Failed to load kiosk board.');
      } finally {
        setKioskLoading(false);
      }
      return;
    }

    void refreshArtifacts(activeMemberId);
    void refreshTodayCalendarCount(activeMemberId);

    if (activeMember.role === 'child') {
      try {
        const [chores, limitStatus, dash] = await Promise.all([
          hubClient.listChores(activeMemberId),
          hubClient.getMyLimitStatus(activeMemberId),
          hubClient.getKioskDashboard(activeMemberId),
        ]);
        setKidChores(chores);
        setKidLimitStatus(limitStatus);
        setKioskDashboard(dash);
      } catch {
        // Ignore transient kid helper load failures
      }
    }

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
  }, [bootstrap, activeMember, activeBotId, forceKiosk, refreshArtifacts, refreshTodayCalendarCount]);

  useEffect(() => {
    void loadSpaceData();
  }, [loadSpaceData]);

  // Client-side host idle auto-lock synced with securitySettings.idleTimeoutMs
  useEffect(() => {
    const token = getHostSessionToken();
    const session = bootstrap?.hostSession;
    if (!token || !session || session.locked || bootstrap?.authMode !== 'loopback') {
      return;
    }

    const timeoutMs = session.idleTimeoutMs || 300_000;
    const resetTimer = () => {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
      }
      idleTimerRef.current = window.setTimeout(() => {
        void hubClient.lockHostSession().then(() => {
          setActiveSection('bot');
          void loadBootstrap('kiosk', 'family:shared');
        });
      }, timeoutMs);
    };

    resetTimer();
    const events: Array<keyof WindowEventMap> = [
      'pointerdown',
      'keydown',
      'mousemove',
      'scroll',
    ];
    for (const evt of events) {
      window.addEventListener(evt, resetTimer, { passive: true });
    }
    return () => {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
      }
      for (const evt of events) {
        window.removeEventListener(evt, resetTimer);
      }
    };
  }, [bootstrap?.hostSession, bootstrap?.authMode, loadBootstrap]);

  // Space-isolated live WebSocket subscription
  useEffect(() => {
    if (!bootstrap) return;
    const disconnect = hubClient.connectWebSocket(bootstrap.activeMemberId, {
      onStatusChange: setWsConnected,
      onEvent: (event: RealtimeEvent) => {
        if (event.type === 'hub:ready') return;
        if (event.type === 'security.locked') {
          setHostSessionToken(null);
          setActiveSection('bot');
          void loadBootstrap('kiosk', 'family:shared');
          return;
        }
        if (event.type === 'artifact.updated') {
          void refreshArtifacts(bootstrap.activeMemberId);
          if (activeMember?.role === 'kiosk' || forceKiosk) {
            void loadSpaceData();
          }
          return;
        }
        if (event.type === 'calendar.updated') {
          setCalendarRefreshSignal((n) => n + 1);
          void refreshTodayCalendarCount(bootstrap.activeMemberId);
          if (activeMember?.role === 'kiosk' || activeMember?.role === 'child' || forceKiosk) {
            void loadSpaceData();
          }
          return;
        }
        if (event.spaceId && event.spaceId !== bootstrap.activeSpaceId) return;

        if (event.type === 'chat.message') {
          const payload = event.payload as {
            botId?: string;
            userMessage?: ChatMessage;
            botReply?: ChatMessage;
            message?: ChatMessage;
            artifactUpdates?: ArtifactUpdateSummary[];
            calendarUpdates?: CalendarUpdateSummary[];
          };
          if (payload.artifactUpdates?.length) {
            void refreshArtifacts(bootstrap.activeMemberId);
          }
          if (payload.calendarUpdates?.length) {
            setCalendarRefreshSignal((n) => n + 1);
            void refreshTodayCalendarCount(bootstrap.activeMemberId);
          }
          if (payload.botId && payload.botId !== activeBotId) return;
          if (payload.botReply?.id && payload.artifactUpdates?.length) {
            setMessageArtifactUpdates((prev) => ({
              ...prev,
              [payload.botReply!.id]: payload.artifactUpdates!,
            }));
          }
          if (payload.botReply?.id && payload.calendarUpdates?.length) {
            setMessageCalendarUpdates((prev) => ({
              ...prev,
              [payload.botReply!.id]: payload.calendarUpdates!,
            }));
          }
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
          event.type === 'orchestration.message' ||
          event.type === 'chore.updated' ||
          event.type === 'backup.completed'
        ) {
          void loadSpaceData();
        }
      },
    });

    return disconnect;
  }, [
    bootstrap,
    activeBotId,
    activeMember?.role,
    forceKiosk,
    loadSpaceData,
    loadBootstrap,
    refreshArtifacts,
    refreshTodayCalendarCount,
  ]);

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
    const target = bootstrap?.members.find((m) => m.id === memberId);
    if (!target) return;

    if (target.role === 'kiosk') {
      setForceKiosk(true);
      setHostSessionToken(null);
      setKioskElevationToken(null);
      setActiveSection('bot');
      void loadBootstrap('kiosk', 'family:shared');
      return;
    }

    if (target.hasPin) {
      setPinModal({ mode: 'unlock', member: target });
      return;
    }

    setForceKiosk(false);
    setHostSessionToken(null);
    setKioskElevationToken(null);
    if (
      (activeSection === 'settings' ||
        activeSection === 'supervision' ||
        activeSection === 'backup') &&
      target.role !== 'parent'
    ) {
      setActiveSection('bot');
    }
    void loadBootstrap(memberId, undefined);
  };

  const handleLockHostSession = async () => {
    await hubClient.lockHostSession();
    setKioskElevationToken(null);
    setActiveSection('bot');
    await loadBootstrap('kiosk', 'family:shared');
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
    if (res.artifactUpdates?.length) {
      setMessageArtifactUpdates((prev) => ({
        ...prev,
        [res.botReply.id]: res.artifactUpdates!,
      }));
      void refreshArtifacts();
    }
    if (res.calendarUpdates?.length) {
      setMessageCalendarUpdates((prev) => ({
        ...prev,
        [res.botReply.id]: res.calendarUpdates!,
      }));
      setCalendarRefreshSignal((n) => n + 1);
      void refreshTodayCalendarCount();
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
    setCalendarRefreshSignal((n) => n + 1);
    void refreshArtifacts();
    void refreshTodayCalendarCount();
    void loadSpaceData();
  };

  const handleOpenArtifact = useCallback((artifactId: string) => {
    setSelectedArtifactId(artifactId);
    setActiveSection('artifacts');
  }, []);

  const handleOpenCalendar = useCallback((eventId?: string) => {
    if (eventId) {
      setFocusedCalendarEventId(eventId);
    }
    setActiveSection('calendar');
  }, []);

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
    verifiedWithPin: boolean,
    pin?: string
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
      verifiedWithPin,
      pin
    );
    setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
  };

  const uncheckedGroceryCount = useMemo(() => {
    return artifacts
      .filter((art) => art.kind === 'grocery_list')
      .reduce(
        (sum, art) => sum + (art.content.items ?? []).filter((item) => !item.checked).length,
        0
      );
  }, [artifacts]);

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
        members={bootstrap.members}
        pairedDeviceLabel={bootstrap.pairedDevice?.deviceLabel ?? null}
        wsConnected={wsConnected}
        permittedSpaces={permittedSpaces}
        activeSpaceId={bootstrap.activeSpaceId}
        bots={bootstrap.bots}
        activeBotId={activeBotId}
        workspace={botWorkspace}
        items={items}
        artifacts={artifacts}
        selectedArtifactId={selectedArtifactId}
        uncheckedGroceryCount={uncheckedGroceryCount}
        todayEventCount={todayEventCount}
        calendarRefreshSignal={calendarRefreshSignal}
        focusedCalendarEventId={focusedCalendarEventId}
        messages={messages}
        memories={memories}
        undoableActions={undoableActions}
        messageArtifactUpdates={messageArtifactUpdates}
        messageCalendarUpdates={messageCalendarUpdates}
        aclNotice={aclNotice}
        canSwitchToDesktop={!isPairedMobile && !isNarrowViewport}
        onSelectSpace={handleSelectSpace}
        onSelectBot={handleSelectBot}
        onSelectArtifact={setSelectedArtifactId}
        onRefreshArtifacts={refreshArtifacts}
        onFocusedCalendarEventHandled={() => setFocusedCalendarEventId(null)}
        onSelectCalendarEvent={(eventId) => setFocusedCalendarEventId(eventId)}
        onSendMessage={handleSendMessage}
        onAddMemory={handleAddMemory}
        onApproveAsk={handleApproveAsk}
        onUndoAction={handleUndoAction}
        onSwitchToDesktop={() => setForceDesktop(true)}
        onUnpair={handleUnpair}
      />
    );
  }

  const renderPinModal = () =>
    pinModal ? (
      <PinModal
        open={true}
        mode={pinModal.mode}
        member={pinModal.member}
        requireCurrentPin={pinModal.requireCurrentPin}
        onSubmit={async ({ pin, currentPin }) => {
          if (pinModal.mode === 'unlock') {
            await hubClient.unlockProfile(pinModal.member.id, pin);
            setForceKiosk(false);
            setPinModal(null);
            await loadBootstrap(pinModal.member.id, undefined);
          } else {
            await hubClient.setMemberPin(pinModal.member.id, {
              targetMemberId: pinModal.member.id,
              pin,
              currentPin,
            });
            setPinModal(null);
            await loadBootstrap(bootstrap.activeMemberId, bootstrap.activeSpaceId);
          }
        }}
        onClose={() => setPinModal(null)}
      />
    ) : null;

  if (activeMember.role === 'kiosk' || forceKiosk) {
    return (
      <>
        <KioskView
          members={bootstrap.members}
          dashboard={kioskDashboard}
          elevation={kioskElevation}
          loading={kioskLoading}
          error={kioskError}
          onToggleChore={async (choreId, avatarMemberId) => {
            await hubClient.toggleKioskChore('kiosk', choreId, avatarMemberId);
            await loadSpaceData();
          }}
          onElevate={async (parentMemberId, pin) => {
            const res = await hubClient.elevateKiosk(parentMemberId, pin);
            setKioskElevation(res.elevation);
            await loadSpaceData();
          }}
          onEndElevation={async () => {
            await hubClient.endKioskElevation();
            setKioskElevation(null);
            await loadSpaceData();
          }}
          onRefresh={loadSpaceData}
          onExitKiosk={handleSelectMember}
        />
        {renderPinModal()}
      </>
    );
  }

  if (activeMember.role === 'child') {
    return (
      <>
        <KidModeView
          member={activeMember}
          members={bootstrap.members}
          activeSpaceId={bootstrap.activeSpaceId}
          permittedSpaces={permittedSpaces}
          bots={bootstrap.bots}
          activeBotId={activeBotId}
          workspace={botWorkspace}
          messages={messages}
          chores={kidChores}
          todaySchedule={kioskDashboard?.todaySchedule ?? []}
          limitStatus={kidLimitStatus}
          onSelectMember={handleSelectMember}
          onSelectSpace={handleSelectSpace}
          onSelectBot={handleSelectBot}
          onSendMessage={async (content) => {
            await handleSendMessage(content);
            await loadSpaceData();
          }}
          onToggleChore={async (choreId) => {
            await hubClient.toggleKioskChore(activeMember.id, choreId, activeMember.id);
            await loadSpaceData();
          }}
          onOpenKiosk={() => setForceKiosk(true)}
          onOpenChangePin={() =>
            setPinModal({
              mode: 'change-pin',
              member: activeMember,
              requireCurrentPin: Boolean(activeMember.hasPin),
            })
          }
        />
        {renderPinModal()}
      </>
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
        hasActivePinSession={Boolean(getHostSessionToken())}
        onSelectMember={handleSelectMember}
        onLockSession={() => void handleLockHostSession()}
        onOpenKiosk={() => setForceKiosk(true)}
        onOpenChangePin={() =>
          setPinModal({
            mode: 'change-pin',
            member: activeMember,
            requireCurrentPin: Boolean(activeMember.hasPin),
          })
        }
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
          todayEventCount={todayEventCount}
          uncheckedGroceryCount={uncheckedGroceryCount}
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
              messageArtifactUpdates={messageArtifactUpdates}
              messageCalendarUpdates={messageCalendarUpdates}
              aclNotice={aclNotice}
              onSendMessage={handleSendMessage}
              onAddMemory={handleAddMemory}
              onUndoAction={handleUndoAction}
              onOpenArtifact={handleOpenArtifact}
              onOpenCalendar={handleOpenCalendar}
            />
          )}

          {activeSection === 'items' && (
            <ItemsInboxPanel
              member={activeMember}
              activeSpaceId={bootstrap.activeSpaceId}
              items={items}
              hasConfiguredPin={Boolean(activeMember.hasPin)}
              onApproveAsk={handleApproveAsk}
            />
          )}

          {activeSection === 'calendar' && (
            <CalendarPanel
              member={activeMember}
              members={bootstrap.members}
              permittedSpaces={permittedSpaces}
              activeSpaceId={bootstrap.activeSpaceId}
              refreshSignal={calendarRefreshSignal}
              focusedEventId={focusedCalendarEventId}
              onFocusedEventHandled={() => setFocusedCalendarEventId(null)}
              onUndoAction={handleUndoAction}
            />
          )}

          {activeSection === 'artifacts' && (
            <ArtifactsPanel
              member={activeMember}
              permittedSpaces={permittedSpaces}
              activeSpaceId={bootstrap.activeSpaceId}
              artifacts={artifacts}
              selectedArtifactId={selectedArtifactId}
              onSelectArtifact={setSelectedArtifactId}
              onArtifactsChanged={refreshArtifacts}
              onUndoAction={handleUndoAction}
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

          {activeSection === 'supervision' && (
            <SupervisionSecurityPanel
              activeMember={activeMember}
              members={bootstrap.members}
              bots={bootstrap.bots}
              onSecurityChanged={() =>
                void loadBootstrap(bootstrap.activeMemberId, bootstrap.activeSpaceId)
              }
            />
          )}

          {activeSection === 'backup' && <BackupPanel activeMember={activeMember} />}

          {activeSection === 'settings' && (
            <SettingsPairingPanel
              activeMember={activeMember}
              members={bootstrap.members}
            />
          )}
        </main>
      </div>
      {renderPinModal()}
    </div>
  );
};
