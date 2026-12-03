import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { stripAgentStopToken } from "@t3tools/shared/agentMode";
import * as Cause from "effect/Cause";
import {
  BellIcon,
  CheckIcon,
  ExternalLinkIcon,
  HandIcon,
  MessageSquareReplyIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { useComposerHandleContext } from "~/composerHandleContext";
import { openUrlInThreadPreview } from "~/components/preview/openUrlInThreadPreview";
import {
  ComposerBannerStack,
  type ComposerBannerStackItem,
} from "~/components/chat/ComposerBannerStack";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import ChatMarkdown from "~/components/ChatMarkdown";
import { NotificationPreview } from "~/components/NotificationPreview";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import { vmAgentEnvironment } from "~/state/vmAgents";

import type { AgentAlertSummary, InlineAgentAttention } from "./agentNotifications";
import { focusComposerWhenReady } from "./agentAttentionFollowUp";
import { attachWaitingOnYou } from "./waitingOnYouAttachment";

const commandError = (cause: Cause.Cause<unknown>, fallback: string) => {
  const squashed = Cause.squash(cause);
  return squashed instanceof Error && squashed.message.trim().length > 0
    ? squashed.message
    : fallback;
};

/**
 * The compact stack above an agent's messages. A card selected from
 * the bell can use the same controls as an automatic alert or request.
 */
export function AgentAttentionStack(props: {
  readonly environmentId: EnvironmentId;
  readonly attention: InlineAgentAttention;
  /** Every alert still waiting, not just the one card on screen. */
  readonly alertSummary?: AgentAlertSummary | undefined;
  readonly threadRef: ScopedThreadRef;
  readonly onRevealChat: () => void;
  readonly highlighted?: boolean;
  readonly onHighlightedDismiss?: () => void;
}) {
  const markRead = useAtomCommand(vmAgentEnvironment.markNotificationRead, {
    reportFailure: false,
  });
  const updateNotification = useAtomCommand(vmAgentEnvironment.updateNotification, {
    reportFailure: false,
  });
  const dismissAllNotifications = useAtomCommand(vmAgentEnvironment.dismissAllNotifications, {
    reportFailure: false,
  });
  const resolveBlocker = useAtomCommand(vmAgentEnvironment.resolveBlocker, {
    reportFailure: false,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const composerRef = useComposerHandleContext();
  const cancelPendingFollowUpRef = useRef<(() => void) | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<{ readonly id: string; readonly action: string } | null>(null);
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});

  const notificationIndex = props.attention.items.findIndex((item) => item.kind === "notification");
  const notificationItem =
    notificationIndex < 0 ? null : (props.attention.items[notificationIndex] ?? null);
  const visibleNotification = notificationIndex === 0 || (notificationIndex > 0 && expanded);

  useEffect(() => {
    if (
      notificationItem?.kind !== "notification" ||
      notificationItem.notification.readAt !== null ||
      !visibleNotification
    ) {
      return;
    }
    let active = true;
    void markRead({
      environmentId: props.environmentId,
      input: {
        vmAgentId: notificationItem.notification.vmAgentId,
        notificationId: notificationItem.notification.notificationId,
      },
    }).then((result) => {
      if (!active || result._tag !== "Failure") return;
      setErrors((current) => ({
        ...current,
        [notificationItem.id]: commandError(
          result.cause,
          "This alert could not be marked as read.",
        ),
      }));
    });
    return () => {
      active = false;
    };
  }, [markRead, notificationItem, props.environmentId, visibleNotification]);

  const openBlockerUrl = (url: string) => {
    const openExternally = () => window.open(url, "_blank", "noopener,noreferrer");
    props.onRevealChat();
    void openUrlInThreadPreview({
      threadRef: props.threadRef,
      url,
      openPreview,
      openExternally,
    });
  };

  /**
   * Tags the request onto the composer rather than typing about it.
   *
   * The old behavior — insert a lead-in sentence and focus — read as doing
   * nothing, because the request card stayed open and closing it was still a
   * separate click. The tag is the link between the two: it is visible, it can
   * be taken off, and sending the message closes the request out.
   */
  const followUpOnBlocker = (
    item: Extract<(typeof props.attention.items)[number], { readonly kind: "blocker" }>,
  ) => {
    props.onRevealChat();
    attachWaitingOnYou(scopedThreadKey(props.threadRef), {
      vmAgentId: item.blocker.vmAgentId,
      blockerId: item.blocker.blockerId,
      title: stripAgentStopToken(item.blocker.title) || "Waiting on you",
    });
    cancelPendingFollowUpRef.current?.();
    cancelPendingFollowUpRef.current = focusComposerWhenReady(() => composerRef?.current ?? null);
  };

  useEffect(
    () => () => {
      cancelPendingFollowUpRef.current?.();
    },
    [],
  );

  const mutateBlocker = async (
    item: Extract<(typeof props.attention.items)[number], { readonly kind: "blocker" }>,
    action: "resolve" | "dismiss",
  ) => {
    if (busy !== null) return;
    setBusy({ id: item.id, action });
    setErrors((current) => ({ ...current, [item.id]: "" }));
    const result = await resolveBlocker({
      environmentId: props.environmentId,
      input: {
        vmAgentId: item.blocker.vmAgentId,
        blockerId: item.blocker.blockerId,
        ...(action === "dismiss" ? { dismissed: true } : {}),
      },
    });
    if (result._tag === "Failure") {
      setErrors((current) => ({
        ...current,
        [item.id]: commandError(
          result.cause,
          action === "dismiss"
            ? "This request could not be dismissed."
            : "This request could not be marked resolved.",
        ),
      }));
    }
    setBusy(null);
  };

  const dismissNotification = async (
    item: Extract<(typeof props.attention.items)[number], { readonly kind: "notification" }>,
  ) => {
    if (busy !== null) return;
    setBusy({ id: item.id, action: "dismiss" });
    setErrors((current) => ({ ...current, [item.id]: "" }));
    const result = await updateNotification({
      environmentId: props.environmentId,
      input: {
        vmAgentId: item.notification.vmAgentId,
        notificationId: item.notification.notificationId,
        read: true,
        archived: true,
      },
    });
    if (result._tag === "Failure") {
      setErrors((current) => ({
        ...current,
        [item.id]: commandError(result.cause, "This alert could not be dismissed."),
      }));
    } else if (result._tag === "Success") {
      props.onHighlightedDismiss?.();
    }
    setBusy(null);
  };

  const alertCount = props.alertSummary?.count ?? 0;
  const alertsThrough = props.alertSummary?.through ?? null;
  const dismissAll = async (
    item: Extract<(typeof props.attention.items)[number], { readonly kind: "notification" }>,
  ) => {
    if (busy !== null || alertsThrough === null) return;
    setBusy({ id: item.id, action: "dismiss-all" });
    setErrors((current) => ({ ...current, [item.id]: "" }));
    const result = await dismissAllNotifications({
      environmentId: props.environmentId,
      input: { vmAgentId: item.notification.vmAgentId, through: alertsThrough },
    });
    if (result._tag === "Failure") {
      setErrors((current) => ({
        ...current,
        [item.id]: commandError(result.cause, "These alerts could not be dismissed."),
      }));
    }
    setBusy(null);
  };

  const cards: ComposerBannerStackItem[] = props.attention.items.map((item, index) => {
    const hiddenLabel =
      index === 0 && props.attention.hiddenCount > 0 ? (
        <span className="shrink-0 rounded-full bg-foreground/8 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums">
          +{props.attention.hiddenCount} more
        </span>
      ) : null;
    const error = errors[item.id];
    if (item.kind === "notification") {
      const notificationTitle =
        notificationDisplayText(stripAgentStopToken(item.notification.title)) || "Agent update";
      const notificationBody = stripAgentStopToken(item.notification.body);
      return {
        id: item.id,
        variant: "info",
        ...(props.highlighted ? { className: "border-primary/35 bg-primary/7" } : {}),
        icon: <BellIcon />,
        title: (
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate">{notificationTitle}</span>
            {alertCount > 1 ? (
              <span
                data-agent-alert-count="true"
                className="shrink-0 rounded-full bg-foreground/8 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums"
              >
                {alertCount}
                {props.alertSummary?.capped ? "+" : ""} alerts
              </span>
            ) : null}
            {hiddenLabel}
          </span>
        ),
        description: (
          <AttentionDescription
            text={notificationBody}
            title={notificationTitle}
            error={error || null}
          />
        ),
        actions: (
          <>
            {alertCount > 1 ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="text-muted-foreground hover:text-foreground"
                disabled={busy !== null}
                aria-label={`Dismiss all ${alertCount} agent alerts`}
                onClick={() => void dismissAll(item)}
              >
                {busy?.action === "dismiss-all" ? "Dismissing…" : "Dismiss all"}
              </Button>
            ) : null}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              disabled={busy !== null}
              aria-label="Dismiss agent alert"
              title="Dismiss"
              onClick={() => void dismissNotification(item)}
            >
              <XIcon />
            </Button>
          </>
        ),
      };
    }
    const blockerBusy = busy?.id === item.id ? busy.action : null;
    const blockerTitle =
      notificationDisplayText(stripAgentStopToken(item.blocker.title)) || "Waiting on you";
    const blockerDetail = stripAgentStopToken(item.blocker.detail);
    return {
      id: item.id,
      variant: "warning",
      icon: <HandIcon />,
      title: (
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate">
            <span className="mr-1.5 text-warning">Waiting on you</span>
            <span>{blockerTitle}</span>
          </span>
          {hiddenLabel}
        </span>
      ),
      description: <AttentionDescription text={blockerDetail} error={error || null} />,
      // Icon-only: the card already carries a title and a detail paragraph, and
      // three labelled buttons crowded them out. The label survives as the
      // tooltip and as the accessible name, so nothing is lost to a screen
      // reader or to anyone who hovers.
      actions: (
        <>
          <AttentionAction
            label="Follow up"
            icon={<MessageSquareReplyIcon />}
            disabled={busy !== null}
            onClick={() => followUpOnBlocker(item)}
          />
          {item.blocker.url ? (
            <AttentionAction
              label="Open"
              icon={<ExternalLinkIcon />}
              disabled={busy !== null}
              onClick={() => openBlockerUrl(item.blocker.url!)}
            />
          ) : null}
          <AttentionAction
            label={blockerBusy === "resolve" ? "Resolving…" : "Mark resolved"}
            icon={<CheckIcon />}
            disabled={busy !== null}
            onClick={() => void mutateBlocker(item, "resolve")}
          />
          <AttentionAction
            label="Dismiss without marking it done"
            icon={<XIcon />}
            variant="ghost"
            disabled={busy !== null}
            onClick={() => void mutateBlocker(item, "dismiss")}
          />
        </>
      ),
    };
  });

  return (
    <div
      data-agent-attention-stack="true"
      role={props.highlighted ? "region" : undefined}
      aria-label={props.highlighted ? "Selected notification" : undefined}
      className={
        props.highlighted
          ? "animate-in fade-in slide-in-from-top-1 duration-150 motion-reduce:animate-none"
          : undefined
      }
    >
      <ComposerBannerStack className="my-2" items={cards} onExpandedChange={setExpanded} />
    </div>
  );
}

