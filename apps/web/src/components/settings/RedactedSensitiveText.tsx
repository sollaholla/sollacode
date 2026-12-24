import {
  extractInlineSensitiveSegments,
  formatRedactedSensitivePlaceholder,
} from "@t3tools/shared/sensitiveTextRedaction";
import { Fragment, useEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { confirmInApp } from "../ui/appConfirm";
import { Button } from "../ui/button";

const DEFAULT_REVEAL_CONFIRMATION =
  "Reveal this sensitive information? Make sure nobody else can see your screen.";

export function confirmSensitiveReveal(message = DEFAULT_REVEAL_CONFIRMATION): Promise<boolean> {
  // Never `window.confirm`: it freezes the renderer thread, which is what took
  // the whole app - and preview automation with it - down on 2026-09-11.
  return confirmInApp(message, { confirmLabel: "Reveal" });
}

export function RedactedSensitiveText(props: {
  readonly value: string | null | undefined;
  readonly ariaLabel: string;
  readonly revealTooltip: string;
  readonly hideTooltip: string;
  readonly confirmationMessage?: string;
  readonly confirmationMode?: "dialog" | "inline";
  readonly inline?: boolean;
  readonly className?: string;
}) {
  const [revealed, setRevealed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const revealGenerationRef = useRef(0);
  const value = props.value?.trim();
  const redacted = value ? formatRedactedSensitivePlaceholder(value) : "";

  // Re-redact whenever the underlying sensitive value changes (for example,
  // switching provider accounts or environments) so a new secret never leaks
  // without explicit confirmation, and invalidate any in-flight dialog reveal.
  useEffect(() => {
    revealGenerationRef.current += 1;
    setRevealed(false);
    setConfirming(false);
  }, [value]);

  useEffect(
    () => () => {
      revealGenerationRef.current += 1;
    },
    [],
  );

  if (!value) return null;

  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className={cn(
                "relative inline-flex min-h-6 min-w-0 max-w-full cursor-pointer items-center rounded-sm font-mono text-caption leading-none outline-none transition pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
                // Inline values can occupy adjacent lines. Their targets must stay on their own line.
                props.inline
                  ? "min-w-6 align-baseline pointer-coarse:after:min-h-6 pointer-coarse:after:min-w-6"
                  : "min-w-6",
                revealed ? "text-muted-foreground" : "select-none text-muted-foreground blur-[2px]",
                props.className,
                // Keep overflow visible on the button so callers passing `truncate`
                // do not clip the coarse-pointer hit target; the inner span truncates text.
                "overflow-visible",
              )}
              onClick={() => {
                if (revealed) {
                  revealGenerationRef.current += 1;
                  setRevealed(false);
                  return;
                }
                if (props.confirmationMode === "inline") {
                  setConfirming(true);
                  return;
                }
                const generation = ++revealGenerationRef.current;
                void confirmSensitiveReveal(props.confirmationMessage).then((confirmed) => {
                  if (confirmed && revealGenerationRef.current === generation) {
                    setRevealed(true);
                  }
                });
              }}
              aria-label={revealed ? undefined : props.ariaLabel}
              aria-pressed={revealed}
              aria-expanded={props.confirmationMode === "inline" ? confirming : undefined}
            >
              <span className="block min-w-0 truncate">{revealed ? value : redacted}</span>
            </button>
          }
        />
        <TooltipPopup side="top">{revealed ? props.hideTooltip : props.revealTooltip}</TooltipPopup>
      </Tooltip>
      {confirming ? (
        <span
          className="order-last flex w-full min-w-0 basis-full flex-col gap-2.5 rounded-lg border border-border/70 bg-background/60 px-3 py-2.5 text-left"
          role="group"
          aria-label="Confirm account reveal"
        >
          <span className="text-xs leading-snug text-muted-foreground">
            {props.confirmationMessage ?? DEFAULT_REVEAL_CONFIRMATION}
          </span>
          <span className="grid grid-cols-2 gap-2">
            <Button
              size="xs"
              variant="outline"
              className="pointer-coarse:after:min-h-11"
              onClick={() => setConfirming(false)}
            >
              Cancel
            </Button>
            <Button
              size="xs"
              className="pointer-coarse:after:min-h-11"
              onClick={() => {
                setConfirming(false);
                setRevealed(true);
              }}
            >
              Reveal
            </Button>
          </span>
        </span>
      ) : null}
    </>
  );
}

/**
 * Renders arbitrary prose while automatically wrapping inline email addresses,
 * IPv4/IPv6 addresses, and private hostnames in `RedactedSensitiveText`.
 */
export function RedactedInlineText(props: {
  readonly text: string;
  readonly ariaLabel?: string;
  readonly revealTooltip?: string;
  readonly hideTooltip?: string;
  readonly className?: string;
}) {
  const segments = extractInlineSensitiveSegments(props.text);
  if (segments.length === 0 || !segments.some((segment) => segment.sensitive)) {
    return props.text;
  }
  let offset = 0;
  return segments.map((segment) => {
    const start = offset;
    offset += segment.text.length;
    if (!segment.sensitive) {
      return <Fragment key={`text:${start}`}>{segment.text}</Fragment>;
    }
    return (
      <RedactedSensitiveText
        key={`sensitive:${start}:${segment.text}`}
        value={segment.text}
        ariaLabel={props.ariaLabel ?? "Reveal sensitive address"}
        revealTooltip={props.revealTooltip ?? "Reveal sensitive address"}
        hideTooltip={props.hideTooltip ?? "Hide sensitive address"}
        inline
        {...(props.className !== undefined ? { className: props.className } : {})}
      />
    );
  });
}
