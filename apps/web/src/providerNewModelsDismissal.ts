import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "./hooks/useLocalStorage";

export const PROVIDER_NEW_MODELS_DISMISSALS_STORAGE_KEY =
  "t3code:provider-new-models-dismissals:v1";

const MAX_DISMISSED_MODEL_KEYS = 500;

const ProviderNewModelsDismissalsSchema = Schema.Struct({
  keys: Schema.Array(Schema.String),
});

type ProviderNewModelsDismissals = typeof ProviderNewModelsDismissalsSchema.Type;

function boundKeys(keys: ReadonlyArray<string>): ReadonlyArray<string> {
  if (keys.length <= MAX_DISMISSED_MODEL_KEYS) {
    return keys;
  }
  return keys.slice(keys.length - MAX_DISMISSED_MODEL_KEYS);
}

function readDismissals(): ProviderNewModelsDismissals {
  try {
    return (
      getLocalStorageItem(
        PROVIDER_NEW_MODELS_DISMISSALS_STORAGE_KEY,
        ProviderNewModelsDismissalsSchema,
      ) ?? { keys: [] }
    );
  } catch (error) {
    console.error("Could not read dismissed new-model notifications.", error);
    return { keys: [] };
  }
}

function writeDismissals(document: ProviderNewModelsDismissals): void {
  try {
    setLocalStorageItem(
      PROVIDER_NEW_MODELS_DISMISSALS_STORAGE_KEY,
      { keys: boundKeys(document.keys) },
      ProviderNewModelsDismissalsSchema,
    );
  } catch (error) {
    console.error("Could not persist dismissed new-model notifications.", error);
  }
}

export function dismissProviderNewModelKeys(keys: ReadonlyArray<string>): void {
  const existing = readDismissals().keys;
  const set = new Set(existing);
  const additions: Array<string> = [];
  for (const raw of keys) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || set.has(trimmed)) continue;
    set.add(trimmed);
    additions.push(trimmed);
  }
  if (additions.length === 0) return;
  writeDismissals({ keys: boundKeys([...existing, ...additions]) });
}

export function useDismissedProviderNewModelKeys() {
  const [dismissals, setDismissals] = useLocalStorage(
    PROVIDER_NEW_MODELS_DISMISSALS_STORAGE_KEY,
    { keys: [] },
    ProviderNewModelsDismissalsSchema,
  );
  const dismissedKeys = dismissals.keys;
  const dismissedKeySet = new Set(dismissedKeys);

  const dismissKeys = (keys: ReadonlyArray<string>) => {
    const additions: Array<string> = [];
    const seen = new Set(dismissedKeys);
    for (const raw of keys) {
      const trimmed = raw.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      additions.push(trimmed);
    }
    if (additions.length === 0) return;
    setDismissals({
      keys: boundKeys([...dismissedKeys, ...additions]),
    });
  };

  return {
    dismissedNewModelKeys: dismissedKeySet,
    dismissNewModelKeys: dismissKeys,
  };
}
