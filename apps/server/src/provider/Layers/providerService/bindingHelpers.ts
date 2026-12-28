/**
 * Pure binding payload codecs, validation helpers, resume cursor utilities,
 * and runtime event correlation for `ProviderService`.
 *
 * @module providerService/bindingHelpers
 */
import { isSharedCursor } from "../sharedConversationProtocol.ts";
import * as NodeCrypto from "node:crypto";

import {
  ModelSelection,
  NonNegativeInt,
  ProviderPendingContextRecovery,
  ThreadId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderSession,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

import { ProviderAdapterRequestError, ProviderValidationError } from "../../Errors.ts";
import type * as ProviderService from "../../Services/ProviderService.ts";
import type * as ProviderSessionDirectory from "../../Services/ProviderSessionDirectory.ts";
import { type EventNdjsonLogger } from "../EventNdjsonLogger.ts";

const isModelSelection = Schema.is(ModelSelection);
const isProviderAdapterRequestError = Schema.is(ProviderAdapterRequestError);
const isProviderPendingContextRecovery = Schema.is(ProviderPendingContextRecovery);
const isSessionGenerationPayload = Schema.is(Schema.Struct({ sessionGeneration: Schema.String }));

export function isLocalProviderResumeTimeout(error: unknown): boolean {
  return (
    isProviderAdapterRequestError(error) &&
    error.failureKind === "local-control-timeout" &&
    error.method === "thread/resume"
  );
}

export function causeContainsLocalProviderResumeTimeout(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some(
    (reason) => Cause.isFailReason(reason) && isLocalProviderResumeTimeout(reason.error),
  );
}

export function pendingContextRecoveryIdentityMatches(
  left: ProviderPendingContextRecovery,
  right: ProviderPendingContextRecovery,
): boolean {
  return (
    left.version === right.version &&
    left.kind === right.kind &&
    left.providerInstanceId === right.providerInstanceId &&
    left.createdAt === right.createdAt
  );
}

export function pendingContextRecoveriesMatch(
  left: ProviderPendingContextRecovery,
  right: ProviderPendingContextRecovery,
): boolean {
  return (
    pendingContextRecoveryIdentityMatches(left, right) &&
    left.sourceMessageId === right.sourceMessageId
  );
}

export function forkResumeCursor(
  provider: ProviderDriverKind,
  value: unknown,
): unknown | undefined {
  if (isSharedCursor(value)) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const cursor = value as Record<string, unknown>;
  switch (provider) {
    case "claudeAgent":
      return { ...cursor, forkSession: true };
    case "codex":
    case "opencode":
    case "cursor":
    case "grok":
      return { ...cursor, fork: true };
    default:
      return undefined;
  }
}

export function isPendingForkResumeCursor(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const cursor = value as Record<string, unknown>;
  return cursor.fork === true || cursor.forkSession === true;
}

function resumeCursorSessionId(cursor: unknown): string | undefined {
  if (typeof cursor === "string") {
    const trimmed = cursor.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) {
    return undefined;
  }
  const record = cursor as Record<string, unknown>;
  for (const key of ["sessionId", "conversationId", "threadId"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

/**
 * Detects adapters (such as OpenCode or Muse) that catch a stale resume cursor
 * internally and silently fall back to starting a brand-new empty session with
 * a different native session ID.
 */
export function resumeChangedSessionId(requestedCursor: unknown, returnedCursor: unknown): boolean {
  if (isPendingForkResumeCursor(requestedCursor)) return false;
  const requestedId = resumeCursorSessionId(requestedCursor);
  const returnedId = resumeCursorSessionId(returnedCursor);
  return requestedId !== undefined && returnedId !== undefined && requestedId !== returnedId;
}

/**
 * Hook for tests that want to override the canonical event logger pulled
 * from `ProviderEventLoggers`. Production wiring leaves this undefined and
 * reads the logger off the tag.
 */
export interface ProviderServiceLiveOptions {
  readonly canonicalEventLogger?: EventNdjsonLogger;
}

export type ProviderServiceMethod<Name extends keyof ProviderService.ProviderService["Service"]> =
  ProviderService.ProviderService["Service"][Name];

export const ProviderRollbackConversationInput = Schema.Struct({
  threadId: ThreadId,
  numTurns: NonNegativeInt,
});

export function toValidationError(
  operation: string,
  issue: string,
  cause?: unknown,
): ProviderValidationError {
  return new ProviderValidationError({
    operation,
    issue,
    ...(cause !== undefined ? { cause } : {}),
  });
}

export const decodeInputOrValidationError = <S extends Schema.Top>(input: {
  readonly operation: string;
  readonly schema: S;
  readonly payload: unknown;
}) => {
  const decodeProviderRequestInput = Schema.decodeUnknownEffect(input.schema);
  return decodeProviderRequestInput(input.payload).pipe(
    Effect.mapError(
      (schemaError) =>
        new ProviderValidationError({
          operation: input.operation,
          issue: SchemaIssue.makeFormatterDefault()(schemaError.issue),
          cause: schemaError,
        }),
    ),
  );
};

export function toRuntimeStatus(
  session: ProviderSession,
): "starting" | "running" | "stopped" | "error" {
  switch (session.status) {
    case "connecting":
      return "starting";
    case "error":
      return "error";
    case "closed":
      return "stopped";
    case "ready":
    case "running":
    default:
      return "running";
  }
}

export interface SessionRuntimePayloadExtra {
  readonly scratchDir?: string | null;
  readonly modelSelection?: unknown;
  readonly lastRuntimeEvent?: string;
  readonly lastRuntimeEventAt?: string;
  readonly clearPendingContextRecovery?: boolean;
  readonly sessionGeneration?: string;
  readonly sollaIntroducedProviders?: ReadonlyArray<string>;
  readonly sollaInstructionHashesByProvider?: Record<string, string>;
  readonly sollaGlobalRulesHashesByProvider?: Record<string, string>;
  readonly sollaKnownToolsByProvider?: Record<string, ReadonlyArray<string>>;
}

export function toRuntimePayloadFromSession(
  session: ProviderSession,
  extra?: SessionRuntimePayloadExtra,
): Record<string, unknown> {
  return {
    cwd: session.cwd ?? null,
    ...(extra?.scratchDir !== undefined ? { scratchDir: extra.scratchDir } : {}),
    model: session.model ?? null,
    activeTurnId: session.activeTurnId ?? null,
    lastError: session.lastError ?? null,
    ...(session.pendingContextRecovery !== undefined
      ? { pendingContextRecovery: session.pendingContextRecovery }
      : extra?.clearPendingContextRecovery === true
        ? { pendingContextRecovery: null }
        : {}),
    ...(extra?.modelSelection !== undefined ? { modelSelection: extra.modelSelection } : {}),
    ...(extra?.lastRuntimeEvent !== undefined ? { lastRuntimeEvent: extra.lastRuntimeEvent } : {}),
    ...(extra?.lastRuntimeEventAt !== undefined
      ? { lastRuntimeEventAt: extra.lastRuntimeEventAt }
      : {}),
    ...(extra?.sessionGeneration !== undefined
      ? { sessionGeneration: extra.sessionGeneration }
      : {}),
    ...(extra?.sollaIntroducedProviders !== undefined
      ? { sollaIntroducedProviders: extra.sollaIntroducedProviders }
      : {}),
    ...(extra?.sollaInstructionHashesByProvider !== undefined
      ? { sollaInstructionHashesByProvider: extra.sollaInstructionHashesByProvider }
      : {}),
    ...(extra?.sollaGlobalRulesHashesByProvider !== undefined
      ? { sollaGlobalRulesHashesByProvider: extra.sollaGlobalRulesHashesByProvider }
      : {}),
    ...(extra?.sollaKnownToolsByProvider !== undefined
      ? { sollaKnownToolsByProvider: extra.sollaKnownToolsByProvider }
      : {}),
  };
}

export function readSessionGeneration(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
): string | null {
  if (!isSessionGenerationPayload(runtimePayload)) return null;
  const generation = runtimePayload.sessionGeneration.trim();
  return generation.length > 0 ? generation : null;
}

export function readPersistedModelSelection(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
): ModelSelection | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const raw = "modelSelection" in runtimePayload ? runtimePayload.modelSelection : undefined;
  return isModelSelection(raw) ? raw : undefined;
}

export function readPersistedCwd(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
): string | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const rawCwd = "cwd" in runtimePayload ? runtimePayload.cwd : undefined;
  if (typeof rawCwd !== "string") return undefined;
  const trimmed = rawCwd.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function readPersistedScratchDir(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
): string | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const raw = "scratchDir" in runtimePayload ? runtimePayload.scratchDir : undefined;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Whether this thread's provider session has been sent side-chat context. */
export function readSideChatContextSent(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
): boolean {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return false;
  }
  return "sideChatContextSent" in runtimePayload && runtimePayload.sideChatContextSent === true;
}

/** Provider instances whose active session on this thread already received Solla's initialization. */
export function readSollaIntroducedProviders(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
): ReadonlyArray<string> {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return [];
  }
  const raw =
    "sollaIntroducedProviders" in runtimePayload
      ? runtimePayload.sollaIntroducedProviders
      : undefined;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      seen.add(entry.trim());
    }
  }
  return [...seen];
}

