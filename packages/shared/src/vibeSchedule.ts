import {
  IsoDateTime,
  VIBE_SCHEDULE_CRON_MAX_LENGTH,
  VIBE_SCHEDULE_MAX_INTERVAL_MINUTES,
  VIBE_SCHEDULE_TIMEZONE_MAX_LENGTH,
  type VibeItem,
  type VibeItemSchedule,
  type VibeScheduleWeekday,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const MAX_FORMATTER_CACHE = 64;
const zonedFormatterCache = new Map<string, Intl.DateTimeFormat>();

const MONTH_ALIASES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const WEEKDAY_ALIASES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** Maximum forward search horizon for cron expressions (covers leap years including Feb 29). */
const MAX_CRON_SEARCH_YEARS = 5;

export interface ZonedDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
  readonly hour: number;
  readonly minute: number;
}

export interface ParsedVibeCron {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly dayOfMonthWildcard: boolean;
  readonly dayOfWeekWildcard: boolean;
}

function getZonedFormatter(timezone: string): Intl.DateTimeFormat {
  const existing = zonedFormatterCache.get(timezone);
  if (existing) {
    zonedFormatterCache.delete(timezone);
    zonedFormatterCache.set(timezone, existing);
    return existing;
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  if (zonedFormatterCache.size >= MAX_FORMATTER_CACHE) {
    const oldest = zonedFormatterCache.keys().next().value;
    if (oldest !== undefined) zonedFormatterCache.delete(oldest);
  }
  zonedFormatterCache.set(timezone, formatter);
  return formatter;
}

/** Validates an IANA timezone identifier (for example `UTC`, `America/New_York`, `Europe/London`). */
export function isValidIanaTimezone(timezone: string): boolean {
  const trimmed = timezone.trim();
  if (trimmed.length === 0 || trimmed.length > VIBE_SCHEDULE_TIMEZONE_MAX_LENGTH) return false;
  try {
    getZonedFormatter(trimmed);
    return true;
  } catch {
    return false;
  }
}

/** Formats UTC epoch milliseconds as canonical UTC ISO (`YYYY-MM-DDTHH:mm:ss.sssZ`). */
function msToIso(ms: number): IsoDateTime {
  return IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(ms)));
}

/** Normalizes any valid ISO-8601 timestamp to canonical UTC ISO (`YYYY-MM-DDTHH:mm:ss.sssZ`). */
export function normalizeVibeScheduleIso(value: string): IsoDateTime | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return msToIso(ms);
}

/** Pure Gregorian weekday calculation (0 = Sunday .. 6 = Saturday) via Sakamoto's algorithm. */
function gregorianWeekday(year: number, month: number, day: number): number {
  const offsets = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4] as const;
  const y = month < 3 ? year - 1 : year;
  return (
    (y +
      Math.floor(y / 4) -
      Math.floor(y / 100) +
      Math.floor(y / 400) +
      offsets[month - 1]! +
      day) %
    7
  );
}

/** Returns wall-clock date/time components for `utcMs` in the given IANA timezone. */
export function getZonedDateParts(utcMs: number, timezone: string): ZonedDateParts {
  const parts = getZonedFormatter(timezone).formatToParts(utcMs);
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number.parseInt(part.value, 10);
        break;
      case "month":
        month = Number.parseInt(part.value, 10);
        break;
      case "day":
        day = Number.parseInt(part.value, 10);
        break;
      case "hour":
        hour = Number.parseInt(part.value, 10);
        break;
      case "minute":
        minute = Number.parseInt(part.value, 10);
        break;
      default:
        break;
    }
  }
  if (hour === 24) hour = 0;
  const weekday = gregorianWeekday(year, month, day);
  return { year, month, day, weekday, hour, minute };
}

function compareZonedDate(
  a: Pick<ZonedDateParts, "year" | "month" | "day">,
  b: Pick<ZonedDateParts, "year" | "month" | "day">,
): number {
  if (a.year !== b.year) return a.year < b.year ? -1 : 1;
  if (a.month !== b.month) return a.month < b.month ? -1 : 1;
  if (a.day !== b.day) return a.day < b.day ? -1 : 1;
  return 0;
}

