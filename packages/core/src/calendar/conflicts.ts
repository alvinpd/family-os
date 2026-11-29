import type { CalendarConflict, CalendarEvent } from '@family-os/shared';

const HOUSEHOLD_PICKUP_REGEX = /\b(pickup|pick[- ]?up|drop[- ]?off|dropoff|carpool)\b/i;

function isWorkBusyEvent(event: CalendarEvent): boolean {
  return event.category === 'work_busy' || event.source === 'work_freebusy';
}

function isHouseholdPickupEvent(event: CalendarEvent): boolean {
  if (event.spaceId !== 'family:shared' || isWorkBusyEvent(event)) {
    return false;
  }
  const text = `${event.title} ${event.description ?? ''}`;
  return HOUSEHOLD_PICKUP_REGEX.test(text);
}

/**
 * Computes pairwise scheduling conflicts across a set of CalendarEvents.
 *
 * Conflicts are detected when two non-all-day events strictly overlap in time
 * (`aStart < bEnd && bStart < aEnd`) and satisfy any of:
 * 1. They share one or more assigned family members (`memberIds`).
 * 2. One is an attenuated work free/busy block and the other is a `family:shared` event.
 * 3. Both are overlapping shared household pickup/drop-off events in `family:shared`.
 */
export function computeCalendarConflicts(events: CalendarEvent[]): CalendarConflict[] {
  const conflicts: CalendarConflict[] = [];

  for (let i = 0; i < events.length; i += 1) {
    const a = events[i]!;
    if (a.allDay) continue;
    const aStart = Date.parse(a.startAt);
    const aEnd = Date.parse(a.endAt);
    if (!Number.isFinite(aStart) || !Number.isFinite(aEnd) || aStart >= aEnd) continue;

    for (let j = i + 1; j < events.length; j += 1) {
      const b = events[j]!;
      if (b.allDay) continue;
      const bStart = Date.parse(b.startAt);
      const bEnd = Date.parse(b.endAt);
      if (!Number.isFinite(bStart) || !Number.isFinite(bEnd) || bStart >= bEnd) continue;

      if (!(aStart < bEnd && bStart < aEnd)) {
        continue;
      }

      const sharedMembers = Array.from(
        new Set(a.memberIds.filter((id) => b.memberIds.includes(id)))
      );

      let conflictMembers: string[] | null = null;
      if (sharedMembers.length > 0) {
        conflictMembers = sharedMembers;
      } else if (
        isWorkBusyEvent(a) &&
        !isWorkBusyEvent(b) &&
        b.spaceId === 'family:shared'
      ) {
        conflictMembers = Array.from(new Set(b.memberIds));
      } else if (
        isWorkBusyEvent(b) &&
        !isWorkBusyEvent(a) &&
        a.spaceId === 'family:shared'
      ) {
        conflictMembers = Array.from(new Set(a.memberIds));
      } else if (isHouseholdPickupEvent(a) && isHouseholdPickupEvent(b)) {
        conflictMembers = Array.from(new Set([...a.memberIds, ...b.memberIds]));
      }

      if (conflictMembers !== null) {
        conflicts.push({
          eventAId: a.id,
          eventBId: b.id,
          overlapStart: new Date(Math.max(aStart, bStart)).toISOString(),
          overlapEnd: new Date(Math.min(aEnd, bEnd)).toISOString(),
          memberIds: conflictMembers,
        });
      }
    }
  }

  return conflicts;
}
