import type { OrchestrationThreadActivity } from "@t3tools/contracts";
import { useLayoutEffect, useMemo, useState } from "react";

import {
  applyProviderTaskDismissals,
  deriveProviderTasks,
  type ProviderTask,
} from "../../providerTasks";
import { useProviderTaskDismissalStore } from "../../providerTaskDismissalStore";

/**
 * Derives visible provider background tasks with dismissal filtering and runs a
 * 60-second staleness catch-up clock only while at least one task row exists.
 */
export function useProviderTasks(input: {
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly sessionStatus: string | null | undefined;
  readonly sessionUpdatedAt: string | null | undefined;
}): {
  readonly providerTasks: ReadonlyArray<ProviderTask>;
  readonly dismissProviderTasks: (taskIds: ReadonlyArray<string>) => void;
} {
  const [providerTaskNowMs, setProviderTaskNowMs] = useState(() => Date.now());
  const providerTaskDismissals = useProviderTaskDismissalStore((state) => state.dismissals);
  const dismissProviderTasks = useProviderTaskDismissalStore((state) => state.dismissTasks);

  const providerSessionEnded = input.sessionStatus === "stopped";
  const providerSessionEndedAt = providerSessionEnded
    ? (input.sessionUpdatedAt ?? undefined)
    : undefined;

  const providerTasks = useMemo(
    () =>
      applyProviderTaskDismissals(
        deriveProviderTasks(input.activities, {
          nowMs: providerTaskNowMs,
          providerSessionEnded,
          ...(providerSessionEndedAt ? { providerSessionEndedAt } : {}),
        }),
        providerTaskDismissals,
      ),
    [
      input.activities,
      providerSessionEnded,
      providerSessionEndedAt,
      providerTaskDismissals,
      providerTaskNowMs,
    ],
  );

  const providerTaskClockRunning = providerTasks.length > 0;
  useLayoutEffect(() => {
    if (!providerTaskClockRunning) return;
    setProviderTaskNowMs((nowMs) => (Date.now() - nowMs < 1_000 ? nowMs : Date.now()));
    const timer = setInterval(() => setProviderTaskNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [providerTaskClockRunning]);

  return { providerTasks, dismissProviderTasks };
}
