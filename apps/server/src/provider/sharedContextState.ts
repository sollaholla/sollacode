// @effect-diagnostics nodeBuiltinImport:off - Deterministic short policy version hashing.
import * as NodeCrypto from "node:crypto";
import { isVibeReviewThreadId, type ThreadId, type TurnId } from "@t3tools/contracts";

import { SharedRepeatedText } from "./sharedRepeatedText.ts";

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
}

export interface ActiveSharedRequestRecord {
  readonly chatId: ThreadId;
  readonly requestId: TurnId;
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

  constructor(options?: {
    readonly onCheckpointChange?: ((event: SharedContextCheckpointEvent) => void) | undefined;
  }) {
    this.onCheckpointChange = options?.onCheckpointChange;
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
  /** Compact disconnected/interrupted checkpoints retained per chat for safe reconnect recovery. */
  private readonly disconnectedCheckpoints = new Map<ThreadId, ActiveSharedRequestRecord>();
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
    this.repeatedText.forget();
    return this.generation;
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

  upsertRequest(input: {
    readonly chatId: ThreadId;
    readonly requestId: TurnId;
    readonly workingDirectory: string;
    readonly mode: string;
    readonly message: string;
    readonly followUp: boolean;
    readonly images?: ReadonlyArray<SharedRequestImageRef> | undefined;
    readonly timestamp: number;
    readonly summarizer?: ((text: string) => string) | undefined;
  }): ActiveSharedRequestRecord {
    const existing = this.activeRecords.get(input.chatId);
    const priorCheckpoint =
      input.followUp && existing && existing.requestId === input.requestId
        ? undefined
        : this.disconnectedCheckpoints.get(input.chatId);
    const nextSeq = Math.max(this.chatSeq.get(input.chatId) ?? 0, priorCheckpoint?.seq ?? 0) + 1;
    this.chatSeq.set(input.chatId, nextSeq);

    const extractedConstraints = extractConstraintsFromText(input.message);
    const incomingImages = input.images ?? [];

    if (input.followUp && existing && existing.requestId === input.requestId) {
      const steer = extractCompactSummaryLines(
        input.message,
        MAX_STEERING_ITEM_CHARS,
        input.summarizer,
      );
      const nextSteering = steer.summary
        ? [...existing.latestSteering, steer.summary].slice(-MAX_STEERING_ITEMS)
        : existing.latestSteering;
      // Preserve existing image ordering and append new follow-up images with monotonic 1-based positions.
      const mergedImages: SharedRequestImageRef[] = [...existing.images];
      for (const img of incomingImages) {
        mergedImages.push({ ...img, position: mergedImages.length + 1 });
      }
      const updated: ActiveSharedRequestRecord = {
        ...existing,
        workingDirectory: input.workingDirectory,
        mode: input.mode,
        seq: nextSeq,
        latestSteering: nextSteering,
        constraints: appendBoundedUnique(
          existing.constraints,
          extractedConstraints,
          MAX_CONSTRAINTS,
        ),
        images: mergedImages,
        summaryFailed: existing.summaryFailed || steer.failed,
        updatedAt: input.timestamp,
      };
      this.activeRecords.set(input.chatId, updated);
      this.onCheckpointChange?.({ kind: "upsert", record: updated });
      return updated;
    }

    if (priorCheckpoint) {
      this.disconnectedCheckpoints.delete(input.chatId);
    }
    const intent = extractCompactSummaryLines(input.message, MAX_INTENT_CHARS, input.summarizer);
    const normalizedImages: SharedRequestImageRef[] = incomingImages.map((img, index) => ({
      ...img,
      position: index + 1,
    }));
    const created: ActiveSharedRequestRecord = {
      chatId: input.chatId,
      requestId: input.requestId,
      workingDirectory: input.workingDirectory,
      mode: input.mode,
      isReview: isVibeReviewThreadId(input.chatId),
      seq: nextSeq,
      originalIntent: intent.summary || priorCheckpoint?.originalIntent || "",
      latestSteering: priorCheckpoint ? priorCheckpoint.latestSteering : [],
      constraints: appendBoundedUnique(
        priorCheckpoint?.constraints ?? [],
        extractedConstraints,
        MAX_CONSTRAINTS,
      ),
      decisions: priorCheckpoint ? priorCheckpoint.decisions : [],
      pendingWork: priorCheckpoint?.pendingWork ?? null,
      receipts: priorCheckpoint ? priorCheckpoint.receipts : [],
      images: normalizedImages,
      parked: false,
      waitSummary: priorCheckpoint?.waitSummary ?? null,
      unknownOutcome: priorCheckpoint?.unknownOutcome ?? false,
      unknownOutcomeReason: priorCheckpoint?.unknownOutcomeReason ?? null,
      summaryFailed: intent.failed,
      updatedAt: input.timestamp,
    };
    this.activeRecords.set(input.chatId, created);
    this.onCheckpointChange?.({ kind: "upsert", record: created });
    return created;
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
      const existingCheckpoint = this.disconnectedCheckpoints.get(record.chatId);
      if (
        existingSeq > record.seq ||
        (existingCheckpoint && existingCheckpoint.seq >= record.seq)
      ) {
        continue;
      }
      const hasRecordedSubmission = record.receipts.some(
        (receipt) => receipt.kind === "recorded_submission",
      );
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
      this.disconnectedCheckpoints.set(record.chatId, checkpoint);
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
    const hasRecordedSubmission = current.receipts.some(
      (receipt) => receipt.kind === "recorded_submission",
    );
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
    this.disconnectedCheckpoints.delete(chatId);
    this.disconnectedCheckpoints.set(chatId, checkpoint);
    if (this.disconnectedCheckpoints.size > 64) {
      const oldestKey = this.disconnectedCheckpoints.keys().next().value;
      if (oldestKey !== undefined) {
        this.disconnectedCheckpoints.delete(oldestKey);
      }
    }
    this.onCheckpointChange?.({ kind: "upsert", record: checkpoint });
    return true;
  }

  getDisconnectedCheckpoint(chatId: ThreadId): ActiveSharedRequestRecord | undefined {
    return this.disconnectedCheckpoints.get(chatId);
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

    let nextReceipts = current.receipts;
    if (input.receipt) {
      const exists = current.receipts.some(
        (entry) =>
          entry.receiptId === input.receipt!.receiptId &&
          entry.toolName === input.receipt!.toolName,
      );
      if (!exists) {
        // Visual bookkeeping must neither evict an action receipt nor disappear
        // during a long run of unrelated tools.
        const all = [...current.receipts, input.receipt];
        nextReceipts = [
          ...all.filter((r) => r.kind !== "visual_progress").slice(-MAX_RECEIPTS),
          ...all.filter((r) => r.kind === "visual_progress").slice(-1),
        ];
      }
    }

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
      receipts: nextReceipts,
      unknownOutcome:
        input.unknownOutcome !== undefined ? input.unknownOutcome : current.unknownOutcome,
      unknownOutcomeReason:
        input.unknownOutcomeReason !== undefined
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
    // If a terminal submission receipt is already recorded, outcome is KNOWN, not unknown.
    const hasRecordedSubmission = current.receipts.some(
      (receipt) => receipt.kind === "recorded_submission",
    );
    if (hasRecordedSubmission) return false;
    return this.applyCompactUpdate({
      chatId,
      requestId,
      unknownOutcome: true,
      unknownOutcomeReason: reason,
      timestamp,
    });
  }

  /** Removes a completed or cancelled request's active context from all future model inputs. */
  recordCompletedRequest(chatId: ThreadId, requestId?: TurnId): boolean {
    const disconnected = this.disconnectedCheckpoints.get(chatId);
    if (disconnected && requestId !== undefined && disconnected.requestId !== requestId)
      return false;
    this.disconnectedCheckpoints.delete(chatId);
    const existing = this.activeRecords.get(chatId);
    if (!existing) {
      this.onCheckpointChange?.({ kind: "delete", chatId, requestId });
      return false;
    }
    if (requestId !== undefined && existing.requestId !== requestId) return false;
    this.activeRecords.delete(chatId);
    this.onCheckpointChange?.({ kind: "delete", chatId, requestId: existing.requestId });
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
        const saved = this.disconnectedCheckpoints.get(chatId);
        if (saved) preserved.push(saved);
      }
    }
    return preserved;
  }

  clearAllActive(): void {
    this.activeRecords.clear();
    this.disconnectedCheckpoints.clear();
  }

  /**
   * The compact state to send for each pending request. `steeredFrom` is a request's record
   * before the follow-up now being sent, whose own text is left out of its state.
   */
  buildRecoveryEntries(
    pending: ReadonlyMap<ThreadId, TurnId>,
    steeredFrom?: ActiveSharedRequestRecord,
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
      const actions = record.receipts.filter((r) => r.kind !== "visual_progress");
      const visual = record.receipts.find((r) => r.kind === "visual_progress");
      const { latestSteering, constraints } =
        steeredFrom?.chatId === chatId && steeredFrom.requestId === requestId
          ? steeredFrom
          : record;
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
