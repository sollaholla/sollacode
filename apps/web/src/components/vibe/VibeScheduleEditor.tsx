import { type VibeScheduleWeekday } from "@t3tools/contracts";
import {
  VIBE_SCHEDULE_INTERVAL_PRESETS,
  VIBE_SCHEDULE_WEEKDAY_OPTIONS,
  draftToVibeSchedule,
  formatVibeExactTimestamp,
  formatVibeNextRunLabel,
  getDefaultVibeScheduleTimezone,
  utcIsoToLocalDateTimeInput,
  type VibeScheduleDraft,
  type VibeScheduleDraftMode,
} from "@t3tools/client-runtime/state/vibe-schedule";
import { getZonedDateParts, zonedWallClockToUtcMs } from "@t3tools/shared/vibeSchedule";
import { CalendarClockIcon, ChevronsUpIcon, ClockIcon, RepeatIcon } from "lucide-react";
import { useId, useMemo } from "react";

import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { cn } from "~/lib/utils";
import {
  VIBE_NATIVE_COMPACT_INPUT_CLASS,
  VIBE_NUMERIC_INPUT_CLASS,
  VIBE_NUMERIC_INPUT_INNER_CLASS,
} from "./vibeFieldStyles";

const MODE_OPTIONS: ReadonlyArray<{
  readonly mode: VibeScheduleDraftMode;
  readonly label: string;
}> = [
  { mode: "none", label: "Run now" },
  { mode: "once", label: "One-time" },
  { mode: "interval", label: "Interval" },
  { mode: "daily", label: "Daily" },
  { mode: "weekly", label: "Weekly" },
  { mode: "cron", label: "Cron" },
];

const CRON_PRESETS: ReadonlyArray<{ readonly label: string; readonly expr: string }> = [
  { label: "Weekdays 9 AM", expr: "0 9 * * 1-5" },
  { label: "Hourly", expr: "0 * * * *" },
  { label: "Sun 2 AM", expr: "0 2 * * 0" },
];

const COMMON_TIMEZONES: ReadonlyArray<string> = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Australia/Sydney",
];

function quickFutureDateTimeLocal(
  nowMs: number,
  timezone: string,
  preset: "1h" | "3h" | "tomorrow-9am",
): string {
  if (preset === "1h") {
    return utcIsoToLocalDateTimeInput(new Date(nowMs + 60 * 60_000).toISOString(), timezone);
  }
  if (preset === "3h") {
    return utcIsoToLocalDateTimeInput(new Date(nowMs + 3 * 60 * 60_000).toISOString(), timezone);
  }
  const parts = getZonedDateParts(nowMs, timezone);
  const tomorrowUtc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
  const ms = zonedWallClockToUtcMs(
    {
      year: tomorrowUtc.getUTCFullYear(),
      month: tomorrowUtc.getUTCMonth() + 1,
      day: tomorrowUtc.getUTCDate(),
      hour: 9,
      minute: 0,
    },
    timezone,
    { snapForwardOnGap: true },
  );
  return ms !== null
    ? utcIsoToLocalDateTimeInput(new Date(ms).toISOString(), timezone)
    : utcIsoToLocalDateTimeInput(new Date(nowMs + 24 * 60 * 60_000).toISOString(), timezone);
}

/** Compact chip beside a schedule badge, marking a schedule whose due runs go first. */
export function VibeSchedulePriorityBadge({
  paused,
  className,
}: {
  readonly paused: boolean;
  readonly className?: string | undefined;
}) {
  return (
    <span
      data-slot="vibe-schedule-priority-badge"
      title="Priority schedule: goes first when due"
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-full border px-2 py-0.5 text-micro font-semibold",
        paused
          ? "border-border bg-muted text-muted-foreground"
          : "border-indigo-500/35 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300",
        className,
      )}
    >
      <ChevronsUpIcon className="size-2.5 shrink-0" aria-hidden="true" />
      <span aria-hidden="true">Priority</span>
      <span className="sr-only">Priority schedule</span>
    </span>
  );
}

