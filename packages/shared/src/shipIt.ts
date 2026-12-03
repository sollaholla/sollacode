import { SHIP_IT_CTA_ACTIVITY_KIND } from "@t3tools/contracts";

import { automaticMessageChip } from "./automaticMessages.ts";
import { removedHeldMessageIds, stripHeldMessagePrefix } from "./heldMessages.ts";
import { parseSettingsUpdatePrompt } from "./settingsPrompt.ts";

export { SHIP_IT_CTA_ACTIVITY_KIND };
export const SHIP_IT_MESSAGE_ID_PREFIX = "msg-ship-it-";
export const DEFAULT_SHIP_IT_LABEL = "Ship it";
export const DEFAULT_SHIP_IT_PROMPT = "Ship it";

export interface ShipItCtaItem {
  readonly activityId: string;
  readonly ctaId: string;
  readonly label: string;
  readonly summary: string | null;
  readonly prompt: string;
  readonly createdAt: string;
  readonly sequence?: number;
  /**
   * Last eligible non-synthetic user message ID present in the thread at the
   * moment the CTA was presented (`null` if none existed yet; `undefined` for
   * legacy payloads emitted before baseline tracking). Used to detect newer
   * user messages without depending on client-vs-server clock sync.
   */
  readonly baselineUserMessageId?: string | null;
  /** True when Agent mode auto-ship approved the launch without waiting for confirmation. */
  readonly autoShipped?: boolean;
}

export interface ParsedShipItMessage {
  readonly ctaId: string | null;
  readonly label: string;
  readonly prompt: string;
}

function stripHeldPrefix(messageId: string): string {
  return stripHeldMessagePrefix(messageId);
}

function sanitizeCtaSegment(ctaId: string): string {
  const safe = ctaId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  return safe.length > 0 ? safe : "cta";
}

/**
 * Build a deterministic-prefix user message ID so every client (web, desktop,
 * mobile, Spark iOS) collapses a CTA-launched "Ship it" message to a rocket
 * chip without cluttering the prompt text sent to the model.
 */
export function makeShipItMessageId(ctaId: string, uniqueSuffix: string): string {
  const safeCta = sanitizeCtaSegment(ctaId);
  const safeSuffix = uniqueSuffix.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48) || "launch";
  return `${SHIP_IT_MESSAGE_ID_PREFIX}${safeCta}__${safeSuffix}`;
}

export function isShipItMessageId(messageId: string): boolean {
  return stripHeldPrefix(messageId).startsWith(SHIP_IT_MESSAGE_ID_PREFIX);
}

export function extractShipItCtaIdFromMessageId(messageId: string): string | null {
  const normalized = stripHeldPrefix(messageId);
  if (!normalized.startsWith(SHIP_IT_MESSAGE_ID_PREFIX)) return null;
  const rest = normalized.slice(SHIP_IT_MESSAGE_ID_PREFIX.length);
  const splitIndex = rest.lastIndexOf("__");
  if (splitIndex <= 0) return null;
  return rest.slice(0, splitIndex);
}