function compareZonedDateTime(
  a: Pick<ZonedDateParts, "year" | "month" | "day" | "hour" | "minute">,
  b: Pick<ZonedDateParts, "year" | "month" | "day" | "hour" | "minute">,
): number {
  const dateCmp = compareZonedDate(a, b);
  if (dateCmp !== 0) return dateCmp;
  if (a.hour !== b.hour) return a.hour < b.hour ? -1 : 1;
  if (a.minute !== b.minute) return a.minute < b.minute ? -1 : 1;
  return 0;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function addCalendarDays(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
} {
  const parts = DateTime.toPartsUtc(
    DateTime.makeUnsafe(Date.UTC(year, month - 1, day) + deltaDays * DAY_MS),
  );
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    weekday: parts.weekDay,
  };
}

/**
 * Resolves a local wall-clock `(year, month, day, hour, minute)` in `timezone`
 * to a UTC epoch timestamp in milliseconds.
 *
 * - On DST fall-back (ambiguous repeated local time), selects the earliest UTC
 *   instant matching that wall clock.
 * - On DST spring-forward (non-existent gap), advances to the first valid local
 *   minute immediately after the gap when `snapForwardOnGap` is true (default),
 *   or returns `null` when `snapForwardOnGap` is false.
 */
export function zonedWallClockToUtcMs(
  target: {
    readonly year: number;
    readonly month: number;
    readonly day: number;
    readonly hour: number;
    readonly minute: number;
  },
  timezone: string,
  options?: { readonly snapForwardOnGap?: boolean },
): number | null {
  const snapForward = options?.snapForwardOnGap !== false;
  const targetAsUtc = Date.UTC(
    target.year,
    target.month - 1,
    target.day,
    target.hour,
    target.minute,
  );

  // Compute offset around the target timestamp (2 iterations stabilize across DST boundaries).
  let candidate = targetAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const actual = getZonedDateParts(candidate, timezone);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
    );
    const diff = actualAsUtc - targetAsUtc;
    if (diff === 0) break;
    candidate -= diff;
  }

  // Check if an earlier offset (e.g., first occurrence of a fall-back ambiguous hour) also matches.
  const earlierCandidate = candidate - HOUR_MS;
  const earlierParts = getZonedDateParts(earlierCandidate, timezone);
  if (compareZonedDateTime(earlierParts, target) === 0) {
    return earlierCandidate;
  }

  const candidateParts = getZonedDateParts(candidate, timezone);
  if (compareZonedDateTime(candidateParts, target) === 0) {
    return candidate;
  }

  // Also check +1h in case initial guess landed on the pre-transition offset.
  const laterCandidate = candidate + HOUR_MS;
  const laterParts = getZonedDateParts(laterCandidate, timezone);
  if (compareZonedDateTime(laterParts, target) === 0) {
    return laterCandidate;
  }

  if (!snapForward) return null;

  // Non-existent local wall-clock time inside a DST spring-forward gap.
  // Binary-search within [candidate - 2h, candidate + 2h] for the earliest minute >= target.
  let low = Math.floor((candidate - 2 * HOUR_MS) / MINUTE_MS);
  let high = Math.ceil((candidate + 2 * HOUR_MS) / MINUTE_MS);
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const midParts = getZonedDateParts(mid * MINUTE_MS, timezone);
    if (compareZonedDateTime(midParts, target) >= 0) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  return low * MINUTE_MS;
}

function parseCronToken(
  token: string,
  min: number,
  max: number,
  aliases?: Readonly<Record<string, number>>,
  allowSevenAsZero = false,
): number | null {
  const upper = token.trim().toUpperCase();
  if (upper.length === 0) return null;
  if (aliases && Object.prototype.hasOwnProperty.call(aliases, upper)) {
    return aliases[upper] ?? null;
  }
  if (!/^\d+$/u.test(upper)) return null;
  const raw = Number.parseInt(upper, 10);
  if (allowSevenAsZero && raw === 7) return 0;
  if (raw < min || raw > max) return null;
  return raw;
}

