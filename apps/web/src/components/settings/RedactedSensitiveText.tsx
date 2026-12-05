import { useState } from "react";

import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { confirmInApp } from "../ui/appConfirm";
import { Button } from "../ui/button";

const REDACTED_TEXT_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const DEFAULT_REVEAL_CONFIRMATION =
  "Reveal this sensitive information? Make sure nobody else can see your screen.";

export function confirmSensitiveReveal(message = DEFAULT_REVEAL_CONFIRMATION): Promise<boolean> {
  // Never `window.confirm`: it freezes the renderer thread, which is what took
  // the whole app - and preview automation with it - down on 2026-09-11.
  return confirmInApp(message, { confirmLabel: "Reveal" });
}

function redactedPlaceholder(value: string): string {
  let state = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    state ^= value.charCodeAt(index);
    state = Math.imul(state, 0x01000193);
  }

  const nextChar = () => {
    state = Math.imul(state ^ (state >>> 13), 0x85ebca6b);
    state = Math.imul(state ^ (state >>> 16), 0xc2b2ae35);
    return REDACTED_TEXT_ALPHABET[Math.abs(state) % REDACTED_TEXT_ALPHABET.length] ?? "x";
  };

  return Array.from(value, (char) => {
    if (char === "@" || char === "." || char === "-" || char === "_") return char;
    return nextChar();
  }).join("");
}

export function RedactedSensitiveText(props: {
  readonly value: string | null | undefined;
  readonly ariaLabel: string;
  readonly revealTooltip: string;
  readonly hideTooltip: string;
  readonly confirmationMessage?: string;
  readonly confirmationMode?: "dialog" | "inline";
  readonly className?: string;
}) {
  const [revealed, setRevealed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const value = props.value?.trim();
  const redacted = value ? redactedPlaceholder(value) : "";

  if (!value) return null;

  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className={cn(
                "inline-flex min-h-6 min-w-0 cursor-pointer items-center rounded-sm font-mono text-[11px] leading-none transition hover:text-foreground",
                revealed ? "text-muted-foreground" : "select-none text-muted-foreground blur-[2px]",
                props.className,
              )}
              onClick={() => {
                if (revealed) {
                  setRevealed(false);
                  return;
                }
                if (props.confirmationMode === "inline") {
                  setConfirming(true);
                  return;
                }
                void confirmSensitiveReveal(props.confirmationMessage).then((confirmed) => {
                  if (confirmed) setRevealed(true);
                });
              }}
              aria-label={props.ariaLabel}
              aria-pressed={revealed}
              aria-expanded={props.confirmationMode === "inline" ? confirming : undefined}
            >
              {revealed ? value : redacted}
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
            <Button size="sm" variant="outline" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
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
