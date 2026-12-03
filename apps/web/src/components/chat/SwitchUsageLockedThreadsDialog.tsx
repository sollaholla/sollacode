import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { useEffect, useState } from "react";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

export interface UsageLockedThreadChoice {
  readonly id: string;
  readonly title: string;
  readonly currentModelLabel?: string | null;
}

/**
 * Asked when switching a chat's model while other chats are paused on a usage
 * or credit limit. Every listed chat starts ticked so moving them all takes
 * one click, while individual chats can still be left paused.
 */
export function SwitchUsageLockedThreadsDialog(props: {
  readonly open: boolean;
  readonly targetModelName: string;
  readonly threads: ReadonlyArray<UsageLockedThreadChoice>;
  /**
   * `"before-switch"` confirms switching this chat alongside the chosen others;
   * `"after-switch"` is shown when this chat already started on the new model.
   */
  readonly mode: "before-switch" | "after-switch";
  readonly onConfirm: (threadIds: ReadonlyArray<string>) => void;
  readonly onClose: () => void;
}) {
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (props.open) setUnticked(new Set());
  }, [props.open]);

  const chosen = props.threads.filter((thread) => !unticked.has(thread.id));
  const primaryCount = props.mode === "before-switch" ? chosen.length + 1 : chosen.length;
  const primaryLabel =
    props.mode === "before-switch"
      ? `Switch ${primaryCount} chats`
      : primaryCount === 1
        ? "Switch 1 chat"
        : `Switch ${primaryCount} chats`;

  return (
    <Dialog open={props.open} onOpenChange={(open) => !open && props.onClose()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>Switch other usage-locked chats too?</DialogTitle>
          <DialogDescription>
            {props.threads.length === 1
              ? `1 other chat is paused on a usage limit.`
              : `${props.threads.length} other chats are paused on a usage limit.`}{" "}
            Selected chats will switch to {props.targetModelName} and resume one at a time, stopping
            if the provider refuses again.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ul className="flex max-h-64 flex-col gap-1 overflow-y-auto">
            {props.threads.map((thread) => (
              <li key={thread.id}>
                <label className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-sm hover:bg-accent/50">
                  <Checkbox
                    checked={!unticked.has(thread.id)}
                    onCheckedChange={(checked) =>
                      setUnticked((current) => {
                        const next = new Set(current);
                        if (checked) next.delete(thread.id);
                        else next.add(thread.id);
                        return next;
                      })
                    }
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {notificationDisplayText(thread.title)}
                  </span>
                  {thread.currentModelLabel ? (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {notificationDisplayText(thread.currentModelLabel)}
                    </span>
                  ) : null}
                </label>
              </li>
            ))}
          </ul>
        </DialogPanel>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => (props.mode === "before-switch" ? props.onConfirm([]) : props.onClose())}
          >
            {props.mode === "before-switch" ? "Only this chat" : "Not now"}
          </Button>
          <Button
            type="button"
            disabled={chosen.length === 0}
            onClick={() => props.onConfirm(chosen.map((thread) => thread.id))}
          >
            {primaryLabel}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
