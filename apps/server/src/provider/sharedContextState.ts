// @effect-diagnostics nodeBuiltinImport:off - Deterministic short policy version hashing.
import * as NodeCrypto from "node:crypto";
import { isVibeReviewThreadId, type ThreadId, type TurnId } from "@t3tools/contracts";

import { SharedRepeatedText } from "./sharedRepeatedText.ts";
import type { SharedMessageRole } from "./sharedRequestGoal.ts";
import { SharedWorkMemory, type SharedWork, type SharedWorkEnding } from "./sharedWorkMemory.ts";

export interface SharedRequestImageRef {
  readonly position: number;
  readonly attachmentId: string;
  readonly messageId?: string | undefined;
  readonly name: string;
  readonly mimeType: string;
  readonly path: string;
}

export interface SharedRequestReceiptRef {
  readonly kind: string;
  readonly toolName: string;
  readonly receiptId: string;
  readonly summary: string;
  readonly recordedAt: number;
  /** Earned by an earlier request of this chat, so it says nothing about the current one. */
  readonly earlier?: boolean | undefined;
}

export interface ActiveSharedRequestRecord {
  readonly chatId: ThreadId;
  readonly requestId: TurnId;
  /** The request whose unfinished work this one took over. Its late receipts still count. */
  readonly continues?: TurnId | undefined;
  readonly workingDirectory: string;
  readonly mode: string;
  readonly isReview: boolean;
  readonly seq: number;
  readonly originalIntent: string;
  readonly latestSteering: ReadonlyArray<string>;
  readonly constraints: ReadonlyArray<string>;
  readonly decisions: ReadonlyArray<string>;
  readonly pendingWork: string | null;
  readonly receipts: ReadonlyArray<SharedRequestReceiptRef>;
  readonly images: ReadonlyArray<SharedRequestImageRef>;
  readonly parked: boolean;
  readonly waitSummary: string | null;
  readonly unknownOutcome: boolean;
  readonly unknownOutcomeReason: string | null;
  readonly summaryFailed: boolean;
  readonly updatedAt: number;
}

export interface CompactRecoveryRequestEntry {
  readonly chatId: ThreadId;
  readonly requestId: TurnId;
  readonly workingDirectory: string;
  readonly mode: string;
  readonly isReview: boolean;
  readonly seq: number;
  readonly originalIntent: string;
  readonly latestSteering?: ReadonlyArray<string> | undefined;
  readonly constraints?: ReadonlyArray<string> | undefined;
  readonly decisions?: ReadonlyArray<string> | undefined;
  readonly pendingWork?: string | undefined;
  readonly visualProgress?: string | undefined;
  readonly receipts?:
    | ReadonlyArray<{
        readonly kind: string;
        readonly toolName: string;
        readonly receiptId: string;
        readonly summary: string;
      }>
    | undefined;
  /** Submissions an earlier request of this chat made. They never complete this one. */
  readonly earlierReceipts?:
    | ReadonlyArray<{
        readonly toolName: string;
        readonly receiptId: string;
        readonly summary: string;
      }>
    | undefined;
  readonly images?:
    | ReadonlyArray<{
        readonly position: number;
        readonly attachmentId: string;
        readonly messageId?: string | undefined;
        readonly mimeType: string;
        readonly path: string;
      }>
    | undefined;
  readonly parked?: boolean | undefined;
  readonly waitSummary?: string | undefined;
  readonly reconcileBeforeRetry?: string | undefined;
}

export type SharedProtocolInvalidationReason =
  | "fresh_session"
  | "unconfirmed_delivery"
  | "restart"
  | "policy_or_tool_change"
  | "provider_or_model_switch"
  | "compaction"
  | "review_rules_needed"
  | "recovery";

export interface SharedHostProtocolState {
  readonly hostSessionId: ThreadId | null;
  readonly generation: number;
  readonly installedPolicyVersion: string | null;
  readonly reviewRulesInstalled: boolean;
  readonly confirmedByHostReply: boolean;
  readonly invalidatedReason: SharedProtocolInvalidationReason | null;
}

const MAX_INTENT_CHARS = 1_200;
const MAX_STEERING_ITEMS = 4;
const MAX_STEERING_ITEM_CHARS = 480;
const MAX_CONSTRAINTS = 8;
const MAX_DECISIONS = 6;
const MAX_ITEM_CHARS = 240;
const MAX_RECEIPTS = 8;
const MAX_IMAGES = 32;

const STOPPED_REASON =
  "This work was stopped before it finished. Check what already happened before continuing.";

