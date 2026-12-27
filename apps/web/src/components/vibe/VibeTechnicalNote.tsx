import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CopyIcon } from "lucide-react";
import { useId, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";

const CONTROL_CLASS =
  "relative inline-flex w-fit items-center gap-1 rounded text-caption font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:-inset-x-1.5 pointer-coarse:after:-inset-y-2";

/**
 * The whole note Solla or an agent wrote about a pause, folded away below the sentence that says
 * what to do. Give it a `key` per pause, so a new one starts folded. Copy leaves out what the
 * screen hides, such as email and private host addresses.
 */
export function VibeTechnicalNote({
  text,
  label = "Technical note",
}: {
  readonly text: string;
  readonly label?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard({ target: "note" });
  const noteId = useId();
  return (
    <div data-testid="vibe-detail-technical-note" className="min-w-0 space-y-1.5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={noteId}
          onClick={() => setExpanded((current) => !current)}
          className={CONTROL_CLASS}
        >
          {expanded ? (
            <ChevronDownIcon className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRightIcon className="size-3 shrink-0" aria-hidden="true" />
          )}
          {label}
        </button>
        <button
          type="button"
          aria-label={`Copy ${label.toLowerCase()}`}
          onClick={() => copyToClipboard(redactSensitiveTextInline(text), undefined)}
          className={CONTROL_CLASS}
        >
          {isCopied ? (
            <CheckIcon className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <CopyIcon className="size-3 shrink-0" aria-hidden="true" />
          )}
          {isCopied ? "Copied" : "Copy"}
        </button>
        <span role="status" className="sr-only">
          {isCopied ? `${label} copied.` : ""}
        </span>
      </div>
      <div
        id={noteId}
        hidden={!expanded}
        role="region"
        aria-label={label}
        tabIndex={0}
        className={cn(
          "max-h-56 min-w-0 overflow-y-auto rounded-md border border-border bg-background/60 p-2 leading-relaxed whitespace-pre-wrap text-foreground wrap-anywhere",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
        {expanded ? <RedactedInlineText text={text} /> : null}
      </div>
    </div>
  );
}
