"use client";

import {
  PREVIEW_AGENT_CONTROL_LABEL,
  PREVIEW_GIVE_BACK_LABEL,
  PREVIEW_TAKE_OVER_CONFIRM_ACTION,
  PREVIEW_TAKE_OVER_CONFIRM_DETAIL,
  PREVIEW_TAKE_OVER_CONFIRM_TITLE,
  PREVIEW_TAKE_OVER_LABEL,
  PREVIEW_USER_CONTROL_LABEL,
  formatPreviewControlAge,
  previewTabControlView,
  type PreviewTabControlView,
} from "@t3tools/client-runtime/preview/tab-control";
import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { ThreadId, type PreviewSessionSnapshot, type ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from "react";

import { SenderThreadAvatarIcon } from "~/components/chat/SenderThreadAvatar";
import { Button } from "~/components/ui/button";
import {
  useModalEscapeDismiss,
  useModalFocusTrap,
  useModalInertBackground,
} from "~/components/ui/modalInert";
import { useNowMinuteValue } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useThreadTitle } from "~/state/entities";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";

/**
 * A tab's controller as this client should show it, plus the person's two
 * moves. Taking over hides the cover at once rather than after the server's
 * event comes back: the person clicked, and a cover that lingers reads as a
 * click that did not land. The server's next snapshot replaces the guess, and
 * a failed request drops it.
 */
export function usePreviewTabControl(input: {
  readonly threadRef: ScopedThreadRef;
  readonly tabId: string | null;
  readonly snapshot: Pick<PreviewSessionSnapshot, "controller" | "userControlUntil"> | null;
}): {
  readonly view: PreviewTabControlView;
  readonly takeOver: () => void;
  readonly giveBack: () => void;
} {
  const { threadRef, tabId, snapshot } = input;
  const reportActivity = useAtomCommand(previewEnvironment.reportActivity, {
    reportFailure: false,
  });
  const serverView = previewTabControlView(snapshot);
  const [optimistic, setOptimistic] = useState<{
    readonly tabId: string;
    readonly view: PreviewTabControlView;
  } | null>(null);
  // Any server word on this tab's controller supersedes the local guess.
  useEffect(() => {
    setOptimistic(null);
  }, [serverView, tabId]);
  const request = useCallback(
    (requested: "agent" | "user") => {
      if (!tabId) return;
      setOptimistic({ tabId, view: requested });
      void reportActivity({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          tabId,
          interacted: true,
          requestControl: requested,
        },
      }).then((result) => {
        if (result._tag === "Failure") setOptimistic(null);
      });
    },
    [reportActivity, tabId, threadRef.environmentId, threadRef.threadId],
  );
  const view = optimistic !== null && optimistic.tabId === tabId ? optimistic.view : serverView;
  const takeOver = useCallback(() => {
    if (view === "agent") request("user");
  }, [request, view]);
  const giveBack = useCallback(() => {
    if (view === "user") request("agent");
  }, [request, view]);
  return { view, takeOver, giveBack };
}

const stopPropagation = (event: SyntheticEvent) => event.stopPropagation();

const swallow = (event: SyntheticEvent) => {
  event.preventDefault();
  event.stopPropagation();
};

/**
 * Lies over a page an agent is driving so the person's clicks, scrolls,
 * touches and keys cannot reach it. It is transparent: the page stays in
 * view ({@link PreviewControlChip} says a click takes over). A gold edge
 * around the page marks it as the agent's.
 *
 * A click does not take the tab straight away: a stray tap on a phone, or a
 * click meant for the panel beside it, would stop the agent mid-step. It
 * asks first ({@link PreviewTakeOverConfirm}), and a click anywhere else on
 * the page, or Escape, withdraws the question.
 *
 * Sits above the page surface and below the download, sign-in and
 * verification cards, which stay usable.
 */