function parseCronField(
  rawField: string,
  label: string,
  min: number,
  max: number,
  aliases?: Readonly<Record<string, number>>,
  allowSevenAsZero = false,
):
  | { readonly ok: true; readonly values: ReadonlySet<number>; readonly isWildcard: boolean }
  | { readonly ok: false; readonly detail: string } {
  const field = rawField.trim();
  if (field.length === 0) {
    return { ok: false, detail: `Cron ${label} field cannot be empty.` };
  }
  const values = new Set<number>();
  const parts = field.split(",");
  const isWildcard = field === "*";

  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      return { ok: false, detail: `Cron ${label} field contains an empty list entry.` };
    }
    const slashParts = trimmed.split("/");
    if (slashParts.length > 2) {
      return { ok: false, detail: `Invalid step syntax "${trimmed}" in cron ${label} field.` };
    }
    const rangeExpr = slashParts[0] ?? "";
    let step = 1;
    if (slashParts.length === 2) {
      const stepStr = (slashParts[1] ?? "").trim();
      if (!/^\d+$/u.test(stepStr)) {
        return { ok: false, detail: `Invalid step "${stepStr}" in cron ${label} field.` };
      }
      step = Number.parseInt(stepStr, 10);
      if (step < 1 || step > max - min + 1) {
        return { ok: false, detail: `Cron ${label} step must be between 1 and ${max - min + 1}.` };
      }
    }

    if (rangeExpr === "*") {
      for (let v = min; v <= max; v += step) {
        values.add(allowSevenAsZero && v === 7 ? 0 : v);
      }
      continue;
    }

    const dashParts = rangeExpr.split("-");
    if (dashParts.length > 2) {
      return { ok: false, detail: `Invalid range "${rangeExpr}" in cron ${label} field.` };
    }
    if (dashParts.length === 2) {
      const startToken = dashParts[0] ?? "";
      const endToken = dashParts[1] ?? "";
      const start = parseCronToken(startToken, min, max, aliases, allowSevenAsZero);
      // Allow `5-7` for weekday ranges (Fri-Sun) by treating end=7 before wrap-normalization.
      const endRaw =
        allowSevenAsZero && endToken.trim() === "7"
          ? 7
          : parseCronToken(endToken, min, max, aliases, false);
      if (start === null || endRaw === null) {
        return { ok: false, detail: `Invalid range "${rangeExpr}" in cron ${label} field.` };
      }
      if (endRaw < start) {
        return {
          ok: false,
          detail: `Range start exceeds end in "${rangeExpr}" for cron ${label} field.`,
        };
      }
      for (let v = start; v <= endRaw; v += step) {
        values.add(allowSevenAsZero && v === 7 ? 0 : v);
      }
      continue;
    }

    const single = parseCronToken(rangeExpr, min, max, aliases, allowSevenAsZero);
    if (single === null) {
      return { ok: false, detail: `Invalid value "${rangeExpr}" in cron ${label} field.` };
    }
    if (slashParts.length === 2) {
      for (let v = single; v <= max; v += step) {
        values.add(allowSevenAsZero && v === 7 ? 0 : v);
      }
    } else {
      values.add(single);
    }
  }

  if (values.size === 0) {
    return { ok: false, detail: `Cron ${label} field matched no valid values.` };
  }
  return { ok: true, values, isWildcard };
}

/**
 * Parses a standard 5-field cron expression (`minute hour dayOfMonth month dayOfWeek`).
 */
export function parseVibeCronExpression(
  expression: string,
):
  | { readonly ok: true; readonly cron: ParsedVibeCron }
  | { readonly ok: false; readonly detail: string } {
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    return { ok: false, detail: "Cron expression cannot be empty." };
  }
  if (trimmed.length > VIBE_SCHEDULE_CRON_MAX_LENGTH) {
    return {
      ok: false,
      detail: `Cron expression exceeds ${VIBE_SCHEDULE_CRON_MAX_LENGTH} characters.`,
    };
  }
  const fields = trimmed.split(/\s+/u);
  if (fields.length !== 5) {
    return {
      ok: false,
      detail:
        "Cron expression must have exactly 5 fields: minute hour day-of-month month day-of-week (for example '0 9 * * 1-5').",
    };
  }

  const minute = parseCronField(fields[0]!, "minute", 0, 59);
  if (!minute.ok) return minute;
  const hour = parseCronField(fields[1]!, "hour", 0, 23);
  if (!hour.ok) return hour;
  const dayOfMonth = parseCronField(fields[2]!, "day-of-month", 1, 31);
  if (!dayOfMonth.ok) return dayOfMonth;
  const month = parseCronField(fields[3]!, "month", 1, 12, MONTH_ALIASES);
  if (!month.ok) return month;
  const dayOfWeek = parseCronField(fields[4]!, "day-of-week", 0, 6, WEEKDAY_ALIASES, true);
  if (!dayOfWeek.ok) return dayOfWeek;

  return {
    ok: true,
    cron: {
      minutes: minute.values,
      hours: hour.values,
      daysOfMonth: dayOfMonth.values,
      months: month.values,
      daysOfWeek: dayOfWeek.values,
      dayOfMonthWildcard: dayOfMonth.isWildcard,
      dayOfWeekWildcard: dayOfWeek.isWildcard,
    },
  };
}