/** A receipt that settles its own request: the work was handed in, or a person has to answer. */
export function isSettlingReceipt(
  receipt: Pick<SharedRequestReceiptRef, "kind" | "earlier">,
): boolean {
  return (
    !receipt.earlier &&
    (receipt.kind === "recorded_submission" || receipt.kind.startsWith("pending_"))
  );
}

function hasOwnSubmission(record: ActiveSharedRequestRecord): boolean {
  return record.receipts.some(
    (receipt) => receipt.kind === "recorded_submission" && !receipt.earlier,
  );
}

/** Submissions stay useful as history. Everything else about a past request is noise. */
function asEarlierReceipts(
  receipts: ReadonlyArray<SharedRequestReceiptRef>,
): ReadonlyArray<SharedRequestReceiptRef> {
  return receipts
    .filter((receipt) => receipt.kind === "recorded_submission")
    .map((receipt) => ({ ...receipt, earlier: true }));
}

/** Keeps the newest note and image status, so neither can push out an action's receipt. */
function withReceipt(
  receipts: ReadonlyArray<SharedRequestReceiptRef>,
  incoming: SharedRequestReceiptRef,
): ReadonlyArray<SharedRequestReceiptRef> {
  if (
    receipts.some(
      (receipt) =>
        !receipt.earlier &&
        receipt.receiptId === incoming.receiptId &&
        receipt.toolName === incoming.toolName,
    )
  ) {
    return receipts;
  }
  const all = [...receipts, incoming];
  const newest = (kind: string) => all.filter((receipt) => receipt.kind === kind).slice(-1);
  return [
    ...all
      .filter(({ kind }) => kind !== "visual_progress" && kind !== "progress_note")
      .slice(-MAX_RECEIPTS),
    ...newest("progress_note"),
    ...newest("visual_progress"),
  ];
}

/** Adds images after the ones already there, keeping each one's position. */
function withImages(
  images: ReadonlyArray<SharedRequestImageRef>,
  incoming: ReadonlyArray<SharedRequestImageRef>,
): ReadonlyArray<SharedRequestImageRef> {
  let position = images.at(-1)?.position ?? 0;
  return [...images, ...incoming.map((image) => ({ ...image, position: ++position }))].slice(
    -MAX_IMAGES,
  );
}

function clipCompact(text: string, maxChars: number): string {
  const normalized = text.replaceAll(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function extractCompactSummaryLines(
  text: string,
  maxChars: number,
  customSummarizer?: ((text: string) => string) | undefined,
): { readonly summary: string; readonly failed: boolean } {
  if (customSummarizer) {
    try {
      const produced = customSummarizer(text);
      if (typeof produced === "string" && produced.trim().length > 0) {
        return { summary: clipCompact(produced, maxChars), failed: false };
      }
      return { summary: clipCompact(text, maxChars), failed: true };
    } catch {
      return { summary: clipCompact(text, maxChars), failed: true };
    }
  }
  return { summary: clipCompact(text, maxChars), failed: false };
}

function extractConstraintsFromText(text: string): ReadonlyArray<string> {
  const found: string[] = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.length > 320) continue;
    const strippedBullet = line.replace(/^(?:[-*•]|\d+[.)])\s+/u, "");
    const isDirectConstraint =
      /^(?:constraint|rule|never|must|do not|don't|keep|avoid|only)\b/iu.test(strippedBullet);
    const isRequirementBullet =
      strippedBullet !== line &&
      /\b(?:must|should|verify|tests?|ensure|confirm|never|keep|do not|don't|avoid|only|require|preserve|accept|complete)\b/iu.test(
        strippedBullet,
      );
    if (isDirectConstraint || isRequirementBullet) {
      found.push(clipCompact(strippedBullet, MAX_ITEM_CHARS));
      if (found.length >= MAX_CONSTRAINTS) break;
    }
  }
  return found;
}

function appendBoundedUnique(
  existing: ReadonlyArray<string>,
  incoming: ReadonlyArray<string>,
  maxItems: number,
): ReadonlyArray<string> {
  if (incoming.length === 0) return existing;
  const next = [...existing];
  for (const entry of incoming) {
    const cleaned = clipCompact(entry, MAX_ITEM_CHARS);
    if (!cleaned || next.includes(cleaned)) continue;
    next.push(cleaned);
  }
  return next.length > maxItems ? next.slice(next.length - maxItems) : next;
}