export function hasSollaIntroducedProvider(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
  providerInstanceId: ProviderInstanceId,
): boolean {
  return readSollaIntroducedProviders(runtimePayload).includes(String(providerInstanceId));
}

export function addSollaIntroducedProvider(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
  providerInstanceId: ProviderInstanceId,
): ReadonlyArray<string> {
  const current = readSollaIntroducedProviders(runtimePayload);
  const key = String(providerInstanceId);
  return current.includes(key) ? current : [...current, key];
}

export function sollaSystemPromptHash(instructions: string): string {
  return NodeCrypto.createHash("sha256").update(instructions).digest("hex").slice(0, 16);
}

/**
 * Per-provider-instance fingerprint of Solla's standing system instructions
 * last delivered to each active session on this thread, so updates to the
 * system prompt are re-delivered once without repeating them on every message.
 */
export function readSollaInstructionHashesByProvider(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
): Record<string, string> {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return {};
  }
  const raw =
    "sollaInstructionHashesByProvider" in runtimePayload
      ? runtimePayload.sollaInstructionHashesByProvider
      : undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const trimmedKey = key.trim();
    if (trimmedKey.length === 0 || typeof value !== "string" || value.trim().length === 0) continue;
    result[trimmedKey] = value.trim();
  }
  return result;
}

