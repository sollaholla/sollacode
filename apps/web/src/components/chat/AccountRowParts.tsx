import type { ReactNode, Ref } from "react";

import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";

export const ACCOUNT_REMOVE_BUTTON_CLASS =
  "flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 pointer-coarse:size-9";

/** An account's plan, beside its name. */
export function AccountPlanChip(props: { readonly plan: string }) {
  return (
    <span className="min-w-0 rounded-full border border-border/70 px-1.5 text-micro">
      <RedactedInlineText text={props.plan} />
    </span>
  );
}

/** Asks inside the row before an account leaves the list. Escape cancels. */
export function AccountRemovalConfirm(props: {
  readonly id: string;
  readonly ariaLabel: string;
  readonly children: ReactNode;
  readonly confirmLabel: string;
  readonly removing: boolean;
  readonly cancelButtonRef: Ref<HTMLButtonElement>;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const messageId = `${props.id}-message`;
  return (
    <div
      id={props.id}
      role="region"
      aria-label={props.ariaLabel}
      aria-describedby={messageId}
      className="flex flex-col gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-xs"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          props.onCancel();
        }
      }}
    >
      <p id={messageId} className="text-foreground">
        {props.children}
      </p>
      <div className="flex items-center justify-end gap-1.5">
        <Button
          ref={props.cancelButtonRef}
          size="xs"
          variant="outline"
          disabled={props.removing}
          onClick={props.onCancel}
        >
          Cancel
        </Button>
        <Button size="xs" variant="destructive" disabled={props.removing} onClick={props.onConfirm}>
          {props.removing ? "Removing…" : props.confirmLabel}
        </Button>
      </div>
    </div>
  );
}