export function parseShipItMessage(message: {
  readonly id: string;
  readonly text: string;
}): ParsedShipItMessage | null {
  if (!isShipItMessageId(message.id)) return null;
  const prompt = message.text.trim() || DEFAULT_SHIP_IT_PROMPT;
  return {
    ctaId: extractShipItCtaIdFromMessageId(message.id),
    label: DEFAULT_SHIP_IT_LABEL,
    prompt,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export interface ShipItMessageCandidate {
  readonly id: string;
  readonly role: string;
  readonly createdAt: string;
  readonly text?: string | undefined;
  readonly senderThreadId?: string | null | undefined;
}

function isEligibleUserMessage(
  message: ShipItMessageCandidate,
  removedIds: ReadonlySet<string>,
): boolean {
  if (message.role !== "user") return false;
  if (removedIds.has(message.id)) return false;
  if (typeof message.text === "string") {
    if (!message.senderThreadId && parseSettingsUpdatePrompt(message.text) !== null) {
      return false;
    }
    if (
      automaticMessageChip({
        id: message.id,
        text: message.text,
        senderThreadId: message.senderThreadId,
      }) !== null
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Find the latest non-synthetic, non-cancelled user message ID in a thread so
 * the server can stamp `baselineUserMessageId` on a newly presented Ship it CTA.
 */
export function findLatestEligibleUserMessageId(
  messages: ReadonlyArray<ShipItMessageCandidate>,
  activities: ReadonlyArray<{ readonly kind: string; readonly payload?: unknown }> = [],
): string | null {
  const removedIds = removedHeldMessageIds(activities);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && isEligibleUserMessage(message, removedIds)) {
      return message.id;
    }
  }
  return null;
}

export function parseShipItCtaActivity(activity: {
  readonly id: string;
  readonly kind: string;
  readonly summary?: string | undefined;
  readonly payload?: unknown;
  readonly createdAt: string;
  readonly sequence?: number | undefined;
}): ShipItCtaItem | null {
  if (activity.kind !== SHIP_IT_CTA_ACTIVITY_KIND) return null;
  const payload = asRecord(activity.payload);
  const ctaId = nonEmptyTrimmedString(payload?.ctaId) ?? activity.id;
  const label = nonEmptyTrimmedString(payload?.label) ?? DEFAULT_SHIP_IT_LABEL;
  const summary = nonEmptyTrimmedString(payload?.summary) ?? null;
  const prompt = nonEmptyTrimmedString(payload?.prompt) ?? DEFAULT_SHIP_IT_PROMPT;
  const hasBaseline = payload !== null && "baselineUserMessageId" in payload;
  const baselineUserMessageId = hasBaseline
    ? payload.baselineUserMessageId === null
      ? null
      : (nonEmptyTrimmedString(payload.baselineUserMessageId) ?? null)
    : undefined;
  const autoShipped = payload?.autoShipped === true;
  return {
    activityId: activity.id,
    ctaId,
    label,
    summary,
    prompt,
    createdAt: activity.createdAt,
    ...(activity.sequence !== undefined ? { sequence: activity.sequence } : {}),
    ...(baselineUserMessageId !== undefined ? { baselineUserMessageId } : {}),
    ...(autoShipped ? { autoShipped: true } : {}),
  };
}

function compareCtaRecency(left: ShipItCtaItem, right: ShipItCtaItem): number {
  if (
    left.sequence !== undefined &&
    right.sequence !== undefined &&
    left.sequence !== right.sequence
  ) {
    return left.sequence - right.sequence;
  }
  const leftTime = Date.parse(left.createdAt);
  const rightTime = Date.parse(right.createdAt);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
    return leftTime - rightTime;
  }
  return left.createdAt.localeCompare(right.createdAt);
}

/**
 * Derive the currently active "Ship it" CTA for a thread, if any.
 *
 * A CTA stays active until the user dismisses it, confirms & launches it,
 * sends any newer non-synthetic user message after it was presented, or a
 * newer CTA replaces it.
 */
export function deriveActiveShipItCta(input: {
  readonly activities: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly summary?: string | undefined;
    readonly payload?: unknown;
    readonly createdAt: string;
    readonly sequence?: number | undefined;
  }>;
  readonly messages: ReadonlyArray<ShipItMessageCandidate>;
  readonly dismissedCtaIds?: ReadonlySet<string> | undefined;
}): ShipItCtaItem | null {
  let latest: ShipItCtaItem | null = null;
  for (const activity of input.activities) {
    const parsed = parseShipItCtaActivity(activity);
    if (!parsed) continue;
    if (latest === null || compareCtaRecency(latest, parsed) <= 0) {
      latest = parsed;
    }
  }
  if (!latest) return null;
  if (latest.autoShipped) return null;
  if (input.dismissedCtaIds?.has(latest.ctaId)) return null;

  const removedIds = removedHeldMessageIds(input.activities);
  const latestSafeCtaId = sanitizeCtaSegment(latest.ctaId);
  const eligibleUserMessages: ShipItMessageCandidate[] = [];

  for (const message of input.messages) {
    if (message.role !== "user" || removedIds.has(message.id)) continue;
    if (extractShipItCtaIdFromMessageId(message.id) === latestSafeCtaId) {
      return null;
    }
    if (isEligibleUserMessage(message, removedIds)) {
      eligibleUserMessages.push(message);
    }
  }

  if (latest.baselineUserMessageId === null) {
    return eligibleUserMessages.length > 0 ? null : latest;
  }

  if (typeof latest.baselineUserMessageId === "string") {
    const normalizedBaseline = stripHeldPrefix(latest.baselineUserMessageId);
    let baselineIndex = -1;
    for (let index = eligibleUserMessages.length - 1; index >= 0; index -= 1) {
      const candidate = eligibleUserMessages[index];
      if (
        candidate &&
        (candidate.id === latest.baselineUserMessageId ||
          stripHeldPrefix(candidate.id) === normalizedBaseline)
      ) {
        baselineIndex = index;
        break;
      }
    }
    if (baselineIndex >= 0) {
      return baselineIndex < eligibleUserMessages.length - 1 ? null : latest;
    }
  }

  // Fallback when no baseline message id is available or it aged out of the window.
  const ctaCreatedMs = Date.parse(latest.createdAt);
  if (Number.isFinite(ctaCreatedMs)) {
    for (const message of eligibleUserMessages) {
      const msgMs = Date.parse(message.createdAt);
      if (Number.isFinite(msgMs) && msgMs > ctaCreatedMs) {
        return null;
      }
    }
  }

  return latest;
}

/**
 * Find the most recent auto-shipped `cta.ship-it` activity in a thread so
 * watching clients can trigger a one-shot rocket celebration when Agent mode
 * auto-ships live.
 */
export interface ShipItActivityLike {
  readonly id: string;
  readonly kind: string;
  readonly summary?: string | undefined;
  readonly payload?: unknown;
  readonly createdAt: string;
  readonly sequence?: number | undefined;
}

export function findLatestAutoShippedCta(
  activities: ReadonlyArray<ShipItActivityLike>,
): ShipItCtaItem | null {
  let latest: ShipItCtaItem | null = null;
  for (const activity of activities) {
    const parsed = parseShipItCtaActivity(activity);
    if (!parsed || !parsed.autoShipped) continue;
    if (latest === null || compareCtaRecency(latest, parsed) <= 0) {
      latest = parsed;
    }
  }
  return latest;
}

export interface AutoShipActivityHighWater {
  readonly maxSequence: number | null;
  readonly maxCreatedAtMs: number | null;
}

export interface AutoShipCelebrationTracker {
  readonly threadKey: string | null;
  readonly seeded: boolean;
  readonly seenIds: ReadonlySet<string>;
  readonly highWater: AutoShipActivityHighWater | null;
}

export function createAutoShipCelebrationTracker(
  threadKey: string | null = null,
): AutoShipCelebrationTracker {
  return {
    threadKey,
    seeded: false,
    seenIds: new Set<string>(),
    highWater: null,
  };
}

function computeActivityHighWater(
  activities: ReadonlyArray<ShipItActivityLike>,
): AutoShipActivityHighWater | null {
  if (activities.length === 0) return null;
  let maxSequence: number | null = null;
  let maxCreatedAtMs: number | null = null;
  for (const activity of activities) {
    if (activity.sequence !== undefined) {
      maxSequence =
        maxSequence === null ? activity.sequence : Math.max(maxSequence, activity.sequence);
    }
    const createdMs = Date.parse(activity.createdAt);
    if (Number.isFinite(createdMs)) {
      maxCreatedAtMs = maxCreatedAtMs === null ? createdMs : Math.max(maxCreatedAtMs, createdMs);
    }
  }
  return maxSequence !== null || maxCreatedAtMs !== null ? { maxSequence, maxCreatedAtMs } : null;
}

function mergeActivityHighWater(
  left: AutoShipActivityHighWater | null,
  right: AutoShipActivityHighWater | null,
): AutoShipActivityHighWater | null {
  if (left === null) return right;
  if (right === null) return left;
  const maxSequence =
    left.maxSequence === null
      ? right.maxSequence
      : right.maxSequence === null
        ? left.maxSequence
        : Math.max(left.maxSequence, right.maxSequence);
  const maxCreatedAtMs =
    left.maxCreatedAtMs === null
      ? right.maxCreatedAtMs
      : right.maxCreatedAtMs === null
        ? left.maxCreatedAtMs
        : Math.max(left.maxCreatedAtMs, right.maxCreatedAtMs);
  return { maxSequence, maxCreatedAtMs };
}

function isAutoShipStrictlyNewerThanHighWater(
  cta: ShipItCtaItem,
  highWater: AutoShipActivityHighWater | null,
): boolean {
  // Seeded on a thread with zero prior activities: the first live auto-ship is strictly newer.
  if (highWater === null) return true;
  if (cta.sequence !== undefined && highWater.maxSequence !== null) {
    return cta.sequence > highWater.maxSequence;
  }
  const ctaCreatedMs = Date.parse(cta.createdAt);
  if (Number.isFinite(ctaCreatedMs) && highWater.maxCreatedAtMs !== null) {
    return ctaCreatedMs > highWater.maxCreatedAtMs;
  }
  return false;
}

/**
 * Pure server-order tracker for live Agent-mode auto-ship rocket celebrations.
 *
 * Uses only server-side activity sequence/timestamp high-water marks (never
 * comparing client `Date.now()` against server timestamps) and resets whenever
 * the thread switches or re-enters a loading/syncing phase, preventing false
 * replays across cached thread switches, reconnect catch-up, and history
 * pagination.
 */
export function advanceAutoShipCelebrationTracker(
  tracker: AutoShipCelebrationTracker,
  input: {
    readonly threadKey: string | null;
    readonly ready: boolean;
    readonly activities: ReadonlyArray<ShipItActivityLike>;
  },
): {
  readonly tracker: AutoShipCelebrationTracker;
  readonly triggerCta: ShipItCtaItem | null;
} {
  if (input.threadKey === null || !input.ready || tracker.threadKey !== input.threadKey) {
    const reset = createAutoShipCelebrationTracker(input.threadKey);
    if (input.threadKey === null || !input.ready) {
      return { tracker: reset, triggerCta: null };
    }
    return advanceAutoShipCelebrationTracker(reset, input);
  }

  const currentHighWater = computeActivityHighWater(input.activities);
  if (!tracker.seeded) {
    const seenIds = new Set<string>();
    for (const activity of input.activities) {
      const parsed = parseShipItCtaActivity(activity);
      if (parsed?.autoShipped) {
        seenIds.add(parsed.ctaId);
      }
    }
    return {
      tracker: {
        threadKey: input.threadKey,
        seeded: true,
        seenIds,
        highWater: currentHighWater,
      },
      triggerCta: null,
    };
  }

  const latest = findLatestAutoShippedCta(input.activities);
  const nextHighWater = mergeActivityHighWater(tracker.highWater, currentHighWater);
  const shouldTrigger =
    latest !== null &&
    !tracker.seenIds.has(latest.ctaId) &&
    isAutoShipStrictlyNewerThanHighWater(latest, tracker.highWater);

  const nextSeenIds = new Set(tracker.seenIds);
  for (const activity of input.activities) {
    const parsed = parseShipItCtaActivity(activity);
    if (parsed?.autoShipped) {
      nextSeenIds.add(parsed.ctaId);
    }
  }

  return {
    tracker: {
      threadKey: input.threadKey,
      seeded: true,
      seenIds: nextSeenIds,
      highWater: nextHighWater,
    },
    triggerCta: shouldTrigger ? latest : null,
  };
}