export function PreviewAgentControlCover(props: { readonly onTakeOver: () => void }) {
  const { onTakeOver } = props;
  const [confirming, setConfirming] = useState(false);
  const coverButtonRef = useRef<HTMLButtonElement | null>(null);
  const handleCancelConfirm = useCallback(() => {
    setConfirming(false);
    coverButtonRef.current?.focus();
  }, []);
  const handleAcceptConfirm = useCallback(() => {
    setConfirming(false);
    onTakeOver();
  }, [onTakeOver]);

  return (
    <div className="absolute inset-0 z-[35]">
      <button
        ref={coverButtonRef}
        type="button"
        aria-label={`${PREVIEW_AGENT_CONTROL_LABEL}. ${PREVIEW_TAKE_OVER_LABEL}`}
        data-preview-agent-control-cover=""
        className="absolute inset-0 cursor-pointer touch-none bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        onPointerDown={swallow}
        onPointerUp={swallow}
        onMouseDown={swallow}
        onDoubleClick={swallow}
        onContextMenu={swallow}
        onWheel={(event) => event.stopPropagation()}
        onTouchStart={(event) => event.stopPropagation()}
        onClick={(event) => {
          swallow(event);
          setConfirming((asking) => !asking);
        }}
        onKeyDown={(event) => {
          // Keys never reach the page behind the cover.
          event.stopPropagation();
          if (event.key === "Escape") {
            event.preventDefault();
            setConfirming(false);
            return;
          }
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            setConfirming(true);
            return;
          }
          if (event.key !== "Tab") {
            event.preventDefault();
          }
        }}
      >
        <div aria-hidden className="preview-agent-aura pointer-events-none absolute inset-0" />
      </button>
      {confirming ? (
        <PreviewTakeOverConfirm onCancel={handleCancelConfirm} onConfirm={handleAcceptConfirm} />
      ) : null}
    </div>
  );
}

/**
 * "Take over this tab?", drawn in the page itself rather than as a window of
 * its own, so it is clear which tab it is about and it travels with the page
 * on a remote view.
 */
