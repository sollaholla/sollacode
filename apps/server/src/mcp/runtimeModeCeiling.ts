import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";

/** Least to most access. A thread may never widen itself or a child past its own ceiling. */
export const RUNTIME_MODE_ORDER: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

/**
 * Default access ceiling for threads spawned into another project: enough to
 * investigate without approving every step, short of `full-access` unless
 * explicitly narrowed further by the starter's own mode.
 */
const STARTED_CHAT_DEFAULT_RUNTIME_MODE: RuntimeMode = "auto";

export function isRuntimeModeMorePermissive(requested: RuntimeMode, ceiling: RuntimeMode): boolean {
  return RUNTIME_MODE_ORDER.indexOf(requested) > RUNTIME_MODE_ORDER.indexOf(ceiling);
}

/** Clamps `requested` so it never exceeds `ceiling`. */
export function clampRuntimeMode(requested: RuntimeMode, ceiling: RuntimeMode): RuntimeMode {
  return isRuntimeModeMorePermissive(requested, ceiling) ? ceiling : requested;
}

/** The access a started chat runs with: `"auto"`, or the starter's own mode when stricter. */
export function startedChatRuntimeMode(starter: RuntimeMode): RuntimeMode {
  return RUNTIME_MODE_ORDER.indexOf(starter) <
    RUNTIME_MODE_ORDER.indexOf(STARTED_CHAT_DEFAULT_RUNTIME_MODE)
    ? starter
    : STARTED_CHAT_DEFAULT_RUNTIME_MODE;
}

/**
 * Whether changing or spawning a thread with `requested` interaction mode
 * widens autonomy past `caller`:
 * - Only a chat already in `"agent"` mode may enable `"agent"` mode.
 * - A read-only `"plan"` chat may not escalate itself or a child out of `"plan"`.
 */
export function isInteractionModeEscalation(
  requested: ProviderInteractionMode,
  caller: ProviderInteractionMode,
): boolean {
  if (requested === "agent" && caller !== "agent") return true;
  if (caller === "plan" && requested !== "plan") return true;
  return false;
}

/** Clamps `requested` interaction mode so it never escalates past `ceiling`. */
export function clampInteractionMode(
  requested: ProviderInteractionMode,
  ceiling: ProviderInteractionMode,
): ProviderInteractionMode {
  if (ceiling === "plan") return "plan";
  if (requested === "agent" && ceiling !== "agent") return "default";
  return requested;
}

/** Resolves the default child interaction mode without escalating past the caller's mode. */
export function defaultChildInteractionMode(
  caller: ProviderInteractionMode,
  preferred: ProviderInteractionMode,
): ProviderInteractionMode {
  if (caller === "plan") return "plan";
  if (preferred === "agent" && caller !== "agent") return "default";
  return preferred;
}
