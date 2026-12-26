// v3 bounded the history. v4 drops rows projected before a Claude image read kept
// its path: a cached thread resumes after its last sequence, so those rows would
// never be sent again. Older versions are rejected before decoding, because their
// message and activity arrays can be unbounded.
export const THREAD_CACHE_SCHEMA_VERSION = 4;

// Recent 100-message/200-activity windows measured below 625k characters. Allow
// room for plans, checkpoints and retained lifecycle rows while bounding decode.
export const THREAD_CACHE_MAX_CHARS = 4 * 1024 * 1024;

export function isCurrentThreadCachePayload(raw: string): boolean {
  return (
    raw.length <= THREAD_CACHE_MAX_CHARS &&
    raw.startsWith(`{"schemaVersion":${THREAD_CACHE_SCHEMA_VERSION},`)
  );
}
