import { shouldShowToolOutputPreview } from "@t3tools/client-runtime/state/thread-activity";
import { type ScopedThreadRef, type ServerProviderSkill } from "@t3tools/contracts";
import ChatMarkdown from "../../../ChatMarkdown";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../../ui/dialog";
import { MessageCopyButton } from "../../MessageCopyButton";

/** A tool call's whole output in a window large enough to read it. */
export function ToolOutputViewer(props: {
  readonly heading: string;
  readonly preview: string | null;
  readonly output: string;
  readonly loading?: boolean;
  readonly truncated?: boolean;
  readonly renderAsMarkdown?: boolean;
  readonly markdownCwd?: string | undefined;
  readonly threadRef?: ScopedThreadRef | null | undefined;
  readonly skills?: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">> | undefined;
  readonly onClose: () => void;
}) {
  const showPreview = shouldShowToolOutputPreview(props.preview, props.output);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="max-w-4xl">
        <DialogHeader>
          <DialogTitle className="pe-8 text-base">{props.heading}</DialogTitle>
          {showPreview ? (
            <DialogDescription className="truncate font-mono text-xs">
              {props.preview}
            </DialogDescription>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          {props.loading ? (
            <div className="mb-2 text-xs text-muted-foreground">Loading full output…</div>
          ) : null}
          {props.output ? (
            props.renderAsMarkdown ? (
              <div className="min-w-0 text-[13px] leading-relaxed text-foreground/90 select-text [&_.chat-markdown>*:first-child]:mt-0 [&_.chat-markdown>*:last-child]:mb-0">
                <ChatMarkdown
                  text={props.output}
                  cwd={props.markdownCwd}
                  threadRef={props.threadRef ?? undefined}
                  {...(props.skills !== undefined ? { skills: props.skills } : {})}
                />
              </div>
            ) : (
              <pre className="whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-foreground/90 select-text">
                {props.output}
              </pre>
            )
          ) : null}
        </DialogPanel>
        <DialogFooter className={props.truncated ? "sm:justify-between" : undefined}>
          {props.truncated ? (
            <span className="text-xs text-muted-foreground">Showing first 512 KB of output</span>
          ) : null}
          <MessageCopyButton text={props.output} label="Copy output" />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
