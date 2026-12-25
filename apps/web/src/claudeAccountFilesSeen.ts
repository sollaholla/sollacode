import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";

export const CLAUDE_ACCOUNT_FILES_SEEN_STORAGE_KEY = "t3code:claude-account-files-seen:v1";

const MAX_SEEN_KEYS = 200;

const SeenSchema = Schema.Struct({ keys: Schema.Array(Schema.String) });

/** Differences this device has already announced. Empty when storage can't be read. */
export function readSeenClaudeAccountFiles(): ReadonlySet<string> {
  try {
    return new Set(
      getLocalStorageItem(CLAUDE_ACCOUNT_FILES_SEEN_STORAGE_KEY, SeenSchema)?.keys ?? [],
    );
  } catch (error) {
    console.error("Could not read which Claude file notices were shown.", error);
    return new Set();
  }
}

export function markClaudeAccountFilesSeen(keys: ReadonlyArray<string>): void {
  const seen = [...new Set([...readSeenClaudeAccountFiles(), ...keys])].slice(-MAX_SEEN_KEYS);
  try {
    setLocalStorageItem(CLAUDE_ACCOUNT_FILES_SEEN_STORAGE_KEY, { keys: seen }, SeenSchema);
  } catch (error) {
    console.error("Could not save which Claude file notices were shown.", error);
  }
}
