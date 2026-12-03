import { memo } from "react";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { CircleAlertIcon, LoaderCircleIcon, SparklesIcon, XIcon } from "lucide-react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { describeThreadErrorAge } from "../ChatView.logic";
import { useNowMinuteValue } from "../../hooks/useNowMinute";

const HOST_REPAIR_ERROR_PATTERNS = [
  "did not respond to 'thread/resume'",
  "provider startup timed out",
  "no space left on device",
  "enospc",
  "out of memory",
] as const;

export function isHostRepairEligibleThreadError(error: string | null): boolean {
  if (!error) return false;
  const normalized = error.toLowerCase();
  return HOST_REPAIR_ERROR_PATTERNS.some((pattern) => normalized.includes(pattern));
}

/**
 * Translate a protocol failure into recovery steps without assuming which
 * component changed or promising that another provider operation will work.
 *
 * Deliberately not host-repair eligible: nothing is wrong with this computer,
 * and pointing a repair agent at it would waste the user's time.
 */
const PROTOCOL_PAYLOAD_DRIFT_PATTERN =
  /invalid payload for method '([^']+)' during '(?:de|en)code-payload'/;

export function describeThreadErrorGuidance(error: string | null): string | null {
  if (!error) return null;
  const match = PROTOCOL_PAYLOAD_DRIFT_PATTERN.exec(error.toLowerCase());
  if (!match) return null;
  const guidance =
    "Solla Code and the provider could not exchange a valid response. Check for Solla Code updates, then check the provider in Settings → Providers.";
  return match[1] === "thread/resume"
    ? `${guidance} This happened while reopening the session. You can also try a new thread; this conversation remains saved.`
    : guidance;
}

export const ThreadErrorBanner = memo(function ThreadErrorBanner({
  error,
  occurredAt,
  onDismiss,
  onResetSession,
  resettingSession = false,
  resetSessionDisabled = false,
  onFixWithAi,
  fixingWithAi = false,
  onResume,
  resuming = false,
  resumeDisabled = false,
}: {
  error: string | null;
  /** When the provider recorded it, so an old failure cannot read as a live one. */
  occurredAt?: string | null;
  onDismiss?: () => void;
  onResetSession?: () => void;
  resettingSession?: boolean;
  resetSessionDisabled?: boolean;
  onFixWithAi?: () => void;
  fixingWithAi?: boolean;
  onResume?: () => void;
  resuming?: boolean;
  resumeDisabled?: boolean;
}) {
  // Read through the minute clock: a bare Date.now() here was memoized on
  // occurredAt by the React Compiler, so "Last failed …" never advanced.
  const age = useNowMinuteValue(() => describeThreadErrorAge(occurredAt, Date.now()));
  if (!error) return null;
  const guidance = describeThreadErrorGuidance(error);
  return (
    <div
      className="pointer-events-auto relative z-30 mx-auto w-[calc(100%-1.5rem)] max-w-[min(48rem,calc(100%-2rem))] shrink-0 pt-3 pb-2 sm:w-fit"
      data-chat-thread-error-banner="true"
    >
      <Alert variant="error">
        <CircleAlertIcon />
        <AlertDescription>
          <Tooltip>
            <TooltipTrigger render={<div className="line-clamp-3 break-words" />}>
              {error}
            </TooltipTrigger>
            <TooltipPopup side="top" className="max-w-96 whitespace-pre-wrap">
              {error}
            </TooltipPopup>
          </Tooltip>
          {age === null ? null : (
            // Without this the banner reads as "this is happening now", which
            // is how a long-stopped thread sends people debugging a live system.
            <p className="mt-1 text-xs opacity-80">Last failed {age}.</p>
          )}
          {guidance === null ? null : (
            <p className="mt-1 text-xs opacity-80" data-chat-thread-error-guidance="true">
              {guidance}
            </p>
          )}
          {onFixWithAi ? (
            <p className="text-xs opacity-80">
              Solla stopped the unresponsive worker. Start a guarded background agent to diagnose
              the app and this computer.
            </p>
          ) : null}
        </AlertDescription>
        {onDismiss || onResetSession || onFixWithAi || onResume ? (
          <AlertAction>
            {onResume ? (
              <Button
                variant="destructive-outline"
                size="sm"
                className="h-11 touch-manipulation sm:h-8"
                aria-label="Resume thread"
                disabled={resuming || resumeDisabled}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={onResume}
              >
                {resuming ? "Resuming…" : "Resume"}
              </Button>
            ) : null}
            {onResetSession ? (
              <Button
                variant="destructive-outline"
                size="sm"
                className="h-11 touch-manipulation sm:h-8"
                disabled={resettingSession || resetSessionDisabled}
                aria-label="Reset provider session"
                title="Stop the provider session. Your conversation stays saved; your next message starts a fresh session."
                onPointerDown={(event) => event.stopPropagation()}
                onClick={onResetSession}
              >
                {resettingSession ? "Resetting…" : "Reset session"}
              </Button>
            ) : null}
            {onFixWithAi ? (
              <Button
                variant="destructive-outline"
                size="sm"
                className="h-11 touch-manipulation gap-1.5 sm:h-8"
                disabled={fixingWithAi}
                aria-label="Fix computer performance with AI"
                data-chat-thread-error-fix-with-ai="true"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={onFixWithAi}
              >
                {fixingWithAi ? (
                  <LoaderCircleIcon className="animate-spin motion-reduce:animate-none" />
                ) : (
                  <SparklesIcon />
                )}
                {fixingWithAi ? "Starting…" : "Fix with AI"}
              </Button>
            ) : null}
            {onDismiss ? (
              <Button
                variant="destructive-outline"
                size="icon-xs"
                className="size-11 touch-manipulation text-destructive opacity-100 sm:size-6"
                aria-label="Dismiss error"
                title="Dismiss error"
                data-chat-thread-error-dismiss="true"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={onDismiss}
              >
                <XIcon className="text-destructive" />
              </Button>
            ) : null}
          </AlertAction>
        ) : null}
      </Alert>
    </div>
  );
});
