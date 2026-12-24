import {
  IsoDateTime,
  type VibeItem,
  type VibeItemSchedule,
  type VibeScheduleWeekday,
} from "@t3tools/contracts";
import {
  computeInitialVibeNextRunAt,
  getZonedDateParts,
  isValidIanaTimezone,
  isVibeItemHeldBySchedule,
  isVibeItemSchedulePaused,
  isVibeScheduleEnabled,
  isVibeSchedulePriority,
  isVibeScheduleRecurring,
  validateAndNormalizeVibeItemSchedule,
  zonedWallClockToUtcMs,
} from "@t3tools/shared/vibeSchedule";
import * as DateTime from "effect/DateTime";

export type VibeScheduleDraftMode = "none" | "once" | "interval" | "daily" | "weekly" | "cron";

export interface VibeScheduleDraft {
  readonly mode: VibeScheduleDraftMode;
  /** Local wall-clock `YYYY-MM-DDTHH:mm` in `timezone` (required when `mode === "once"`). */
  readonly onceDateTimeLocal: string;
  /** Optional local wall-clock `YYYY-MM-DDTHH:mm` in `timezone` (anchor when `mode === "interval"`). */
  readonly intervalStartAtLocal: string;
  /** Interval length in minutes as a controlled form string. */
  readonly everyMinutes: string;
  /** Local wall-clock `HH:mm` in `timezone` (used by `daily` and `weekly`). */
  readonly timeLocal: string;
  /** Selected weekdays (0 = Sunday .. 6 = Saturday) for `weekly`. */
  readonly weekdays: ReadonlyArray<VibeScheduleWeekday>;
  /** 5-field cron expression for `cron`. */
  readonly cronExpression: string;
  /** IANA timezone identifier. */
  readonly timezone: string;
  /** Whether schedule triggers are enabled (`false` = paused). */
  readonly enabled: boolean;
  /** Whether due runs start ahead of the queue. */
  readonly priority: boolean;
}

export interface VibeItemSchedulePresentation {
  readonly hasSchedule: boolean;
  readonly isRecurring: boolean;
  readonly isPaused: boolean;
  /** Due runs of this schedule start ahead of the queue. */
  readonly isPriority: boolean;
  readonly isFutureHeld: boolean;
  readonly isDueNow: boolean;
  readonly cadenceLabel: string | null;
  readonly shortCadenceLabel: string | null;
  readonly nextRunLabel: string | null;
  readonly nextRunExactLabel: string | null;
  readonly lastTriggeredLabel: string | null;
  readonly runCount: number;
  readonly timezone: string | null;
  readonly badgeLabel: string | null;
  readonly fullTooltip: string | null;
}

export const VIBE_SCHEDULE_WEEKDAY_OPTIONS = [
  { value: 0 as VibeScheduleWeekday, short: "Sun", letter: "S" },
  { value: 1 as VibeScheduleWeekday, short: "Mon", letter: "M" },
  { value: 2 as VibeScheduleWeekday, short: "Tue", letter: "T" },
  { value: 3 as VibeScheduleWeekday, short: "Wed", letter: "W" },
  { value: 4 as VibeScheduleWeekday, short: "Thu", letter: "T" },
  { value: 5 as VibeScheduleWeekday, short: "Fri", letter: "F" },
  { value: 6 as VibeScheduleWeekday, short: "Sat", letter: "S" },
] as const;

export const VIBE_SCHEDULE_INTERVAL_PRESETS = [
  { label: "15m", minutes: 15 },
  { label: "30m", minutes: 30 },
  { label: "1h", minutes: 60 },
  { label: "6h", minutes: 360 },
  { label: "12h", minutes: 720 },
  { label: "24h", minutes: 1440 },
] as const;

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const MINUTE_MS = 60_000;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Returns the runtime's local IANA timezone, falling back cleanly to `UTC`. */
export function getDefaultVibeScheduleTimezone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved && isValidIanaTimezone(resolved)) {
      return resolved;
    }
  } catch {
    // Fallback below when Intl timezone is unavailable.
  }
  return "UTC";
}

