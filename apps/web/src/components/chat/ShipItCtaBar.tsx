import type { ShipItCtaItem } from "@t3tools/shared/shipIt";
import { RocketIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

interface ShipItCtaBarProps {
  readonly cta: ShipItCtaItem;
  readonly disabled?: boolean;
  readonly onConfirmShip: (
    cta: ShipItCtaItem,
    originX: number | null,
  ) => Promise<boolean> | boolean;
  readonly onDismiss: (ctaId: string) => void;
}

export function ShipItCtaBar({
  cta,
  disabled = false,
  onConfirmShip,
  onDismiss,
}: ShipItCtaBarProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    const rect = buttonRef.current?.getBoundingClientRect();
    const originX = rect ? rect.left + rect.width / 2 : null;
    try {
      const ok = await onConfirmShip(cta, originX);
      if (ok) {
        setConfirmOpen(false);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-ship-it-cta-bar={cta.ctaId}
      className="mb-2.5 flex items-center justify-center gap-2 px-2"
    >
      <div className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-amber-500/35 bg-background/85 p-1 pl-1.5 shadow-sm backdrop-blur-md">
        <button
          ref={buttonRef}
          type="button"
          disabled={disabled || submitting}
          data-ship-it-cta-button="true"
          onClick={() => setConfirmOpen(true)}
          className="ship-it-cta-button inline-flex h-8 cursor-pointer items-center gap-2 rounded-full px-4 text-xs font-semibold tracking-tight text-amber-950 transition-[transform,box-shadow,filter] duration-150 hover:brightness-105 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60"
        >
          <RocketIcon className="size-3.5 shrink-0" aria-hidden />
          <span>{cta.label}</span>
        </button>
        {cta.summary ? (
          <span
            className="max-w-64 truncate px-1.5 text-xs text-muted-foreground"
            title={cta.summary}
          >
            {cta.summary}
          </span>
        ) : null}
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={`Dismiss ${cta.label}`}
                data-ship-it-dismiss-button="true"
                onClick={() => onDismiss(cta.ctaId)}
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground/80 transition-colors hover:bg-muted hover:text-foreground"
              >
                <XIcon className="size-3.5" aria-hidden />
              </button>
            }
          />
          <TooltipPopup side="top">Dismiss</TooltipPopup>
        </Tooltip>
      </div>

      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!submitting) setConfirmOpen(open);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <RocketIcon className="size-4 text-amber-700 dark:text-amber-400" aria-hidden />
              <span>Ready to ship?</span>
            </AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to ship this?
              {cta.summary ? (
                <span className="mt-2 block rounded-md border border-border/70 bg-muted/40 px-2.5 py-1.5 font-medium text-foreground">
                  {cta.summary}
                </span>
              ) : null}
              <span className="mt-2 block text-xs text-muted-foreground">
                This sends “{cta.prompt}” to the chat so the agent can proceed.
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={<Button type="button" variant="outline" disabled={submitting} />}
            >
              Cancel
            </AlertDialogClose>
            <Button
              type="button"
              disabled={submitting}
              className="ship-it-cta-button border-0 text-amber-950 hover:brightness-105"
              onClick={() => void handleConfirm()}
            >
              <RocketIcon className="size-3.5" aria-hidden />
              <span>{submitting ? "Launching…" : cta.label}</span>
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
