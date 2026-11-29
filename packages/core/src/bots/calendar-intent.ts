import type { CalendarEventCategory } from '@family-os/shared';

export type ParsedCalendarIntent =
  | {
      matched: true;
      action: 'create';
      title: string;
      startAt: string;
      endAt: string;
      allDay: boolean;
      category: CalendarEventCategory;
      memberIds: string[];
      location?: string;
    }
  | {
      matched: true;
      action: 'list';
      from: string;
      to: string;
      rangeLabel: string;
    }
  | {
      matched: false;
    };

const BLOCKED_PATTERNS = [
  /^\s*(?:please\s+)?(?:remember|save\s+note|create\s+item|add\s+task|add\s+todo|search\s+memory|what\s+do\s+you\s+know\s+about|handoff\s+to)\b/i,
  /\b(?:to|on|onto|in|into)\s+(?:the\s+)?(?:shared\s+)?(?:grocery|groceries|shopping)(?:\s+list)?\b/i,
  /\b(?:no\s+more|out\s+of|ran\s+out\s+of|running\s+low\s+on)\b/i,
];

const WEEKDAYS: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

const MONTHS: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function endOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

function addDays(d: Date, days: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, 0, 0, 0, 0);
}

function parseClockToken(
  hourRaw: string,
  minRaw: string | undefined,
  meridiemRaw: string | undefined
): { hour: number; minute: number } | null {
  let hour = Number.parseInt(hourRaw, 10);
  const minute = minRaw ? Number.parseInt(minRaw, 10) : 0;
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) {
    return null;
  }

  const meridiem = meridiemRaw?.toLowerCase();
  if (meridiem === 'pm' && hour < 12) {
    hour += 12;
  } else if (meridiem === 'am' && hour === 12) {
    hour = 0;
  }
  if (hour < 0 || hour > 23) return null;
  return { hour, minute };
}

function inferCategory(text: string): CalendarEventCategory {
  if (
    /\b(dentist|doctor|pediatrician|eye\s*exam|checkup|check-up|clinic|therapy|medical|ortho|vaccine|vet)\b/i.test(
      text
    )
  ) {
    return 'medical';
  }
  if (
    /\b(soccer|basketball|baseball|swim|swimming|practice|scrimmage|game|match|tennis|karate|gymnastics|track)\b/i.test(
      text
    )
  ) {
    return 'sports';
  }
  if (
    /\b(school|robotics|class|homework|exam|quiz|pta|teacher|assembly|science\s*fair|recital|band)\b/i.test(
      text
    )
  ) {
    return 'school';
  }
  if (/\b(haircut|wellness|personal|massage|solo)\b/i.test(text)) {
    return 'personal';
  }
  return 'family';
}

function inferMembers(text: string, defaultMemberId?: string): string[] {
  const members = new Set<string>();
  const lower = text.toLowerCase();
  if (/\bmom\b|\belena\b/.test(lower)) members.add('mom');
  if (/\bdad\b|\bmarcus\b/.test(lower)) members.add('dad');
  if (/\bmaya\b/.test(lower)) members.add('maya');
  if (/\bleo\b/.test(lower)) members.add('leo');
  if (/\bparents?\b/.test(lower) && members.size === 0) {
    members.add('mom');
    members.add('dad');
  }
  if (/\bfamily\b|\beveryone\b/.test(lower) && members.size === 0) {
    members.add('mom');
    members.add('dad');
    members.add('maya');
    members.add('leo');
  }
  if (members.size === 0 && defaultMemberId && defaultMemberId !== 'kiosk') {
    members.add(defaultMemberId);
  }
  return Array.from(members);
}

