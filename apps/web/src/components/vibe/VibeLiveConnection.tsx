import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { CheckIcon, HourglassIcon, RotateCcwIcon, WifiOffIcon } from "lucide-react";
import { useCallback } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { toastManager } from "../ui/toast";
import type { VibeLiveDataStatus } from "./useVibeLiveDataStatus";

/** A status that has something to say: not `loading` and not `live`. */
export type VibeExplainedStatus = Exclude<VibeLiveDataStatus, "loading" | "live">;

export interface VibeConnectionCopy {
  readonly title: string;
  readonly description: string;
}

/**
 * Words for a Vibe view whose data depends on a flaky or lost connection.
 * Never includes the connection's error text: it can carry host addresses.
 */
export function vibeConnectionCopy(input: {
  readonly status: VibeExplainedStatus;
  /** `null` when the environment is not registered on this device. */
  readonly phase: EnvironmentConnectionPhase | null;
  readonly hostLabel: string | null;
  readonly keepsDropping: boolean;
  /** A single board, or the overview's board statuses. */
  readonly view: "board" | "overview";
}): VibeConnectionCopy {
  const host = input.hostLabel?.trim() || "this computer";
  const words =
    input.view === "board"
      ? {
          loads: "The board loads",
          stale: "Showing the board as it was when the connection dropped. It updates",
          current: "the board is current again",
          notSent: "hasn't sent the board yet",
        }
      : {
          loads: "Board statuses load",
          stale: "These statuses are from before the connection dropped. They update",
          current: "statuses are current again",
          notSent: "hasn't sent board statuses yet",
        };
  if (input.status === "updated") {
    return { title: "Up to date", description: `Reconnected to ${host}; ${words.current}.` };
  }
  if (input.status === "waiting") {
    return {
      title: `Still waiting for ${host}`,
      description: `${host} ${words.notSent}. Retry asks again.`,
    };
  }
  const waiting = input.status === "unreachable" ? words.loads : words.stale;
  if (input.phase === "offline") {
    return {
      title: "You are offline",
      description: `${waiting} when this device is back online.`,
    };
  }
  if (input.phase === "error") {
    return {
      title: `Couldn't connect to ${host}`,
      description: `Solla stopped retrying. Check that ${host} is on and Solla Code is running there, then retry. ${waiting} once it connects.`,
    };
  }
  if (input.phase === null) {
    return {
      title: `Can't reach ${host}`,
      description: `${host} isn't connected on this device. Check Connections in Settings.`,
    };
  }
  return {
    title: `Reconnecting to ${host}…`,
    description: input.keepsDropping
      ? `The connection to ${host} keeps dropping. ${waiting} as soon as the link holds.`
      : `${waiting} as soon as ${host} is reachable again.`,
  };
}

/**
 * Retry for a Vibe view waiting on its environment: asks for the data again,
 * and reconnects only when the link is not up (reconnecting drops a live
 * session, which would make a flaky link worse).
 */
export function useVibeConnectionRetry(
  environmentId: EnvironmentId,
  phase: EnvironmentConnectionPhase | null,
  refresh: () => void,
): () => void {
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  return useCallback(() => {
    refresh();
    if (phase === "connected") return;
    void retryEnvironment(environmentId).then((result: AtomCommandResult<void, unknown>) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: "Could not reconnect",
          description: "Try again, or check Connections in Settings.",
        });
      }
    });
  }, [environmentId, phase, refresh, retryEnvironment]);
}

/** Replaces the board's "Loading" placeholder once the wait needs explaining. */
export function VibeConnectionState(props: {
  readonly status: Extract<VibeLiveDataStatus, "unreachable" | "waiting">;
  readonly copy: VibeConnectionCopy;
  readonly onRetry: () => void;
  readonly onConnections: () => void;
}) {
  const waiting = props.status === "waiting";
  return (
    <div
      data-testid="vibe-board-connection-state"
      data-status={props.status}
      className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center"
    >
      <div
        className={cn(
          "flex size-10 items-center justify-center rounded-full",
          waiting
            ? "bg-muted text-muted-foreground"
            : "bg-amber-500/15 text-amber-600 dark:text-amber-400",
        )}
      >
        {waiting ? (
          <HourglassIcon aria-hidden="true" className="size-5" />
        ) : (
          <WifiOffIcon aria-hidden="true" className="size-5" />
        )}
      </div>
      <div role="status" className="w-full min-w-0 max-w-md space-y-1">
        <p className="wrap-anywhere text-sm font-semibold text-foreground">{props.copy.title}</p>
        <p className="wrap-anywhere text-xs leading-relaxed text-muted-foreground">
          {props.copy.description}
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={props.onRetry}>
          <RotateCcwIcon aria-hidden="true" className="size-3.5" />
          Retry
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={props.onConnections}>
          Connections
        </Button>
      </div>
    </div>
  );
}

