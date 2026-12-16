import {
  describeSharedBackendAffectedChats,
  pageSharedBackendAffectedChats,
  SHARED_BACKEND_AFFECTED_CHATS_INLINE_LIMIT,
  SHARED_BACKEND_AFFECTED_CHATS_SCOPE_NOTE,
  type SharedBackendAffectedChat,
  type SharedBackendAffectedChats,
  type SharedBackendChangeKind,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

const STATE_LABELS: Record<SharedBackendAffectedChat["state"], string | null> = {
  working: "Working",
  queued: "Queued",
  idle: null,
};

function AffectedChatRow(props: {
  readonly environmentId: EnvironmentId | null;
  readonly chat: SharedBackendAffectedChat;
}) {
  const { chat } = props;
  const stateLabel = STATE_LABELS[chat.state];
  return (
    <li className="flex min-w-0 items-center gap-2 py-0.5" data-shared-backend-affected-chat="">
      {props.environmentId !== null ? (
        <Link
          to="/$environmentId/$threadId"
          params={{ environmentId: props.environmentId, threadId: chat.threadId }}
          className="min-w-0 flex-1 truncate text-foreground/90 underline-offset-2 hover:text-foreground hover:underline"
        >
          {chat.title}
        </Link>
      ) : (
        <span className="min-w-0 flex-1 truncate text-foreground/90">{chat.title}</span>
      )}
      {stateLabel ? (
        <span
          className={cn(
            "shrink-0 rounded px-1 text-[10px] font-medium leading-4",
            chat.state === "working"
              ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "bg-amber-500/10 text-amber-800 dark:text-amber-200",
          )}
        >
          {stateLabel}
        </span>
      ) : null}
    </li>
  );
}

/** Headline, consequence, and at most a fixed number of chat rows. */
function AffectedChatsSummary(props: {
  readonly environmentId: EnvironmentId | null;
  readonly affected: SharedBackendAffectedChats;
  readonly change: SharedBackendChangeKind;
  readonly footer?: React.ReactNode;
}) {
  const { headline, detail } = describeSharedBackendAffectedChats(props.affected, props.change);
  const inline = props.affected.chats.slice(0, SHARED_BACKEND_AFFECTED_CHATS_INLINE_LIMIT);
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-xs" data-shared-backend-affected-chats="">
      <p className="font-medium text-foreground" data-shared-backend-affected-headline="">
        {headline}
      </p>
      {detail ? <p className="text-muted-foreground">{detail}</p> : null}
      {inline.length > 0 ? (
        <ul className="flex min-w-0 flex-col">
          {inline.map((chat) => (
            <AffectedChatRow key={chat.threadId} environmentId={props.environmentId} chat={chat} />
          ))}
        </ul>
      ) : null}
      {props.footer}
      {props.affected.total > 0 ? (
        <p className="text-[11px] text-muted-foreground/80">
          {SHARED_BACKEND_AFFECTED_CHATS_SCOPE_NOTE}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Preview of the chats a staged change reaches. Renders the count and a short
 * list inline; "Show all" pages through the rest in a dialog, so hundreds of
 * chats never render at once.
 */
export function SharedBackendAffectedChatsPreview(props: {
  readonly environmentId: EnvironmentId | null;
  readonly affected: SharedBackendAffectedChats;
  readonly change: SharedBackendChangeKind;
  readonly dialogTitle: string;
}) {
  const [showAll, setShowAll] = useState(false);
  const hidden = props.affected.total - SHARED_BACKEND_AFFECTED_CHATS_INLINE_LIMIT;
  return (
    <>
      <AffectedChatsSummary
        environmentId={props.environmentId}
        affected={props.affected}
        change={props.change}
        footer={
          hidden > 0 ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="self-start px-1.5"
              onClick={() => setShowAll(true)}
            >
              Show all {props.affected.total} chats
            </Button>
          ) : null
        }
      />
      {showAll ? (
        <SharedBackendAffectedChatsDialog
          open={showAll}
          onOpenChange={setShowAll}
          title={props.dialogTitle}
          environmentId={props.environmentId}
          affected={props.affected}
          change={props.change}
        />
      ) : null}
    </>
  );
}

/** Full affected-chats list, one fixed-size page at a time. */
export function SharedBackendAffectedChatsDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly environmentId: EnvironmentId | null;
  readonly affected: SharedBackendAffectedChats;
  readonly change: SharedBackendChangeKind;
}) {
  const [requestedPage, setRequestedPage] = useState(0);
  const page = pageSharedBackendAffectedChats(props.affected.chats, requestedPage);
  const { headline } = describeSharedBackendAffectedChats(props.affected, props.change);
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          <DialogDescription>{headline}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ul className="flex min-w-0 flex-col text-sm" data-shared-backend-affected-page="">
            {page.chats.map((chat) => (
              <AffectedChatRow
                key={chat.threadId}
                environmentId={props.environmentId}
                chat={chat}
              />
            ))}
          </ul>
        </DialogPanel>
        <DialogFooter className="items-center sm:justify-between">
          <span className="text-xs tabular-nums text-muted-foreground">
            {page.firstIndex}–{page.lastIndex} of {props.affected.total}
          </span>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={page.page === 0}
              onClick={() => setRequestedPage(page.page - 1)}
              aria-label="Previous page"
            >
              <ChevronLeftIcon aria-hidden="true" />
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={page.page >= page.pageCount - 1}
              onClick={() => setRequestedPage(page.page + 1)}
              aria-label="Next page"
            >
              <ChevronRightIcon aria-hidden="true" />
            </Button>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * In-app confirmation for an immediate pool action (Rotate, Drain & Stop) that
 * shows which chats it reaches before anything happens.
 */
export function SharedBackendPoolActionDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly confirmLabel: string;
  readonly destructive?: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly affected: SharedBackendAffectedChats;
  readonly change: SharedBackendChangeKind;
  readonly onConfirm: () => void;
}) {
  const hidden = props.affected.total - SHARED_BACKEND_AFFECTED_CHATS_INLINE_LIMIT;
  return (
    <AlertDialog open={props.open} onOpenChange={props.onOpenChange}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{props.title}</AlertDialogTitle>
          <AlertDialogDescription render={<div />}>
            <AffectedChatsSummary
              environmentId={props.environmentId}
              affected={props.affected}
              change={props.change}
              footer={
                hidden > 0 ? (
                  <p className="text-muted-foreground">
                    and {hidden} more {hidden === 1 ? "chat" : "chats"}
                  </p>
                ) : null
              }
            />
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <Button
            variant={props.destructive ? "destructive" : "default"}
            onClick={() => {
              props.onOpenChange(false);
              props.onConfirm();
            }}
          >
            {props.confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
