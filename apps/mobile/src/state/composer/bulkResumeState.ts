import type { EnvironmentId } from "@t3tools/contracts";

export interface ActiveBulkResumeNotice {
  readonly count: number;
  readonly mode: "resume" | "switch";
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}

export interface BulkResumeStore {
  readonly getSnapshot: () => ActiveBulkResumeNotice | null;
  readonly subscribe: (listener: () => void) => () => void;
  readonly start: (notice: ActiveBulkResumeNotice) => void;
  readonly dismiss: () => void;
  readonly stop: (
    stopEnvironment: (environmentId: EnvironmentId) => Promise<boolean>,
  ) => Promise<{ readonly allSucceeded: boolean }>;
}

/**
 * Shared mobile store tracking an active server-side bulk paused-thread resume
 * or model-switch queue so the user can cancel it from any thread screen.
 */
export function createBulkResumeStore(): BulkResumeStore {
  let active: ActiveBulkResumeNotice | null = null;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    getSnapshot() {
      return active;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start(notice) {
      if (notice.count <= 0 || notice.environmentIds.length === 0) {
        active = null;
      } else {
        const uniqueEnvIds = [...new Set(notice.environmentIds)];
        active = {
          count: notice.count,
          mode: notice.mode,
          environmentIds: uniqueEnvIds,
        };
      }
      emit();
    },
    dismiss() {
      if (active === null) return;
      active = null;
      emit();
    },
    async stop(stopEnvironment) {
      const current = active;
      if (current === null) {
        return { allSucceeded: true };
      }
      const results = await Promise.all(
        current.environmentIds.map((environmentId) => stopEnvironment(environmentId)),
      );
      const failedEnvs = current.environmentIds.filter((_, index) => !results[index]);
      if (failedEnvs.length === 0) {
        if (active === current) {
          active = null;
          emit();
        }
        return { allSucceeded: true };
      }
      if (active === current) {
        active = { ...current, environmentIds: failedEnvs };
        emit();
      }
      return { allSucceeded: false };
    },
  };
}

export const defaultBulkResumeStore = createBulkResumeStore();
