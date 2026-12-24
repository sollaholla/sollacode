import {
  getDefaultVibeScheduleTimezone,
  localDateTimeInputToUtcIso,
  utcIsoToLocalDateTimeInput,
} from "@t3tools/client-runtime/state/vibe-schedule";
import { ClockIcon } from "lucide-react";
import { useId, useState } from "react";

import { useNowMinuteValue } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { resolveSnoozePresets, snoozeWakeDescription, type SnoozePreset } from "../Sidebar.snooze";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { usePendingActionGuard } from "./usePendingActionGuard";
import {
  VIBE_FIELD_ERROR_CLASS,
  VIBE_FIELD_HELPER_CLASS,
  VIBE_FIELD_LABEL_CLASS,
  VIBE_NATIVE_COMPACT_INPUT_CLASS,
} from "./vibeFieldStyles";

/** The saved time in words, such as "tomorrow 9:00 AM"; empty when none is saved. */
export function useAutoDequeueResumeLabel(resumesAt: string | null | undefined): string {
  return useNowMinuteValue(() =>
    resumesAt ? snoozeWakeDescription(resumesAt, new Date(Date.now())) : "",
  );
}

/** Shows when Manual dequeue ends by itself, and lets the owner set, change or clear that time. */
export function VibeAutoDequeueTimer({
  resumesAt,
  onSave,
  className,
}: {
  readonly resumesAt: string | null;
  /** Saves the time, or clears it with `null`. Resolves to a message when it could not. */
  readonly onSave: (resumesAt: string | null) => Promise<string | null>;
  readonly className?: string | undefined;
}) {
  const label = useAutoDequeueResumeLabel(resumesAt);
  const text = resumesAt ? `Until ${label}` : "Until…";
  const hint = resumesAt
    ? `Auto-dequeue turns back on ${label}. Click to change or clear.`
    : "Choose when Auto-dequeue turns back on by itself";
  const inputId = useId();
  const guard = usePendingActionGuard();
  const [open, setOpen] = useState(false);
  const [presets, setPresets] = useState<ReadonlyArray<SnoozePreset>>([]);
  const [custom, setCustom] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    setPresets(resolveSnoozePresets(new Date(Date.now())));
    setCustom(
      resumesAt ? utcIsoToLocalDateTimeInput(resumesAt, getDefaultVibeScheduleTimezone()) : "",
    );
    setError(null);
  };
  const save = (next: string | null) =>
    guard.run("save", async () => {
      setError(null);
      const failure = await onSave(next);
      if (failure === null) setOpen(false);
      else setError(failure);
    });
  const saveCustom = () => {
    const next = localDateTimeInputToUtcIso(custom, getDefaultVibeScheduleTimezone());
    if (next === null) setError("Pick a date and time first.");
    else void save(next);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        data-testid="vibe-auto-dequeue-timer"
        aria-label={`${text} ${hint}`}
        title={hint}
        className={cn(className, resumesAt && "text-foreground")}
      >
        {/* Unset, the bare word keeps the lane's add button on the same row. */}
        {resumesAt ? <ClockIcon className="size-2.5 shrink-0" aria-hidden="true" /> : null}
        {text}
      </PopoverTrigger>
      <PopoverPopup align="start" className="w-64" viewportClassName="flex flex-col gap-2.5 py-3">
        <div className="flex flex-col gap-1.5">
          <PopoverTitle className="text-xs leading-4">Turn Auto-dequeue back on</PopoverTitle>
          <p className={VIBE_FIELD_HELPER_CLASS}>
            {resumesAt
              ? `Set for ${label}. Queued items wait for Start until then.`
              : "Queued items wait for Start until the time you choose."}
          </p>
        </div>
        <div className="-mx-1.5 flex flex-col">
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              disabled={guard.hasAnyPending}
              onClick={() => void save(preset.snoozedUntil)}
              className="flex items-center justify-between gap-3 rounded-md px-1.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
            >
              {preset.label}
              <span className="text-caption tabular-nums text-muted-foreground">
                {preset.whenLabel}
              </span>
            </button>
          ))}
        </div>
        <form
          className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            saveCustom();
          }}
        >
          <label htmlFor={inputId} className={VIBE_FIELD_LABEL_CLASS}>
            Another time
          </label>
          <div className="flex items-center gap-1.5">
            <input
              id={inputId}
              type="datetime-local"
              value={custom}
              disabled={guard.hasAnyPending}
              aria-invalid={error !== null}
              aria-describedby={error === null ? undefined : `${inputId}-error`}
              onChange={(event) => setCustom(event.target.value)}
              className={cn(VIBE_NATIVE_COMPACT_INPUT_CLASS, "w-full flex-1 px-2")}
            />
            <Button type="submit" size="xs" variant="outline" disabled={guard.hasAnyPending}>
              Set
            </Button>
          </div>
          {error !== null ? (
            <p id={`${inputId}-error`} role="alert" className={VIBE_FIELD_ERROR_CLASS}>
              {error}
            </p>
          ) : null}
        </form>
        {resumesAt ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="self-start text-muted-foreground"
            disabled={guard.hasAnyPending}
            onClick={() => void save(null)}
          >
            Clear time and stay on Manual
          </Button>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
