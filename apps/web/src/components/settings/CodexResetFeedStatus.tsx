"use client";

import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  normalizeCodexResetFeedHandle,
  type CodexResetFeedStatus as CodexResetFeedStatusModel,
  type EnvironmentId,
} from "@t3tools/contracts";
import { LoaderIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { primaryCodexResetFeedStatusAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { getRelativeTimeState } from "../../timestampFormat";
import { Button } from "../ui/button";
import { readProviderConfigBoolean, readProviderConfigString } from "./ProviderSettingsForm";
import { RedactedInlineText } from "./RedactedSensitiveText";
import { useRelativeTimeTick } from "./settingsLayout";

function formatRelativeTimestamp(iso: string | undefined): string | null {
  if (!iso) return null;
  const relative = getRelativeTimeState(iso);
  if (relative.status === "missing") return null;
  if (relative.status === "invalid") return null;
  return relative.suffix ? `${relative.value} ${relative.suffix}` : relative.value;
}

export interface CodexResetFeedStatusViewProps {
  readonly providerEnabled: boolean;
  readonly feedEnabled: boolean;
  readonly handle: string;
  readonly status: CodexResetFeedStatusModel | null;
  readonly isChecking?: boolean;
  readonly checkError?: string | null;
  readonly canCheck?: boolean;
  readonly onCheckNow?: (() => void) | undefined;
}

/**
 * Compact Codex-only health summary shown directly below the reset feed
 * controls in Settings > Providers. Surfaces live status, last check time,
 * winning source host, and fetch errors with a manual check trigger.
 */
export function CodexResetFeedStatusView({
  providerEnabled,
  feedEnabled,
  handle,
  status,
  isChecking = false,
  checkError = null,
  canCheck = true,
  onCheckNow,
}: CodexResetFeedStatusViewProps) {
  useRelativeTimeTick();
  const normalizedHandle = normalizeCodexResetFeedHandle(handle);

  const handleTracked =
    status !== null &&
    status.handles.some((tracked) => tracked.toLowerCase() === normalizedHandle.toLowerCase());

  const effectiveState: "paused" | "off" | "idle" | "ok" | "error" = !providerEnabled
    ? "paused"
    : !feedEnabled
      ? "off"
      : !status || !handleTracked || status.state === "idle" || status.state === "disabled"
        ? "idle"
        : status.state;

  const dotClass =
    effectiveState === "ok"
      ? "bg-emerald-500"
      : effectiveState === "error"
        ? "bg-destructive"
        : effectiveState === "idle"
          ? "bg-amber-500/80"
          : "bg-muted-foreground/50";

  const headline =
    effectiveState === "paused"
      ? "Reset feed paused"
      : effectiveState === "off"
        ? "Reset feed off"
        : effectiveState === "idle"
          ? "Reset feed ready"
          : effectiveState === "ok"
            ? "Reset feed healthy"
            : status && status.consecutiveFailures > 1
              ? `Reset feed error (${status.consecutiveFailures} failed checks)`
              : "Reset feed error";

  const checkedRelative = formatRelativeTimestamp(status?.lastCheckedAt);
  const successRelative = formatRelativeTimestamp(status?.lastSuccessAt);
  const errorText =
    checkError ??
    (effectiveState === "error"
      ? (status?.lastError ?? "Could not fetch recent posts from configured feed sources.")
      : null);

  return (
    <div
      className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5"
      data-testid="codex-reset-feed-status"
      data-state={effectiveState}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={cn("size-2 shrink-0 rounded-full", dotClass)} aria-hidden="true" />
          <span className="text-xs font-medium text-foreground">{headline}</span>
        </div>
        {providerEnabled && feedEnabled && onCheckNow ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="shrink-0 gap-1.5"
            disabled={isChecking || !canCheck}
            onClick={onCheckNow}
          >
            {isChecking ? (
              <LoaderIcon className="size-3 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCwIcon className="size-3" aria-hidden="true" />
            )}
            {isChecking ? "Checking…" : "Check now"}
          </Button>
        ) : null}
      </div>

      {effectiveState === "paused" ? (
        <p className="mt-1 text-xs text-muted-foreground">
          Enable this Codex provider to monitor @{normalizedHandle} for usage reset posts.
        </p>
      ) : effectiveState === "off" ? (
        <p className="mt-1 text-xs text-muted-foreground">
          Turn on Watch X feed for usage resets above to monitor @{normalizedHandle}.
        </p>
      ) : (
        <div className="mt-1 space-y-1">
          <p className="min-w-0 wrap-anywhere text-xs text-muted-foreground">
            <span>Watching @{normalizedHandle}</span>
            {checkedRelative ? <span> · Checked {checkedRelative}</span> : null}
            {effectiveState === "ok" && status?.lastSource ? (
              <span> · via {status.lastSource}</span>
            ) : null}
            {effectiveState === "idle" && !checkedRelative ? (
              <span> · Waiting for first check</span>
            ) : null}
            {effectiveState === "error" && successRelative ? (
              <span> · Last ok {successRelative}</span>
            ) : null}
          </p>
          {errorText ? (
            <p role="alert" className="min-w-0 wrap-anywhere text-xs text-destructive">
              <RedactedInlineText text={errorText} />
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}

/**
 * Whether the server has recorded a check since `baseline`. Both are the
 * server's own check times, so a client clock that is off cannot matter.
 */
function isNewerCheck(current: string | undefined, baseline: string | undefined): boolean {
  const currentMs = Date.parse(current ?? "");
  if (Number.isNaN(currentMs)) return false;
  const baselineMs = Date.parse(baseline ?? "");
  return Number.isNaN(baselineMs) || currentMs > baselineMs;
}

interface ManualCheckFailure {
  readonly message: string;
  /** Last check the server had recorded when the manual check failed. */
  readonly baselineCheckedAt: string | undefined;
}

export interface CodexResetFeedStatusProps {
  readonly providerEnabled: boolean;
  readonly config: unknown;
  readonly environmentId: EnvironmentId | null;
}

export function CodexResetFeedStatus({
  providerEnabled,
  config,
  environmentId,
}: CodexResetFeedStatusProps) {
  const status = useAtomValue(primaryCodexResetFeedStatusAtom);
  const checkCodexResetFeed = useAtomCommand(serverEnvironment.checkCodexResetFeed, {
    reportFailure: false,
  });
  const [isChecking, setIsChecking] = useState(false);
  const [checkFailure, setCheckFailure] = useState<ManualCheckFailure | null>(null);

  const lastCheckedAt = status?.lastCheckedAt;
  const lastCheckedAtRef = useRef(lastCheckedAt);
  useLayoutEffect(() => {
    lastCheckedAtRef.current = lastCheckedAt;
  }, [lastCheckedAt]);

  // A newer check replaces the manual failure. Clearing it during render, rather
  // than hiding it, avoids a frame with both and keeps it from coming back when
  // a server restart drops the check time.
  if (checkFailure && isNewerCheck(lastCheckedAt, checkFailure.baselineCheckedAt)) {
    setCheckFailure(null);
  }

  const feedEnabled = readProviderConfigBoolean(config, "resetFeedEnabled", false);
  const handle = readProviderConfigString(config, "resetFeedHandle");

  const handleCheckNow = useCallback(() => {
    if (!environmentId || isChecking) return;
    setIsChecking(true);
    setCheckFailure(null);
    void (async () => {
      const result = await checkCodexResetFeed({
        environmentId,
        input: {},
      });
      setIsChecking(false);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setCheckFailure({
          message: error instanceof Error ? error.message : "Could not check the Codex reset feed.",
          // Read now, not from the click: a background check may have landed meanwhile.
          baselineCheckedAt: lastCheckedAtRef.current,
        });
      }
    })();
  }, [checkCodexResetFeed, environmentId, isChecking]);

  return (
    <CodexResetFeedStatusView
      providerEnabled={providerEnabled}
      feedEnabled={feedEnabled}
      handle={handle}
      status={status}
      isChecking={isChecking}
      checkError={checkFailure?.message ?? null}
      canCheck={environmentId !== null}
      onCheckNow={handleCheckNow}
    />
  );
}