export function readSollaInstructionHashForProvider(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
  providerInstanceId: ProviderInstanceId,
): string | undefined {
  return readSollaInstructionHashesByProvider(runtimePayload)[String(providerInstanceId)];
}

export function withSollaInstructionHashForProvider(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
  providerInstanceId: ProviderInstanceId,
  hash: string,
): Record<string, string> {
  return {
    ...readSollaInstructionHashesByProvider(runtimePayload),
    [String(providerInstanceId)]: hash,
  };
}

/**
 * Per-provider-instance fingerprint of the global standing rules last
 * delivered to each active session on this thread, so changes are delivered
 * once across every provider without repeating them on unchanged turns.
 */
export function readSollaGlobalRulesHashesByProvider(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
): Record<string, string> {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return {};
  }
  const raw =
    "sollaGlobalRulesHashesByProvider" in runtimePayload
      ? runtimePayload.sollaGlobalRulesHashesByProvider
      : undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const trimmedKey = key.trim();
    if (trimmedKey.length === 0 || typeof value !== "string" || value.trim().length === 0) continue;
    result[trimmedKey] = value.trim();
  }
  return result;
}

export function readSollaGlobalRulesHashForProvider(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
  providerInstanceId: ProviderInstanceId,
): string | undefined {
  return readSollaGlobalRulesHashesByProvider(runtimePayload)[String(providerInstanceId)];
}

export function withSollaGlobalRulesHashForProvider(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
  providerInstanceId: ProviderInstanceId,
  hash: string,
): Record<string, string> {
  return {
    ...readSollaGlobalRulesHashesByProvider(runtimePayload),
    [String(providerInstanceId)]: hash,
  };
}