export function PreviewTakeOverConfirm(props: {
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
  readonly inline?: boolean;
}) {
  const { onCancel, onConfirm, inline } = props;
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalInertBackground();
  useModalFocusTrap(dialogRef, true);
  useModalEscapeDismiss(dialogRef, onCancel, true);

  return (
    <div
      className={cn(
        "pointer-events-auto flex cursor-default items-center justify-center",
        inline ? "px-2" : "absolute inset-0 z-10 bg-background/45 px-4",
      )}
      onPointerDown={swallow}
      onPointerUp={swallow}
      onMouseDown={swallow}
      onDoubleClick={swallow}
      onContextMenu={swallow}
      onWheel={(event) => event.stopPropagation()}
      onTouchStart={(event) => event.stopPropagation()}
      onClick={(event) => {
        swallow(event);
        onCancel();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape") {
          event.preventDefault();
          onCancel();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-label={PREVIEW_TAKE_OVER_CONFIRM_TITLE}
        tabIndex={-1}
        className="w-full max-w-xs rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-lg outline-none"
        // A click on the card is not a click on the page behind it.
        onClick={swallow}
      >
        <p className="text-sm font-medium">{PREVIEW_TAKE_OVER_CONFIRM_TITLE}</p>
        <p className="mt-1 text-xs leading-snug text-muted-foreground">
          {PREVIEW_TAKE_OVER_CONFIRM_DETAIL}
        </p>
        <div className="mt-3 flex justify-end gap-2 max-md:gap-5 pointer-coarse:gap-5">
          <Button
            size="xs"
            variant="outline"
            onClick={(event) => {
              swallow(event);
              onCancel();
            }}
          >
            Cancel
          </Button>
          <Button
            size="xs"
            autoFocus
            onClick={(event) => {
              swallow(event);
              onConfirm();
            }}
          >
            {PREVIEW_TAKE_OVER_CONFIRM_ACTION}
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * What the control chip says. `agent` offers the take-over only where the
 * page is covered; `waiting` is an agent holding off while the person types
 * or clicks; `human` is the desktop reporting a person driving a tab the
 * server has no controller for.
 */
export type PreviewControlChipState =
  | { readonly kind: "agent"; readonly canTakeOver: boolean }
  | { readonly kind: "user" }
  | { readonly kind: "waiting" }
  | { readonly kind: "human" };

export function previewControlChipState(input: {
  /** The server's controller, as this client shows it. */
  readonly view: PreviewTabControlView;
  /** Who the rendering desktop reports is driving right now. */
  readonly driver: "agent" | "human" | "waiting-for-user" | "none";
  /** Whether the take-over cover is over the page. */
  readonly covered: boolean;
}): PreviewControlChipState | null {
  if (input.view === "user") return { kind: "user" };
  if (input.view === "agent") {
    return { kind: "agent", canTakeOver: input.covered };
  }
  if (input.driver === "waiting-for-user") return { kind: "waiting" };
  return input.driver === "human" ? { kind: "human" } : null;
}

/**
 * The one place a tab says who controls it, centred at the bottom of the page
 * where taking over and giving back happen. The caller puts it inside the
 * page area, so it stays clear of the remote view's control strip.
 */
export function PreviewControlChip(props: {
  readonly state: PreviewControlChipState;
  readonly onGiveBack: () => void;
  readonly owner?: ReactNode;
  readonly placement?: "page" | "bar";
  readonly onTakeOver?: () => void;
}) {
  const { state } = props;
  const inBar = props.placement === "bar";
  const [confirming, setConfirming] = useState(false);
  return (
    <div
      data-preview-control-chip={state.kind}
      data-preview-control-placement={inBar ? "bar" : "page"}
      className={cn(
        inBar
          ? "flex shrink-0 flex-col items-center gap-2 border-t bg-background px-3 py-2"
          : "pointer-events-none absolute inset-x-0 bottom-4 z-40 flex justify-center px-3",
        inBar && state.kind === "agent" && "border-t-2 border-blue-400",
      )}
    >
      {confirming && state.kind === "agent" && props.onTakeOver ? (
        <PreviewTakeOverConfirm
          inline
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            props.onTakeOver?.();
          }}
        />
      ) : null}
      <div
        className={cn(
          "flex max-w-full flex-wrap items-center justify-center rounded-full border text-xs font-medium shadow-sm backdrop-blur",
          state.kind === "user" ? "py-0.5 pl-3 pr-0.5" : "px-2 py-1",
          // Amber for the held state: it is the one that means something is
          // being blocked, "the agent is stopped, waiting on you".
          state.kind === "waiting"
            ? "border-amber-500/45 bg-amber-500/12 text-amber-700 dark:text-amber-300"
            : inBar && state.kind === "agent"
              ? "border-blue-400/65 bg-blue-500/10 text-foreground"
              : "border-border/70 bg-background/95 text-foreground",
        )}
      >
        {state.kind === "agent" ? (
          <>
            {props.owner ?? <span className="px-1 py-0.5">{PREVIEW_AGENT_CONTROL_LABEL}</span>}
            {props.onTakeOver ? (
              <Button
                size="xs"
                variant="ghost"
                className="pointer-events-auto shrink-0 rounded-full"
                aria-expanded={confirming}
                onClick={() => setConfirming((current) => !current)}
              >
                {PREVIEW_TAKE_OVER_CONFIRM_ACTION}
              </Button>
            ) : state.canTakeOver ? (
              <span className="inline-flex shrink-0 items-center whitespace-nowrap pr-1">
                <span className="px-1.5 text-muted-foreground" aria-hidden>
                  ·
                </span>
                <span className="pointer-coarse:hidden">{PREVIEW_TAKE_OVER_LABEL}</span>
                <span className="hidden pointer-coarse:inline">Tap to take over</span>
              </span>
            ) : null}
          </>
        ) : state.kind === "user" ? (
          <>
            {PREVIEW_USER_CONTROL_LABEL}
            <Button
              size="xs"
              variant="ghost"
              className="pointer-events-auto ml-1 h-6 rounded-full px-2.5 text-xs sm:h-6 sm:text-xs"
              // Inside a remote page's area, which sends taps and keys to the
              // desktop's tab: this button's own must stay here.
              onPointerDown={stopPropagation}
              onPointerUp={stopPropagation}
              onKeyDown={stopPropagation}
              onClick={(event) => {
                event.stopPropagation();
                props.onGiveBack();
              }}
            >
              {PREVIEW_GIVE_BACK_LABEL}
            </Button>
          </>
        ) : state.kind === "waiting" ? (
          "Agent paused — waiting for typing or clicking to stop"
        ) : (
          "Human control"
        )}
      </div>
    </div>
  );
}

export function PreviewControlOwner(props: {
  readonly browserThread: ScopedThreadRef;
  readonly controllingThreadId: string;
  readonly startedAt: string | undefined;
}) {
  const target = {
    environmentId: props.browserThread.environmentId,
    threadId: ThreadId.make(props.controllingThreadId),
  };
  const title = notificationDisplayText(useThreadTitle(target)?.trim() || "Controlling chat");
  const age = useNowMinuteValue((minute) =>
    formatPreviewControlAge(props.startedAt, Date.parse(`${minute}Z`)),
  );
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(target)}
      aria-label={`Open controlling chat ${title}${age ? `, took control ${age}` : ""}`}
      title={title}
      className="pointer-events-auto inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full px-1.5 py-0.5 outline-ring transition-colors hover:bg-muted focus-visible:outline-2"
      onPointerDown={stopPropagation}
      onPointerUp={stopPropagation}
      onKeyDown={stopPropagation}
      onClick={(event) => {
        event.stopPropagation();
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        if (target.threadId === props.browserThread.threadId) {
          useRightPanelStore.getState().setOpen(props.browserThread, false);
        }
      }}
    >
      <SenderThreadAvatarIcon threadRef={target} title={title} className="size-5 text-[10px]" />
      <span className="min-w-0 truncate font-semibold">{title}</span>
      {age ? (
        <time dateTime={props.startedAt} className="shrink-0 text-muted-foreground">
          {age}
        </time>
      ) : null}
    </Link>
  );
}
