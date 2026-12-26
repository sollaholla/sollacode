import type { VibeItem, VibeItemId } from "@t3tools/contracts";
import { formatVibeItemStatusLabel, vibeItemEndsMergeWaits } from "@t3tools/shared/vibe";
import { useId, useState } from "react";

import { cn } from "../../lib/utils";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import {
  VIBE_COMPACT_INPUT_CLASS,
  VIBE_COMPACT_INPUT_INNER_CLASS,
  VIBE_FIELD_HELPER_CLASS,
  VIBE_FIELD_LABEL_CLASS,
} from "./vibeFieldStyles";

// Positioned, because the radio group measures from it to scroll the chosen row into view.
const LIST_CLASS =
  "relative flex max-h-52 min-w-0 flex-col gap-0 overflow-x-hidden overflow-y-auto rounded-lg border border-border/75 p-1";

/** Other tickets on the board that still have work to land, in board order. */
export function vibeUnlandedTickets(
  item: Pick<VibeItem, "itemId" | "projectId">,
  items: ReadonlyArray<VibeItem>,
): ReadonlyArray<VibeItem> {
  return items.filter(
    (other) =>
      other.itemId !== item.itemId &&
      other.projectId === item.projectId &&
      !vibeItemEndsMergeWaits(other),
  );
}

/** Chooses one ticket, or several with `multiple`, from a list that can be filtered. */
export function VibeTicketPicker({
  label,
  candidates,
  chosen,
  multiple = false,
  disabled,
  unavailable,
  onChange,
}: {
  readonly label: string;
  readonly candidates: ReadonlyArray<VibeItem>;
  readonly chosen: ReadonlySet<VibeItemId>;
  readonly multiple?: boolean;
  readonly disabled: boolean;
  /** Why a ticket cannot be chosen, shown in place of its status, or `null` when it can. */
  readonly unavailable?: ((candidate: VibeItem) => string | null) | undefined;
  readonly onChange: (chosen: ReadonlySet<VibeItemId>) => void;
}) {
  const labelId = useId();
  const [filter, setFilter] = useState("");
  if (candidates.length === 0) {
    return (
      <p className={VIBE_FIELD_HELPER_CLASS}>
        There is no other open ticket on this board to wait for.
      </p>
    );
  }
  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? candidates.filter((candidate) => candidate.title.toLowerCase().includes(needle))
    : candidates;
  const toggle = (itemId: VibeItemId, checked: boolean) => {
    const next = new Set(chosen);
    if (checked) next.add(itemId);
    else next.delete(itemId);
    onChange(next);
  };
  const rows = (
    <>
      {shown.map((candidate) => {
        const refusal = unavailable?.(candidate) ?? null;
        return (
          <label
            key={candidate.itemId}
            className="flex min-w-0 shrink-0 items-start gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-accent/60"
          >
            {multiple ? (
              <Checkbox
                className="max-md:after:-inset-1 pointer-coarse:after:-inset-1"
                checked={chosen.has(candidate.itemId)}
                disabled={disabled || refusal !== null}
                onCheckedChange={(checked) => toggle(candidate.itemId, checked === true)}
              />
            ) : (
              <Radio
                className="pointer-coarse:after:-inset-1"
                value={candidate.itemId}
                disabled={refusal !== null}
              />
            )}
            <span
              className={cn(
                "min-w-0 flex-1 wrap-anywhere leading-snug",
                refusal === null ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {candidate.title}
            </span>
            <span className="shrink-0 text-caption leading-snug text-muted-foreground">
              {refusal ?? formatVibeItemStatusLabel(candidate.status)}
            </span>
          </label>
        );
      })}
      {shown.length === 0 ? (
        <p className={cn(VIBE_FIELD_HELPER_CLASS, "px-2 py-1.5")}>
          No ticket matches “{filter.trim()}”.
        </p>
      ) : null}
    </>
  );
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span id={labelId} className={VIBE_FIELD_LABEL_CLASS}>
        {label}
      </span>
      {candidates.length > 6 ? (
        <Input
          size="sm"
          type="search"
          aria-label="Filter tickets"
          placeholder="Filter tickets"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => {
            // The dialogs put this list in a form, which Enter would save.
            if (event.key === "Enter") event.preventDefault();
          }}
          className={VIBE_COMPACT_INPUT_CLASS}
          inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
        />
      ) : null}
      {multiple ? (
        <div role="group" aria-labelledby={labelId} className={LIST_CLASS}>
          {rows}
        </div>
      ) : (
        <RadioGroup
          aria-labelledby={labelId}
          className={LIST_CLASS}
          value={[...chosen][0] ?? null}
          disabled={disabled}
          onValueChange={(value) => onChange(new Set([value as VibeItemId]))}
        >
          {rows}
        </RadioGroup>
      )}
    </div>
  );
}