export function withoutSollaGlobalRulesHashForProvider(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
  providerInstanceId: ProviderInstanceId,
): Record<string, string> {
  const current = readSollaGlobalRulesHashesByProvider(runtimePayload);
  const key = String(providerInstanceId);
  if (!(key in current)) return current;
  const next = { ...current };
  delete next[key];
  return next;
}

export function normalizeToolNamesList(raw: ReadonlyArray<unknown>): ReadonlyArray<string> {
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed.length > 0) seen.add(trimmed);
    }
  }
  return [...seen].toSorted();
}

export function sameToolNameList(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((name, index) => name === b[index]);
}

/**
 * Per-provider-instance snapshot of Solla MCP tool names known to each active
 * session on this thread (recorded on initial turn, handoff, or tool update).
 */
export function readSollaKnownToolsByProvider(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
): Record<string, ReadonlyArray<string>> {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return {};
  }
  const raw =
    "sollaKnownToolsByProvider" in runtimePayload
      ? runtimePayload.sollaKnownToolsByProvider
      : undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, ReadonlyArray<string>> = {};
  for (const [key, value] of Object.entries(raw)) {
    const trimmedKey = key.trim();
    if (trimmedKey.length === 0 || !Array.isArray(value)) continue;
    result[trimmedKey] = normalizeToolNamesList(value);
  }
  return result;
}

export function readSollaKnownToolsForProvider(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
  providerInstanceId: ProviderInstanceId,
): ReadonlyArray<string> | undefined {
  return readSollaKnownToolsByProvider(runtimePayload)[String(providerInstanceId)];
}

export function withSollaKnownToolsForProvider(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
  providerInstanceId: ProviderInstanceId,
  toolNames: ReadonlyArray<string>,
): Record<string, ReadonlyArray<string>> {
  return {
    ...readSollaKnownToolsByProvider(runtimePayload),
    [String(providerInstanceId)]: normalizeToolNamesList(toolNames),
  };
}

export function withoutSollaKnownToolsForProvider(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
  providerInstanceId: ProviderInstanceId,
): Record<string, ReadonlyArray<string>> {
  const current = readSollaKnownToolsByProvider(runtimePayload);
  const key = String(providerInstanceId);
  if (!(key in current)) return current;
  const next = { ...current };
  delete next[key];
  return next;
}

export function readPendingContextRecovery(
  runtimePayload: ProviderSessionDirectory.ProviderRuntimeBinding["runtimePayload"],
  expectedProviderInstanceId?: ProviderInstanceId,
): ProviderPendingContextRecovery | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object" || Array.isArray(runtimePayload)) {
    return undefined;
  }
  const raw =
    "pendingContextRecovery" in runtimePayload ? runtimePayload.pendingContextRecovery : undefined;
  if (!isProviderPendingContextRecovery(raw)) return undefined;
  if (
    expectedProviderInstanceId !== undefined &&
    raw.providerInstanceId !== expectedProviderInstanceId
  ) {
    return undefined;
  }
  return raw;
}

export const dieOnMissingBindingInstanceId = (
  operation: string,
  payload: {
    readonly providerInstanceId?: ProviderInstanceId | undefined;
    readonly provider?: ProviderDriverKind | undefined;
  },
): ProviderInstanceId => {
  if (payload.providerInstanceId !== undefined) {
    return payload.providerInstanceId;
  }
  throw new Error(
    payload.provider
      ? `${operation}: provider instance id is required for provider '${payload.provider}'.`
      : `${operation}: provider instance id is required.`,
  );
};

export const correlateRuntimeEventWithInstance = (
  source: {
    readonly instanceId: ProviderInstanceId;
    readonly provider: ProviderDriverKind;
  },
  event: ProviderRuntimeEvent,
): ProviderRuntimeEvent => {
  if (event.provider !== source.provider) {
    throw new Error(
      `ProviderService.streamEvents: provider instance '${source.instanceId}' is backed by driver '${source.provider}' but emitted driver '${event.provider}'.`,
    );
  }
  if (event.providerInstanceId !== undefined && event.providerInstanceId !== source.instanceId) {
    throw new Error(
      `ProviderService.streamEvents: provider instance '${source.instanceId}' emitted event for instance '${event.providerInstanceId}'.`,
    );
  }
  return { ...event, providerInstanceId: source.instanceId };
};
