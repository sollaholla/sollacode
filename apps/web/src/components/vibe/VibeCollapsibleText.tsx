import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "../../lib/utils";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";

const LONG_NOTICE_CHARS_BY_CLAMP = {
  2: 120,
  3: 180,
} as const;

/**
 * Returns whether a Vibe notice or error message is long enough to start
 * collapsed behind a disclosure toggle instead of taking over the viewport.
 */
export function isLongVibeNotice(text: string, clampLines: 2 | 3 = 3): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  const lineCount = trimmed.split(/\r?\n/u).length;
  return lineCount > clampLines || trimmed.length > LONG_NOTICE_CHARS_BY_CLAMP[clampLines];
}

/**
 * Renders an inline Vibe error or status message with preserved line breaks,
 * sensitive-text redaction, and a compact collapse/expand toggle for long
 * diagnostics so alerts never crowd out nearby actions on small viewports.
 */
export function VibeCollapsibleText({
  text,
  clampLines = 3,
  expandLabel = "Show full details",
  collapseLabel = "Show less",
  redact = true,
  className,
  buttonClassName,
  maxExpandedHeightClassName = "max-h-56",
}: {
  readonly text: string;
  readonly clampLines?: 2 | 3;
  readonly expandLabel?: string;
  readonly collapseLabel?: string;
  readonly redact?: boolean;
  readonly className?: string;
  readonly buttonClassName?: string;
  readonly maxExpandedHeightClassName?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const collapsible = isLongVibeNotice(text, clampLines);

  useEffect(() => {
    setExpanded(false);
  }, [text]);

  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <div
        className={cn(
          "min-w-0 whitespace-pre-wrap wrap-anywhere",
          collapsible && !expanded
            ? clampLines === 2
              ? "line-clamp-2 overflow-hidden"
              : "line-clamp-3 overflow-hidden"
            : collapsible && expanded
              ? cn(maxExpandedHeightClassName, "overflow-y-auto pr-1")
              : undefined,
        )}
      >
        {redact ? <RedactedInlineText text={text} /> : text}
      </div>
      {collapsible ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          className={cn(
            "relative inline-flex w-fit items-center gap-1 rounded text-caption font-medium underline-offset-2 opacity-85 transition-opacity hover:opacity-100 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:-inset-x-1.5 pointer-coarse:after:-inset-y-2",
            buttonClassName,
          )}
        >
          {expanded ? (
            <ChevronDownIcon className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRightIcon className="size-3 shrink-0" aria-hidden="true" />
          )}
          <span>{expanded ? collapseLabel : expandLabel}</span>
        </button>
      ) : null}
    </div>
  );
}