function cronDayMatches(cron: ParsedVibeCron, day: number, weekday: number): boolean {
  const domMatch = cron.daysOfMonth.has(day);
  const dowMatch = cron.daysOfWeek.has(weekday);
  if (cron.dayOfMonthWildcard && cron.dayOfWeekWildcard) return true;
  if (cron.dayOfMonthWildcard) return dowMatch;
  if (cron.dayOfWeekWildcard) return domMatch;
  return domMatch || dowMatch;
}

function nextSortedValue(sorted: ReadonlyArray<number>, minValue: number): number | null {
  for (const value of sorted) {
    if (value >= minValue) return value;
  }
  return null;
}

function computeNextCronRunMs(
  cron: ParsedVibeCron,
  timezone: string,
  afterMs: number,
): number | null {
  const sortedMonths = [...cron.months].toSorted((a, b) => a - b);
  const sortedHours = [...cron.hours].toSorted((a, b) => a - b);
  const sortedMinutes = [...cron.minutes].toSorted((a, b) => a - b);

  // Start strictly after `afterMs` on the next whole minute boundary.
  const firstMinuteMs = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const startParts = getZonedDateParts(firstMinuteMs, timezone);
  const maxYear = startParts.year + MAX_CRON_SEARCH_YEARS;

  let year = startParts.year;
  let month = startParts.month;
  let day = startParts.day;
  let hour = startParts.hour;
  let minute = startParts.minute;

  // Bounded smart-jump search over zoned wall-clock space.
  for (let iter = 0; iter < 4_000 && year <= maxYear; iter += 1) {
    const nextMonth = nextSortedValue(sortedMonths, month);
    if (nextMonth === null) {
      year += 1;
      month = sortedMonths[0]!;
      day = 1;
      hour = sortedHours[0]!;
      minute = sortedMinutes[0]!;
      continue;
    }
    if (nextMonth !== month) {
      month = nextMonth;
      day = 1;
      hour = sortedHours[0]!;
      minute = sortedMinutes[0]!;
    }

    const maxDay = daysInMonth(year, month);
    if (day > maxDay) {
      month += 1;
      day = 1;
      hour = sortedHours[0]!;
      minute = sortedMinutes[0]!;
      continue;
    }

    const weekday = gregorianWeekday(year, month, day);
    if (!cronDayMatches(cron, day, weekday)) {
      day += 1;
      hour = sortedHours[0]!;
      minute = sortedMinutes[0]!;
      continue;
    }

    const nextHour = nextSortedValue(sortedHours, hour);
    if (nextHour === null) {
      day += 1;
      hour = sortedHours[0]!;
      minute = sortedMinutes[0]!;
      continue;
    }
    if (nextHour !== hour) {
      hour = nextHour;
      minute = sortedMinutes[0]!;
    }

    const nextMinute = nextSortedValue(sortedMinutes, minute);
    if (nextMinute === null) {
      hour += 1;
      minute = sortedMinutes[0]!;
      continue;
    }
    minute = nextMinute;

    const candidateMs = zonedWallClockToUtcMs({ year, month, day, hour, minute }, timezone, {
      snapForwardOnGap: false,
    });
    if (candidateMs !== null && candidateMs > afterMs) {
      return candidateMs;
    }
    // If candidate landed on the first occurrence of a DST fall-back hour that is <= afterMs,
    // check whether the second occurrence (candidateMs + 1h) still matches this exact wall clock.
    if (candidateMs !== null && candidateMs <= afterMs) {
      const secondMs = candidateMs + HOUR_MS;
      if (secondMs > afterMs) {
        const secondParts = getZonedDateParts(secondMs, timezone);
        if (compareZonedDateTime(secondParts, { year, month, day, hour, minute }) === 0) {
          // Do not double-fire on DST fall-back when `afterMs` is already at/after the first
          // occurrence of the exact same wall-clock minute.
          minute += 1;
          continue;
        }
      }
    }

    // Advance past this minute (either <= afterMs or non-existent DST spring-forward minute).
    minute += 1;
  }

  return null;
}

