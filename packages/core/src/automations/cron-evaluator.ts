function parseFieldValues(field: string, min: number, max: number): Set<number> | null {
  const trimmed = field.trim();
  if (!trimmed) return null;

  const result = new Set<number>();
  const parts = trimmed.split(',');

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return null;

    const [rangePart, stepPart] = part.split('/');
    const step = stepPart ? Number.parseInt(stepPart, 10) : 1;
    if (!Number.isInteger(step) || step <= 0 || !rangePart) {
      return null;
    }

    let start = min;
    let end = max;

    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [rawStart, rawEnd] = rangePart.split('-');
        const parsedStart = Number.parseInt(rawStart ?? '', 10);
        const parsedEnd = Number.parseInt(rawEnd ?? '', 10);
        if (
          !Number.isInteger(parsedStart) ||
          !Number.isInteger(parsedEnd) ||
          parsedStart > parsedEnd
        ) {
          return null;
        }
        start = Math.max(min, parsedStart);
        end = Math.min(max, parsedEnd);
      } else {
        const single = Number.parseInt(rangePart, 10);
        if (!Number.isInteger(single)) return null;
        if (single < min || single > max) {
          // Allow 7 as Sunday in day-of-week field
          if (max === 6 && single === 7) {
            result.add(0);
            continue;
          }
          return null;
        }
        if (stepPart) {
          start = single;
          end = max;
        } else {
          result.add(single);
          continue;
        }
      }
    }

    for (let v = start; v <= end; v += step) {
      result.add(v === 7 && max === 6 ? 0 : v);
    }
  }

  return result;
}

/**
 * Lightweight cron / interval matcher for `AutomationEngine.tick(now)`.
 * Supports:
 * - Standard 5-field cron: `<min> <hour> <dom> <month> <dow>` (e.g. `0 9 * * 1-5`, `*\/15 * * * *`)
 * - Macros: `@hourly`, `@daily`, `@weekly`
 * - Interval shorthand: `@every 30m`, `@every 2h`, `@every 60s`
 *
 * Prevents duplicate firing within the same minute (or interval window) via `lastRunAt`.
 */
export function matchesCron(
  cronExpr: string,
  now: Date,
  lastRunAt?: string | null
): boolean {
  const expr = cronExpr.trim();
  if (!expr) return false;

  const lastMs = lastRunAt ? Date.parse(lastRunAt) : Number.NaN;
  const nowMs = now.getTime();

  const everyMatch = /^@every\s+(\d+)\s*(s|m|h)$/i.exec(expr);
  if (everyMatch) {
    const amount = Number.parseInt(everyMatch[1]!, 10);
    const unit = everyMatch[2]!.toLowerCase();
    const multiplier = unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
    const intervalMs = amount * multiplier;
    if (intervalMs <= 0) return false;
    if (!Number.isFinite(lastMs)) return true;
    return nowMs - lastMs >= intervalMs;
  }

  // Prevent firing twice in the exact same minute bucket
  if (Number.isFinite(lastMs) && Math.floor(lastMs / 60_000) === Math.floor(nowMs / 60_000)) {
    return false;
  }

  const normalized =
    expr === '@hourly'
      ? '0 * * * *'
      : expr === '@daily'
        ? '0 0 * * *'
        : expr === '@weekly'
          ? '0 0 * * 0'
          : expr;

  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) return false;

  const minutes = parseFieldValues(fields[0]!, 0, 59);
  const hours = parseFieldValues(fields[1]!, 0, 23);
  const daysOfMonth = parseFieldValues(fields[2]!, 1, 31);
  const months = parseFieldValues(fields[3]!, 1, 12);
  const daysOfWeek = parseFieldValues(fields[4]!, 0, 6);

  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) {
    return false;
  }

  return (
    minutes.has(now.getMinutes()) &&
    hours.has(now.getHours()) &&
    daysOfMonth.has(now.getDate()) &&
    months.has(now.getMonth() + 1) &&
    daysOfWeek.has(now.getDay())
  );
}
