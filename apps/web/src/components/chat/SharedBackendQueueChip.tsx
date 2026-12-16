import type { ThreadSharedBackendState } from "@t3tools/client-runtime/state/shared-backend-selectors";
import { ClockIcon, XIcon } from "lucide-react";
import { memo } from "react";

import { formatSharedBackendThreadQueueLabel } from "~/lib/sharedBackendPresentation";
import { cn } from "~/lib/utils";

/**
 * Reusable composer status-rail chip showing honest queue position while a
 * thread waits for an available Shared Backend concurrency slot, with a direct
 * Cancel action.
 */
export const SharedBackendQueueChip = memo(function SharedBackendQueueChip(props: {
  readonly state: ThreadSharedBackendState;
  readonly onCancel?: (() => void) | undefined;
  readonly isCancelling?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const { state, onCancel, isCancelling = false, className } = props;
  if (state.phase !== "queued") {
    return null;
  }

  const label = formatSharedBackendThreadQueueLabel(state);

  return (
    <div
      role="status"
      data-shared-backend-queue-chip="true"
      className={cn(
        "pointer-events-auto inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/10 px-2 text-[11px] font-medium text-amber-800 dark:text-amber-200",
        className,
      )}
    >
      <ClockIcon className="size-3 shrink-0" aria-hidden="true" />
      <span className="truncate tabular-nums">{label}</span>
      {onCancel ? (
        <button
          type="button"
          disabled={isCancelling}
          onClick={onCancel}
          aria-label="Cancel queued Shared Backend turn"
          data-shared-backend-queue-cancel="true"
          className="relative -mr-0.5 inline-flex h-4 cursor-pointer items-center gap-0.5 rounded-full px-1.5 text-[10px] font-semibold text-amber-900 transition-colors hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:text-amber-100 pointer-coarse:after:absolute pointer-coarse:after:-inset-2"
        >
          <XIcon className="size-2.5 shrink-0" aria-hidden="true" />
          <span>{isCancelling ? "Cancelling…" : "Cancel"}</span>
        </button>
      ) : null}
    </div>
  );
});
