import {
  AGENT_CALL_QUICK_REPLIES,
  AGENT_CALL_REPLY_MAX_CHARS,
  type AgentCall,
} from "@t3tools/contracts";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { NotificationPreview } from "../NotificationPreview";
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
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

/** The whole reason for a call: the full text when the topic was cut short. */
export function callReasonText(call: AgentCall): string | null {
  return call.context ?? call.topic;
}

/** A call's reason in full, scrolling when it is long, so the person can judge it. */
export function CallReason(props: { readonly text: string; readonly className?: string }) {
  const isMultiline = props.text.includes("\n");
  return (
    <div
      data-testid="agent-call-reason"
      className={cn(
        "max-h-[30vh] overflow-y-auto text-base leading-relaxed text-muted-foreground",
        isMultiline && "text-left",
        props.className,
      )}
    >
      <NotificationPreview
        text={props.text}
        expanded
        className="mt-0 overflow-visible text-[inherit] leading-[inherit] text-inherit"
        contentClassName="space-y-1.5 [&_:is(h1,h2,h3,h4,h5,h6,strong)]:text-foreground/90"
      />
    </div>
  );
}

/**
 * Writing back instead of answering. The ring has already stopped, so this
 * stays open as long as the person needs; the reply lands in the caller's chat.
 */
export function CallQuickReplyDialog(props: {
  readonly call: AgentCall;
  readonly agentName: string;
  readonly onSend: (text: string) => Promise<string | null>;
  readonly onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reason = callReasonText(props.call);

  const send = async (value: string) => {
    const reply = value.trim();
    if (reply.length === 0 || sending) return;
    setSending(true);
    setError(null);
    const failure = await props.onSend(reply);
    setSending(false);
    if (failure !== null) {
      setError(failure);
      return;
    }
    toastManager.add({ type: "success", title: `Reply sent to ${props.agentName}` });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !sending) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md" data-testid="agent-call-quick-reply">
        <DialogHeader>
          <DialogTitle>Reply to {props.agentName}</DialogTitle>
          <DialogDescription>
            The call has stopped ringing.{" "}
            {props.call.reason === "question"
              ? "A typed answer can fill the question card. Preset replies go to the chat."
              : `Your reply goes to ${props.agentName}'s chat.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          {reason ? <CallReason text={reason} className="text-sm" /> : null}
          <div className="flex flex-wrap gap-2">
            {AGENT_CALL_QUICK_REPLIES.map((preset) => (
              <Button
                key={preset}
                type="button"
                size="sm"
                variant="outline"
                className="h-auto py-1.5 text-left whitespace-normal"
                disabled={sending}
                onClick={() => void send(preset)}
              >
                {preset}
              </Button>
            ))}
          </div>
          <Textarea
            aria-label={`Reply to ${props.agentName}`}
            placeholder="Or write your own"
            value={text}
            maxLength={AGENT_CALL_REPLY_MAX_CHARS}
            rows={3}
            disabled={sending}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              void send(text);
            }}
          />
          {error ? <p className="text-sm text-destructive">{error}</p> : null}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={sending} onClick={props.onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={sending || text.trim().length === 0}
            onClick={() => void send(text)}
          >
            {sending ? "Sending…" : "Send"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
