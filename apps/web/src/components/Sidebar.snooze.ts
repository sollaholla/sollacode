/**
 * Re-exports shared snooze preset resolution and formatting from
 * `@t3tools/client-runtime` so web and mobile compute identical snooze windows.
 */
export {
  resolveSnoozePresets,
  snoozeWakeDescription,
  snoozeWakeLabel,
  type SnoozePreset,
  type SnoozePresetId,
} from "@t3tools/client-runtime/state/thread-snooze";
