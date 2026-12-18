import { replyCountLabel } from "@t3tools/client-runtime/state/message-replies";
import { CornerDownRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

/** Above an agent reply: the person's message it answers. */
export function MessageReplyQuote(props: { readonly excerpt: string }) {
  return (
    <div
      className="mb-1.5 flex min-w-0 items-start gap-1.5 text-muted-foreground text-xs"
      data-message-reply-quote=""
      data-chat-search-ignore="true"
    >
      <CornerDownRightIcon aria-hidden className="mt-0.5 size-3 shrink-0 -scale-y-100" />
      <span className="min-w-0">
        Replying to <q className="text-foreground/80 italic">{props.excerpt}</q>
      </span>
    </div>
  );
}

/**
 * Under the person's message: how many replies an agent posted to it, opening
 * them in place so they can be read without finding them in the conversation.
 */
export function MessageRepliesButton(props: {
  readonly count: number;
  readonly children: ReactNode;
}) {
  const label = replyCountLabel(props.count);
  return (
    <Popover>
      <PopoverTrigger
        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium text-muted-foreground text-xs hover:bg-accent hover:text-foreground"
        data-message-replies-count={props.count}
        aria-label={`${label} to this message. Show ${props.count === 1 ? "it" : "them"}.`}
      >
        <CornerDownRightIcon aria-hidden className="size-3" />
        {label}
      </PopoverTrigger>
      <PopoverPopup
        side="bottom"
        align="end"
        className="w-[min(32rem,calc(100vw-2rem))]"
        viewportClassName="max-h-[min(30rem,65dvh,var(--available-height))] overscroll-contain"
      >
        <div className="space-y-3">{props.children}</div>
      </PopoverPopup>
    </Popover>
  );
}
