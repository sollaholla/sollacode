import { useAtomValue } from "@effect/atom-react";
import { VmAgentNotificationId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import {
  isThreadNotificationHighlightActive,
  notificationDisplayText,
} from "@t3tools/client-runtime/state/thread-notifications";
import { responseApprovalTitle } from "@t3tools/shared/responseApprovalPrompt";
import { BellIcon, XIcon } from "lucide-react";
import { useEffect } from "react";

import type { PendingUserInput } from "../../session-logic";
import {
  inboxNotificationsAtom,
  useNotificationDismissals,
  useNotificationHighlight,
} from "../../state/threadNotifications";
import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { NotificationPreview } from "../NotificationPreview";
import { Button } from "../ui/button";

export function ChatNotificationHighlight({
  environmentId,
  threadId,
  pendingInput,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly pendingInput: PendingUserInput | null;
}) {
  const selected = useNotificationHighlight((state) => state.selected);
  const liveNotifications = useAtomValue(inboxNotificationsAtom);
  const dismissed = useNotificationDismissals(
    (state) => selected !== null && state.dismissed.includes(selected.key),
  );
  const archive = useAtomCommand(vmAgentEnvironment.updateNotification);
  const matchesThread =
    selected !== null && selected.environmentId === environmentId && selected.threadId === threadId;
  const active =
    matchesThread &&
    !dismissed &&
    isThreadNotificationHighlightActive({
      selected,
      liveNotifications,
      pendingInputRequestId: pendingInput?.requestId ?? null,
    });

  useEffect(() => {
    if (!matchesThread || dismissed || active) return;
    if (useNotificationHighlight.getState().selected?.key === selected.key) {
      useNotificationHighlight.getState().show(null);
    }
  }, [active, dismissed, matchesThread, selected]);

  if (!active || !selected) return null;

  async function dismiss() {
    if (!selected) return;
    const dismissals = useNotificationDismissals.getState();
    dismissals.hide([selected.key]);
    if (selected.kind !== "agent-alert") return;
    const result = await archive({
      environmentId,
      input: {
        vmAgentId: selected.attention.vmAgentId,
        notificationId: VmAgentNotificationId.make(selected.attention.id),
        archived: true,
      },
    });
    if (result._tag !== "Success") dismissals.restore([selected.key]);
  }

  const selectedInput =
    selected.kind === "input" &&
    (selected.requestId === undefined || pendingInput?.requestId === selected.requestId)
      ? pendingInput
      : null;
  const approvalContext = selectedInput?.responseApproval?.context;
  const inputQuestion = selectedInput?.questions[0]?.question;
  const preview = approvalContext || inputQuestion || selected.preview;
  return (
    <aside
      key={selected.key}
      aria-label="Selected notification"
      className="my-2 flex min-w-0 items-start gap-2.5 rounded-lg border border-primary/35 bg-primary/7 px-3 py-2 animate-in fade-in slide-in-from-top-1 duration-150 motion-reduce:animate-none"
    >
      <BellIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">
          {notificationDisplayText(
            approvalContext
              ? responseApprovalTitle(selectedInput?.responseApproval)
              : selected.title,
          )}
        </div>
        {preview ? <NotificationPreview text={preview} inChat /> : null}
      </div>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="Dismiss notification"
        onClick={() => void dismiss()}
      >
        <XIcon aria-hidden className="size-3.5" />
      </Button>
    </aside>
  );
}
