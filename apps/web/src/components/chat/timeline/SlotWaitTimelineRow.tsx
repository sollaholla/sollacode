import { unnamedSlotHolderCount } from "@t3tools/client-runtime/state/slot-wait";
import type { OrchestrationThreadSlotWait, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { HourglassIcon } from "lucide-react";
import { use, useMemo } from "react";

import { useNavigateToChat } from "../../../lib/chatNavigation";
import { useRightPanelOwnerRef } from "../../../rightPanelOwner";
import { sideChatDisplayTitle } from "../../../sideChat";
import { useThreadTitle } from "../../../state/entities";
import { TimelineRowCtx } from "./timelineContexts";

const HOLDER_CLASS_NAME =
  "block max-w-full truncate rounded-md border border-border/80 px-1.5 py-0.5 text-caption leading-4";

/** One chat that holds a slot. It follows that chat's title and nothing else. */
function SlotHolder(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpen: (threadRef: ScopedThreadRef) => void;
}) {
  const threadTitle = useThreadTitle(props.threadRef);
  // A chat this client does not list, such as one archived a moment ago.
  if (threadTitle === null) return <span className={HOLDER_CLASS_NAME}>Another chat</span>;
  const title = sideChatDisplayTitle(threadTitle);
  return (
    <button
      type="button"
      title={title}
      aria-label={`Open ${title}`}
      onClick={() => props.onOpen(props.threadRef)}
      className={`${HOLDER_CLASS_NAME} relative cursor-pointer text-foreground/90 transition-colors pointer-coarse:after:absolute pointer-coarse:after:-inset-1 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
    >
      {title}
    </button>
  );
}

/**
 * The chat's status row while the server's own limits hold its next turn: which
 * limit, and the chats that fill it. Nothing runs, so nothing on it moves.
 */
export function SlotWaitTimelineRow(props: {
  readonly label: string;
  /** Null from a server that does not say who holds the slots. */
  readonly wait: OrchestrationThreadSlotWait | null;
}) {
  const ctx = use(TimelineRowCtx);
  const navigateToChat = useNavigateToChat(useRightPanelOwnerRef(ctx.threadRef) ?? null);
  const environmentId = ctx.activeThreadEnvironmentId;
  const holderThreadIds = props.wait?.scope === "provider" ? props.wait.holderThreadIds : undefined;
  const holders = useMemo(
    () =>
      (holderThreadIds ?? []).map(
        (threadId: ThreadId): ScopedThreadRef => ({
          environmentId,
          threadId,
        }),
      ),
    [environmentId, holderThreadIds],
  );
  const unnamed = props.wait === null ? 0 : unnamedSlotHolderCount(props.wait);
  return (
    <div className="flex min-w-0 items-start gap-2 py-0.5 pt-1.5 pl-1 text-xs text-muted-foreground">
      <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-muted">
        <HourglassIcon className="size-3.5" aria-hidden />
      </span>
      <div className="min-w-0 flex-1" data-slot-wait-row>
        <p className="leading-5" data-working-status-label>
          {props.label}
        </p>
        {holders.length > 0 ? (
          <ul
            aria-label="Chats using the slots"
            className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5"
          >
            <li aria-hidden className="shrink-0">
              In use by
            </li>
            {holders.map((holder) => (
              <li key={holder.threadId} className="min-w-0 max-w-64">
                <SlotHolder threadRef={holder} onOpen={navigateToChat} />
              </li>
            ))}
            {unnamed > 0 ? <li className="shrink-0">and {unnamed} more</li> : null}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
