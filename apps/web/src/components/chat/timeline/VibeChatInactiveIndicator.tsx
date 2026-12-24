import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { type VibeChatInactiveRemedy, vibeItemIdForThread } from "@t3tools/shared/vibe";
import { CircleAlertIcon, LoaderCircleIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useAtomCommand } from "../../../state/use-atom-command";
import { vibeEnvironment } from "../../../state/vibe";
import { Button } from "../../ui/button";
import { toastManager } from "../../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";

/**
 * The Not sent row for a Vibe workflow chat the board has no work for.
 *
 * Sending the message again would be refused the same way, so the row offers
 * the board's own Retry when the item needs the person. A past wait stays compact so its old reason does not read as current.
 */
export function VibeChatInactiveIndicator({
  remedy,
  message,
  threadRef,
  className,
}: {
  remedy: VibeChatInactiveRemedy;
  message: string;
  threadRef: ScopedThreadRef | null;
  className?: string | undefined;
}) {
  const retryItem = useAtomCommand(vibeEnvironment.retryItem, { reportFailure: false });
  const [phase, setPhase] = useState<"idle" | "retrying" | "retried">("idle");
  const itemId =
    remedy === "retry" && threadRef !== null ? vibeItemIdForThread(threadRef.threadId) : null;

  async function retry() {
    if (itemId === null || threadRef === null) return;
    setPhase("retrying");
    const result = await retryItem({
      environmentId: threadRef.environmentId,
      input: { itemId },
    });
    if (result._tag === "Success") {
      setPhase("retried");
      return;
    }
    setPhase("idle");
    const failure = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: "Could not retry the item",
      description:
        failure instanceof Error && failure.message.trim().length > 0
          ? failure.message
          : "Open the item on the Vibe board and try again there.",
    });
  }

  // Without an action the reason is the whole point: show it inline, since a
  // tooltip never opens on touch screens.
  if (itemId === null && remedy !== "wait") {
    return (
      <span
        role="status"
        className={cn(
          "flex min-w-0 max-w-80 items-start gap-1 text-caption text-muted-foreground",
          className,
        )}
      >
        <CircleAlertIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
        <span className="min-w-0 text-pretty">Not sent. {message}</span>
      </span>
    );
  }

  return (
    <span className={cn("flex shrink-0 items-center gap-1.5", className)}>
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              className="flex items-center gap-1 text-caption font-medium text-muted-foreground"
              aria-label={`Not sent: ${message}`}
              role="status"
              tabIndex={remedy === "wait" ? 0 : undefined}
            />
          }
        >
          <CircleAlertIcon className="size-3" aria-hidden />
          <span>Not sent</span>
        </TooltipTrigger>
        <TooltipPopup className="max-w-80">{message}</TooltipPopup>
      </Tooltip>
      {itemId === null ? null : phase === "retried" ? (
        <span role="status" className="text-caption text-muted-foreground">
          Item retried
        </span>
      ) : (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={phase === "retrying"}
          aria-busy={phase === "retrying" || undefined}
          onClick={() => void retry()}
        >
          {phase === "retrying" ? (
            <LoaderCircleIcon
              className="size-3 animate-spin motion-reduce:animate-none"
              aria-hidden
            />
          ) : null}
          {phase === "retrying" ? "Retrying…" : "Retry item"}
        </Button>
      )}
    </span>
  );
}