/** True when a schedule repeats automatically after each run. */
export function isVibeScheduleRecurring(schedule: VibeItemSchedule | null | undefined): boolean {
  return schedule != null && schedule.kind !== "once";
}

/** True when a schedule is configured and not paused/disabled. */
export function isVibeScheduleEnabled(schedule: VibeItemSchedule | null | undefined): boolean {
  return schedule != null && schedule.enabled !== false;
}

/** True when a schedule's due runs start ahead of the queue. */
export function isVibeSchedulePriority(schedule: VibeItemSchedule | null | undefined): boolean {
  return schedule?.priority === true;
}

/** True when an item has a configured schedule that is explicitly paused/disabled. */
export function isVibeItemSchedulePaused(item: Pick<VibeItem, "schedule">): boolean {
  return item.schedule != null && item.schedule.enabled === false;
}

/**
 * True when a queued item is held out of automatic dequeue by a future start time
 * or a paused schedule. Mid-run retried/swapped items (`startedAt !== null` or
 * `workerThreadId !== null`) are never held back by future recurrence timestamps.
 */
export function isVibeItemHeldBySchedule(
  item: Pick<VibeItem, "status" | "startedAt" | "workerThreadId" | "schedule" | "nextRunAt">,
  nowMs: number,
): boolean {
  if (item.status !== "queued") return false;
  if (item.startedAt !== null || item.workerThreadId !== null) return false;
  if (isVibeItemSchedulePaused(item)) return true;
  if (item.nextRunAt == null) return false;
  const nextMs = Date.parse(item.nextRunAt);
  return Number.isFinite(nextMs) && nextMs > nowMs;
}

/**
 * True when a ticket has priority resource allocation: the owner's own flag, or a priority
 * schedule, which grants it automatically. It says nothing about whether the ticket may
 * start yet; `isVibePriorityAllocationEligible` does.
 */
export function hasVibePriorityAllocation(
  item: Pick<VibeItem, "priorityResourceAllocation" | "schedule">,
): boolean {
  return item.priorityResourceAllocation === true || isVibeSchedulePriority(item.schedule);
}

/**
 * True when a ticket's priority resource allocation is in force: it has it, and no future or
 * paused schedule still holds back its first start. Once started it stays in force through
 * restarts, requeues, waits, reviews and its merge, until it finishes or loses it.
 */
export function isVibePriorityAllocationEligible(
  item: Pick<
    VibeItem,
    | "priorityResourceAllocation"
    | "status"
    | "startedAt"
    | "workerThreadId"
    | "schedule"
    | "nextRunAt"
  >,
  nowMs: number,
): boolean {
  return hasVibePriorityAllocation(item) && !isVibeItemHeldBySchedule(item, nowMs);
}

