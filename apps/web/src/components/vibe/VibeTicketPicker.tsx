import type { VibeItem, VibeItemId } from "@t3tools/contracts";
import { formatVibeItemStatusLabel } from "@t3tools/shared/vibe";
import { useId, useState } from "react";

import { cn } from "../../lib/utils";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import {
  VIBE_COMPACT_INPUT_CLASS,
  VIBE_COMPACT_INPUT_INNER_CLASS,
  VIBE_FIELD_HELPER_CLASS,
  VIBE_FIELD_LABEL_CLASS,
} from "./vibeFieldStyles";

/** A list of a board's tickets to tick, with a filter once there are many. */
export function VibeTicketPicker({
  tickets,
  chosen,
  disabled,
  unavailable,
  onToggle,
}: {
  readonly tickets: ReadonlyArray<VibeItem>;
  readonly chosen: ReadonlySet<VibeItemId>;
  readonly disabled: boolean;
  /** Why a ticket cannot be ticked, shown in place of its status, or `null` when it can. */
  readonly unavailable?: ((ticket: VibeItem) => string | null) | undefined;
  readonly onToggle: (itemId: VibeItemId, checked: boolean) => void;
}) {
  const labelId = useId();
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? tickets.filter((ticket) => ticket.title.toLowerCase().includes(needle))
    : tickets;
  const count = tickets.filter((ticket) => chosen.has(ticket.itemId)).length;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span id={labelId} className={VIBE_FIELD_LABEL_CLASS}>
        Tickets{count > 0 ? ` (${count} chosen)` : ""}
      </span>
      {tickets.length > 6 ? (
        <Input
          size="sm"
          type="search"
          aria-label="Filter tickets"
          placeholder="Filter tickets"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          className={VIBE_COMPACT_INPUT_CLASS}
          inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
        />
      ) : null}
      <div
        role="group"
        aria-labelledby={labelId}
        className="flex max-h-52 min-w-0 flex-col overflow-x-hidden overflow-y-auto rounded-lg border border-border/75 p-1"
      >
        {shown.map((ticket) => {
          const reason = unavailable?.(ticket) ?? null;
          return (
            <label
              key={ticket.itemId}
              className="flex min-w-0 shrink-0 items-start gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-accent/60"
            >
              <Checkbox
                className="max-md:after:-inset-1 pointer-coarse:after:-inset-1"
                checked={chosen.has(ticket.itemId)}
                disabled={disabled || reason !== null}
                onCheckedChange={(checked) => onToggle(ticket.itemId, checked === true)}
              />
              <span
                className={cn(
                  "min-w-0 flex-1 wrap-anywhere leading-snug",
                  reason === null ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {ticket.title}
              </span>
              <span className="shrink-0 text-caption leading-snug text-muted-foreground">
                {reason ?? formatVibeItemStatusLabel(ticket.status)}
              </span>
            </label>
          );
        })}
        {shown.length === 0 ? (
          <p className={cn(VIBE_FIELD_HELPER_CLASS, "px-2 py-1.5")}>
            No ticket matches “{filter.trim()}”.
          </p>
        ) : null}
      </div>
    </div>
  );
}
