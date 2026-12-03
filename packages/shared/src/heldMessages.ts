/** Server-owned user messages held until background work and usage cooldowns clear. */
export const HELD_MESSAGE_PREFIX = "held-user-message:";
const BACKGROUND_HELD_MESSAGE_PREFIX = `${HELD_MESSAGE_PREFIX}background:`;
const BACKGROUND_HELD_SELECTION_PREFIX = `${BACKGROUND_HELD_MESSAGE_PREFIX}selection:`;
export const isHeldMessageId = (id: string): boolean => id.startsWith(HELD_MESSAGE_PREFIX);
export const isBackgroundHeldMessageId = (id: string): boolean =>
  id.startsWith(BACKGROUND_HELD_MESSAGE_PREFIX);
export const hasBackgroundHeldSelection = (id: string): boolean =>
  id.startsWith(BACKGROUND_HELD_SELECTION_PREFIX);
export const HELD_MESSAGE_REMOVED = "queue.message-removed";

export function stripHeldMessagePrefix(id: string): string {
  if (hasBackgroundHeldSelection(id)) return id.slice(BACKGROUND_HELD_SELECTION_PREFIX.length);
  if (isBackgroundHeldMessageId(id)) return id.slice(BACKGROUND_HELD_MESSAGE_PREFIX.length);
  return isHeldMessageId(id) ? id.slice(HELD_MESSAGE_PREFIX.length) : id;
}

export type BackgroundSendInterruption = "replace-session" | "interrupt-turn";

export function backgroundHeldMessageId(
  id: string,
  interruption: BackgroundSendInterruption,
): string {
  const prefix =
    interruption === "replace-session"
      ? BACKGROUND_HELD_SELECTION_PREFIX
      : BACKGROUND_HELD_MESSAGE_PREFIX;
  return `${prefix}${id}`;
}

// Match the shipped adapters' live-steering support. The server checks the
// actual session and adapter again when it handles a held message.
const LIVE_STEERING_DRIVERS: ReadonlySet<string> = new Set([
  "antigravity",
  "claudeAgent",
  "codex",
  "cursor",
  "grok",
  "muse",
  "opencode",
]);

export function backgroundSendInterruption(input: {
  readonly hasRunningBackgroundTask: boolean;
  readonly turnRunning: boolean;
  readonly providerDriver: string | null;
  readonly supportsLiveSteering?: boolean | undefined;
  readonly replacesSession?: boolean;
}): BackgroundSendInterruption | null {
  if (!input.hasRunningBackgroundTask) return null;
  if (input.replacesSession === true) return "replace-session";
  const supportsLiveSteering =
    input.supportsLiveSteering ??
    (input.providerDriver !== null && LIVE_STEERING_DRIVERS.has(input.providerDriver));
  return input.turnRunning && !supportsLiveSteering ? "interrupt-turn" : null;
}

export function removedHeldMessageIds(
  activities: readonly { kind: string; payload?: unknown }[],
): Set<string> {
  return new Set(
    activities.flatMap((activity) => {
      if (
        activity.kind === "queue.messages-cancelled" &&
        activity.payload &&
        typeof activity.payload === "object"
      ) {
        const ids = (activity.payload as { messageIds?: unknown }).messageIds;
        return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
      }
      if (
        activity.kind !== HELD_MESSAGE_REMOVED ||
        !activity.payload ||
        typeof activity.payload !== "object"
      )
        return [];
      const id = (activity.payload as { messageId?: unknown }).messageId;
      return typeof id === "string" ? [id] : [];
    }),
  );
}
