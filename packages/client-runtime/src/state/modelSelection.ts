export { selectModelWithHighEffort } from "@t3tools/shared/model";

/**
 * Built-in drivers in the order Solla Code lists them. Server snapshots arrive
 * in no meaningful order, so defaults that took the first ready provider gave
 * a fresh install whichever one sorted first (often Antigravity).
 */
export const DEFAULT_PROVIDER_DRIVER_PREFERENCE: ReadonlyArray<string> = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "opencode",
  "antigravity",
  "deepcode",
  "muse",
  "kimi",
];

/** Lower is preferred; drivers this build does not list sort last. */
export function providerDriverPreferenceRank(driver: string): number {
  const index = DEFAULT_PROVIDER_DRIVER_PREFERENCE.indexOf(driver);
  return index === -1 ? DEFAULT_PROVIDER_DRIVER_PREFERENCE.length : index;
}
