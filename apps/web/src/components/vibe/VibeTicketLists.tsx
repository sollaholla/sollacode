import type { VibeItem } from "@t3tools/contracts";

import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import type { VibeBulkFailure } from "./vibeBulkSelection";

/** The tickets something is about to happen to. */
export function VibeTicketTitles({
  items,
}: {
  readonly items: ReadonlyArray<Pick<VibeItem, "itemId" | "title">>;
}) {
  return (
    <ul
      aria-label="Tickets"
      className="max-h-40 list-disc space-y-1 overflow-y-auto overscroll-contain rounded-lg border border-border/70 bg-muted/30 py-2 pr-3 pl-7 text-xs marker:text-muted-foreground"
    >
      {items.map((item) => (
        <li key={item.itemId} className="wrap-anywhere">
          <RedactedInlineText text={item.title} />
        </li>
      ))}
    </ul>
  );
}

/** Tickets something could not be done to, each with its reason. */
export function VibeTicketFailures({
  failures,
}: {
  readonly failures: ReadonlyArray<VibeBulkFailure>;
}) {
  return (
    <ul className="mt-1 max-h-28 space-y-1 overflow-y-auto overscroll-contain">
      {failures.map((failure) => (
        <li key={failure.itemId} className="wrap-anywhere">
          <span className="font-medium">
            <RedactedInlineText text={failure.title} />
          </span>
          : <RedactedInlineText text={failure.message} />
        </li>
      ))}
    </ul>
  );
}