/** Formats a UTC ISO timestamp as a `YYYY-MM-DDTHH:mm` value in `timezone`. */
export function utcIsoToLocalDateTimeInput(iso: string, timezone: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const safeTz = isValidIanaTimezone(timezone) ? timezone : "UTC";
  const parts = getZonedDateParts(ms, safeTz);
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

function daysInGregorianMonth(year: number, month: number): number {
  switch (month) {
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
    default:
      return 31;
  }
}

/** Parses a `YYYY-MM-DDTHH:mm` input string in `timezone` into canonical UTC ISO. */
export function localDateTimeInputToUtcIso(value: string, timezone: string): IsoDateTime | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2})?$/u.exec(value.trim());
  if (!match) return null;
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  const hour = Number.parseInt(match[4]!, 10);
  const minute = Number.parseInt(match[5]!, 10);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInGregorianMonth(year, month) ||
    hour > 23 ||
    minute > 59
  ) {
    return null;
  }
  const safeTz = isValidIanaTimezone(timezone) ? timezone : "UTC";
  const utcMs = zonedWallClockToUtcMs({ year, month, day, hour, minute }, safeTz, {
    snapForwardOnGap: true,
  });
  if (utcMs === null) return null;
  return IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(utcMs)));
}

/** Creates an unscheduled draft seeded with sensible default future date/time values. */
export function createDefaultVibeScheduleDraft(
  nowMs: number,
  timezone: string = getDefaultVibeScheduleTimezone(),
): VibeScheduleDraft {
  const safeTz = isValidIanaTimezone(timezone) ? timezone : "UTC";
  const nextHourMs = Math.ceil((nowMs + 15 * MINUTE_MS) / HOUR_MS) * HOUR_MS;
  const defaultIso = DateTime.formatIso(DateTime.makeUnsafe(nextHourMs));
  const nowParts = getZonedDateParts(nowMs, safeTz);
  return {
    mode: "none",
    onceDateTimeLocal: utcIsoToLocalDateTimeInput(defaultIso, safeTz),
    intervalStartAtLocal: "",
    everyMinutes: "60",
    timeLocal: "09:00",
    weekdays: [nowParts.weekday as VibeScheduleWeekday],
    cronExpression: "0 9 * * 1-5",
    timezone: safeTz,
    enabled: true,
    priority: false,
  };
}

/** Converts a persisted `VibeItemSchedule` into editable draft state. */
export function vibeScheduleToDraft(
  schedule: VibeItemSchedule | null | undefined,
  nowMs: number,
  fallbackTimezone: string = getDefaultVibeScheduleTimezone(),
): VibeScheduleDraft {
  const defaults = createDefaultVibeScheduleDraft(nowMs, schedule?.timezone ?? fallbackTimezone);
  if (!schedule) return defaults;
  const base = { ...defaults, priority: isVibeSchedulePriority(schedule) };
  const tz =
    schedule.timezone && isValidIanaTimezone(schedule.timezone) ? schedule.timezone : base.timezone;
  const enabled = isVibeScheduleEnabled(schedule);

  switch (schedule.kind) {
    case "once":
      return {
        ...base,
        mode: "once",
        onceDateTimeLocal: utcIsoToLocalDateTimeInput(schedule.runAt, tz) || base.onceDateTimeLocal,
        timezone: tz,
        enabled,
      };
    case "interval":
      return {
        ...base,
        mode: "interval",
        everyMinutes: String(schedule.everyMinutes),
        intervalStartAtLocal: schedule.startAt
          ? utcIsoToLocalDateTimeInput(schedule.startAt, tz)
          : "",
        timezone: tz,
        enabled,
      };
    case "daily":
      return {
        ...base,
        mode: "daily",
        timeLocal: `${pad2(schedule.hour)}:${pad2(schedule.minute)}`,
        timezone: tz,
        enabled,
      };
    case "weekly":
      return {
        ...base,
        mode: "weekly",
        weekdays: [...schedule.weekdays],
        timeLocal: `${pad2(schedule.hour)}:${pad2(schedule.minute)}`,
        timezone: tz,
        enabled,
      };
    case "cron":
      return {
        ...base,
        mode: "cron",
        cronExpression: schedule.expression,
        timezone: tz,
        enabled,
      };
  }
}