/** Validates and canonicalizes a `VibeItemSchedule` before persisting. */
export function validateAndNormalizeVibeItemSchedule(
  schedule: VibeItemSchedule,
  nowIso = "2026-01-01T00:00:00.000Z",
):
  | { readonly ok: true; readonly schedule: VibeItemSchedule }
  | { readonly ok: false; readonly detail: string } {
  // Both flags are saved only when they differ from the default, so equal schedules look equal.
  const flags = {
    ...(schedule.enabled === false ? { enabled: false as const } : {}),
    ...(schedule.priority === true ? { priority: true as const } : {}),
  };

  switch (schedule.kind) {
    case "once": {
      const normalizedRunAt = normalizeVibeScheduleIso(schedule.runAt);
      if (normalizedRunAt === null) {
        return { ok: false, detail: "Scheduled date/time must be a valid ISO-8601 timestamp." };
      }
      const tz = schedule.timezone?.trim();
      if (tz !== undefined && tz.length > 0 && !isValidIanaTimezone(tz)) {
        return { ok: false, detail: `Unknown timezone "${tz}".` };
      }
      return {
        ok: true,
        schedule: {
          kind: "once",
          runAt: normalizedRunAt,
          ...(tz ? { timezone: tz } : {}),
          ...flags,
        },
      };
    }

    case "interval": {
      if (
        !Number.isInteger(schedule.everyMinutes) ||
        schedule.everyMinutes < 1 ||
        schedule.everyMinutes > VIBE_SCHEDULE_MAX_INTERVAL_MINUTES
      ) {
        return {
          ok: false,
          detail: `Interval must be a whole number of minutes between 1 and ${VIBE_SCHEDULE_MAX_INTERVAL_MINUTES}.`,
        };
      }
      let normalizedStartAt: IsoDateTime | null | undefined;
      if (schedule.startAt !== undefined && schedule.startAt !== null) {
        const parsed = normalizeVibeScheduleIso(schedule.startAt);
        if (parsed === null) {
          return {
            ok: false,
            detail: "Interval startAt must be a valid ISO-8601 timestamp.",
          };
        }
        normalizedStartAt = parsed;
      }
      const tz = schedule.timezone?.trim();
      if (tz !== undefined && tz.length > 0 && !isValidIanaTimezone(tz)) {
        return { ok: false, detail: `Unknown timezone "${tz}".` };
      }
      return {
        ok: true,
        schedule: {
          kind: "interval",
          everyMinutes: schedule.everyMinutes,
          ...(normalizedStartAt !== undefined ? { startAt: normalizedStartAt } : {}),
          ...(tz ? { timezone: tz } : {}),
          ...flags,
        },
      };
    }

    case "daily": {
      if (!Number.isInteger(schedule.hour) || schedule.hour < 0 || schedule.hour > 23) {
        return { ok: false, detail: "Daily schedule hour must be between 0 and 23." };
      }
      if (!Number.isInteger(schedule.minute) || schedule.minute < 0 || schedule.minute > 59) {
        return { ok: false, detail: "Daily schedule minute must be between 0 and 59." };
      }
      const tz = schedule.timezone.trim();
      if (!isValidIanaTimezone(tz)) {
        return { ok: false, detail: `Unknown timezone "${tz}".` };
      }
      return {
        ok: true,
        schedule: {
          kind: "daily",
          hour: schedule.hour,
          minute: schedule.minute,
          timezone: tz,
          ...flags,
        },
      };
    }

    case "weekly": {
      if (!Number.isInteger(schedule.hour) || schedule.hour < 0 || schedule.hour > 23) {
        return { ok: false, detail: "Weekly schedule hour must be between 0 and 23." };
      }
      if (!Number.isInteger(schedule.minute) || schedule.minute < 0 || schedule.minute > 59) {
        return { ok: false, detail: "Weekly schedule minute must be between 0 and 59." };
      }
      const tz = schedule.timezone.trim();
      if (!isValidIanaTimezone(tz)) {
        return { ok: false, detail: `Unknown timezone "${tz}".` };
      }
      const uniqueDays = new Set<VibeScheduleWeekday>();
      for (const day of schedule.weekdays) {
        if (!Number.isInteger(day) || day < 0 || day > 6) {
          return {
            ok: false,
            detail:
              "Weekly schedule weekdays must be integers between 0 (Sunday) and 6 (Saturday).",
          };
        }
        uniqueDays.add(day);
      }
      if (uniqueDays.size === 0) {
        return { ok: false, detail: "Weekly schedule requires at least one weekday." };
      }
      return {
        ok: true,
        schedule: {
          kind: "weekly",
          weekdays: [...uniqueDays].toSorted((a, b) => a - b),
          hour: schedule.hour,
          minute: schedule.minute,
          timezone: tz,
          ...flags,
        },
      };
    }

    case "cron": {
      const tz = schedule.timezone.trim();
      if (!isValidIanaTimezone(tz)) {
        return { ok: false, detail: `Unknown timezone "${tz}".` };
      }
      const normalizedExpr = schedule.expression.trim().replace(/\s+/gu, " ");
      const parsed = parseVibeCronExpression(normalizedExpr);
      if (!parsed.ok) return parsed;
      const probeMs = Date.parse(nowIso);
      const next = computeNextCronRunMs(
        parsed.cron,
        tz,
        Number.isFinite(probeMs) ? probeMs : Date.UTC(2026, 0, 1),
      );
      if (next === null) {
        return {
          ok: false,
          detail: `Cron expression "${normalizedExpr}" does not match any upcoming calendar date.`,
        };
      }
      return {
        ok: true,
        schedule: {
          kind: "cron",
          expression: normalizedExpr,
          timezone: tz,
          ...flags,
        },
      };
    }
  }
}

