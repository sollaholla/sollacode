interface VibeWorkingCounts {
  readonly working: number;
  readonly waiting: number;
}

/**
 * Working items, then waiting items in yellow: `3 • 2`. Used by the board's In progress lane and
 * phone tab and by the dashboard's Working tile. Hidden from screen readers, so pair it with
 * `describeVibeWorkingCount`. Pass `waitingClassName` where yellow would not be readable.
 */
export function VibeWorkingCount({
  working,
  waiting,
  waitingClassName = "text-yellow-800 dark:text-yellow-300",
}: VibeWorkingCounts & { readonly waitingClassName?: string | undefined }) {
  return (
    <span aria-hidden="true">
      {working}
      {waiting > 0 && (
        <>
          {" • "}
          <span className={waitingClassName}>{waiting}</span>
        </>
      )}
    </span>
  );
}

/** Spells the count out for tooltips and screen readers, with agent slots counted separately. */
export function describeVibeWorkingCount({
  working,
  waiting,
  slotsInUse,
  slotLimit,
}: VibeWorkingCounts & { readonly slotsInUse: number; readonly slotLimit: number }) {
  return `${working} working, ${waiting} waiting, ${working + waiting} total. Agent slots in use: ${slotsInUse} of ${slotLimit}.`;
}
