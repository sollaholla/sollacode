import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "./hooks/useLocalStorage";

export const CODEX_RESET_TWEET_DISMISSALS_STORAGE_KEY = "t3code:codex-reset-tweet-dismissals:v1";

const MAX_DISMISSED_TWEET_IDS = 200;

const CodexResetTweetDismissalsSchema = Schema.Struct({
  tweetIds: Schema.Array(Schema.String),
});

type CodexResetTweetDismissals = typeof CodexResetTweetDismissalsSchema.Type;

function boundTweetIds(tweetIds: ReadonlyArray<string>): ReadonlyArray<string> {
  if (tweetIds.length <= MAX_DISMISSED_TWEET_IDS) {
    return tweetIds;
  }
  return tweetIds.slice(tweetIds.length - MAX_DISMISSED_TWEET_IDS);
}

function readDismissals(): CodexResetTweetDismissals {
  try {
    return (
      getLocalStorageItem(
        CODEX_RESET_TWEET_DISMISSALS_STORAGE_KEY,
        CodexResetTweetDismissalsSchema,
      ) ?? { tweetIds: [] }
    );
  } catch (error) {
    console.error("Could not read dismissed Codex reset tweet notifications.", error);
    return { tweetIds: [] };
  }
}

function writeDismissals(document: CodexResetTweetDismissals): void {
  try {
    setLocalStorageItem(
      CODEX_RESET_TWEET_DISMISSALS_STORAGE_KEY,
      { tweetIds: boundTweetIds(document.tweetIds) },
      CodexResetTweetDismissalsSchema,
    );
  } catch (error) {
    console.error("Could not persist dismissed Codex reset tweet notifications.", error);
  }
}

export function dismissCodexResetTweetIds(tweetIds: ReadonlyArray<string>): void {
  const existing = readDismissals().tweetIds;
  const set = new Set(existing);
  const additions: Array<string> = [];
  for (const raw of tweetIds) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || set.has(trimmed)) continue;
    set.add(trimmed);
    additions.push(trimmed);
  }
  if (additions.length === 0) return;
  writeDismissals({ tweetIds: boundTweetIds([...existing, ...additions]) });
}

export function useDismissedCodexResetTweetIds() {
  const [dismissals, setDismissals] = useLocalStorage(
    CODEX_RESET_TWEET_DISMISSALS_STORAGE_KEY,
    { tweetIds: [] },
    CodexResetTweetDismissalsSchema,
  );
  const dismissedTweetIds = dismissals.tweetIds;
  const dismissedTweetIdSet = new Set(dismissedTweetIds);

  const dismissTweetIds = (tweetIds: ReadonlyArray<string>) => {
    setDismissals((current) => {
      const seen = new Set(current.tweetIds);
      const additions: Array<string> = [];
      for (const raw of tweetIds) {
        const trimmed = raw.trim();
        if (trimmed.length === 0 || seen.has(trimmed)) continue;
        seen.add(trimmed);
        additions.push(trimmed);
      }
      if (additions.length === 0) return current;
      return {
        tweetIds: boundTweetIds([...current.tweetIds, ...additions]),
      };
    });
  };

  return {
    dismissedTweetIds: dismissedTweetIdSet,
    dismissTweetIds,
  };
}
