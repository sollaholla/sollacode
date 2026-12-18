import { useCallback, useRef, useState } from "react";

const DEFAULT_ACTION_KEY = "default";

export interface PendingActionGuard {
  /** True while the given action key (or `"default"`) is in flight. */
  readonly isPending: (key?: string) => boolean;
  /** True while any guarded action key is in flight. */
  readonly hasAnyPending: boolean;
  /**
   * Synchronously acquires a per-key lock before running `action`, preventing
   * rapid double-clicks within the same React render tick from firing duplicate
   * RPCs. Always releases the lock in `finally`.
   */
  readonly run: <T>(key: string, action: () => Promise<T>) => Promise<T | undefined>;
}

/**
 * Synchronous ref + React state guard for Vibe UI action buttons.
 *
 * React `useState` updates commit asynchronously, so two rapid clicks inside the
 * same tick can both observe `busy === false` unless a synchronous ref blocks
 * re-entry immediately.
 */
export function usePendingActionGuard(): PendingActionGuard {
  const pendingRef = useRef<Set<string>>(new Set());
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());

  const isPending = useCallback(
    (key: string = DEFAULT_ACTION_KEY) => pendingKeys.has(key),
    [pendingKeys],
  );

  const run = useCallback(async <T>(key: string, action: () => Promise<T>) => {
    if (pendingRef.current.has(key)) return undefined;
    pendingRef.current.add(key);
    setPendingKeys(new Set(pendingRef.current));
    try {
      return await action();
    } finally {
      pendingRef.current.delete(key);
      setPendingKeys(new Set(pendingRef.current));
    }
  }, []);

  return {
    isPending,
    hasAnyPending: pendingKeys.size > 0,
    run,
  };
}