const CHIP_CLASS_NAME =
  "relative inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-caption font-medium pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9";

/**
 * Compact header chip for a board that is still on screen but may be out of
 * date ("stale"), and the brief "Up to date" that follows fresh data.
 */
export function VibeLiveDataChip(props: {
  readonly status: Extract<VibeLiveDataStatus, "stale" | "updated">;
  readonly copy: VibeConnectionCopy;
  /** Icon only, for the phone header. */
  readonly iconOnly?: boolean;
  readonly onRetry: () => void;
  readonly onConnections: () => void;
}) {
  if (props.status === "updated") {
    return (
      <span
        role="status"
        data-testid="vibe-live-data-chip"
        data-status="updated"
        title={props.copy.description}
        // Shares the phone header's outlined control size with the stale button.
        className={cn(CHIP_CLASS_NAME, "vibe-project-status bg-muted text-muted-foreground")}
      >
        <CheckIcon aria-hidden="true" className="size-3 shrink-0" />
        <span className={props.iconOnly ? "sr-only" : undefined}>{props.copy.title}</span>
      </span>
    );
  }
  return (
    <>
      <span role="status" className="sr-only">
        {`${props.copy.title} The board may be out of date.`}
      </span>
      <Popover>
        <PopoverTrigger
          data-testid="vibe-live-data-chip"
          data-status="stale"
          aria-label={`Out of date. ${props.copy.title} Show connection details.`}
          title={props.copy.title}
          className={cn(
            CHIP_CLASS_NAME,
            "cursor-pointer bg-amber-500/12 text-amber-700 transition-colors hover:bg-amber-500/20 focus-visible:outline-2 focus-visible:outline-ring dark:text-amber-300",
          )}
        >
          <WifiOffIcon aria-hidden="true" className="size-3 shrink-0" />
          {props.iconOnly ? null : <span aria-hidden="true">Out of date</span>}
        </PopoverTrigger>
        <PopoverPopup side="bottom" align="start" className="w-72 max-w-[calc(100vw-2rem)]">
          <div className="space-y-3 text-xs">
            <p className="wrap-anywhere font-medium">{props.copy.title}</p>
            <p className="wrap-anywhere text-muted-foreground">{props.copy.description}</p>
            <div className="flex flex-wrap justify-end gap-1.5">
              <Button size="xs" onClick={props.onRetry}>
                Retry
              </Button>
              <Button size="xs" variant="outline" onClick={props.onConnections}>
                Connections
              </Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </>
  );
}

/**
 * One line on the Vibe overview for an environment whose board statuses are
 * missing or may be out of date because its connection dropped.
 */
export function VibeConnectionNotice(props: {
  readonly status: VibeExplainedStatus;
  readonly copy: VibeConnectionCopy;
  readonly onRetry: () => void;
}) {
  const updated = props.status === "updated";
  const neutral = updated || props.status === "waiting";
  return (
    <div
      data-testid="vibe-connection-notice"
      data-status={props.status}
      className={cn(
        "flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs md:px-5",
        neutral
          ? "border-border/70 bg-muted/40 text-muted-foreground"
          : "border-amber-500/30 bg-amber-500/8 text-amber-950 dark:text-amber-100",
      )}
    >
      {updated ? (
        <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
      ) : neutral ? (
        <HourglassIcon aria-hidden="true" className="size-3.5 shrink-0" />
      ) : (
        <WifiOffIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
        />
      )}
      <div role="status" className="min-w-0 flex-1">
        <span className="font-medium wrap-anywhere">
          {props.copy.title}
          {/[.!?…]$/.test(props.copy.title) ? "" : "."}
        </span>{" "}
        <span
          className={cn(
            "wrap-anywhere",
            neutral ? undefined : "text-amber-900/80 dark:text-amber-200/85",
          )}
        >
          {props.copy.description}
        </span>
      </div>
      {updated ? null : (
        <Button type="button" size="xs" variant="outline" onClick={props.onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}