export function computeSharedPolicyVersion(parts: ReadonlyArray<string>): string {
  const hash = NodeCrypto.createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

/**
 * What a chat's new request takes from the one before it.
 *
 * - A message that carries on, or the same goal sent again after a failure, takes everything.
 *   Its predecessor's submissions stay its own unless that request had already finished.
 * - A new goal takes nothing from finished or stopped work. After a failure it keeps the limits
 *   the person set and what is unknown, and sees earlier submissions as earlier.
 */
function carryOver(
  prior: SharedWork | undefined,
  role: SharedMessageRole,
  intent: string,
): Partial<ActiveSharedRequestRecord> | undefined {
  if (!prior) return undefined;
  const { ending, record } = prior;
  const unfinished = ending === "unfinished";
  if (role !== "goal" || (unfinished && intent === record.originalIntent)) {
    const sameRequest = role === "continue" || ending !== "finished";
    return {
      ...record,
      continues: record.requestId,
      receipts: sameRequest ? record.receipts : asEarlierReceipts(record.receipts),
    };
  }
  if (!unfinished) return undefined;
  return {
    constraints: record.constraints,
    receipts: asEarlierReceipts(record.receipts),
    unknownOutcome: record.unknownOutcome,
    unknownOutcomeReason: record.unknownOutcomeReason,
  };
}

export type SharedContextCheckpointEvent =
  | {
      readonly kind: "upsert";
      readonly record: ActiveSharedRequestRecord;
    }
  | {
      readonly kind: "delete";
      readonly chatId: ThreadId;
      readonly requestId?: TurnId | undefined;
    };

/**
 * Tracks confirmed protocol-rule installation per host session generation and
 * maintains a compact, strictly isolated active-request record per `(chatId, requestId)`
 * so follow-ups, handoffs, and recoveries never replay stale instructions or
 * completed sibling history.
 */
export class SharedContextState {
  private readonly onCheckpointChange?: ((event: SharedContextCheckpointEvent) => void) | undefined;

  /** Each chat's last request once it is no longer active. */
  private readonly workMemory: SharedWorkMemory;

  constructor(options?: {
    readonly onCheckpointChange?: ((event: SharedContextCheckpointEvent) => void) | undefined;
    readonly workMemory?: SharedWorkMemory | undefined;
  }) {
    this.onCheckpointChange = options?.onCheckpointChange;
    this.workMemory = options?.workMemory ?? new SharedWorkMemory();
  }
  private hostSessionId: ThreadId | null = null;
  private generation = 0;
  private installedPolicyVersion: string | null = null;
  private reviewRulesInstalled = false;
  private reviewRulesConfirmed = false;
  private confirmedByHostReply = false;
  private invalidatedReason: SharedProtocolInvalidationReason | null = "fresh_session";

  /** Lives and dies with the installed protocol: both are text the conversation holds. */
  readonly repeatedText = new SharedRepeatedText();

  /** Active records strictly keyed by exact `chatId`, verified against exact `requestId`. */
  private readonly activeRecords = new Map<ThreadId, ActiveSharedRequestRecord>();
  /** Chats whose latest request the host still has word for word. */
  private readonly heldByHost = new Set<ThreadId>();
  /** Monotonic per-chat snapshot seq to reject stale/out-of-order summary or recovery updates. */
  private readonly chatSeq = new Map<ThreadId, number>();

  getProtocolState(): SharedHostProtocolState {
    return {
      hostSessionId: this.hostSessionId,
      generation: this.generation,
      installedPolicyVersion: this.installedPolicyVersion,
      reviewRulesInstalled: this.reviewRulesInstalled,
      confirmedByHostReply: this.confirmedByHostReply,
      invalidatedReason: this.invalidatedReason,
    };
  }

  getActiveRecord(chatId: ThreadId, requestId?: TurnId): ActiveSharedRequestRecord | undefined {
    const record = this.activeRecords.get(chatId);
    if (!record) return undefined;
    if (requestId !== undefined && record.requestId !== requestId) return undefined;
    return record;
  }

  listActiveRecords(): ReadonlyArray<ActiveSharedRequestRecord> {
    return Array.from(this.activeRecords.values());
  }

  activeCount(): number {
    return this.activeRecords.size;
  }

  beginHostSession(
    hostSessionId: ThreadId,
    reason: SharedProtocolInvalidationReason = "fresh_session",
  ): number {
    this.hostSessionId = hostSessionId;
    this.generation += 1;
    this.installedPolicyVersion = null;
    this.reviewRulesInstalled = false;
    this.reviewRulesConfirmed = false;
    this.confirmedByHostReply = false;
    this.invalidatedReason = reason;
    this.heldByHost.clear();
    this.repeatedText.forget();
    return this.generation;
  }

  /** The host may have forgotten this chat's request, or never heard what it has to check. */
  owesRecord(chatId: ThreadId): boolean {
    return !this.heldByHost.has(chatId);
  }

  /** The host took a prompt that carries these chats' records or their whole request. */
  markRecordsSent(chatIds: Iterable<ThreadId>): void {
    for (const chatId of chatIds) this.heldByHost.add(chatId);
  }

  /** The host has none of the rules any more, as opposed to not having confirmed them. */
  hasLostProtocol(): boolean {
    return this.installedPolicyVersion === null;
  }

  invalidateProtocol(reason: SharedProtocolInvalidationReason): void {
    this.repeatedText.forget();
    this.confirmedByHostReply = false;
    this.reviewRulesConfirmed = false;
    this.invalidatedReason = reason;
    if (
      reason === "restart" ||
      reason === "provider_or_model_switch" ||
      reason === "compaction" ||
      reason === "policy_or_tool_change"
    ) {
      this.installedPolicyVersion = null;
      this.reviewRulesInstalled = false;
    }
    if (reason === "restart" || reason === "compaction") this.heldByHost.clear();
  }

  needsProtocolInstall(input: {
    readonly policyVersion: string;
    readonly requiresReviewRules: boolean;
  }): {
    readonly installBase: boolean;
    readonly installReview: boolean;
    readonly reason: SharedProtocolInvalidationReason | null;
  } {
    if (!this.hostSessionId || this.installedPolicyVersion === null) {
      return {
        installBase: true,
        installReview: input.requiresReviewRules,
        reason: this.invalidatedReason ?? "fresh_session",
      };
    }
    if (this.installedPolicyVersion !== input.policyVersion) {
      return {
        installBase: true,
        installReview: input.requiresReviewRules,
        reason: "policy_or_tool_change",
      };
    }
    if (!this.confirmedByHostReply) {
      return {
        installBase: true,
        installReview: input.requiresReviewRules,
        reason: this.invalidatedReason ?? "unconfirmed_delivery",
      };
    }
    if (input.requiresReviewRules && !this.reviewRulesConfirmed) {
      return {
        installBase: false,
        installReview: true,
        reason: this.reviewRulesInstalled ? "unconfirmed_delivery" : "review_rules_needed",
      };
    }
    return { installBase: false, installReview: false, reason: null };
  }

  markProtocolSent(input: {
    readonly policyVersion: string;
    readonly includedBase: boolean;
    readonly includedReview: boolean;
  }): void {
    if (input.includedBase) {
      this.installedPolicyVersion = input.policyVersion;
      this.reviewRulesInstalled = input.includedReview;
      this.reviewRulesConfirmed = false;
      // Remains unconfirmed until the host actually replies in this generation.
    } else if (input.includedReview) {
      this.reviewRulesInstalled = true;
      this.reviewRulesConfirmed = false;
    }
  }

  confirmHostSessionReply(hostSessionId: ThreadId): boolean {
    if (this.hostSessionId !== hostSessionId) return false;
    if (this.installedPolicyVersion === null) return false;
    this.confirmedByHostReply = true;
    if (this.reviewRulesInstalled) {
      this.reviewRulesConfirmed = true;
    }
    this.invalidatedReason = null;
    return true;
  }

  /** The work a new message from this chat would pick up. Undefined while a request is active. */
  priorWork(chatId: ThreadId): SharedWork | undefined {
    return this.activeRecords.has(chatId) ? undefined : this.workMemory.recall(chatId);
  }

  /**
   * Records a chat's new request, or a follow-up to its active one. A message that only carries
   * on ("continue", an answer) keeps the goal of the work before it; see {@link carryOver}.
   */
  upsertRequest(input: {
    readonly chatId: ThreadId;
    readonly requestId: TurnId;
    readonly workingDirectory: string;
    readonly mode: string;
    readonly message: string;
    /** What the message means for the work before it. Without one it is a new goal. */
    readonly role?: SharedMessageRole | undefined;
    readonly followUp: boolean;
    readonly images?: ReadonlyArray<SharedRequestImageRef> | undefined;
    /** Images of the work before this request that can still be read. Defaults to all of them. */
    readonly carriedImages?: ReadonlyArray<SharedRequestImageRef> | undefined;
    readonly timestamp: number;
    readonly summarizer?: ((text: string) => string) | undefined;
  }): ActiveSharedRequestRecord {
    const { chatId, message, role = "goal" } = input;
    const active = this.activeRecords.get(chatId);
    const existing = input.followUp && active?.requestId === input.requestId ? active : undefined;
    const prior = existing ? undefined : this.workMemory.recall(chatId);
    const nextSeq = Math.max(this.chatSeq.get(chatId) ?? 0, prior?.record.seq ?? 0) + 1;
    this.chatSeq.set(chatId, nextSeq);

    const summarized = extractCompactSummaryLines(
      message,
      existing ? MAX_STEERING_ITEM_CHARS : MAX_INTENT_CHARS,
      input.summarizer,
    );
    const carried = existing ?? carryOver(prior, role, summarized.summary);
    const keepsGoal = existing !== undefined || carried?.continues !== undefined;
    // The same goal sent again after a failure is not steering.
    const steer =
      keepsGoal && role !== "continue" && summarized.summary !== carried?.originalIntent
        ? clipCompact(summarized.summary, MAX_STEERING_ITEM_CHARS)
        : "";
    const steering = carried?.latestSteering ?? [];
    const record: ActiveSharedRequestRecord = {
      chatId,
      requestId: input.requestId,
      ...(carried?.continues ? { continues: carried.continues } : {}),
      workingDirectory: input.workingDirectory,
      mode: input.mode,
      isReview: isVibeReviewThreadId(chatId),
      seq: nextSeq,
      originalIntent: (keepsGoal && carried?.originalIntent) || summarized.summary,
      latestSteering: steer ? [...steering, steer].slice(-MAX_STEERING_ITEMS) : steering,
      constraints: appendBoundedUnique(
        carried?.constraints ?? [],
        role === "continue" ? [] : extractConstraintsFromText(message),
        MAX_CONSTRAINTS,
      ),
      decisions: carried?.decisions ?? [],
      pendingWork: carried?.pendingWork ?? null,
      // Whatever the chat was waiting for, the person has now written back.
      receipts: (carried?.receipts ?? []).filter(
        ({ kind }) => role === "continue" || !kind.startsWith("pending_"),
      ),
      images: withImages(
        carried?.images ? (existing?.images ?? input.carriedImages ?? carried.images) : [],
        input.images ?? [],
      ),
      parked: existing?.parked ?? false,
      waitSummary: carried?.waitSummary ?? null,
      unknownOutcome: carried?.unknownOutcome ?? false,
      unknownOutcomeReason: carried?.unknownOutcomeReason ?? null,
      summaryFailed: (existing?.summaryFailed ?? false) || summarized.failed,
      updatedAt: input.timestamp,
    };
    this.workMemory.forget(chatId);
    this.activeRecords.set(chatId, record);
    this.onCheckpointChange?.({ kind: "upsert", record });
    return record;
  }

  /**
   * Undoes {@link upsertRequest} for a request the provider refused, so the next attempt finds
   * the chat's work as it was.
   */
  dropRefusedRequest(chatId: ThreadId, requestId: TurnId, prior: SharedWork | undefined): void {
    const refused = this.activeRecords.get(chatId);
    if (refused?.requestId !== requestId) return;
    this.activeRecords.delete(chatId);
    if (prior?.ending !== "unfinished") {
      if (prior) this.workMemory.remember(prior);
      this.onCheckpointChange?.({ kind: "delete", chatId, requestId });
      return;
    }
    const seq = refused.seq + 1;
    this.chatSeq.set(chatId, seq);
    const record = { ...prior.record, seq, updatedAt: refused.updatedAt };
    this.workMemory.remember({ ending: "unfinished", record });
    this.onCheckpointChange?.({ kind: "upsert", record });
  }

  /** Forgets a chat that left shared mode, so its old work cannot come back later. */
  forgetChat(chatId: ThreadId): void {
    this.activeRecords.delete(chatId);
    this.workMemory.forget(chatId);
    this.onCheckpointChange?.({ kind: "delete", chatId });
  }

  /** Updates safe long-wait parking state for an active request. */
  setParkedState(
    chatId: ThreadId,
    requestId: TurnId,
    parked: boolean,
    waitSummary: string | null,
    timestamp: number,
  ): boolean {
    const current = this.activeRecords.get(chatId);
    if (!current || current.requestId !== requestId) return false;
    const nextSeq = current.seq + 1;
    this.chatSeq.set(chatId, nextSeq);
    const updated: ActiveSharedRequestRecord = {
      ...current,
      seq: nextSeq,
      parked,
      waitSummary: waitSummary === null ? null : clipCompact(waitSummary, MAX_ITEM_CHARS),
      updatedAt: timestamp,
    };
    this.activeRecords.set(chatId, updated);
    this.onCheckpointChange?.({ kind: "upsert", record: updated });
    return true;
  }

  /**
   * Hydrates compact per-chat checkpoints loaded from SQLite after a full
   * server restart so reconnecting chats restore prior pendingWork, receipts,
   * steering, and parked wait summaries with pre-retry reconciliation guidance.
   *
   * Never marks parked work complete, never clears recorded submissions, and
   * rejects stale persisted rows whose seq predates an already-newer chat seq.
   */
  hydrateRestartCheckpoints(
    records: ReadonlyArray<ActiveSharedRequestRecord>,
    options?: {
      readonly liveCommandChats?: ReadonlySet<ThreadId> | undefined;
    },
  ): number {
    let hydrated = 0;
    for (const record of records) {
      if (this.activeRecords.has(record.chatId)) continue;
      const existingSeq = this.chatSeq.get(record.chatId) ?? 0;
      // The chat may have worked on another account since this row was written.
      const remembered = this.workMemory.recall(record.chatId);
      if (
        existingSeq > record.seq ||
        (remembered && remembered.record.updatedAt >= record.updatedAt)
      ) {
        continue;
      }
      const hasRecordedSubmission = hasOwnSubmission(record);
      const hasLiveCommand = options?.liveCommandChats?.has(record.chatId) === true;
      const reconcileReason = hasRecordedSubmission
        ? record.unknownOutcomeReason
        : hasLiveCommand
          ? "Server restarted while a live command is still running; reconcile with the live process before retrying. Never repeat external actions, grant approvals, or mark parked work complete."
          : (record.unknownOutcomeReason ??
            "Server restarted before completion; reconcile receipts, live commands, and parked waits before retrying. Never repeat external actions, grant approvals, or mark parked work complete.");
      const checkpoint: ActiveSharedRequestRecord = {
        ...record,
        parked: false,
        unknownOutcome: !hasRecordedSubmission,
        unknownOutcomeReason: hasRecordedSubmission
          ? record.unknownOutcomeReason
          : clipCompact(
              reconcileReason ?? "Server restarted before completion; reconcile before retrying.",
              MAX_ITEM_CHARS,
            ),
      };
      this.chatSeq.set(record.chatId, Math.max(existingSeq, checkpoint.seq));
      this.workMemory.remember({ ending: "unfinished", record: checkpoint });
      hydrated += 1;
    }
    return hydrated;
  }

  /**
   * Preserves a compact checkpoint for an interrupted/disconnected request so
   * the next reconnection carries verified receipts and reconciliation guidance
   * instead of repeating work or dropping state.
   */
  recordDisconnectedCheckpoint(
    chatId: ThreadId,
    requestId: TurnId,
    reason: string,
    timestamp: number,
  ): boolean {
    const current = this.activeRecords.get(chatId);
    if (!current || current.requestId !== requestId) return false;
    const hasRecordedSubmission = hasOwnSubmission(current);
    const nextSeq = Math.max(this.chatSeq.get(chatId) ?? 0, current.seq) + 1;
    this.chatSeq.set(chatId, nextSeq);
    const checkpoint: ActiveSharedRequestRecord = {
      ...current,
      seq: nextSeq,
      parked: false,
      unknownOutcome: hasRecordedSubmission ? current.unknownOutcome : true,
      unknownOutcomeReason: hasRecordedSubmission
        ? current.unknownOutcomeReason
        : clipCompact(reason, MAX_ITEM_CHARS),
      updatedAt: timestamp,
    };
    this.activeRecords.delete(chatId);
    this.workMemory.remember({ ending: "unfinished", record: checkpoint });
    this.onCheckpointChange?.({ kind: "upsert", record: checkpoint });
    return true;
  }

  /**
   * Applies an updated compact record/summary ONLY if `(chatId, requestId)` matches
   * and `expectedSeq` is not stale (guarding against stale snapshots or failed summaries).
   */
  applyCompactUpdate(input: {
    readonly chatId: ThreadId;
    readonly requestId: TurnId;
    readonly expectedSeq?: number | undefined;
    readonly decision?: string | undefined;
    readonly constraint?: string | undefined;
    readonly pendingWork?: string | null | undefined;
    readonly receipt?: SharedRequestReceiptRef | undefined;
    readonly unknownOutcome?: boolean | undefined;
    readonly unknownOutcomeReason?: string | null | undefined;
    readonly timestamp: number;
  }): boolean {
    const current = this.activeRecords.get(input.chatId);
    if (!current || current.requestId !== input.requestId) return false;
    if (input.expectedSeq !== undefined && input.expectedSeq < current.seq) {
      // Stale snapshot: reject without mutating newer steering, decisions, or receipts.
      return false;
    }

    const nextSeq = current.seq + 1;
    this.chatSeq.set(input.chatId, nextSeq);

    // A recorded hand-in answers whatever was left open about how the request ended.
    const settled = input.receipt?.kind === "recorded_submission";
    const updated: ActiveSharedRequestRecord = {
      ...current,
      seq: nextSeq,
      decisions:
        input.decision !== undefined
          ? appendBoundedUnique(current.decisions, [input.decision], MAX_DECISIONS)
          : current.decisions,
      constraints:
        input.constraint !== undefined
          ? appendBoundedUnique(current.constraints, [input.constraint], MAX_CONSTRAINTS)
          : current.constraints,
      pendingWork:
        input.pendingWork !== undefined
          ? input.pendingWork === null
            ? null
            : clipCompact(input.pendingWork, MAX_ITEM_CHARS)
          : current.pendingWork,
      receipts: input.receipt ? withReceipt(current.receipts, input.receipt) : current.receipts,
      unknownOutcome: settled ? false : (input.unknownOutcome ?? current.unknownOutcome),
      unknownOutcomeReason: settled
        ? null
        : input.unknownOutcomeReason !== undefined
          ? input.unknownOutcomeReason === null
            ? null
            : clipCompact(input.unknownOutcomeReason, MAX_ITEM_CHARS)
          : current.unknownOutcomeReason,
      updatedAt: input.timestamp,
    };
    this.activeRecords.set(input.chatId, updated);
    this.onCheckpointChange?.({ kind: "upsert", record: updated });
    return true;
  }

  /**
   * Whether a tool call belongs to the chat's active request: the request that made it, or the
   * one that took over its work. Undefined means the caller cannot tell, null that nothing was
   * running when the call began.
   */
  ownsToolCall(chatId: ThreadId, requestId: TurnId | null | undefined): boolean {
    const record = this.activeRecords.get(chatId);
    if (!record || requestId === null) return false;
    return (
      requestId === undefined || requestId === record.requestId || requestId === record.continues
    );
  }

  /** Credits a tool's receipt to the request that made the call, even if it just ended. */
  recordToolReceipt(
    chatId: ThreadId,
    requestId: TurnId | null | undefined,
    receipt: SharedRequestReceiptRef,
  ): boolean {
    const active = this.activeRecords.get(chatId);
    if (active && this.ownsToolCall(chatId, requestId)) {
      return this.applyCompactUpdate({
        chatId,
        requestId: active.requestId,
        receipt,
        timestamp: receipt.recordedAt,
      });
    }
    const past = active ? undefined : this.workMemory.recall(chatId);
    if (!requestId || past?.record.requestId !== requestId) return false;
    const seq = past.record.seq + 1;
    this.chatSeq.set(chatId, Math.max(this.chatSeq.get(chatId) ?? 0, seq));
    const settled = receipt.kind === "recorded_submission";
    const record: ActiveSharedRequestRecord = {
      ...past.record,
      seq,
      receipts: withReceipt(past.record.receipts, receipt),
      ...(settled ? { unknownOutcome: false, unknownOutcomeReason: null } : {}),
      updatedAt: receipt.recordedAt,
    };
    this.workMemory.remember({ ending: past.ending, record });
    if (past.ending === "unfinished") this.onCheckpointChange?.({ kind: "upsert", record });
    return true;
  }

  /**
   * Marks active requests whose outcome became uncertain (e.g. host turn interrupted
   * mid-submit or mid-tool without a confirmed durable receipt) so recovery instructs
   * reconciliation before retrying any side-effecting call.
   */
  markUnknownOutcome(
    chatId: ThreadId,
    requestId: TurnId,
    reason: string,
    timestamp: number,
  ): boolean {
    const current = this.activeRecords.get(chatId);
    if (!current || current.requestId !== requestId) return false;
    // The host does not know what the interruption cost it, so its next prompt has to say it.
    this.heldByHost.delete(chatId);
    // If a terminal submission receipt is already recorded, outcome is KNOWN, not unknown.
    if (hasOwnSubmission(current)) return false;
    return this.applyCompactUpdate({
      chatId,
      requestId,
      unknownOutcome: true,
      unknownOutcomeReason: reason,
      timestamp,
    });
  }

  /**
   * Takes a finished or stopped request out of every future prompt. Only this chat saying to
   * carry on brings it back.
   */
  recordCompletedRequest(
    chatId: ThreadId,
    requestId?: TurnId,
    ending: Exclude<SharedWorkEnding, "unfinished"> = "finished",
  ): boolean {
    const record = this.activeRecords.get(chatId);
    if (!record || (requestId !== undefined && record.requestId !== requestId)) return false;
    this.activeRecords.delete(chatId);
    const unknown = ending === "stopped" && !hasOwnSubmission(record);
    this.workMemory.remember({
      ending,
      record: {
        ...record,
        parked: false,
        ...(ending === "finished" ? { pendingWork: null, waitSummary: null } : {}),
        unknownOutcome: unknown,
        unknownOutcomeReason: unknown ? STOPPED_REASON : null,
      },
    });
    this.onCheckpointChange?.({ kind: "delete", chatId, requestId: record.requestId });
    return true;
  }

  /**
   * Preserves all active in-flight records as disconnected checkpoints on
   * graceful host shutdown/restart without deleting durable checkpoints.
   */
  preserveAllActiveForRestart(
    reason: string,
    timestamp: number,
  ): ReadonlyArray<ActiveSharedRequestRecord> {
    const preserved: ActiveSharedRequestRecord[] = [];
    for (const [chatId, record] of Array.from(this.activeRecords.entries())) {
      if (this.recordDisconnectedCheckpoint(chatId, record.requestId, reason, timestamp)) {
        const saved = this.workMemory.recall(chatId);
        if (saved) preserved.push(saved.record);
      }
    }
    return preserved;
  }

  clearAllActive(): void {
    this.activeRecords.clear();
    this.heldByHost.clear();
  }

  /**
   * The compact state to send for each pending request. `before` is a chat's record before the
   * message now being sent, whose own text is left out of its state.
   */
  buildRecoveryEntries(
    pending: ReadonlyMap<ThreadId, TurnId>,
    before?: ActiveSharedRequestRecord,
  ): ReadonlyArray<CompactRecoveryRequestEntry> {
    const entries: CompactRecoveryRequestEntry[] = [];
    for (const [chatId, requestId] of pending) {
      const record = this.activeRecords.get(chatId);
      if (!record || record.requestId !== requestId) {
        entries.push({
          chatId,
          requestId,
          workingDirectory: "",
          mode: "default",
          isReview: isVibeReviewThreadId(chatId),
          seq: 0,
          originalIntent: "",
        });
        continue;
      }
      const actions = record.receipts.filter((r) => r.kind !== "visual_progress" && !r.earlier);
      const earlier = record.receipts.filter((r) => r.earlier);
      const visual = record.receipts.find((r) => r.kind === "visual_progress");
      const { latestSteering, constraints } = before?.chatId === chatId ? before : record;
      entries.push({
        ...(visual ? { visualProgress: visual.summary } : {}),
        chatId: record.chatId,
        requestId: record.requestId,
        workingDirectory: record.workingDirectory,
        mode: record.mode,
        isReview: record.isReview,
        seq: record.seq,
        originalIntent: record.originalIntent,
        ...(latestSteering.length > 0 ? { latestSteering } : {}),
        ...(constraints.length > 0 ? { constraints } : {}),
        ...(record.decisions.length > 0 ? { decisions: record.decisions } : {}),
        ...(record.pendingWork ? { pendingWork: record.pendingWork } : {}),
        ...(actions.length > 0
          ? {
              receipts: actions.map(({ kind, toolName, receiptId, summary }) => ({
                kind,
                toolName,
                receiptId,
                summary,
              })),
            }
          : {}),
        ...(earlier.length > 0
          ? {
              earlierReceipts: earlier.map(({ toolName, receiptId, summary }) => ({
                toolName,
                receiptId,
                summary,
              })),
            }
          : {}),
        ...(record.images.length > 0
          ? {
              images: record.images.map(
                ({ position, attachmentId, messageId, mimeType, path }) => ({
                  position,
                  attachmentId,
                  ...(messageId ? { messageId } : {}),
                  mimeType,
                  path,
                }),
              ),
            }
          : {}),
        ...(record.parked ? { parked: true } : {}),
        ...(record.waitSummary ? { waitSummary: record.waitSummary } : {}),
        ...(record.unknownOutcome
          ? {
              reconcileBeforeRetry:
                record.unknownOutcomeReason ??
                "Previous turn ended with uncertain tool/submission state; inspect current status before retrying.",
            }
          : {}),
      });
    }
    return entries;
  }
}
