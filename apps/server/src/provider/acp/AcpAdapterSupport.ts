import {
  type ProviderApprovalDecision,
  type ProviderDriverKind,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";

import {
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  type ProviderAdapterError,
} from "../Errors.ts";
const isAcpProcessExitedError = Schema.is(EffectAcpErrors.AcpProcessExitedError);
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

export const MAX_RETAINED_ACP_TURNS = 128;
export const MAX_ACP_SESSION_TRACKER_ENTRIES = 512;

export function summarizeAcpPromptPartsForHistory(
  promptParts: ReadonlyArray<EffectAcpSchema.ContentBlock>,
): ReadonlyArray<Record<string, unknown>> {
  return promptParts.map((part) => {
    if (part.type === "image" || part.type === "audio") {
      return {
        type: part.type,
        mimeType: part.mimeType,
        byteLength: Buffer.byteLength(part.data, "base64"),
      };
    }
    return part as unknown as Record<string, unknown>;
  });
}

export function appendBoundedAcpTurnItem(
  turns: Array<{ id: TurnId; items: Array<unknown> }>,
  turnId: TurnId,
  promptParts: ReadonlyArray<EffectAcpSchema.ContentBlock>,
  result: EffectAcpSchema.PromptResponse,
  maxTurns: number = MAX_RETAINED_ACP_TURNS,
): void {
  const item = {
    prompt: summarizeAcpPromptPartsForHistory(promptParts),
    result,
  };
  const existing = turns.find((turn) => turn.id === turnId);
  if (existing) {
    existing.items.push(item);
  } else {
    turns.push({ id: turnId, items: [item] });
    if (turns.length > maxTurns) {
      turns.splice(0, turns.length - maxTurns);
    }
  }
}

export function addBoundedSetEntry<T>(
  set: Set<T>,
  value: T,
  maxSize: number = MAX_ACP_SESSION_TRACKER_ENTRIES,
): void {
  if (set.has(value)) {
    set.delete(value);
  }
  set.add(value);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number = MAX_ACP_SESSION_TRACKER_ENTRIES,
): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function mapAcpToAdapterError(
  provider: ProviderDriverKind,
  threadId: ThreadId,
  method: string,
  error: EffectAcpErrors.AcpError,
): ProviderAdapterError {
  if (isAcpProcessExitedError(error)) {
    return new ProviderAdapterSessionClosedError({
      provider,
      threadId,
      cause: error,
    });
  }
  if (isAcpRequestError(error)) {
    return new ProviderAdapterRequestError({
      provider,
      method,
      detail: error.message,
      cause: error,
    });
  }
  return new ProviderAdapterRequestError({
    provider,
    method,
    detail: error.message,
    cause: error,
  });
}

export function acpPermissionOutcome(decision: ProviderApprovalDecision): string {
  switch (decision) {
    case "acceptForSession":
      return "allow-always";
    case "accept":
      return "allow-once";
    case "decline":
    default:
      return "reject-once";
  }
}
