import { VmAgentNotificationId } from "@t3tools/contracts";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deferredHostApprovalsAtom,
  hostApprovalKey,
  hostApprovalKindLabel,
  reviewDeferredHostApprovalAtom,
  type ScopedHostApprovalPrompt,
} from "@t3tools/client-runtime/state/host-approval";
import {
  combineInboxAttention,
  countUnloadedInboxItems,
  getThreadNotifications,
  loadOlderInboxItems,
  notificationDisplayText,
  type InboxPages,
  type ThreadNotification,
} from "@t3tools/client-runtime/state/thread-notifications";
import { useNavigate } from "@tanstack/react-router";
import {
  BellIcon,
  CirclePauseIcon,
  MessageCircleQuestionMarkIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";

import { buildThreadRouteParams } from "../threadRoutes";
import {
  inboxAttentionAtom,
  useInboxNotifications,
  useNotificationDismissals,
  useNotificationHighlight,
} from "../state/threadNotifications";
import { useThreadShellsWhen } from "../state/entities";
import { useAtomCommand } from "../state/use-atom-command";
import { vmAgentEnvironment } from "../state/vmAgents";
import { cn } from "../lib/utils";
import { NotificationPreview } from "./NotificationPreview";
import { Button } from "./ui/button";
import { Dialog, DialogPopup, DialogTitle } from "./ui/dialog";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover";
import { toastManager } from "./ui/toast";

const PREVIEW_COUNT = 8;
const PAGE_SIZE = 40;

const ICONS = {
  approval: ShieldCheckIcon,
  input: MessageCircleQuestionMarkIcon,
  blocker: MessageCircleQuestionMarkIcon,
  usage: CirclePauseIcon,
  "agent-alert": BellIcon,
};

function NotificationRows({
  entries,
  onOpen,
  onDismiss,
  className,
  pendingApprovals,
  onReviewApproval,
}: {
  readonly entries: ReadonlyArray<ThreadNotification>;
  readonly onOpen: (entry: ThreadNotification) => void;
  readonly onDismiss: (entry: ThreadNotification) => void;
  readonly className: string;
  readonly pendingApprovals: ReadonlyArray<ScopedHostApprovalPrompt>;
  readonly onReviewApproval: (entry: ScopedHostApprovalPrompt) => void;
}) {
  if (entries.length === 0 && pendingApprovals.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 py-9 text-center text-sm text-muted-foreground">
        <BellIcon aria-hidden className="size-5 opacity-50" />
        No notifications
      </div>
    );
  }
  return (
    <ul
      className={cn("min-h-0 space-y-0.5 overflow-y-auto overscroll-contain px-2 py-1", className)}
    >
      {pendingApprovals.length > 0 ? (
        <li className="px-2.5 pt-2 pb-1 text-xs font-medium text-muted-foreground">
          Pending approvals
        </li>
      ) : null}
      {pendingApprovals.map((entry) => (
        <li key={hostApprovalKey(entry)}>
          <button
            type="button"
            data-no-press-scale=""
            onClick={() => onReviewApproval(entry)}
            className="group flex w-full min-w-0 items-start gap-3 rounded-lg px-2.5 py-2.5 text-left transition-colors hover:bg-muted/65 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          >
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground group-hover:bg-background">
              <ShieldCheckIcon aria-hidden className="size-4" />
            </span>
            <span className="min-w-0">
              <span className="block truncate text-sm font-medium text-foreground">
                {notificationDisplayText(entry.prompt.title)}
              </span>
              <span className="block truncate text-xs text-muted-foreground">
                {hostApprovalKindLabel(entry.prompt.kind, entry.prompt.macosPrivacyPrompt)} ·{" "}
                {notificationDisplayText(entry.environmentLabel)}
              </span>
            </span>
          </button>
        </li>
      ))}
      {entries.map((entry) => {
        const Icon = ICONS[entry.kind];
        const title = notificationDisplayText(entry.title);
        return (
          <li
            key={entry.key}
            className="group relative isolate flex items-start gap-3 rounded-lg py-2.5 pl-2.5 transition-colors hover:bg-muted/65 focus-within:bg-muted/65"
          >
            <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground group-hover:bg-background">
              <Icon aria-hidden className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              {/* The `after:` overlay stretches this button over the whole row. A press transform
                  would make the button its containing block and shrink it mid-press, so the padding
                  would lose the click. `after:z-1` lifts it over a faded preview, whose mask paints
                  above it otherwise. Dismiss sits at z-10. */}
              <button
                type="button"
                data-no-press-scale=""
                onClick={() => onOpen(entry)}
                className="block w-full min-w-0 text-left outline-none after:absolute after:inset-0 after:z-1 after:rounded-lg focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring"
              >
                <span className="block truncate text-sm font-medium text-foreground">{title}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {notificationDisplayText(entry.chatTitle)}
                </span>
              </button>
              {entry.preview ? <NotificationPreview text={entry.preview} /> : null}
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              className="relative z-10 mr-1 -mt-1 shrink-0 text-muted-foreground"
              aria-label={`Dismiss ${title}`}
              onClick={() => onDismiss(entry)}
            >
              <XIcon aria-hidden className="size-3.5" />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

export function NotificationBell({ className }: { readonly className?: string }) {
  const notifications = useInboxNotifications();
  const pendingApprovals = useAtomValue(deferredHostApprovalsAtom);
  const reviewApproval = useAtomSet(reviewDeferredHostApprovalAtom);
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const liveAttention = useAtomValue(inboxAttentionAtom);
  const dismissed = useNotificationDismissals((state) => state.dismissed);
  const [older, setOlder] = useState<InboxPages>(new Map());
  const threads = useThreadShellsWhen(older.size > 0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const pagingGeneration = useRef(0);
  const attention = useMemo(
    () => combineInboxAttention(liveAttention, older),
    [liveAttention, older],
  );
  const remaining = countUnloadedInboxItems(liveAttention, attention);
  const canLoadOlder = remaining > 0;
  const expanded = useMemo(() => {
    if (older.size === 0) return notifications;
    const hidden = new Set(dismissed);
    return getThreadNotifications(threads, attention).filter((entry) => !hidden.has(entry.key));
  }, [attention, dismissed, notifications, older.size, threads]);
  const readInboxPage = useAtomCommand(vmAgentEnvironment.inboxPage, { reportFailure: false });

  function closeExpanded() {
    setShowAll(false);
    setOlder(new Map());
    setLoadingOlder(false);
    pagingGeneration.current += 1;
  }

  async function showMore() {
    setLimit(limit + PAGE_SIZE);
    if (!canLoadOlder || loadingOlder || limit < expanded.length) return;
    setLoadingOlder(true);
    const generation = pagingGeneration.current;
    const result = await loadOlderInboxItems(
      liveAttention,
      attention,
      older,
      async (environmentId, input) => {
        const receipt = await readInboxPage({ environmentId, input });
        if (receipt._tag !== "Success") throw new Error("Older notifications could not load.");
        return receipt.value;
      },
    );
    if (generation !== pagingGeneration.current) return;
    setOlder(result.pages);
    setLoadingOlder(false);
    if (result.failed)
      toastManager.add({ type: "error", title: "Some older notifications could not load" });
  }

  const navigate = useNavigate();
  const archive = useAtomCommand(vmAgentEnvironment.updateNotification, { reportFailure: false });
  const archiveThrough = useAtomCommand(vmAgentEnvironment.dismissAllNotifications, {
    reportFailure: false,
  });

  function openEntry(entry: ThreadNotification) {
    setOpen(false);
    closeExpanded();
    useNotificationHighlight.getState().show(entry);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(entry.environmentId, entry.threadId)),
    });
  }

  function openApproval(entry: ScopedHostApprovalPrompt) {
    setOpen(false);
    closeExpanded();
    reviewApproval(hostApprovalKey(entry));
  }

  function dismissEntry(entry: ThreadNotification) {
    useNotificationDismissals.getState().hide([entry.key]);
    if (entry.kind !== "agent-alert") return;
    void archive({
      environmentId: entry.environmentId,
      input: {
        vmAgentId: entry.attention.vmAgentId,
        notificationId: VmAgentNotificationId.make(entry.attention.id),
        archived: true,
      },
    }).then((result) => {
      if (result._tag !== "Success") {
        useNotificationDismissals.getState().restore([entry.key]);
        toastManager.add({ type: "error", title: "Could not dismiss notification" });
      }
    });
  }

  function dismissAll() {
    const alertsByAgent = new Map<string, (ThreadNotification & { kind: "agent-alert" })[]>();
    const targets = showAll ? expanded : notifications;
    useNotificationDismissals.getState().hide(targets.map((entry) => entry.key));
    for (const entry of targets) {
      if (entry.kind !== "agent-alert") continue;
      const key = `${entry.environmentId}:${entry.attention.vmAgentId}`;
      const group = alertsByAgent.get(key) ?? [];
      group.push(entry);
      alertsByAgent.set(key, group);
    }
    for (const group of alertsByAgent.values()) {
      const newest = group[0];
      if (!newest) continue;
      void archiveThrough({
        environmentId: newest.environmentId,
        input: { vmAgentId: newest.attention.vmAgentId, through: newest.occurredAt },
      }).then((result) => {
        if (result._tag !== "Success") {
          useNotificationDismissals.getState().restore(group.map((entry) => entry.key));
          toastManager.add({ type: "error", title: "Some notifications could not be dismissed" });
        }
      });
    }
  }

  const notificationCount = expanded.length + remaining;
  const count = notificationCount + pendingApprovals.length;
  const clear =
    (showAll ? expanded.length : notifications.length) > 0 && !canLoadOlder ? (
      <Button
        variant="ghost"
        size="sm"
        className="text-xs sm:text-xs text-muted-foreground"
        onClick={dismissAll}
      >
        Dismiss all
      </Button>
    ) : null;
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          aria-label={count === 1 ? "Notifications, 1 item" : `Notifications, ${count} items`}
          className={cn(
            "no-drag relative z-10 inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-1.5 text-muted-foreground transition-colors max-md:min-h-8 max-md:min-w-8 max-md:justify-center pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9 hover:bg-muted/80 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring data-popup-open:bg-muted/80 data-popup-open:text-foreground motion-reduce:transition-none",
            className,
          )}
        >
          <BellIcon aria-hidden className="size-4" />
          {count > 0 ? (
            <span
              aria-hidden
              className="min-w-4 rounded-full bg-primary px-1 text-center text-micro leading-4 font-semibold text-primary-foreground tabular-nums"
            >
              {count > 999 ? "999+" : count}
            </span>
          ) : null}
        </PopoverTrigger>
        <PopoverPopup
          align="start"
          sideOffset={8}
          className="w-[min(24rem,calc(100vw-1.25rem))] duration-150 ease-out data-ending-style:scale-98 data-ending-style:opacity-0 motion-reduce:transition-none"
          viewportClassName="p-0!"
        >
          <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-2">
            <PopoverTitle className="text-sm">Notifications</PopoverTitle>
            {clear}
          </div>
          <NotificationRows
            className="max-h-[min(22rem,50dvh)]"
            entries={notifications.slice(0, PREVIEW_COUNT)}
            pendingApprovals={pendingApprovals}
            onReviewApproval={openApproval}
            onOpen={openEntry}
            onDismiss={dismissEntry}
          />
          {notificationCount > PREVIEW_COUNT ? (
            <div className="border-t border-border/60 px-3 py-2">
              <Button
                variant="ghost"
                size="sm"
                className="w-full"
                onClick={() => {
                  setLimit(PAGE_SIZE);
                  setOpen(false);
                  setShowAll(true);
                }}
              >
                View all notifications
              </Button>
            </div>
          ) : null}
        </PopoverPopup>
      </Popover>
      <Dialog
        open={showAll}
        onOpenChange={(next) => {
          if (!next) closeExpanded();
        }}
      >
        <DialogPopup
          className="flex w-[min(36rem,100vw)] max-w-none! flex-col gap-0 p-0!"
          showCloseButton={false}
        >
          <div className="flex items-center gap-2 border-b border-border px-4 py-3">
            <DialogTitle className="mr-auto text-base">Notifications</DialogTitle>
            {clear}
            <Button
              aria-label="Close notifications"
              variant="ghost"
              size="icon-sm"
              onClick={closeExpanded}
            >
              <XIcon />
            </Button>
          </div>
          <NotificationRows
            className="max-h-[65dvh] py-2"
            entries={expanded.slice(0, limit)}
            pendingApprovals={pendingApprovals}
            onReviewApproval={openApproval}
            onOpen={openEntry}
            onDismiss={dismissEntry}
          />
          {expanded.length > limit || canLoadOlder ? (
            <Button
              variant="ghost"
              size="sm"
              className="m-2 self-center"
              disabled={loadingOlder}
              onClick={() => void showMore()}
            >
              {loadingOlder ? "Loading notifications…" : "Show more"}
            </Button>
          ) : null}
        </DialogPopup>
      </Dialog>
    </>
  );
}
