import { CheckIcon, CopyIcon, FilePenLineIcon, FileTextIcon, TerminalIcon } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { type PendingApproval } from "../../session-logic";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { cn } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";

interface ComposerPendingApprovalPanelProps {
  approval: PendingApproval;
  pendingCount: number;
}

function approvalCopy(requestKind: PendingApproval["requestKind"]) {
  switch (requestKind) {
    case "command":
      return {
        title: "Run command",
        subtitle: "Approve to let the agent run this command in the workspace.",
        detailLabel: "Command",
        Icon: TerminalIcon,
      };
    case "file-read":
      return {
        title: "Read file",
        subtitle: "Approve to let the agent read this file.",
        detailLabel: "File to read",
        Icon: FileTextIcon,
      };
    case "file-change":
      return {
        title: "Edit file",
        subtitle: "Approve to let the agent apply this file change.",
        detailLabel: "File change",
        Icon: FilePenLineIcon,
      };
  }
}

export const ComposerPendingApprovalPanel = memo(function ComposerPendingApprovalPanel({
  approval,
  pendingCount,
}: ComposerPendingApprovalPanelProps) {
  const { title, subtitle, detailLabel, Icon } = approvalCopy(approval.requestKind);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setCopied(false);
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, [approval.requestId]);

  const handleCopyDetail = useCallback(() => {
    if (!approval.detail) return;
    void writeTextToClipboard(approval.detail, "approval detail").then(
      (copied) => {
        if (!copied) return;
        setCopied(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopied(false);
        }, 1500);
      },
      () => undefined,
    );
  }, [approval.detail]);

  return (
    <div className="px-4 py-4 sm:px-5 sm:py-4" data-composer-approval-panel="true">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <div
            aria-hidden
            className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-amber-500/25 bg-amber-500/10 text-amber-800 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-300"
          >
            <Icon className="size-4" />
          </div>
          <div className="min-w-0">
            <p className={cn(SECTION_LABEL_CLASS, "text-amber-800 dark:text-amber-300")}>
              Permission needed
            </p>
            <p className="mt-0.5 text-sm font-semibold leading-snug text-foreground">{title}</p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{subtitle}</p>
          </div>
        </div>
        {pendingCount > 1 ? (
          <span className="inline-flex h-6 shrink-0 items-center rounded-full border border-border/75 bg-background/80 px-2.5 text-caption font-medium tabular-nums text-muted-foreground">
            1 of {pendingCount}
          </span>
        ) : null}
      </div>

      {approval.detail ? (
        <div className="mt-3.5 overflow-hidden rounded-xl border border-border/70 bg-background/85 shadow-xs">
          <div className="flex items-center justify-between gap-2 border-b border-border/55 bg-muted/35 px-3 py-1.5">
            <span className="text-caption font-medium text-muted-foreground">{detailLabel}</span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 gap-1 rounded-md px-2 text-muted-foreground hover:text-foreground"
              aria-label={`Copy ${detailLabel.toLowerCase()}`}
              onClick={handleCopyDetail}
            >
              {copied ? (
                <>
                  <CheckIcon className="size-3 text-emerald-500" aria-hidden />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <CopyIcon className="size-3" aria-hidden />
                  <span>Copy</span>
                </>
              )}
            </Button>
          </div>
          {/* A bare `overflow-auto` here scrolled on a desktop wheel and
              nowhere else: no visible scrollbar to say it could, and on a
              touch screen the drag was claimed before it reached this box.
              ScrollArea provides a real scrollbar, `overscroll-contain` so
              the gesture stops here, `touch-pan-y`, and the mobile touch
              boundary marker so dragging scrolls reliably on touch devices. */}
          <ScrollArea className="max-h-40 touch-pan-y" data-chat-composer-scroll-container="true">
            <pre
              aria-label={detailLabel}
              className="whitespace-pre-wrap break-words px-3.5 py-2.5 font-mono text-xs leading-relaxed text-foreground/95"
              data-approval-detail="complete"
            >
              {approval.detail}
            </pre>
          </ScrollArea>
        </div>
      ) : null}
    </div>
  );
});