function parseTimeLocal(value: string): { readonly hour: number; readonly minute: number } | null {
  const match = /^(\d{2}):(\d{2})$/u.exec(value.trim());
  if (!match) return null;
  const hour = Number.parseInt(match[1]!, 10);
  const minute = Number.parseInt(match[2]!, 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

/** Converts and validates an editable `VibeScheduleDraft` into a wire `VibeItemSchedule` (or `null`). */
export function draftToVibeSchedule(
  draft: VibeScheduleDraft,
  nowIso: string,
):
  | {
      readonly ok: true;
      readonly schedule: VibeItemSchedule | null;
      readonly nextRunAt: IsoDateTime | null;
    }
  | { readonly ok: false; readonly error: string } {
  if (draft.mode === "none") {
    return { ok: true, schedule: null, nextRunAt: null };
  }

  const tz = draft.timezone.trim();
  if (!isValidIanaTimezone(tz)) {
    return { ok: false, error: `Unknown timezone "${tz}".` };
  }
  const flags = {
    ...(draft.enabled ? {} : { enabled: false as const }),
    ...(draft.priority ? { priority: true as const } : {}),
  };

  let rawSchedule: VibeItemSchedule;
  switch (draft.mode) {
    case "once": {
      const runAt = localDateTimeInputToUtcIso(draft.onceDateTimeLocal, tz);
      if (runAt === null) {
        return { ok: false, error: "Choose a valid date and time." };
      }
      rawSchedule = { kind: "once", runAt, timezone: tz, ...flags };
      break;
    }
    case "interval": {
      const minutes = Number.parseInt(draft.everyMinutes.trim(), 10);
      if (!Number.isInteger(minutes) || minutes < 1) {
        return { ok: false, error: "Enter a repeat interval of at least 1 minute." };
      }
      let startAt: IsoDateTime | undefined;
      if (draft.intervalStartAtLocal.trim().length > 0) {
        const parsed = localDateTimeInputToUtcIso(draft.intervalStartAtLocal, tz);
        if (parsed === null) {
          return { ok: false, error: "Optional first-run date/time is invalid." };
        }
        startAt = parsed;
      }
      rawSchedule = {
        kind: "interval",
        everyMinutes: minutes,
        ...(startAt ? { startAt } : {}),
        timezone: tz,
        ...flags,
      };
      break;
    }
    case "daily": {
      const time = parseTimeLocal(draft.timeLocal);
      if (!time) return { ok: false, error: "Choose a valid time of day (HH:MM)." };
      rawSchedule = {
        kind: "daily",
        hour: time.hour,
        minute: time.minute,
        timezone: tz,
        ...flags,
      };
      break;
    }
    case "weekly": {
      const time = parseTimeLocal(draft.timeLocal);
      if (!time) return { ok: false, error: "Choose a valid time of day (HH:MM)." };
      if (draft.weekdays.length === 0) {
        return { ok: false, error: "Select at least one weekday." };
      }
      rawSchedule = {
        kind: "weekly",
        weekdays: [...draft.weekdays],
        hour: time.hour,
        minute: time.minute,
        timezone: tz,
        ...flags,
      };
      break;
    }
    case "cron": {
      const expr = draft.cronExpression.trim();
      if (expr.length === 0) {
        return { ok: false, error: "Enter a 5-field cron expression (e.g. 0 9 * * 1-5)." };
      }
      rawSchedule = {
        kind: "cron",
        expression: expr,
        timezone: tz,
        ...flags,
      };
      break;
    }
  }

  const validated = validateAndNormalizeVibeItemSchedule(rawSchedule, nowIso);
  if (!validated.ok) {
    return { ok: false, error: validated.detail };
  }
  return {
    ok: true,
    schedule: validated.schedule,
    nextRunAt: computeInitialVibeNextRunAt(validated.schedule, nowIso),
  };
}

/** Human-readable cadence label for a schedule (e.g. `Hourly`, `Daily at 09:00`, `Weekdays at 09:00`). */
export function formatVibeScheduleCadence(
  schedule: VibeItemSchedule | null | undefined,
): string | null {
  if (!schedule) return null;
  switch (schedule.kind) {
    case "once":
      return "One-time";
    case "interval": {
      const mins = schedule.everyMinutes;
      if (mins === 60) return "Hourly";
      if (mins % 1440 === 0) {
        const days = mins / 1440;
        return days === 1 ? "Every 24h" : `Every ${days}d`;
      }
      if (mins % 60 === 0) return `Every ${mins / 60}h`;
      return `Every ${mins}m`;
    }
    case "daily":
      return `Daily at ${pad2(schedule.hour)}:${pad2(schedule.minute)}`;
    case "weekly": {
      const sorted = [...schedule.weekdays].toSorted((a, b) => a - b);
      const time = `${pad2(schedule.hour)}:${pad2(schedule.minute)}`;
      if (sorted.length === 5 && sorted.join(",") === "1,2,3,4,5") {
        return `Weekdays at ${time}`;
      }
      if (sorted.length === 2 && sorted[0] === 0 && sorted[1] === 6) {
        return `Weekends at ${time}`;
      }
      const names = sorted
        .map((day) => VIBE_SCHEDULE_WEEKDAY_OPTIONS[day]?.short ?? String(day))
        .join(", ");
      return `${names} at ${time}`;
    }
    case "cron":
      return `Cron ${schedule.expression}`;
  }
}

/** Short cadence label suitable for compact card pills. */
export function formatVibeScheduleShortCadence(
  schedule: VibeItemSchedule | null | undefined,
): string | null {
  if (!schedule) return null;
  switch (schedule.kind) {
    case "once":
      return "Scheduled";
    case "interval": {
      const mins = schedule.everyMinutes;
      if (mins === 60) return "Hourly";
      if (mins % 1440 === 0) return `Every ${mins / 1440}d`;
      if (mins % 60 === 0) return `Every ${mins / 60}h`;
      return `Every ${mins}m`;
    }
    case "daily":
      return "Daily";
    case "weekly":
      return "Weekly";
    case "cron":
      return "Cron";
  }
}

/** Formats a UTC ISO timestamp into a concise relative/calendar label for UI pills. */
export function formatVibeNextRunLabel(
  iso: string | null | undefined,
  nowMs: number,
  displayTimezone: string = getDefaultVibeScheduleTimezone(),
): string | null {
  if (!iso) return null;
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return null;

  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return "Due now";
  if (diffMs < MINUTE_MS) return "In <1m";
  if (diffMs < HOUR_MS) {
    const mins = Math.ceil(diffMs / MINUTE_MS);
    return `In ${mins}m`;
  }

  const safeTz = isValidIanaTimezone(displayTimezone) ? displayTimezone : "UTC";
  const nowParts = getZonedDateParts(nowMs, safeTz);
  const targetParts = getZonedDateParts(targetMs, safeTz);

  const timeFormatter = new Intl.DateTimeFormat(undefined, {
    timeZone: safeTz,
    hour: "numeric",
    minute: "2-digit",
  });
  const timeStr = timeFormatter.format(targetMs);

  const todayUtc = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day);
  const targetDayUtc = Date.UTC(targetParts.year, targetParts.month - 1, targetParts.day);
  const dayDelta = Math.round((targetDayUtc - todayUtc) / DAY_MS);

  if (dayDelta === 0) return `Today ${timeStr}`;
  if (dayDelta === 1) return `Tomorrow ${timeStr}`;

  const dateFormatter = new Intl.DateTimeFormat(undefined, {
    timeZone: safeTz,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return dateFormatter.format(targetMs);
}

/** Formats a UTC ISO timestamp with full date, time, and short timezone name for tooltips/details. */
export function formatVibeExactTimestamp(
  iso: string | null | undefined,
  displayTimezone: string = getDefaultVibeScheduleTimezone(),
): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const safeTz = isValidIanaTimezone(displayTimezone) ? displayTimezone : "UTC";
  return new Intl.DateTimeFormat(undefined, {
    timeZone: safeTz,
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(ms);
}

/** Computes unified schedule badge, tooltip, and status presentation. */
export function getVibeItemSchedulePresentation(
  item: Pick<
    VibeItem,
    | "status"
    | "startedAt"
    | "workerThreadId"
    | "schedule"
    | "nextRunAt"
    | "lastTriggeredAt"
    | "scheduleRunCount"
  >,
  nowMs: number,
  displayTimezone?: string,
): VibeItemSchedulePresentation {
  const schedule = item.schedule ?? null;
  const hasSchedule = schedule !== null;
  const isRecurring = isVibeScheduleRecurring(schedule);
  const isPaused = isVibeItemSchedulePaused(item);
  const isPriority = isVibeSchedulePriority(schedule);
  const isFutureHeld = isVibeItemHeldBySchedule(item, nowMs);
  const nextRunMs = item.nextRunAt ? Date.parse(item.nextRunAt) : Number.NaN;
  const isDueNow =
    hasSchedule &&
    !isPaused &&
    item.status === "queued" &&
    item.startedAt === null &&
    item.workerThreadId === null &&
    Number.isFinite(nextRunMs) &&
    nextRunMs <= nowMs;

  const effectiveTz = displayTimezone ?? schedule?.timezone ?? getDefaultVibeScheduleTimezone();
  const cadenceLabel = formatVibeScheduleCadence(schedule);
  const shortCadenceLabel = formatVibeScheduleShortCadence(schedule);
  const nextRunLabel = formatVibeNextRunLabel(item.nextRunAt, nowMs, effectiveTz);
  const nextRunExactLabel = formatVibeExactTimestamp(item.nextRunAt, effectiveTz);
  const lastTriggeredLabel = formatVibeExactTimestamp(item.lastTriggeredAt, effectiveTz);
  const runCount = item.scheduleRunCount ?? 0;
  const timezone = schedule?.timezone ?? null;

  let badgeLabel: string | null = null;
  if (hasSchedule) {
    if (isPaused) {
      badgeLabel =
        isRecurring && shortCadenceLabel ? `${shortCadenceLabel} · Paused` : "Schedule paused";
    } else if (isDueNow) {
      badgeLabel = isRecurring && shortCadenceLabel ? `Due now · ${shortCadenceLabel}` : "Due now";
    } else if (nextRunLabel) {
      badgeLabel =
        isRecurring && shortCadenceLabel ? `${nextRunLabel} · ${shortCadenceLabel}` : nextRunLabel;
    } else if (isRecurring && shortCadenceLabel) {
      badgeLabel = shortCadenceLabel;
    } else if (runCount > 0) {
      badgeLabel = "Scheduled run";
    }
  }

  let fullTooltip: string | null = null;
  if (hasSchedule) {
    const parts: Array<string> = [];
    if (cadenceLabel) parts.push(cadenceLabel);
    if (timezone) parts.push(`(${timezone})`);
    if (isPaused) {
      parts.push("— Schedule paused");
    } else if (nextRunExactLabel) {
      parts.push(
        isDueNow ? `— Due since ${nextRunExactLabel}` : `— Next run: ${nextRunExactLabel}`,
      );
    }
    if (isPriority) parts.push("· Priority");
    if (runCount > 0) {
      parts.push(`· ${runCount} ${runCount === 1 ? "run" : "runs"}`);
    }
    fullTooltip = parts.join(" ");
  }

  return {
    hasSchedule,
    isRecurring,
    isPaused,
    isPriority,
    isFutureHeld,
    isDueNow,
    cadenceLabel,
    shortCadenceLabel,
    nextRunLabel,
    nextRunExactLabel,
    lastTriggeredLabel,
    runCount,
    timezone,
    badgeLabel,
    fullTooltip,
  };
}
