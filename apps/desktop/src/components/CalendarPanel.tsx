import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  Clock,
  EyeOff,
  Lock,
  MapPin,
  Plus,
  RotateCcw,
  Save,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type {
  CalendarConflict,
  CalendarEvent,
  CalendarEventCategory,
  FamilyMember,
  Space,
  SpaceId,
} from '@family-os/shared';
import { hubClient } from '../api/hubClient';

export type CalendarViewMode = 'month' | 'week' | 'agenda';

interface CalendarPanelProps {
  member: FamilyMember;
  members: FamilyMember[];
  permittedSpaces: Space[];
  activeSpaceId: SpaceId;
  refreshSignal?: number;
  focusedEventId?: string | null;
  onFocusedEventHandled?: () => void;
  onUndoAction?: (auditId: string) => Promise<void>;
  compact?: boolean;
}

const CATEGORY_OPTIONS: Array<{ id: CalendarEventCategory; label: string }> = [
  { id: 'family', label: 'Family' },
  { id: 'school', label: 'School' },
  { id: 'sports', label: 'Sports' },
  { id: 'medical', label: 'Medical' },
  { id: 'personal', label: 'Personal' },
];

const WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function toLocalDateInput(iso: string): string {
  const d = new Date(iso);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function toLocalTimeInput(iso: string): string {
  const d = new Date(iso);
  const h = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${h}:${min}`;
}

function buildIsoFromLocal(dateStr: string, timeStr: string): string {
  const [y, m, d] = dateStr.split('-').map((n) => Number.parseInt(n, 10));
  const [hh, mm] = timeStr.split(':').map((n) => Number.parseInt(n, 10));
  return new Date(y || 2026, (m || 1) - 1, d || 1, hh || 0, mm || 0, 0, 0).toISOString();
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function endOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

function startOfWeekMonday(d: Date): Date {
  const s = startOfDay(d);
  const dow = (s.getDay() + 6) % 7; // 0 = Monday ... 6 = Sunday
  s.setDate(s.getDate() - dow);
  return s;
}

function addDays(d: Date, delta: number): Date {
  const next = new Date(d);
  next.setDate(next.getDate() + delta);
  return next;
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function eventOccursOnDay(evt: CalendarEvent, day: Date): boolean {
  const dayStart = startOfDay(day).getTime();
  const dayEnd = endOfDay(day).getTime();
  const evtStart = Date.parse(evt.startAt);
  const evtEnd = Date.parse(evt.endAt);
  return evtEnd > dayStart && evtStart <= dayEnd;
}

function formatEventTime(evt: CalendarEvent): string {
  if (evt.allDay) return 'All Day';
  return new Date(evt.startAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatEventRange(evt: CalendarEvent): string {
  if (evt.allDay) {
    return `${new Date(evt.startAt).toLocaleDateString([], {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    })} · All Day`;
  }
  const start = new Date(evt.startAt);
  const end = new Date(evt.endAt);
  return `${start.toLocaleDateString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  })} · ${start.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} – ${end.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

export const CalendarPanel: React.FC<CalendarPanelProps> = ({
  member,
  members,
  permittedSpaces,
  activeSpaceId,
  refreshSignal = 0,
  focusedEventId,
  onFocusedEventHandled,
  onUndoAction,
  compact = false,
}) => {
  const [viewMode, setViewMode] = useState<CalendarViewMode>(compact ? 'agenda' : 'week');
  const [cursorDate, setCursorDate] = useState<Date>(() => startOfDay(new Date()));
  const [spaceFilter, setSpaceFilter] = useState<'all' | SpaceId>('all');
  const [memberFilter, setMemberFilter] = useState<'all' | string>('all');
  const [includeWorkFreeBusy, setIncludeWorkFreeBusy] = useState(true);

  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [conflicts, setConflicts] = useState<CalendarConflict[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUndo, setLastUndo] = useState<{ auditId: string; label: string } | null>(null);

  // Modal state for Add / Edit Event
  const [modalOpen, setModalOpen] = useState(false);
  const [editingEvent, setEditingEvent] = useState<CalendarEvent | null>(null);
  const [formSpaceId, setFormSpaceId] = useState<SpaceId>(activeSpaceId);
  const [formTitle, setFormTitle] = useState('');
  const [formStartDate, setFormStartDate] = useState(() => toLocalDateInput(new Date().toISOString()));
  const [formStartTime, setFormStartTime] = useState('15:00');
  const [formEndDate, setFormEndDate] = useState(() => toLocalDateInput(new Date().toISOString()));
  const [formEndTime, setFormEndTime] = useState('16:00');
  const [formAllDay, setFormAllDay] = useState(false);
  const [formMemberIds, setFormMemberIds] = useState<string[]>([]);
  const [formCategory, setFormCategory] = useState<CalendarEventCategory>('family');
  const [formLocation, setFormLocation] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const isReadOnly = member.role === 'kiosk';
  const memberMap = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const filterableMembers = useMemo(
    () => members.filter((m) => m.role !== 'kiosk'),
    [members]
  );

  // Compute query window [from, to] based on active viewMode & cursorDate
  const windowRange = useMemo(() => {
    if (viewMode === 'month') {
      const monthStart = new Date(cursorDate.getFullYear(), cursorDate.getMonth(), 1);
      const monthEnd = new Date(cursorDate.getFullYear(), cursorDate.getMonth() + 1, 0);
      const gridStart = startOfWeekMonday(monthStart);
      const gridEnd = endOfDay(addDays(gridStart, 41));
      const label = cursorDate.toLocaleDateString([], { month: 'long', year: 'numeric' });
      return {
        from: gridStart.toISOString(),
        to: gridEnd.toISOString(),
        gridStart,
        daysCount: 42,
        monthEnd,
        label,
      };
    }

    if (viewMode === 'week') {
      const weekStart = startOfWeekMonday(cursorDate);
      const weekEnd = endOfDay(addDays(weekStart, 6));
      const label = `${weekStart.toLocaleDateString([], {
        month: 'short',
        day: 'numeric',
      })} – ${weekEnd.toLocaleDateString([], {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })}`;
      return {
        from: weekStart.toISOString(),
        to: weekEnd.toISOString(),
        gridStart: weekStart,
        daysCount: 7,
        label,
      };
    }

    // Agenda: 14-day rolling window starting from cursorDate
    const agendaStart = startOfDay(cursorDate);
    const agendaEnd = endOfDay(addDays(agendaStart, 13));
    const label = `Next 14 Days · ${agendaStart.toLocaleDateString([], {
      month: 'short',
      day: 'numeric',
    })}`;
    return {
      from: agendaStart.toISOString(),
      to: agendaEnd.toISOString(),
      gridStart: agendaStart,
      daysCount: 14,
      label,
    };
  }, [viewMode, cursorDate]);

  const loadEvents = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await hubClient.listCalendarEvents(member.id, {
        from: windowRange.from,
        to: windowRange.to,
        spaceId: spaceFilter === 'all' ? undefined : spaceFilter,
        memberId: memberFilter === 'all' ? undefined : memberFilter,
        includeWorkFreeBusy,
      });
      setEvents(res.events);
      setConflicts(res.conflicts);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load calendar events.');
    } finally {
      setLoading(false);
    }
  }, [
    member.id,
    windowRange.from,
    windowRange.to,
    spaceFilter,
    memberFilter,
    includeWorkFreeBusy,
  ]);

  useEffect(() => {
    void loadEvents();
  }, [loadEvents, refreshSignal]);

  // If navigated directly from a "Calendar Updated" chip in chat, switch to Agenda/jump to event date
  useEffect(() => {
    if (!focusedEventId) return;
    const match = events.find((e) => e.id === focusedEventId);
    if (match) {
      setViewMode('agenda');
      setCursorDate(startOfDay(new Date(match.startAt)));
      onFocusedEventHandled?.();
    } else if (!loading) {
      // Fetch broadly once to locate the focused event date
      void hubClient
        .listCalendarEvents(member.id, { includeWorkFreeBusy: false })
        .then((res) => {
          const found = res.events.find((e) => e.id === focusedEventId);
          if (found) {
            setViewMode('agenda');
            setCursorDate(startOfDay(new Date(found.startAt)));
          }
          onFocusedEventHandled?.();
        })
        .catch(() => {
          onFocusedEventHandled?.();
        });
    }
  }, [focusedEventId, events, loading, member.id, onFocusedEventHandled]);

  const conflictingEventIds = useMemo(() => {
    const ids = new Set<string>();
    for (const c of conflicts) {
      ids.add(c.eventAId);
      ids.add(c.eventBId);
    }
    return ids;
  }, [conflicts]);

  const eventById = useMemo(() => new Map(events.map((e) => [e.id, e])), [events]);

  const handleNavigate = (direction: -1 | 0 | 1) => {
    if (direction === 0) {
      setCursorDate(startOfDay(new Date()));
      return;
    }
    if (viewMode === 'month') {
      setCursorDate(
        (prev) => new Date(prev.getFullYear(), prev.getMonth() + direction, 1)
      );
      return;
    }
    const stepDays = viewMode === 'week' ? 7 : 14;
    setCursorDate((prev) => addDays(prev, direction * stepDays));
  };

  const openCreateModal = (presetDate?: Date) => {
    if (isReadOnly) return;
    const targetDay = presetDate ?? cursorDate;
    const defaultStart = new Date(
      targetDay.getFullYear(),
      targetDay.getMonth(),
      targetDay.getDate(),
      15,
      0,
      0,
      0
    );
    const defaultEnd = new Date(defaultStart.getTime() + 3_600_000);
    const fallbackSpace = permittedSpaces.some((s) => s.id === activeSpaceId)
      ? activeSpaceId
      : (permittedSpaces[0]?.id ?? 'family:shared');

    setEditingEvent(null);
    setFormSpaceId(spaceFilter !== 'all' ? spaceFilter : fallbackSpace);
    setFormTitle('');
    setFormStartDate(toLocalDateInput(defaultStart.toISOString()));
    setFormStartTime(toLocalTimeInput(defaultStart.toISOString()));
    setFormEndDate(toLocalDateInput(defaultEnd.toISOString()));
    setFormEndTime(toLocalTimeInput(defaultEnd.toISOString()));
    setFormAllDay(false);
    setFormMemberIds(member.role !== 'kiosk' ? [member.id] : []);
    setFormCategory('family');
    setFormLocation('');
    setFormDescription('');
    setModalError(null);
    setModalOpen(true);
  };

  const openEditModal = (evt: CalendarEvent) => {
    if (evt.attenuated || evt.source === 'work_freebusy' || isReadOnly) {
      return;
    }
    setEditingEvent(evt);
    setFormSpaceId(evt.spaceId);
    setFormTitle(evt.title);
    setFormStartDate(toLocalDateInput(evt.startAt));
    setFormStartTime(toLocalTimeInput(evt.startAt));
    setFormEndDate(toLocalDateInput(evt.endAt));
    setFormEndTime(toLocalTimeInput(evt.endAt));
    setFormAllDay(evt.allDay);
    setFormMemberIds(evt.memberIds);
    setFormCategory(evt.category);
    setFormLocation(evt.location ?? '');
    setFormDescription(evt.description ?? '');
    setModalError(null);
    setModalOpen(true);
  };

  const toggleFormMember = (memberId: string) => {
    setFormMemberIds((prev) =>
      prev.includes(memberId) ? prev.filter((id) => id !== memberId) : [...prev, memberId]
    );
  };

  const handleSaveModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formTitle.trim()) {
      setModalError('Event title is required.');
      return;
    }

    const startAt = formAllDay
      ? buildIsoFromLocal(formStartDate, '00:00')
      : buildIsoFromLocal(formStartDate, formStartTime);
    const endAt = formAllDay
      ? new Date(
          new Date(buildIsoFromLocal(formEndDate || formStartDate, '23:59')).getTime() + 59_999
        ).toISOString()
      : buildIsoFromLocal(formEndDate || formStartDate, formEndTime);

    if (Date.parse(endAt) <= Date.parse(startAt)) {
      setModalError('End time must be after start time.');
      return;
    }

    setSaving(true);
    setModalError(null);
    try {
      if (editingEvent) {
        const res = await hubClient.updateCalendarEvent(member.id, editingEvent.id, {
          spaceId: formSpaceId,
          title: formTitle.trim(),
          startAt,
          endAt,
          allDay: formAllDay,
          memberIds: formMemberIds,
          category: formCategory,
          location: formLocation.trim() || null,
          description: formDescription.trim() || null,
        });
        setLastUndo({
          auditId: res.auditId,
          label: `Undo edit "${res.event.title}"`,
        });
      } else {
        const res = await hubClient.createCalendarEvent(member.id, {
          spaceId: formSpaceId,
          title: formTitle.trim(),
          startAt,
          endAt,
          allDay: formAllDay,
          memberIds: formMemberIds,
          category: formCategory,
          ...(formLocation.trim() ? { location: formLocation.trim() } : {}),
          ...(formDescription.trim() ? { description: formDescription.trim() } : {}),
        });
        setLastUndo({
          auditId: res.auditId,
          label: `Undo adding "${res.event.title}"`,
        });
      }
      setModalOpen(false);
      await loadEvents();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Failed to save event.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteEvent = async () => {
    if (!editingEvent) return;
    setSaving(true);
    setModalError(null);
    try {
      const res = await hubClient.deleteCalendarEvent(member.id, editingEvent.id);
      setLastUndo({
        auditId: res.auditId,
        label: `Restore deleted "${editingEvent.title}"`,
      });
      setModalOpen(false);
      await loadEvents();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Failed to delete event.');
    } finally {
      setSaving(false);
    }
  };

  const getEventAccentColor = (evt: CalendarEvent): string => {
    if (evt.attenuated || evt.category === 'work_busy') return '#64748b';
    const primaryMember = evt.memberIds.map((id) => memberMap.get(id)).find(Boolean);
    return primaryMember?.avatarColor ?? '#10b981';
  };

  const renderEventPill = (evt: CalendarEvent, showDate = false) => {
    const isAttenuated = Boolean(evt.attenuated || evt.source === 'work_freebusy');
    const hasConflict = conflictingEventIds.has(evt.id);
    const accent = getEventAccentColor(evt);
    const isFocused = Boolean(focusedEventId && evt.id === focusedEventId);
    const isRestrictedSpace =
      evt.spaceId === 'family:parents' || evt.spaceId.endsWith(':private');

    return (
      <button
        key={evt.id}
        type="button"
        onClick={() => openEditModal(evt)}
        disabled={isAttenuated || isReadOnly}
        style={{
          borderLeftColor: accent,
          borderLeftWidth: '3px',
        }}
        className={`group flex w-full flex-col gap-0.5 rounded-lg border px-2 py-1.5 text-left text-[11px] transition ${
          isAttenuated
            ? 'cursor-default border-slate-700/80 bg-slate-900/90 text-slate-300'
            : hasConflict
              ? 'border-amber-500/40 bg-amber-500/10 text-slate-100 hover:bg-amber-500/15'
              : 'border-slate-800 bg-slate-900/80 text-slate-100 hover:border-slate-700 hover:bg-slate-800/80'
        } ${isFocused ? 'ring-2 ring-indigo-500/70' : ''}`}
      >
        <div className="flex items-center justify-between gap-1.5">
          <span className="flex min-w-0 items-center gap-1 font-semibold">
            {isAttenuated && <EyeOff className="h-3 w-3 shrink-0 text-slate-400" />}
            {isRestrictedSpace && !isAttenuated && (
              <Lock className="h-2.5 w-2.5 shrink-0 text-amber-400" />
            )}
            <span className="truncate">{evt.title}</span>
          </span>
          {hasConflict && (
            <AlertTriangle
              aria-label="Scheduling conflict"
              className="h-3 w-3 shrink-0 text-amber-400"
            />
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-slate-400">
          <span>{showDate ? formatEventRange(evt) : formatEventTime(evt)}</span>
          {isAttenuated && (
            <span className="rounded bg-slate-800 px-1 py-0.2 font-mono text-[9px] text-slate-300">
              Free/Busy Only
            </span>
          )}
          {evt.spaceId !== 'family:shared' && (
            <span className="rounded bg-amber-500/10 px-1 font-mono text-[9px] text-amber-300">
              {evt.spaceId}
            </span>
          )}
        </div>

        {evt.memberIds.length > 0 && !isAttenuated && (
          <div className="mt-0.5 flex flex-wrap items-center gap-1">
            {evt.memberIds.map((id) => {
              const m = memberMap.get(id);
              return (
                <span
                  key={id}
                  className="inline-flex items-center gap-1 rounded-full bg-slate-950/70 px-1.5 py-0.2 text-[9px] text-slate-300"
                >
                  <span
                    className="h-1.5 w-1.5 rounded-full"
                    style={{ backgroundColor: m?.avatarColor ?? '#94a3b8' }}
                  />
                  <span>{m?.displayName.replace(/\s*\(.*\)$/, '') ?? id}</span>
                </span>
              );
            })}
          </div>
        )}
      </button>
    );
  };

  const daysGrid = useMemo(() => {
    return Array.from({ length: windowRange.daysCount }, (_, i) =>
      addDays(windowRange.gridStart, i)
    );
  }, [windowRange.gridStart, windowRange.daysCount]);

  const today = startOfDay(new Date());

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-slate-950 text-slate-100">
      {/* Header Toolbar */}
      <div
        className={`flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/50 ${
          compact ? 'px-3 py-2.5' : 'px-5 py-3.5'
        }`}
      >
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-indigo-600/20 text-indigo-300 ring-1 ring-indigo-500/30">
            <CalendarIcon className="h-4 w-4" />
          </div>
          <div>
            <h1 className="text-sm font-semibold text-white">Shared Family Calendar</h1>
            <p className="text-[11px] text-slate-400">
              Space-ACL synced · {events.length} event{events.length === 1 ? '' : 's'} in view
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* View Mode Switcher */}
          <div className="inline-flex rounded-lg border border-slate-800 bg-slate-950 p-0.5">
            {(['month', 'week', 'agenda'] as CalendarViewMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setViewMode(mode)}
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium capitalize transition ${
                  viewMode === mode
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {mode}
              </button>
            ))}
          </div>

          {/* Prev / Today / Next */}
          <div className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950 px-1 py-0.5">
            <button
              type="button"
              onClick={() => handleNavigate(-1)}
              aria-label="Previous period"
              className="rounded p-1 text-slate-300 hover:bg-slate-800"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => handleNavigate(0)}
              className="rounded px-2 py-0.5 text-[11px] font-medium text-slate-200 hover:bg-slate-800"
            >
              Today
            </button>
            <button
              type="button"
              onClick={() => handleNavigate(1)}
              aria-label="Next period"
              className="rounded p-1 text-slate-300 hover:bg-slate-800"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {!isReadOnly && (
            <button
              type="button"
              onClick={() => openCreateModal()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add Event</span>
            </button>
          )}
        </div>
      </div>

      {/* Filters Bar: Space chips, Member chips, Free/Busy toggle */}
      <div
        className={`flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 bg-slate-900/30 ${
          compact ? 'px-3 py-2' : 'px-5 py-2'
        }`}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[11px] font-semibold text-slate-400">
            {windowRange.label}
          </span>
          <span className="h-3.5 w-px bg-slate-800" aria-hidden="true" />
          <button
            type="button"
            onClick={() => setSpaceFilter('all')}
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
              spaceFilter === 'all'
                ? 'bg-slate-700 text-white'
                : 'bg-slate-900 text-slate-400 hover:text-slate-200'
            }`}
          >
            All Spaces
          </button>
          {permittedSpaces.map((sp) => (
            <button
              key={sp.id}
              type="button"
              onClick={() => setSpaceFilter(sp.id)}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                spaceFilter === sp.id
                  ? 'bg-indigo-600/30 text-indigo-200 ring-1 ring-indigo-500/40'
                  : 'bg-slate-900 text-slate-400 hover:text-slate-200'
              }`}
            >
              {(sp.kind === 'parents' || sp.kind === 'private') && (
                <Lock className="h-2.5 w-2.5 text-amber-400" />
              )}
              <span>{sp.name}</span>
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setMemberFilter('all')}
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition ${
              memberFilter === 'all'
                ? 'bg-slate-700 text-white'
                : 'bg-slate-900 text-slate-400 hover:text-slate-200'
            }`}
          >
            <Users className="h-3 w-3" />
            <span>Everyone</span>
          </button>
          {filterableMembers.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setMemberFilter((prev) => (prev === m.id ? 'all' : m.id))}
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                memberFilter === m.id
                  ? 'bg-slate-700 text-white ring-1 ring-slate-500'
                  : 'bg-slate-900 text-slate-400 hover:text-slate-200'
              }`}
            >
              <span
                className="h-2 w-2 rounded-full"
                style={{ backgroundColor: m.avatarColor }}
              />
              <span>{m.displayName.replace(/\s*\(.*\)$/, '')}</span>
            </button>
          ))}

          <button
            type="button"
            onClick={() => setIncludeWorkFreeBusy((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
              includeWorkFreeBusy
                ? 'border-sky-500/40 bg-sky-500/10 text-sky-200'
                : 'border-slate-800 bg-slate-900 text-slate-500'
            }`}
          >
            <EyeOff className="h-3 w-3" />
            <span>Work Free/Busy</span>
            <span className="rounded bg-slate-950/70 px-1 text-[9px] uppercase text-sky-300">
              Free/Busy Only
            </span>
          </button>
        </div>
      </div>

      {/* Notices: Error, Conflicts Banner, Undo Bar */}
      {(error || conflicts.length > 0 || lastUndo) && (
        <div className="space-y-1.5 border-b border-slate-800/70 bg-slate-900/20 px-4 py-2">
          {error && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200">
              {error}
            </div>
          )}

          {conflicts.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                <span>
                  <strong>
                    {conflicts.length} Schedule Conflict{conflicts.length === 1 ? '' : 's'}
                  </strong>
                  :{' '}
                  {conflicts
                    .slice(0, 2)
                    .map((c) => {
                      const a = eventById.get(c.eventAId);
                      const b = eventById.get(c.eventBId);
                      const timeStr = new Date(c.overlapStart).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      });
                      return `${a?.title ?? 'Event'} ↔ ${b?.title ?? 'Event'} (${timeStr})`;
                    })
                    .join(' · ')}
                </span>
              </div>
            </div>
          )}

          {lastUndo && onUndoAction && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-200">
              <span>Tier 1 reversible calendar update saved.</span>
              <button
                type="button"
                onClick={async () => {
                  const id = lastUndo.auditId;
                  setLastUndo(null);
                  await onUndoAction(id);
                  await loadEvents();
                }}
                className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2.5 py-0.5 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/30"
              >
                <RotateCcw className="h-3 w-3" />
                <span>{lastUndo.label}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Main Calendar Canvas */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {loading && events.length === 0 ? (
          <div className="flex h-48 items-center justify-center text-xs text-slate-400">
            Loading family calendar…
          </div>
        ) : viewMode === 'month' ? (
          <div className="space-y-1">
            <div className="grid grid-cols-7 gap-1.5 text-center text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              {WEEKDAY_NAMES.map((dayName) => (
                <div key={dayName} className="py-1">
                  {dayName}
                </div>
              ))}
            </div>
            <div className="grid grid-cols-7 gap-1.5">
              {daysGrid.map((day) => {
                const inCurrentMonth = day.getMonth() === cursorDate.getMonth();
                const isToday = isSameLocalDay(day, today);
                const dayEvents = events.filter((evt) => eventOccursOnDay(evt, day));
                return (
                  <div
                    key={day.toISOString()}
                    className={`min-h-26 rounded-xl border p-1.5 transition ${
                      isToday
                        ? 'border-indigo-500/50 bg-indigo-950/20'
                        : inCurrentMonth
                          ? 'border-slate-800 bg-slate-900/40'
                          : 'border-slate-900 bg-slate-950/40 opacity-55'
                    }`}
                  >
                    <div className="mb-1 flex items-center justify-between px-1">
                      <span
                        className={`text-[11px] font-semibold ${
                          isToday
                            ? 'rounded-full bg-indigo-600 px-1.5 py-0.2 text-white'
                            : 'text-slate-300'
                        }`}
                      >
                        {day.getDate()}
                      </span>
                      {!isReadOnly && (
                        <button
                          type="button"
                          onClick={() => openCreateModal(day)}
                          aria-label={`Add event on ${day.toDateString()}`}
                          className="rounded p-0.5 text-slate-500 hover:bg-slate-800 hover:text-slate-200"
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                    <div className="space-y-1">
                      {dayEvents.slice(0, 3).map((evt) => renderEventPill(evt, false))}
                      {dayEvents.length > 3 && (
                        <div className="px-1 text-[10px] text-slate-400">
                          +{dayEvents.length - 3} more
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : viewMode === 'week' ? (
          <div className="grid grid-cols-1 gap-2 md:grid-cols-7">
            {daysGrid.map((day) => {
              const isToday = isSameLocalDay(day, today);
              const dayEvents = events.filter((evt) => eventOccursOnDay(evt, day));
              return (
                <div
                  key={day.toISOString()}
                  className={`flex min-h-64 flex-col rounded-xl border p-2 ${
                    isToday
                      ? 'border-indigo-500/50 bg-indigo-950/20'
                      : 'border-slate-800 bg-slate-900/40'
                  }`}
                >
                  <div className="mb-2 flex items-center justify-between border-b border-slate-800/80 pb-1.5">
                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                        {day.toLocaleDateString([], { weekday: 'short' })}
                      </div>
                      <div
                        className={`text-sm font-bold ${
                          isToday ? 'text-indigo-300' : 'text-slate-100'
                        }`}
                      >
                        {day.toLocaleDateString([], { month: 'short', day: 'numeric' })}
                      </div>
                    </div>
                    {!isReadOnly && (
                      <button
                        type="button"
                        onClick={() => openCreateModal(day)}
                        aria-label={`Add event on ${day.toDateString()}`}
                        className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                  <div className="flex-1 space-y-1.5">
                    {dayEvents.length === 0 ? (
                      <div className="py-6 text-center text-[11px] text-slate-500">Free</div>
                    ) : (
                      dayEvents.map((evt) => renderEventPill(evt, false))
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          /* Agenda View */
          <div className="space-y-3">
            {events.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-800 p-8 text-center text-xs text-slate-400">
                No events scheduled in this 14-day window.
              </div>
            ) : (
              daysGrid
                .map((day) => ({
                  day,
                  dayEvents: events.filter((evt) => eventOccursOnDay(evt, day)),
                }))
                .filter((group) => group.dayEvents.length > 0)
                .map(({ day, dayEvents }) => {
                  const isToday = isSameLocalDay(day, today);
                  return (
                    <div
                      key={day.toISOString()}
                      className="rounded-xl border border-slate-800 bg-slate-900/40 p-3"
                    >
                      <div className="mb-2 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-white">
                            {day.toLocaleDateString([], {
                              weekday: 'long',
                              month: 'short',
                              day: 'numeric',
                            })}
                          </span>
                          {isToday && (
                            <span className="rounded-full bg-indigo-600/30 px-2 py-0.5 text-[10px] font-semibold text-indigo-200">
                              Today
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-slate-400">
                          {dayEvents.length} event{dayEvents.length === 1 ? '' : 's'}
                        </span>
                      </div>
                      <div className="space-y-2">
                        {dayEvents.map((evt) => (
                          <div key={evt.id} className="space-y-1">
                            {renderEventPill(evt, true)}
                            {evt.location && !evt.attenuated && (
                              <div className="flex items-center gap-1 pl-3 text-[10px] text-slate-400">
                                <MapPin className="h-3 w-3" />
                                <span>{evt.location}</span>
                              </div>
                            )}
                            {evt.description && !evt.attenuated && (
                              <div className="pl-3 text-[11px] text-slate-400">
                                {evt.description}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })
            )}
          </div>
        )}
      </div>

      {/* Add / Edit / Delete Event Modal */}
      {modalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={editingEvent ? 'Edit Calendar Event' : 'Add Calendar Event'}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleSaveModal}
            className="w-full max-w-lg space-y-3 rounded-2xl border border-slate-800 bg-slate-900 p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">
                {editingEvent ? 'Edit Calendar Event' : 'Schedule Family Event'}
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {modalError && (
              <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                {modalError}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block space-y-1 text-xs text-slate-300 sm:col-span-2">
                <span>Event Title</span>
                <input
                  type="text"
                  required
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder="e.g. Dentist Checkup or Leo Soccer Practice"
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                />
              </label>

              <label className="block space-y-1 text-xs text-slate-300">
                <span>Space (ACL Scope)</span>
                <select
                  value={formSpaceId}
                  onChange={(e) => setFormSpaceId(e.target.value as SpaceId)}
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                >
                  {permittedSpaces.map((sp) => (
                    <option key={sp.id} value={sp.id}>
                      {sp.name} ({sp.id})
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1 text-xs text-slate-300">
                <span>Category</span>
                <select
                  value={formCategory}
                  onChange={(e) => setFormCategory(e.target.value as CalendarEventCategory)}
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                >
                  {CATEGORY_OPTIONS.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex items-center gap-2 text-xs text-slate-200 sm:col-span-2">
                <input
                  type="checkbox"
                  checked={formAllDay}
                  onChange={(e) => setFormAllDay(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-950 text-indigo-500"
                />
                <Clock className="h-3.5 w-3.5 text-slate-400" />
                <span>All-day event</span>
              </label>

              <label className="block space-y-1 text-xs text-slate-300">
                <span>Start Date</span>
                <input
                  type="date"
                  required
                  value={formStartDate}
                  onChange={(e) => {
                    setFormStartDate(e.target.value);
                    if (formEndDate < e.target.value) setFormEndDate(e.target.value);
                  }}
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                />
              </label>

              {!formAllDay && (
                <label className="block space-y-1 text-xs text-slate-300">
                  <span>Start Time</span>
                  <input
                    type="time"
                    required
                    value={formStartTime}
                    onChange={(e) => setFormStartTime(e.target.value)}
                    className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                  />
                </label>
              )}

              <label className="block space-y-1 text-xs text-slate-300">
                <span>End Date</span>
                <input
                  type="date"
                  required
                  value={formEndDate}
                  onChange={(e) => setFormEndDate(e.target.value)}
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                />
              </label>

              {!formAllDay && (
                <label className="block space-y-1 text-xs text-slate-300">
                  <span>End Time</span>
                  <input
                    type="time"
                    required
                    value={formEndTime}
                    onChange={(e) => setFormEndTime(e.target.value)}
                    className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-white focus:border-indigo-500 focus:outline-none"
                  />
                </label>
              )}

              <div className="space-y-1.5 text-xs text-slate-300 sm:col-span-2">
                <span>Assigned Family Members</span>
                <div className="flex flex-wrap gap-1.5">
                  {filterableMembers.map((m) => {
                    const selected = formMemberIds.includes(m.id);
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => toggleFormMember(m.id)}
                        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                          selected
                            ? 'bg-indigo-600/30 text-white ring-1 ring-indigo-500/60'
                            : 'border border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: m.avatarColor }}
                        />
                        <span>{m.displayName}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="block space-y-1 text-xs text-slate-300 sm:col-span-2">
                <span>Location (Optional)</span>
                <input
                  type="text"
                  value={formLocation}
                  onChange={(e) => setFormLocation(e.target.value)}
                  placeholder="e.g. Oak Park Field #2"
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                />
              </label>

              <label className="block space-y-1 text-xs text-slate-300 sm:col-span-2">
                <span>Description (Optional)</span>
                <textarea
                  rows={2}
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  placeholder="Notes, gear to bring, pickup instructions…"
                  className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                />
              </label>
            </div>

            <div className="flex items-center justify-between gap-2 pt-2">
              {editingEvent ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleDeleteEvent()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/20 disabled:opacity-40"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Delete</span>
                </button>
              ) : (
                <span />
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{saving ? 'Saving…' : editingEvent ? 'Save Changes' : 'Save Event'}</span>
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