/** Structural equality check on two normalized (or unnormalized) `VibeItemSchedule` values. */
export function vibeSchedulesEqual(
  left: VibeItemSchedule | null | undefined,
  right: VibeItemSchedule | null | undefined,
): boolean {
  return (
    vibeScheduleTimingsEqual(left, right) &&
    isVibeSchedulePriority(left) === isVibeSchedulePriority(right)
  );
}

/**
 * Whether two schedules trigger at the same times, whatever their Priority flag says.
 * Turning Priority on or off must not move a ticket's next run.
 */
export function vibeScheduleTimingsEqual(
  left: VibeItemSchedule | null | undefined,
  right: VibeItemSchedule | null | undefined,
): boolean {
  if (left == null && right == null) return true;
  if (left == null || right == null) return false;
  if (left.kind !== right.kind) return false;
  if ((left.enabled !== false) !== (right.enabled !== false)) return false;
  if ((left.timezone ?? null) !== (right.timezone ?? null)) return false;

  switch (left.kind) {
    case "once":
      return right.kind === "once" && left.runAt === right.runAt;
    case "interval":
      return (
        right.kind === "interval" &&
        left.everyMinutes === right.everyMinutes &&
        (left.startAt ?? null) === (right.startAt ?? null)
      );
    case "daily":
      return right.kind === "daily" && left.hour === right.hour && left.minute === right.minute;
    case "weekly":
      return (
        right.kind === "weekly" &&
        left.hour === right.hour &&
        left.minute === right.minute &&
        left.weekdays.length === right.weekdays.length &&
        left.weekdays.every((day, index) => day === right.weekdays[index])
      );
    case "cron":
      return right.kind === "cron" && left.expression === right.expression;
  }
}

/**
 * Computes the next strictly future UTC ISO occurrence for a recurring schedule
 * after `afterIso`. Returns `null` for one-time or disabled schedules.
 */