/**
 * One icon-only action on a waiting-on-you card.
 *
 * The visible label is gone, so the text has to survive in two places that are
 * easy to forget: the tooltip for a pointer, and `aria-label` for anyone who
 * never sees one.
 */
function AttentionAction(props: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly disabled: boolean;
  readonly onClick: () => void;
  readonly variant?: "outline" | "ghost";
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant={props.variant ?? "outline"}
            disabled={props.disabled}
            aria-label={props.label}
            onClick={props.onClick}
          />
        }
      >
        {props.icon}
      </TooltipTrigger>
      <TooltipPopup>{props.label}</TooltipPopup>
    </Tooltip>
  );
}

/** Open the full Markdown in a scrollable dialog when the preview is abbreviated. */
function AttentionDescription(props: {
  readonly text: string;
  readonly error: string | null;
  readonly title?: string | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const text = props.text.trim();
  const canExpand = text.length > 160 || text.includes("\n");
  const preview = <NotificationPreview text={text} inChat />;

  return (
    <>
      {canExpand ? (
        <button
          type="button"
          className="w-full cursor-pointer text-left"
          aria-label="Show the full notification"
          onClick={(event) => {
            // The card behind this is itself clickable in some stacks.
            event.stopPropagation();
            setExpanded(true);
          }}
        >
          {preview}
          <span className="mt-0.5 inline-block text-xs text-muted-foreground underline underline-offset-2">
            Show more
          </span>
        </button>
      ) : (
        preview
      )}
      {props.error ? <p className="text-xs text-destructive">{props.error}</p> : null}
      <Dialog open={expanded} onOpenChange={setExpanded}>
        {/* DialogPopup renders its own viewport; nesting another one put a
            `fixed inset-0` grid inside the popup and collapsed it to a single
            clipped line. DialogPanel is the scrolling content slot. */}
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{props.title ?? "Notification"}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <ChatMarkdown
              text={notificationDisplayText(text)}
              cwd={undefined}
              isStreaming={false}
            />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