function toTitleCaseTitle(raw: string): string {
  const cleaned = raw
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.:;-]+|[\s,.:;-]+$/g, '')
    .trim();
  if (!cleaned) return '';
  return cleaned
    .split(' ')
    .map((word, idx) => {
      if (idx > 0 && /^(at|on|in|for|the|and|of|to|with)$/i.test(word)) {
        return word.toLowerCase();
      }
      if (/^[A-Z0-9]{2,}$/.test(word)) {
        return word;
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

function parseListQuery(normalized: string, now: Date): ParsedCalendarIntent | null {
  const isArtifactQuery = /\b(grocery|groceries|shopping|meal\s*plan|checklist|bills)\b/i.test(
    normalized
  );
  if (isArtifactQuery) return null;

  const listRegex =
    /(?:what(?:'s|’s|\s+is|\s+do\s+we\s+have|\s+are)?\s+(?:on\s+)?(?:the\s+|our\s+)?(?:family\s+)?(?:calendar|schedule)|(?:show|check|list|view)\s+(?:the\s+|our\s+)?(?:family\s+)?(?:calendar|schedule|upcoming\s+events)|upcoming\s+(?:family\s+)?events)/i;

  if (!listRegex.test(normalized)) {
    return null;
  }

  const lower = normalized.toLowerCase();
  const todayStart = startOfLocalDay(now);

  if (/\btoday\b/.test(lower)) {
    return {
      matched: true,
      action: 'list',
      from: todayStart.toISOString(),
      to: endOfLocalDay(todayStart).toISOString(),
      rangeLabel: 'today',
    };
  }

  if (/\btomorrow\b/.test(lower)) {
    const tom = addDays(todayStart, 1);
    return {
      matched: true,
      action: 'list',
      from: tom.toISOString(),
      to: endOfLocalDay(tom).toISOString(),
      rangeLabel: 'tomorrow',
    };
  }

  if (/\bthis\s+weekend\b/.test(lower)) {
    const day = todayStart.getDay();
    const satOffset = day === 6 ? 0 : day === 0 ? -1 : 6 - day;
    const sat = addDays(todayStart, satOffset);
    const sun = addDays(sat, 1);
    return {
      matched: true,
      action: 'list',
      from: (day === 0 ? todayStart : sat).toISOString(),
      to: endOfLocalDay(sun).toISOString(),
      rangeLabel: 'this weekend',
    };
  }

  if (/\bnext\s+week\b/.test(lower)) {
    const day = todayStart.getDay();
    const daysToNextMon = day === 0 ? 1 : 8 - day;
    const mon = addDays(todayStart, daysToNextMon);
    const sun = addDays(mon, 6);
    return {
      matched: true,
      action: 'list',
      from: mon.toISOString(),
      to: endOfLocalDay(sun).toISOString(),
      rangeLabel: 'next week',
    };
  }

  const weekEnd = endOfLocalDay(addDays(todayStart, 7));
  return {
    matched: true,
    action: 'list',
    from: todayStart.toISOString(),
    to: weekEnd.toISOString(),
    rangeLabel: 'this week',
  };
}

/**
 * Deterministic natural-language parser for Family Scheduler chat messages.
 *
 * Examples:
 * - `"schedule dentist tomorrow at 3pm"`
 * - `"add soccer game Friday at 5pm"`
 * - `"what's on the calendar this week?"`
 */
export function parseCalendarIntent(
  rawText: string,
  now: Date = new Date(),
  defaultMemberId?: string
): ParsedCalendarIntent {
  const normalized = rawText.trim();
  if (!normalized) return { matched: false };

  for (const blocked of BLOCKED_PATTERNS) {
    if (blocked.test(normalized)) {
      return { matched: false };
    }
  }

  const listResult = parseListQuery(normalized, now);
  if (listResult) {
    return listResult;
  }

  const createMatch =
    /^(?:please\s+)?(?:can\s+you\s+|could\s+you\s+)?(?:schedule|add|book|plan|put|set\s+up|create)\s+(?:(?:an?|the)\s+)?(?:(?:calendar\s+)?event\s+(?:for\s+)?|appointment\s+(?:for\s+)?)?(.+)$/i.exec(
      normalized
    );

  if (!createMatch?.[1]) {
    return { matched: false };
  }

  let working = createMatch[1].replace(/[?!.]+$/, '').trim();
  if (!working) return { matched: false };

  // Avoid catching generic non-calendar "add X to Y"
  if (/\b(?:to|on|onto)\s+(?:the\s+)?(?:list|checklist|note|vault|memory)\b/i.test(working)) {
    return { matched: false };
  }

  let allDay = false;
  if (/\ball[\s-]?day\b/i.test(working)) {
    allDay = true;
    working = working.replace(/\ball[\s-]?day\b/gi, ' ').trim();
  }

  // 1. Extract explicit time range (`from 3pm to 4:30pm`) or single time (`at 3pm`, `at 15:00`)
  let startClock: { hour: number; minute: number } | null = null;
  let endClock: { hour: number; minute: number } | null = null;

  const rangeMatch =
    /\b(?:from\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|to|–)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(
      working
    );
  if (rangeMatch) {
    const endMeridiem = rangeMatch[6];
    const startMeridiem = rangeMatch[3] ?? endMeridiem;
    startClock = parseClockToken(rangeMatch[1]!, rangeMatch[2], startMeridiem);
    endClock = parseClockToken(rangeMatch[4]!, rangeMatch[5], endMeridiem);
    working = working.replace(rangeMatch[0], ' ').trim();
  } else {
    const timeMatch =
      /\b(?:at|@|for)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(working) ??
      /\b(\d{1,2})(?::(\d{2}))\s*(am|pm)?\b/i.exec(working) ??
      /\b(\d{1,2})\s*(am|pm)\b/i.exec(working);
    if (timeMatch) {
      startClock = parseClockToken(timeMatch[1]!, timeMatch[2], timeMatch[3]);
      working = working.replace(timeMatch[0], ' ').trim();
    }
  }

  // 2. Extract target date (`today`, `tomorrow`, `next Friday`, `Friday`, `YYYY-MM-DD`, `Dec 5`)
  const todayStart = startOfLocalDay(now);
  let targetDate: Date | null = null;

  const isoDateMatch = /\b(?:on\s+)?(\d{4})-(\d{2})-(\d{2})\b/i.exec(working);
  if (isoDateMatch) {
    const yr = Number.parseInt(isoDateMatch[1]!, 10);
    const mo = Number.parseInt(isoDateMatch[2]!, 10) - 1;
    const dy = Number.parseInt(isoDateMatch[3]!, 10);
    const parsed = new Date(yr, mo, dy, 0, 0, 0, 0);
    if (Number.isFinite(parsed.getTime())) {
      targetDate = parsed;
      working = working.replace(isoDateMatch[0], ' ').trim();
    }
  }

  if (!targetDate) {
    const todayMatch = /\b(?:for\s+|on\s+)?today\b/i.exec(working);
    if (todayMatch) {
      targetDate = todayStart;
      working = working.replace(todayMatch[0], ' ').trim();
    }
  }

  if (!targetDate) {
    const tomMatch = /\b(?:for\s+|on\s+)?tomorrow\b/i.exec(working);
    if (tomMatch) {
      targetDate = addDays(todayStart, 1);
      working = working.replace(tomMatch[0], ' ').trim();
    }
  }

  if (!targetDate) {
    const monthDayMatch =
      /\b(?:on\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?\b/i.exec(
        working
      );
    if (monthDayMatch) {
      const monthIdx = MONTHS[monthDayMatch[1]!.toLowerCase()];
      const dayNum = Number.parseInt(monthDayMatch[2]!, 10);
      if (monthIdx !== undefined && dayNum >= 1 && dayNum <= 31) {
        let candidate = new Date(now.getFullYear(), monthIdx, dayNum, 0, 0, 0, 0);
        if (candidate.getTime() < todayStart.getTime()) {
          candidate = new Date(now.getFullYear() + 1, monthIdx, dayNum, 0, 0, 0, 0);
        }
        targetDate = candidate;
        working = working.replace(monthDayMatch[0], ' ').trim();
      }
    }
  }

  if (!targetDate) {
    const weekdayMatch =
      /\b(?:(next|this)\s+|on\s+)?(sunday|sun|monday|mon|tuesday|tue|tues|wednesday|wed|thursday|thu|thur|thurs|friday|fri|saturday|sat)\b/i.exec(
        working
      );
    if (weekdayMatch) {
      const qualifier = weekdayMatch[1]?.toLowerCase();
      const targetDow = WEEKDAYS[weekdayMatch[2]!.toLowerCase()];
      if (targetDow !== undefined) {
        let diff = (targetDow - todayStart.getDay() + 7) % 7;
        if (qualifier === 'next' && diff === 0) {
          diff = 7;
        } else if (qualifier === 'next' && diff > 0 && diff < 7) {
          // If it's Sunday and user says "next Monday" vs "next Friday":
          // Treat "next <weekday>" within 2 days as +7 if same week or upcoming
          if (diff <= 1) diff += 7;
        }
        targetDate = addDays(todayStart, diff);
        working = working.replace(weekdayMatch[0], ' ').trim();
      }
    }
  }

  // Must have at least a date OR explicit time to avoid false positives on non-calendar phrases
  if (!targetDate && !startClock && !allDay) {
    return { matched: false };
  }

  if (!targetDate) {
    targetDate = todayStart;
  }

  // Clean trailing connectors and optional location ("at Oak Park")
  working = working
    .replace(/\b(?:on|for|at)\s*$/i, '')
    .replace(/\b(?:to\s+(?:the\s+)?calendar)\b/gi, '')
    .trim();

  let location: string | undefined;
  const locMatch = /\s+(?:at|@)\s+([A-Za-z0-9#][A-Za-z0-9\s#'&-]{2,40})$/i.exec(working);
  if (locMatch?.[1]) {
    location = locMatch[1].trim();
    working = working.slice(0, locMatch.index).trim();
  }

  const title = toTitleCaseTitle(working);
  if (!title) {
    return { matched: false };
  }

  let startDate: Date;
  let endDate: Date;

  if (allDay) {
    startDate = startOfLocalDay(targetDate);
    endDate = endOfLocalDay(targetDate);
  } else {
    const resolvedStart = startClock ?? { hour: 9, minute: 0 };
    startDate = new Date(
      targetDate.getFullYear(),
      targetDate.getMonth(),
      targetDate.getDate(),
      resolvedStart.hour,
      resolvedStart.minute,
      0,
      0
    );
    if (endClock) {
      endDate = new Date(
        targetDate.getFullYear(),
        targetDate.getMonth(),
        targetDate.getDate(),
        endClock.hour,
        endClock.minute,
        0,
        0
      );
      if (endDate.getTime() <= startDate.getTime()) {
        endDate = new Date(startDate.getTime() + 3_600_000);
      }
    } else {
      endDate = new Date(startDate.getTime() + 3_600_000);
    }
  }

  const fullTextForInference = `${title} ${location ?? ''}`;
  return {
    matched: true,
    action: 'create',
    title,
    startAt: startDate.toISOString(),
    endAt: endDate.toISOString(),
    allDay,
    category: inferCategory(fullTextForInference),
    memberIds: inferMembers(normalized, defaultMemberId),
    ...(location ? { location } : {}),
  };
}
