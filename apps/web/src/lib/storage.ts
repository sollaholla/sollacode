import { Debouncer } from "@tanstack/react-pacer";

export interface StateStorage<R = unknown> {
  getItem: (name: string) => string | null | Promise<string | null>;
  setItem: (name: string, value: string) => R;
  removeItem: (name: string) => R;
}

export interface DebouncedStorage<R = unknown> extends StateStorage<R> {
  setItem: (name: string, value: string, onSaved?: () => void) => R;
  flush: () => void;
}

export function createMemoryStorage(): StateStorage {
  const store = new Map<string, string>();
  return {
    getItem: (name) => store.get(name) ?? null,
    setItem: (name, value) => {
      store.set(name, value);
    },
    removeItem: (name) => {
      store.delete(name);
    },
  };
}

export function isStateStorage(
  storage: Partial<StateStorage> | null | undefined,
): storage is StateStorage {
  return (
    storage !== null &&
    storage !== undefined &&
    typeof storage.getItem === "function" &&
    typeof storage.setItem === "function" &&
    typeof storage.removeItem === "function"
  );
}

export function resolveStorage(storage: Partial<StateStorage> | null | undefined): StateStorage {
  return isStateStorage(storage) ? storage : createMemoryStorage();
}

/** For UI preferences only. Draft saves need to observe failed writes to confirm attachments. */
export function createSafeLocalStorage(): StateStorage {
  let storage: StateStorage;
  try {
    storage = resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);
  } catch {
    return createMemoryStorage();
  }

  return {
    getItem(name) {
      try {
        return storage.getItem(name);
      } catch {
        return null;
      }
    },
    setItem(name, value) {
      try {
        storage.setItem(name, value);
      } catch {
        // Zustand keeps the live state. The next change can save it if space opens up.
      }
    },
    removeItem(name) {
      try {
        storage.removeItem(name);
      } catch {
        // Storage access can be revoked after initialization.
      }
    },
  };
}

export function createDebouncedStorage(
  baseStorage: Partial<StateStorage> | null | undefined,
  debounceMs: number = 300,
): DebouncedStorage {
  const resolvedStorage = resolveStorage(baseStorage);
  let afterSave: (() => void) | undefined;
  const debouncedSetItem = new Debouncer(
    (name: string, value: string, onSaved?: () => void) => {
      try {
        resolvedStorage.setItem(name, value);
        afterSave = onSaved;
      } catch {
        // Both timer and flush run here. Let Pacer finish this attempt even when storage is full.
        afterSave = undefined;
      }
    },
    {
      wait: debounceMs,
      onExecute: () => {
        // Notify after Pacer clears the pending write so a listener can schedule a new one.
        const notify = afterSave;
        afterSave = undefined;
        notify?.();
      },
    },
  );

  return {
    getItem: (name) => resolvedStorage.getItem(name),
    setItem: (name, value, onSaved) => {
      debouncedSetItem.maybeExecute(name, value, onSaved);
    },
    removeItem: (name) => {
      debouncedSetItem.cancel();
      // cancel leaves lastArgs holding the draft and its file references.
      debouncedSetItem.reset();
      resolvedStorage.removeItem(name);
    },
    flush: () => {
      debouncedSetItem.flush();
    },
  };
}