export interface VibeScheduleEditorProps {
  readonly draft: VibeScheduleDraft;
  readonly onChange: (next: VibeScheduleDraft) => void;
  readonly disabled?: boolean | undefined;
  readonly compact?: boolean | undefined;
  readonly allowNoneMode?: boolean | undefined;
}

export function VibeScheduleEditor({
  draft,
  onChange,
  disabled = false,
  compact = false,
  allowNoneMode = true,
}: VibeScheduleEditorProps) {
  const idPrefix = useId();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const validation = useMemo(() => draftToVibeSchedule(draft, nowIso), [draft, nowIso]);
  const modes = allowNoneMode
    ? MODE_OPTIONS
    : MODE_OPTIONS.filter((entry) => entry.mode !== "none");

  const timezoneOptions = useMemo(() => {
    const local = getDefaultVibeScheduleTimezone();
    const list = new Set<string>([local, draft.timezone, ...COMMON_TIMEZONES]);
    return [...list].filter((entry) => entry.trim().length > 0);
  }, [draft.timezone]);

  const previewNextRun = validation.ok ? validation.nextRunAt : null;
  const previewRelative = previewNextRun
    ? formatVibeNextRunLabel(previewNextRun, nowMs, draft.timezone)
    : null;
  const previewExact = previewNextRun
    ? formatVibeExactTimestamp(previewNextRun, draft.timezone)
    : null;

  const toggleWeekday = (day: VibeScheduleWeekday) => {
    const exists = draft.weekdays.includes(day);
    const next = exists
      ? draft.weekdays.filter((entry) => entry !== day)
      : [...draft.weekdays, day].toSorted((a, b) => a - b);
    onChange({ ...draft, weekdays: next });
  };

  return (
    <div
      data-slot="vibe-schedule-editor"
      className={cn(
        "flex flex-col gap-2.5 rounded-lg border border-border/75 bg-muted/25",
        compact ? "p-2.5" : "p-3",
      )}
    >
      {/* Mode selector */}
      <div role="group" aria-label="Schedule mode" className="flex flex-wrap items-center gap-1">
        {modes.map((option) => {
          const active = draft.mode === option.mode;
          return (
            <button
              key={option.mode}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              onClick={() => onChange({ ...draft, mode: option.mode })}
              className={cn(
                "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                active
                  ? "border-indigo-500/45 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300"
                  : "border-border/70 bg-background/70 text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {option.mode === "once" ? (
                <ClockIcon className="size-2.5 shrink-0" aria-hidden="true" />
              ) : option.mode !== "none" ? (
                <RepeatIcon className="size-2.5 shrink-0" aria-hidden="true" />
              ) : null}
              <span>{option.label}</span>
            </button>
          );
        })}
      </div>

      {/* Mode-specific controls */}
      {draft.mode === "once" ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-1">
            <label
              htmlFor={`${idPrefix}-once-dt`}
              className="text-caption font-medium text-foreground"
            >
              Start date &amp; time
            </label>
            <input
              id={`${idPrefix}-once-dt`}
              type="datetime-local"
              disabled={disabled}
              value={draft.onceDateTimeLocal}
              onChange={(event) => onChange({ ...draft, onceDateTimeLocal: event.target.value })}
              className={cn(VIBE_NATIVE_COMPACT_INPUT_CLASS, "w-full")}
            />
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-micro text-muted-foreground">Quick:</span>
            {(
              [
                { id: "1h", label: "+1 hour" },
                { id: "3h", label: "+3 hours" },
                { id: "tomorrow-9am", label: "Tomorrow 9 AM" },
              ] as const
            ).map((preset) => (
              <button
                key={preset.id}
                type="button"
                disabled={disabled}
                onClick={() =>
                  onChange({
                    ...draft,
                    onceDateTimeLocal: quickFutureDateTimeLocal(nowMs, draft.timezone, preset.id),
                  })
                }
                className="rounded-full border border-border/70 bg-background/70 px-2 py-0.5 text-micro font-medium text-muted-foreground transition-colors hover:border-indigo-500/45 hover:text-foreground"
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {draft.mode === "interval" ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <label
              htmlFor={`${idPrefix}-interval-mins`}
              className="text-caption font-medium text-foreground"
            >
              Every
            </label>
            <Input
              id={`${idPrefix}-interval-mins`}
              type="number"
              size="sm"
              min={1}
              max={525600}
              disabled={disabled}
              value={draft.everyMinutes}
              aria-label="Repeat every minutes"
              className={cn(VIBE_NUMERIC_INPUT_CLASS, "w-24")}
              inputClassName={VIBE_NUMERIC_INPUT_INNER_CLASS}
              onChange={(event) => onChange({ ...draft, everyMinutes: event.target.value })}
            />
            <span className="text-caption text-muted-foreground">minutes</span>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {VIBE_SCHEDULE_INTERVAL_PRESETS.map((preset) => {
              const active = Number.parseInt(draft.everyMinutes, 10) === preset.minutes;
              return (
                <button
                  key={preset.minutes}
                  type="button"
                  disabled={disabled}
                  aria-pressed={active}
                  onClick={() => onChange({ ...draft, everyMinutes: String(preset.minutes) })}
                  className={cn(
                    "rounded-full border px-2 py-0.5 text-micro font-medium transition-colors",
                    active
                      ? "border-indigo-500/45 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300"
                      : "border-border/70 bg-background/70 text-muted-foreground hover:text-foreground",
                  )}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
          <div className="flex flex-col gap-1">
            <label
              htmlFor={`${idPrefix}-interval-start`}
              className="text-caption text-muted-foreground"
            >
              First run (optional — leave blank to start after one interval)
            </label>
            <input
              id={`${idPrefix}-interval-start`}
              type="datetime-local"
              disabled={disabled}
              value={draft.intervalStartAtLocal}
              onChange={(event) => onChange({ ...draft, intervalStartAtLocal: event.target.value })}
              className={cn(VIBE_NATIVE_COMPACT_INPUT_CLASS, "w-full")}
            />
          </div>
        </div>
      ) : null}

      {draft.mode === "daily" ? (
        <div className="flex flex-wrap items-center gap-2">
          <label
            htmlFor={`${idPrefix}-daily-time`}
            className="text-caption font-medium text-foreground"
          >
            Time of day
          </label>
          <input
            id={`${idPrefix}-daily-time`}
            type="time"
            disabled={disabled}
            value={draft.timeLocal}
            onChange={(event) => onChange({ ...draft, timeLocal: event.target.value })}
            className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          />
        </div>
      ) : null}

      {draft.mode === "weekly" ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-foreground">Days of week</span>
            <div
              role="group"
              aria-label="Days of week"
              className="flex flex-wrap items-center gap-1"
            >
              {VIBE_SCHEDULE_WEEKDAY_OPTIONS.map((option) => {
                const selected = draft.weekdays.includes(option.value);
                return (
                  <button
                    key={option.value}
                    type="button"
                    disabled={disabled}
                    aria-pressed={selected}
                    onClick={() => toggleWeekday(option.value)}
                    className={cn(
                      "rounded-md border px-2 py-0.5 text-caption font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      selected
                        ? "border-indigo-500/50 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300"
                        : "border-border/70 bg-background/70 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {option.short}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label
              htmlFor={`${idPrefix}-weekly-time`}
              className="text-caption font-medium text-foreground"
            >
              Time of day
            </label>
            <input
              id={`${idPrefix}-weekly-time`}
              type="time"
              disabled={disabled}
              value={draft.timeLocal}
              onChange={(event) => onChange({ ...draft, timeLocal: event.target.value })}
              className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            />
          </div>
        </div>
      ) : null}

      {draft.mode === "cron" ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-1">
            <label
              htmlFor={`${idPrefix}-cron-expr`}
              className="text-caption font-medium text-foreground"
            >
              Cron expression (min hour dom mon dow)
            </label>
            <Input
              id={`${idPrefix}-cron-expr`}
              size="sm"
              disabled={disabled}
              value={draft.cronExpression}
              placeholder="0 9 * * 1-5"
              aria-label="Cron expression"
              aria-invalid={!validation.ok}
              className="font-mono text-xs sm:text-xs"
              onChange={(event) => onChange({ ...draft, cronExpression: event.target.value })}
            />
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-micro text-muted-foreground">Presets:</span>
            {CRON_PRESETS.map((preset) => (
              <button
                key={preset.expr}
                type="button"
                disabled={disabled}
                onClick={() => onChange({ ...draft, cronExpression: preset.expr })}
                className="rounded-full border border-border/70 bg-background/70 px-2 py-0.5 text-micro font-medium text-muted-foreground transition-colors hover:border-indigo-500/45 hover:text-foreground"
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {/* Timezone */}
      {draft.mode !== "none" ? (
        <div className="flex flex-wrap items-center gap-2">
          <label
            htmlFor={`${idPrefix}-tz`}
            className="text-caption font-medium text-muted-foreground"
          >
            Timezone
          </label>
          <input
            id={`${idPrefix}-tz`}
            list={`${idPrefix}-tz-list`}
            disabled={disabled}
            value={draft.timezone}
            onChange={(event) => onChange({ ...draft, timezone: event.target.value })}
            aria-label="Schedule timezone"
            className="h-7 min-w-44 flex-1 rounded-md border border-input bg-background px-2 font-mono text-caption text-foreground shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          />
          <datalist id={`${idPrefix}-tz-list`}>
            {timezoneOptions.map((tz) => (
              <option key={tz} value={tz} />
            ))}
          </datalist>
        </div>
      ) : null}

      {draft.mode !== "none" ? (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <label
              htmlFor={`${idPrefix}-priority`}
              className="text-caption font-medium text-foreground"
            >
              Priority
            </label>
            <p
              id={`${idPrefix}-priority-hint`}
              className="text-micro leading-snug text-muted-foreground"
            >
              Goes first when due, for agent slots, device resources and merges. If they are busy,
              Vibe pauses lower-ranked work and resumes it later.
            </p>
          </div>
          <Switch
            id={`${idPrefix}-priority`}
            aria-describedby={`${idPrefix}-priority-hint`}
            checked={draft.priority}
            disabled={disabled}
            onCheckedChange={(priority) => onChange({ ...draft, priority })}
          />
        </div>
      ) : null}

      {/* Live validation / preview */}
      {draft.mode !== "none" ? (
        validation.ok ? (
          <div
            data-slot="vibe-schedule-preview"
            className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md border border-indigo-500/25 bg-indigo-500/[0.06] px-2.5 py-1.5 text-caption text-indigo-800 dark:text-indigo-200"
          >
            <CalendarClockIcon className="size-3 shrink-0" aria-hidden="true" />
            {draft.enabled ? (
              <span className="min-w-0">
                Next run:{" "}
                <strong className="font-semibold">{previewRelative ?? "Immediate"}</strong>
                {previewExact ? <span className="ml-1 opacity-80">({previewExact})</span> : null}
              </span>
            ) : (
              <span>Schedule paused — will not auto-start until resumed.</span>
            )}
            {draft.mode !== "once" ? (
              <span className="text-micro opacity-80">
                Re-arms in place (no duplicate queue items)
              </span>
            ) : null}
          </div>
        ) : (
          <p role="alert" className="text-caption font-medium text-destructive">
            {validation.error}
          </p>
        )
      ) : null}
    </div>
  );
}