export function computeNextVibeRunAt(
  schedule: VibeItemSchedule | null | undefined,
  afterIso: string,
): IsoDateTime | null {
  if (!schedule || !isVibeScheduleEnabled(schedule)) return null;
  const afterMs = Date.parse(afterIso);
  if (!Number.isFinite(afterMs)) return null;

  switch (schedule.kind) {
    case "once":
      return null;

    case "interval": {
      const stepMs = schedule.everyMinutes * MINUTE_MS;
      if (schedule.startAt) {
        const startMs = Date.parse(schedule.startAt);
        if (Number.isFinite(startMs)) {
          if (startMs > afterMs) {
            return msToIso(startMs);
          }
          const steps = Math.floor((afterMs - startMs) / stepMs) + 1;
          return msToIso(startMs + steps * stepMs);
        }
      }
      return msToIso(afterMs + stepMs);
    }

    case "daily": {
      if (!isValidIanaTimezone(schedule.timezone)) return null;
      const afterParts = getZonedDateParts(afterMs, schedule.timezone);
      const startDayOffset =
        afterParts.hour < schedule.hour ||
        (afterParts.hour === schedule.hour && afterParts.minute < schedule.minute)
          ? 0
          : 1;
      for (let delta = startDayOffset; delta <= startDayOffset + 2; delta += 1) {
        const date = addCalendarDays(afterParts.year, afterParts.month, afterParts.day, delta);
        const candidateMs = zonedWallClockToUtcMs(
          {
            year: date.year,
            month: date.month,
            day: date.day,
            hour: schedule.hour,
            minute: schedule.minute,
          },
          schedule.timezone,
          { snapForwardOnGap: true },
        );
        if (candidateMs !== null && candidateMs > afterMs) {
          return msToIso(candidateMs);
        }
      }
      return null;
    }

    case "weekly": {
      if (!isValidIanaTimezone(schedule.timezone)) return null;
      const daySet = new Set<number>(schedule.weekdays);
      if (daySet.size === 0) return null;
      const afterParts = getZonedDateParts(afterMs, schedule.timezone);
      const startDayOffset =
        afterParts.hour < schedule.hour ||
        (afterParts.hour === schedule.hour && afterParts.minute < schedule.minute)
          ? 0
          : 1;
      for (let delta = startDayOffset; delta <= startDayOffset + 8; delta += 1) {
        const date = addCalendarDays(afterParts.year, afterParts.month, afterParts.day, delta);
        if (!daySet.has(date.weekday)) continue;
        const candidateMs = zonedWallClockToUtcMs(
          {
            year: date.year,
            month: date.month,
            day: date.day,
            hour: schedule.hour,
            minute: schedule.minute,
          },
          schedule.timezone,
          { snapForwardOnGap: true },
        );
        if (candidateMs !== null && candidateMs > afterMs) {
          return msToIso(candidateMs);
        }
      }
      return null;
    }

    case "cron": {
      if (!isValidIanaTimezone(schedule.timezone)) return null;
      const parsed = parseVibeCronExpression(schedule.expression);
      if (!parsed.ok) return null;
      const nextMs = computeNextCronRunMs(parsed.cron, schedule.timezone, afterMs);
      return nextMs === null ? null : msToIso(nextMs);
    }
  }
}

/**
 * Computes the initial `nextRunAt` when creating or updating a ticket's schedule.
 *
 * - Disabled or `null` schedules yield `null`.
 * - One-time schedules use their normalized `runAt`.
 * - Interval schedules use their explicit `startAt` when provided, otherwise `now + everyMinutes`.
 * - Daily, weekly, and cron schedules compute the next strictly future occurrence after `nowIso`.
 */
export function computeInitialVibeNextRunAt(
  schedule: VibeItemSchedule | null | undefined,
  nowIso: string,
): IsoDateTime | null {
  if (!schedule || !isVibeScheduleEnabled(schedule)) return null;
  if (schedule.kind === "once") {
    return normalizeVibeScheduleIso(schedule.runAt);
  }
  if (schedule.kind === "interval" && schedule.startAt) {
    return normalizeVibeScheduleIso(schedule.startAt);
  }
  return computeNextVibeRunAt(schedule, nowIso);
}

/**
 * Counts how many additional recurring triggers elapsed strictly after
 * `fromNextRunAtIso` and at or before `nowIso` (bounded to `maxCount`).
 * Used to detect downtime catch-up or overlapping queued triggers cleanly in O(1)
 * for intervals and bounded steps for calendar/cron schedules.
 */
export function countAdditionalElapsedVibeRuns(
  schedule: VibeItemSchedule | null | undefined,
  fromNextRunAtIso: string,
  nowIso: string,
  maxCount = 100,
): number {
  if (!schedule || !isVibeScheduleRecurring(schedule) || !isVibeScheduleEnabled(schedule)) {
    return 0;
  }
  const fromMs = Date.parse(fromNextRunAtIso);
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(fromMs) || !Number.isFinite(nowMs) || nowMs <= fromMs) {
    return 0;
  }
  if (schedule.kind === "interval") {
    const stepMs = schedule.everyMinutes * MINUTE_MS;
    const elapsed = Math.floor((nowMs - fromMs) / stepMs);
    return Math.min(Math.max(0, elapsed), maxCount);
  }
  let count = 0;
  let cursor = fromNextRunAtIso;
  while (count < maxCount) {
    const next = computeNextVibeRunAt(schedule, cursor);
    if (next === null) break;
    const nextMs = Date.parse(next);
    if (!Number.isFinite(nextMs) || nextMs > nowMs) break;
    count += 1;
    cursor = next;
  }
  return count;
}
