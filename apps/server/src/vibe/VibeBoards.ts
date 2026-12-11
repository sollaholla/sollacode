// @effect-diagnostics nodeBuiltinImport:off - Attachment persistence writes uploaded Vibe item images to the host attachments directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  CommandId,
  isVibeDeployThreadId,
  MessageId,
  NonNegativeInt,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ThreadId,
  VIBE_DEFAULT_MAX_REVIEW_ROUNDS,
  VIBE_DEFAULT_TARGET_GRADE,
  VIBE_DEPLOY_PROMPT_MAX_LENGTH,
  VIBE_DEPLOY_SUMMARY_MAX_LENGTH,
  VIBE_INTAKE_THREAD_ID_PREFIX,
  VIBE_MAX_CONCURRENT_AGENTS_GLOBAL,
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_MAX_ITEMS_PER_BOARD,
  VIBE_MAX_NOTES_PER_ITEM,
  VIBE_MAX_REVIEW_DISCIPLINES,
  VIBE_MAX_TAGS_PER_ITEM,
  VIBE_NOTE_MAX_LENGTH,
  VIBE_PROMPT_MESSAGE_ID_PREFIX,
  VIBE_REVIEW_SUMMARY_MAX_LENGTH,
  VIBE_SNAPSHOT_NOTES_PER_ITEM,
  VIBE_TAG_THREAD_ID_PREFIX,
  VibeInvalidRequestError,
  VibeItemId,
  VibeNoteId,
  VibeNotFoundError,
  VibeOperationError,
  VibeReleaseId,
  VibeReviewId,
  VibeReviewerEditStaleError,
  type ChatImageAttachment,
  type ModelSelection,
  type OrchestrationThreadShell,
  type TurnId,
  type ProjectId,
  type UploadChatImageAttachment,
  type VibeAutoIntakeInput,
  type VibeAutoIntakeResult,
  type VibeAutoTagInput,
  type VibeAutoTagResult,
  type VibeBoard,
  type VibeBoardSnapshot,
  type VibeBoardStreamItem,
  type VibeBoardSummary,
  type VibeBoardUpdateInput,
  type VibeDisciplineGrade,
  type VibeError,
  type VibeItem,
  type VibeItemAcceptInput,
  type VibeItemCreateInput,
  type VibeItemImagesResult,
  type VibeItemMoveInput,
  type VibeItemUpdateInput,
  type VibeNoteKind,
  type VibeOverview,
  type VibeOverviewStreamItem,
  type VibeReleaseDeployInput,
  type VibeReleaseHistoryEntry,
  type VibeReleaseMemberOutcome,
  type VibeReviewerEditRef,
  type VibeReviewerEditDiff,
  type VibeReleasePreviewItem,
  type VibeReleasePreviewResult,
  type VibeReleaseRejectInput,
  type VibeReleaseShipInput,
  type VibeReleaseShipResult,
  type VibeReview,
  type VibeReviewerEditDecisionInput,
  type VibeTag,
  type VibeTagRenameInput,
  type VibeTagStyle,
} from "@t3tools/contracts";
import {
  hasVibeDeployConfig,
  lowestVibeGrade,
  normalizeVibeDeployWorkflowFiles,
  vibeItemAwaitsReviewerEditDecision,
  vibeItemHoldsAgentSlot,
  vibeItemHasBlockedCheckoutCommit,
  vibeItemReservesAgentCapacity,
} from "@t3tools/shared/vibe";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { createAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { parseBase64DataUrl } from "../imageMime.ts";
import { prepareModelCompatibleImage } from "../modelImageCompatibility.ts";
import * as OrchestrationEngine from "../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { ProjectionRepositoryError } from "../persistence/Errors.ts";
import {
  VibeStore,
  type VibeItemRecord,
  type VibeCheckoutSnapshot,
  type VibeReleaseRecord,
  type VibeReviewRecord,
  type VibeStoreShape,
} from "../persistence/Services/VibeStore.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import {
  commitVibeWorktreeLeftovers,
  checkoutFingerprint,
  detectVibeWorkspace,
  workspaceFingerprint,
  inspectVibeItemChanges,
  inspectReviewerEdit,
  isValidVibeBranchName,
  listLocalBranches,
  snapshotVibeCheckout,
  resetVibeWorktreeToCommit,
  type VibeGitRunner,
  type VibeWorkspaceDetection,
} from "./vibeGit.ts";
import { makeVibeGitRunner } from "./vibeGitRunner.ts";
import {
  vibeAutoIntakePrompt,
  vibeAutoTagPrompt,
  vibeWorkerReleaseKickbackPrompt,
} from "./vibePrompts.ts";

/** How long a project's git detection is reused before it is checked again. */
const WORKSPACE_DETECTION_TTL_MS = 30_000;
/** Changes are batched for this long before a stream reads a fresh snapshot. */
const STREAM_COALESCE = Duration.millis(150);
const ITEM_IMAGES_LIMIT = 200;
/** Queue positions closer than this are renumbered before inserting between them. */
const MIN_POSITION_GAP = 1e-6;

export interface VibeProjectContext {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly detection: VibeWorkspaceDetection;
}

export interface VibeBoardsShape {
  /** Runs `effect` holding the board lock; every read-modify-write of Vibe rows takes it. */
  readonly withLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Tells streams that a board changed. */
  readonly changed: (projectId: ProjectId) => Effect.Effect<void>;
  /** Asks the scheduler to look at the boards now rather than at its next poll. */
  readonly wake: Effect.Effect<void>;
  /** Waits for the next wake request; only the scheduler takes these. */
  readonly takeWake: Effect.Effect<void>;
  readonly store: VibeStoreShape;
  readonly git: VibeGitRunner;
  /** The live project and whether it can give items worktrees; `None` for a removed project. */
  readonly projectContext: (
    projectId: ProjectId,
    options?: { readonly fresh?: boolean },
  ) => Effect.Effect<Option.Option<VibeProjectContext>>;
  readonly ensureBoard: (projectId: ProjectId) => Effect.Effect<VibeBoard, VibeError>;
  readonly addNote: (input: {
    readonly item: VibeItemRecord;
    readonly kind: VibeNoteKind;
    readonly text: string;
  }) => Effect.Effect<void, VibeError>;

  readonly snapshot: (projectId: ProjectId) => Effect.Effect<VibeBoardSnapshot, VibeError>;
  readonly overview: Effect.Effect<VibeOverview, VibeError>;
  readonly boardStream: (projectId: ProjectId) => Stream.Stream<VibeBoardStreamItem, VibeError>;
  readonly overviewStream: Stream.Stream<VibeOverviewStreamItem, VibeError>;

  readonly updateBoard: (
    input: VibeBoardUpdateInput,
  ) => Effect.Effect<VibeBoardSnapshot, VibeError>;
  readonly createItem: (input: VibeItemCreateInput) => Effect.Effect<VibeItem, VibeError>;
  readonly updateItem: (input: VibeItemUpdateInput) => Effect.Effect<VibeItem, VibeError>;
  readonly moveItem: (input: VibeItemMoveInput) => Effect.Effect<VibeItem, VibeError>;
  readonly deleteItem: (itemId: VibeItemId) => Effect.Effect<void, VibeError>;
  readonly inspectReviewerEdit: (
    input: VibeReviewerEditRef,
  ) => Effect.Effect<VibeReviewerEditDiff, VibeError>;
  readonly recordReleaseMember: (
    item: VibeItemRecord,
    outcome: VibeReleaseMemberOutcome,
    now: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly decideReviewerEdit: (
    input: VibeReviewerEditDecisionInput,
  ) => Effect.Effect<VibeItem, VibeError>;
  readonly retryItem: (
    itemId: VibeItemId,
    placement: "front" | "end",
  ) => Effect.Effect<VibeItem, VibeError>;
  readonly acceptItem: (input: VibeItemAcceptInput) => Effect.Effect<VibeItem, VibeError>;
  readonly startItem: (itemId: VibeItemId) => Effect.Effect<VibeItem, VibeError>;
  readonly itemImages: (itemId: VibeItemId) => Effect.Effect<VibeItemImagesResult, VibeError>;
  readonly autoIntake: (
    input: VibeAutoIntakeInput,
  ) => Effect.Effect<VibeAutoIntakeResult, VibeError>;
  readonly autoTag: (input: VibeAutoTagInput) => Effect.Effect<VibeAutoTagResult, VibeError>;
  readonly renameTag: (input: VibeTagRenameInput) => Effect.Effect<VibeBoardSnapshot, VibeError>;
  /** Recently launched auto-tag thread IDs awaiting completion/settlement. */
  readonly listTrackedAutoTagThreads: () => Effect.Effect<ReadonlyArray<ThreadId>>;
  readonly untrackAutoTagThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly releasePreview: (
    projectId: ProjectId,
  ) => Effect.Effect<VibeReleasePreviewResult, VibeError>;
  readonly shipRelease: (
    input: VibeReleaseShipInput,
  ) => Effect.Effect<VibeReleaseShipResult, VibeError>;
  readonly rejectReleaseItem: (input: VibeReleaseRejectInput) => Effect.Effect<VibeItem, VibeError>;
  /** Manually queues (or retries) the Deploy Agent for a shipped release. */
  readonly deployRelease: (
    input: VibeReleaseDeployInput,
  ) => Effect.Effect<VibeReleaseHistoryEntry, VibeError>;

  /** MCP: a worker or reviewer chat notes its progress on its own item. */
  readonly reportProgress: (input: {
    readonly threadId: ThreadId;
    readonly text: string;
  }) => Effect.Effect<void, VibeError>;
  /** MCP: the worker chat hands its item in for review. */
  readonly submitWork: (input: {
    readonly threadId: ThreadId;
    readonly summary: string;
  }) => Effect.Effect<void, VibeError>;
  /** MCP: the reviewer chat bound to the open review submits its grades, once. */
  readonly submitReview: (input: {
    readonly threadId: ThreadId;
    readonly grades: ReadonlyArray<VibeDisciplineGrade>;
    readonly summary: string;
  }) => Effect.Effect<void, VibeError>;
  /** MCP: the Release Agent submits its final approve or request_changes decision. */
  readonly submitReleaseDecision: (input: {
    readonly threadId: ThreadId;
    readonly verdict: "approve" | "request_changes";
    readonly summary: string;
    readonly issues?: string | undefined;
    readonly blocker?: boolean | undefined;
    readonly releaseVersion?: string | undefined;
  }) => Effect.Effect<void, VibeError>;
  /** MCP: the Deploy Agent submits the final outcome of a release deployment. */
  readonly submitDeployResult: (input: {
    readonly threadId: ThreadId;
    readonly status: "succeeded" | "failed";
    readonly summary: string;
    readonly error?: string | undefined;
  }) => Effect.Effect<void, VibeError>;
}

export class VibeBoards extends Context.Service<VibeBoards, VibeBoardsShape>()(
  "t3/vibe/VibeBoards",
) {}

export const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export const storeFailure =
  (operation: string) =>
  (error: ProjectionRepositoryError): VibeOperationError =>
    new VibeOperationError({ operation, detail: error.message });

/** Older pauses identify the interrupted attempt by their original attention timestamp. */
function reviewerEditPause(item: VibeItemRecord) {
  if (!vibeItemAwaitsReviewerEditDecision(item) || item.attention === null) return null;
  return (
    item.attention.reviewerEditPause ?? {
      id: item.attention.at,
      cancelling: false,

      source: item.releaseDecision === "approved" ? ("release" as const) : ("review" as const),
    }
  );
}

/** The client-facing item, without the loop's bookkeeping. */
export function toVibeItem(record: VibeItemRecord): VibeItem {
  const pause = reviewerEditPause(record);
  return {
    itemId: record.itemId,
    projectId: record.projectId,
    title: record.title,
    description: record.description,
    status: record.status,
    position: record.position,
    workerThreadId: record.workerThreadId,
    advisorThreadId: record.advisorThreadId,
    workspaceKind: record.workspaceKind,
    branch: record.branch,
    baseBranch: record.baseBranch,
    worktreePath: record.worktreePath,
    reviewRound: record.reviewRound,
    reviewRoundLimit: record.reviewRoundLimit,
    submittedSummary: record.submittedSummary,
    attention:
      record.attention && pause
        ? { ...record.attention, reviewerEditPause: pause }
        : record.attention,
    mergedCommit: record.mergedCommit,
    releaseApprovedAt: record.releaseApprovedAt ?? null,
    releaseThreadId: record.releaseThreadId ?? null,
    releaseDecision: record.releaseDecision ?? null,
    releaseSummary: record.releaseSummary ?? null,
    releaseVersion: record.releaseVersion ?? null,
    mergePriority: record.mergePriority ?? false,
    ...(record.reviewAcknowledgment != null || record.releaseAudit?.acknowledgedCheckout != null
      ? { pendingCheckoutHandoff: true }
      : {}),
    itemType: record.itemType ?? null,
    priority: record.priority ?? null,
    tags: record.tags ?? [],
    attachments: record.attachments ?? [],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
  };
}

export function toVibeReview(record: VibeReviewRecord): VibeReview {
  return {
    reviewId: record.reviewId,
    itemId: record.itemId,
    round: record.round,
    reviewerThreadId: record.reviewerThreadId,
    status: record.status,
    targetGrade: record.targetGrade,
    grades: record.grades,
    summary: record.summary,
    reviewedCommit: record.reviewedCommit ?? null,
    createdAt: record.createdAt,
    completedAt: record.completedAt,
  };
}

/** The client-facing release history entry, without Deploy Agent scheduler bookkeeping. */
export const vibeThreadHasActiveTurn = (shell: OrchestrationThreadShell): boolean =>
  shell.archivedAt === null &&
  (shell.session?.status === "running" ||
    shell.session?.status === "starting" ||
    (shell.session?.activeTurnId ?? null) !== null ||
    shell.latestTurn?.state === "running" ||
    (shell.pendingWork ?? null) !== null);

export function toVibeReleaseHistoryEntry(record: VibeReleaseRecord): VibeReleaseHistoryEntry {
  return {
    releaseId: record.releaseId,
    projectId: record.projectId,
    baseBranch: record.baseBranch,
    releaseVersion: record.releaseVersion ?? null,
    status: record.status,
    autoApproved: record.autoApproved,
    itemIds: record.itemIds,
    itemTitles: record.itemTitles,
    landedCommits: record.landedCommits,
    memberOutcomes: record.memberOutcomes ?? [],
    createdAt: record.createdAt,
    shippedAt: record.shippedAt,
    deployStatus: record.deployStatus ?? null,
    deployThreadId: record.deployThreadId ?? null,
    deploySummary: record.deploySummary ?? null,
    deployError: record.deployError ?? null,
    deployStartedAt: record.deployStartedAt ?? null,
    deployCompletedAt: record.deployCompletedAt ?? null,
  };
}

export function makeInitialReleaseRecord(
  input: Pick<
    VibeReleaseRecord,
    | "releaseId"
    | "projectId"
    | "baseBranch"
    | "releaseVersion"
    | "status"
    | "autoApproved"
    | "itemIds"
    | "itemTitles"
    | "landedCommits"
    | "createdAt"
    | "shippedAt"
  >,
): VibeReleaseRecord {
  return {
    ...input,
    deployStatus: null,
    deployThreadId: null,
    deploySummary: null,
    deployError: null,
    deployStartedAt: null,
    deployCompletedAt: null,
    deployPromptMessageId: null,
    deployPromptDispatchedAt: null,
    deployPromptAttempts: NonNegativeInt.make(0),
    deployNudgedAt: null,
  };
}

const sameNullableModelSelection = (
  left: ModelSelection | null,
  right: ModelSelection | null,
): boolean => {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (left.instanceId !== right.instanceId || left.model !== right.model) return false;
  const leftOptions = left.options ?? [];
  const rightOptions = right.options ?? [];
  if (leftOptions.length !== rightOptions.length) return false;
  const sortKey = (entry: { readonly id: string; readonly value: unknown }) =>
    `${entry.id}=${String(entry.value)}`;
  const leftSorted = leftOptions.map(sortKey).toSorted();
  const rightSorted = rightOptions.map(sortKey).toSorted();
  return leftSorted.every((value, index) => value === rightSorted[index]);
};

const clip = (text: string, max: number) => {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1).trimEnd()}…` : trimmed;
};

/**
 * Position for a queued item placed just before `before`, given the queue in
 * order without the moving item. `null` when the gap is too small to split.
 */
export function positionBefore(
  queue: ReadonlyArray<{ readonly position: number }>,
  beforeIndex: number,
): number | null {
  const before = queue[beforeIndex];
  if (!before) return null;
  const previous = beforeIndex > 0 ? queue[beforeIndex - 1] : undefined;
  if (!previous) return before.position - 1;
  if (before.position - previous.position < MIN_POSITION_GAP) return null;
  return (previous.position + before.position) / 2;
}

/** Shared field-reset bundles to keep state transitions consistent across board actions. */
const CLEARED_PROMPT_FIELDS = {
  promptText: null,
  promptMessageId: null,
  promptDispatchedAt: null,
  promptAttempts: 0,
} as const satisfies Partial<VibeItemRecord>;

const CLEARED_ADVISOR_FIELDS = {
  advisorThreadId: null,
  advisorPromptMessageId: null,
  advisorPromptDispatchedAt: null,
  advisorPromptAttempts: 0,
  advisorReason: null,
} as const satisfies Partial<VibeItemRecord>;

const CLEARED_REVIEW_FIELDS = {
  activeReviewId: null,
  reviewAcknowledgment: null,
  submittedAt: null,
} as const satisfies Partial<VibeItemRecord>;

const CLEARED_RELEASE_AUDIT_FIELDS = {
  releaseThreadId: null,
  releaseDecision: null,
  releasePromptMessageId: null,
  releasePromptDispatchedAt: null,
  releasePromptAttempts: 0,
  releaseWorkspaceFingerprint: null,
  releaseAudit: null,
  releaseNudgedAt: null,
  releaseConflictFiles: [] as ReadonlyArray<string>,
} as const satisfies Partial<VibeItemRecord>;

const CLEARED_RELEASE_STATE = {
  ...CLEARED_RELEASE_AUDIT_FIELDS,
  mergePriority: false,
  releaseApprovedAt: null,
  releaseSummary: null,
  releaseVersion: null,
} as const satisfies Partial<VibeItemRecord>;

export const make = Effect.gen(function* () {
  const store = yield* VibeStore;
  const projections = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const engine = yield* Effect.serviceOption(OrchestrationEngine.OrchestrationEngineService);
  const serverConfig = yield* Effect.serviceOption(ServerConfig);
  const git = makeVibeGitRunner(yield* GitVcsDriver);
  const lock = yield* Semaphore.make(1);
  const changes = yield* PubSub.unbounded<ProjectId>();
  const wakeQueue = yield* Queue.sliding<void>(1);
  const detections = new Map<
    string,
    { readonly at: number; readonly root: string; readonly detection: VibeWorkspaceDetection }
  >();
  /** Recently persisted intake image attachments so the triage agent can attach them by ID. */
  const intakeAttachmentsById = new Map<string, ChatImageAttachment>();
  /** Latest auto-tag thread launched per project, used to prevent duplicate concurrent runs and auto-settle on completion. */
  const activeAutoTagByProject = new Map<
    string,
    { readonly threadId: ThreadId; readonly startedAtMs: number }
  >();
  const recordIntakeAttachments = (attachments: ReadonlyArray<ChatImageAttachment>) => {
    for (const attachment of attachments) {
      intakeAttachmentsById.set(attachment.id, attachment);
    }
    while (intakeAttachmentsById.size > 500) {
      const oldest = intakeAttachmentsById.keys().next().value;
      if (oldest === undefined) break;
      intakeAttachmentsById.delete(oldest);
    }
  };
  const resolveExistingAttachmentIds = (
    ids: ReadonlyArray<string> | undefined,
  ): ReadonlyArray<ChatImageAttachment> => {
    if (!ids || ids.length === 0) return [];
    const seen = new Set<string>();
    const resolved: Array<ChatImageAttachment> = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      const found = intakeAttachmentsById.get(id);
      if (found) {
        seen.add(id);
        resolved.push(found);
      }
    }
    return resolved;
  };

  const withLock: VibeBoardsShape["withLock"] = (effect) => Semaphore.withPermits(lock, 1)(effect);
  const changed: VibeBoardsShape["changed"] = (projectId) =>
    PubSub.publish(changes, projectId).pipe(Effect.asVoid);
  const wake = Queue.offer(wakeQueue, undefined).pipe(Effect.asVoid);
  const takeWake = Queue.take(wakeQueue);

  const projectContext: VibeBoardsShape["projectContext"] = (projectId, options) =>
    Effect.gen(function* () {
      const project = yield* projections
        .getProjectShellById(projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(project)) return Option.none();
      const root = project.value.workspaceRoot;
      const cached = detections.get(projectId);
      const now = yield* Clock.currentTimeMillis;
      if (
        options?.fresh !== true &&
        cached &&
        cached.root === root &&
        now - cached.at < WORKSPACE_DETECTION_TTL_MS
      ) {
        return Option.some({
          projectId,
          title: project.value.title,
          workspaceRoot: root,
          defaultModelSelection: project.value.defaultModelSelection,
          detection: cached.detection,
        });
      }
      const detection = yield* detectVibeWorkspace(git, root).pipe(
        Effect.catch((error) =>
          Effect.succeed<VibeWorkspaceDetection>({
            kind: "folder",
            reason: `Git could not be checked (${error.detail}).`,
          }),
        ),
      );
      detections.set(projectId, { at: now, root, detection });
      return Option.some({
        projectId,
        title: project.value.title,
        workspaceRoot: root,
        defaultModelSelection: project.value.defaultModelSelection,
        detection,
      });
    });

  const requireProject = (projectId: ProjectId) =>
    projectContext(projectId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(new VibeNotFoundError({ detail: `No project ${projectId} on this host.` })),
          onSome: Effect.succeed,
        }),
      ),
    );

  const ensureBoard: VibeBoardsShape["ensureBoard"] = (projectId) =>
    Effect.gen(function* () {
      const existing = yield* store.getBoard(projectId);
      if (Option.isSome(existing)) return existing.value;
      const now = yield* nowIso;
      const board: VibeBoard = {
        projectId,
        status: "running",
        maxConcurrentAgents: 1,
        targetGrade: VIBE_DEFAULT_TARGET_GRADE,
        maxReviewRounds: VIBE_DEFAULT_MAX_REVIEW_ROUNDS,
        modelSelection: null,
        advisorModelSelection: null,
        reviewerModelSelection: null,
        releaseModelSelection: null,
        releaseApproval: "manual",
        targetBranch: null,
        autoReleaseReview: true,
        deployMode: "manual",
        deployWorkflowFiles: [],
        deployPrompt: null,
        deployModelSelection: null,
        autoDequeue: true,
        reuseChats: true,
        tagStyles: {},
        createdAt: now,
        updatedAt: now,
      };
      yield* store.insertBoardIfMissing(board);
      const stored = yield* store.getBoard(projectId);
      return Option.getOrElse(stored, () => board);
    }).pipe(Effect.mapError(storeFailure("loading the board")));

  const requireItem = (itemId: VibeItemId) =>
    store.getItem(itemId).pipe(
      Effect.mapError(storeFailure("loading the item")),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(new VibeNotFoundError({ detail: "That item no longer exists." })),
          onSome: Effect.succeed,
        }),
      ),
    );

  const addNote: VibeBoardsShape["addNote"] = ({ item, kind, text }) =>
    Effect.gen(function* () {
      const body = clip(text, VIBE_NOTE_MAX_LENGTH);
      if (body.length === 0) return;
      yield* store.insertNote({
        noteId: VibeNoteId.make(NodeCrypto.randomUUID()),
        itemId: item.itemId,
        kind,
        text: body,
        createdAt: yield* nowIso,
      });
      yield* store.pruneNotes(item.itemId, VIBE_MAX_NOTES_PER_ITEM);
    }).pipe(Effect.mapError(storeFailure("saving a progress note")));

  const snapshot: VibeBoardsShape["snapshot"] = (projectId) =>
    Effect.gen(function* () {
      const board = yield* ensureBoard(projectId);
      const context = yield* projectContext(projectId);
      const [items, notes, reviews, releases] = yield* Effect.all([
        store.listItems(projectId),
        store.listRecentNotes(projectId, VIBE_SNAPSHOT_NOTES_PER_ITEM),
        store.listReviews(projectId),
        store.listReleases(projectId, 20),
      ]).pipe(Effect.mapError(storeFailure("reading the board")));
      const usesWorktrees = Option.isSome(context) && context.value.detection.kind === "worktree";
      const baseBranch =
        Option.isSome(context) && context.value.detection.kind === "worktree"
          ? context.value.detection.baseBranch
          : null;
      const availableBranches =
        usesWorktrees && Option.isSome(context)
          ? yield* listLocalBranches(git, context.value.workspaceRoot, baseBranch)
          : [];
      return {
        board,
        items: items.map(toVibeItem),
        notes,
        reviews: reviews.map(toVibeReview),
        recentReleases: releases.map(toVibeReleaseHistoryEntry),
        usesWorktrees,
        baseBranch,
        availableBranches,
      } satisfies VibeBoardSnapshot;
    });

  const overview: VibeBoardsShape["overview"] = Effect.gen(function* () {
    const [boards, statusCounts, reviewCounts, activeTitles, attentionItems, failedDeploys] =
      yield* Effect.all([
        store.listBoards(),
        store.statusCounts(),
        store.reviewCounts(),
        store.activeTitles(),
        store.attentionItems(),
        store.failedDeploys(),
      ]).pipe(Effect.mapError(storeFailure("reading the boards")));
    const summaries = boards.map((board): VibeBoardSummary => {
      const count = (...statuses: ReadonlyArray<string>) =>
        statusCounts
          .filter((row) => row.projectId === board.projectId && statuses.includes(row.status))
          .reduce((total, row) => total + row.count, 0);
      const reviews = (status: string) =>
        reviewCounts
          .filter((row) => row.projectId === board.projectId && row.status === status)
          .reduce((total, row) => total + row.count, 0);
      const boardDeployFailures = failedDeploys
        .filter((row) => row.projectId === board.projectId)
        .map((row) => ({
          releaseId: row.releaseId,
          releaseVersion: row.releaseVersion,
          error: row.error,
          at: row.at,
        }));
      return {
        projectId: board.projectId,
        status: board.status,
        maxConcurrentAgents: board.maxConcurrentAgents,
        targetGrade: board.targetGrade,
        counts: {
          queued: count("queued"),
          working: count("working"),
          reviewing: count("reviewing", "merging"),
          ...(count("ready-to-release") > 0 ? { readyToRelease: count("ready-to-release") } : {}),
          done: count("done"),
          needsYou: count("needs-you"),
        },
        reviewsPassed: reviews("passed"),
        reviewsFailed: reviews("failed"),
        activeTitles: activeTitles
          .filter((row) => row.projectId === board.projectId)
          .map((row) => row.title),
        attentionItems: attentionItems
          .filter((row) => row.projectId === board.projectId)
          .map((row) => ({
            itemId: row.itemId,
            title: row.title,
            kind: row.attention.kind,
            message: row.attention.message,
            at: row.attention.at,
          })),
        ...(boardDeployFailures.length > 0 ? { deployFailures: boardDeployFailures } : {}),
        updatedAt: board.updatedAt,
      };
    });
    return { boards: summaries } satisfies VibeOverview;
  });

  /**
   * A full snapshot first, then a fresh one after every batch of changes. The
   * subscription opens before the first snapshot is read, so a change landing
   * in between is never missed.
   */
  const changeStream = <A>(
    relevant: (projectId: ProjectId) => boolean,
    read: Effect.Effect<A, VibeError>,
  ): Stream.Stream<A, VibeError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const updates = Stream.fromSubscription(subscription).pipe(
          Stream.filter(relevant),
          Stream.groupedWithin(512, STREAM_COALESCE),
          Stream.filter((batch) => batch.length > 0),
          Stream.mapEffect(() => read),
        );
        return Stream.concat(Stream.fromEffect(read), updates);
      }),
    );

  const boardStream: VibeBoardsShape["boardStream"] = (projectId) =>
    Stream.unwrap(
      requireProject(projectId).pipe(
        Effect.as(
          changeStream(
            (changedId) => changedId === projectId,
            snapshot(projectId).pipe(
              Effect.map((value) => ({ kind: "snapshot" as const, snapshot: value })),
            ),
          ),
        ),
      ),
    );

  const overviewStream: VibeBoardsShape["overviewStream"] = changeStream(
    () => true,
    overview.pipe(Effect.map((value) => ({ kind: "snapshot" as const, overview: value }))),
  );

  const finishChange = (projectId: ProjectId) => Effect.andThen(changed(projectId), wake);

  const updateBoard: VibeBoardsShape["updateBoard"] = (input) =>
    withLock(
      Effect.gen(function* () {
        const context = yield* requireProject(input.projectId);
        const board = yield* ensureBoard(input.projectId);
        if (input.targetBranch !== undefined && input.targetBranch !== null) {
          if (!isValidVibeBranchName(input.targetBranch)) {
            return yield* new VibeInvalidRequestError({
              detail: `"${input.targetBranch}" is not a valid git branch name.`,
            });
          }
        }
        let nextDeployWorkflowFiles: VibeBoard["deployWorkflowFiles"] | undefined;
        if (input.deployWorkflowFiles !== undefined) {
          const normalizedFiles = normalizeVibeDeployWorkflowFiles(input.deployWorkflowFiles);
          if (!normalizedFiles.ok) {
            return yield* new VibeInvalidRequestError({ detail: normalizedFiles.detail });
          }
          const realRoot = yield* Effect.tryPromise(() =>
            NodeFSP.realpath(context.workspaceRoot),
          ).pipe(Effect.orElseSucceed(() => null));
          if (realRoot !== null) {
            const rootPrefix = realRoot.endsWith(NodePath.sep)
              ? realRoot
              : `${realRoot}${NodePath.sep}`;
            for (const relPath of normalizedFiles.files) {
              const candidate = NodePath.join(context.workspaceRoot, relPath);
              const realCandidate = yield* Effect.tryPromise(() =>
                NodeFSP.realpath(candidate),
              ).pipe(Effect.orElseSucceed(() => null));
              if (
                realCandidate !== null &&
                realCandidate !== realRoot &&
                !realCandidate.startsWith(rootPrefix)
              ) {
                return yield* new VibeInvalidRequestError({
                  detail: `Workflow file path "${relPath}" resolves outside the repository root.`,
                });
              }
            }
          }
          nextDeployWorkflowFiles = normalizedFiles.files;
        }
        let nextDeployPrompt: string | null | undefined;
        if (input.deployPrompt !== undefined) {
          if (input.deployPrompt === null) {
            nextDeployPrompt = null;
          } else {
            const trimmed = input.deployPrompt.trim();
            if (trimmed.length > VIBE_DEPLOY_PROMPT_MAX_LENGTH) {
              return yield* new VibeInvalidRequestError({
                detail: `Deploy prompt exceeds the ${VIBE_DEPLOY_PROMPT_MAX_LENGTH}-character limit.`,
              });
            }
            nextDeployPrompt = trimmed.length > 0 ? trimmed : null;
          }
        }
        const now = yield* nowIso;
        const next: VibeBoard = {
          ...board,
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.maxConcurrentAgents !== undefined
            ? { maxConcurrentAgents: input.maxConcurrentAgents }
            : {}),
          ...(input.targetGrade !== undefined ? { targetGrade: input.targetGrade } : {}),
          ...(input.maxReviewRounds !== undefined
            ? { maxReviewRounds: input.maxReviewRounds }
            : {}),
          ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
          ...(input.advisorModelSelection !== undefined
            ? { advisorModelSelection: input.advisorModelSelection }
            : {}),
          ...(input.reviewerModelSelection !== undefined
            ? { reviewerModelSelection: input.reviewerModelSelection }
            : {}),
          ...(input.releaseModelSelection !== undefined
            ? { releaseModelSelection: input.releaseModelSelection }
            : {}),
          ...(input.releaseApproval !== undefined
            ? { releaseApproval: input.releaseApproval }
            : {}),
          ...(input.targetBranch !== undefined ? { targetBranch: input.targetBranch } : {}),
          ...(input.autoReleaseReview !== undefined
            ? { autoReleaseReview: input.autoReleaseReview }
            : {}),
          ...(input.deployMode !== undefined ? { deployMode: input.deployMode } : {}),
          ...(nextDeployWorkflowFiles !== undefined
            ? { deployWorkflowFiles: nextDeployWorkflowFiles }
            : {}),
          ...(nextDeployPrompt !== undefined ? { deployPrompt: nextDeployPrompt } : {}),
          ...(input.deployModelSelection !== undefined
            ? { deployModelSelection: input.deployModelSelection }
            : {}),
          ...(input.autoDequeue !== undefined ? { autoDequeue: input.autoDequeue } : {}),
          ...(input.reuseChats !== undefined ? { reuseChats: input.reuseChats } : {}),
          ...(input.tagStyles !== undefined ? { tagStyles: input.tagStyles } : {}),
          updatedAt: now,
        };
        yield* store.saveBoard(next).pipe(Effect.mapError(storeFailure("saving the board")));

        // Switching to auto-release ships any already-staged items right away.
        if (input.releaseApproval === "auto" && (board.releaseApproval ?? "manual") !== "auto") {
          const allItems = yield* store
            .listItems(input.projectId)
            .pipe(Effect.mapError(storeFailure("listing items")));
          const staged = allItems.filter((item) => item.status === "ready-to-release");
          if (staged.length > 0) {
            const effectiveBranch =
              next.targetBranch ??
              staged[0]?.baseBranch ??
              (context.detection.kind === "worktree" ? context.detection.baseBranch : null);
            const releaseEntry = makeInitialReleaseRecord({
              releaseId: VibeReleaseId.make(NodeCrypto.randomUUID()),
              projectId: input.projectId,
              baseBranch: effectiveBranch,
              releaseVersion: null,
              status: "shipping",
              autoApproved: true,
              itemIds: staged.map((item) => item.itemId),
              itemTitles: staged.map((item) => item.title),
              landedCommits: [],
              createdAt: now,
              shippedAt: null,
            });
            yield* store
              .insertRelease(releaseEntry)
              .pipe(Effect.mapError(storeFailure("recording the release")));
            for (const item of staged) {
              const promoted: VibeItemRecord = {
                ...item,
                status: "merging",
                releaseApprovedAt: item.releaseApprovedAt ?? now,
                releaseThreadId: null,
                releaseDecision: null,
                releasePromptMessageId: null,
                releasePromptDispatchedAt: null,
                releasePromptAttempts: 0,
                releaseWorkspaceFingerprint: null,
                releaseAudit: null,
                releaseNudgedAt: null,
                releaseConflictFiles: [],
                updatedAt: now,
              };
              yield* store
                .saveItem(promoted)
                .pipe(Effect.mapError(storeFailure("promoting staged item")));
              yield* addNote({
                item: promoted,
                kind: "system",
                text: `Auto-release enabled; starting release into ${effectiveBranch ?? "base branch"}.`,
              });
            }
          }
        }

        const modelChanged =
          (input.modelSelection !== undefined &&
            !sameNullableModelSelection(board.modelSelection, next.modelSelection)) ||
          (input.advisorModelSelection !== undefined &&
            !sameNullableModelSelection(board.advisorModelSelection, next.advisorModelSelection)) ||
          (input.reviewerModelSelection !== undefined &&
            !sameNullableModelSelection(
              board.reviewerModelSelection,
              next.reviewerModelSelection,
            )) ||
          (input.releaseModelSelection !== undefined &&
            !sameNullableModelSelection(board.releaseModelSelection, next.releaseModelSelection)) ||
          (input.deployModelSelection !== undefined &&
            !sameNullableModelSelection(board.deployModelSelection, next.deployModelSelection));
        if (modelChanged && next.status === "running") {
          const items = yield* store
            .listItems(input.projectId)
            .pipe(Effect.mapError(storeFailure("listing items")));
          const bounds = yield* store
            .queuePositionBounds(input.projectId)
            .pipe(Effect.mapError(storeFailure("reading the queue")));
          let nextPosition = (bounds.min ?? 1) - 1;
          for (const item of items) {
            if (
              item.status !== "needs-you" ||
              item.attention === null ||
              (item.attention.kind !== "usage-limit" && item.attention.kind !== "turn-failed")
            ) {
              continue;
            }
            const isReviewerPause =
              item.attention.message.startsWith("Reviewer ") && item.submittedAt !== null;
            const isReleasePause =
              item.attention.message.startsWith("Release ") && item.releaseApprovedAt != null;
            const revived: VibeItemRecord = isReleasePause
              ? {
                  ...item,
                  status: "merging",
                  attention: null,
                  releaseThreadId: null,
                  releaseDecision: null,
                  releasePromptMessageId: null,
                  releasePromptDispatchedAt: null,
                  releasePromptAttempts: 0,
                  releaseWorkspaceFingerprint: null,
                  releaseAudit: null,
                  releaseNudgedAt: null,
                  updatedAt: now,
                }
              : isReviewerPause
                ? {
                    ...item,
                    status: "working",
                    attention: null,
                    activeReviewId: null,
                    submittedAt: now,
                    updatedAt: now,
                  }
                : {
                    ...item,
                    status: "queued",
                    position: nextPosition--,
                    attention: null,
                    promptText: null,
                    promptMessageId: null,
                    promptDispatchedAt: null,
                    promptAttempts: 0,
                    advisorThreadId: null,
                    advisorPromptMessageId: null,
                    advisorPromptDispatchedAt: null,
                    advisorPromptAttempts: 0,
                    advisorReason: null,
                    resumeNote:
                      "Model or account was updated after pausing. Pick up right where you left off.",
                    updatedAt: now,
                  };
            yield* store.saveItem(revived).pipe(Effect.mapError(storeFailure("resuming the item")));
            yield* addNote({
              item: revived,
              kind: "system",
              text: isReleasePause
                ? "Model updated; restarting Release Agent audit on the updated model."
                : isReviewerPause
                  ? "Model updated; restarting review on the updated reviewer model."
                  : "Model updated; resuming automatically.",
            });
          }
        }
        return next;
      }),
    ).pipe(
      Effect.tap(() => finishChange(input.projectId)),
      Effect.andThen(snapshot(input.projectId)),
    );

  const normalizeTags = (tags: ReadonlyArray<VibeTag> | undefined): ReadonlyArray<VibeTag> => {
    if (!tags || tags.length === 0) return [];
    const seen = new Set<string>();
    const result: Array<VibeTag> = [];
    for (const raw of tags) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(trimmed as VibeTag);
      if (result.length >= VIBE_MAX_TAGS_PER_ITEM) break;
    }
    return result;
  };

  const attachmentsDirectory = () =>
    Option.isSome(serverConfig)
      ? serverConfig.value.attachmentsDir
      : NodePath.join(NodeOS.tmpdir(), "solla-vibe-attachments");

  const persistUploadedAttachments = (
    ownerKey: string,
    uploads: ReadonlyArray<UploadChatImageAttachment> | undefined,
  ) =>
    Effect.tryPromise({
      try: async (): Promise<ReadonlyArray<ChatImageAttachment>> => {
        if (!uploads || uploads.length === 0) return [];
        const attachmentsDir = attachmentsDirectory();
        await NodeFSP.mkdir(attachmentsDir, { recursive: true });
        const persisted: Array<ChatImageAttachment> = [];
        for (const upload of uploads) {
          const parsed = parseBase64DataUrl(upload.dataUrl);
          if (!parsed || !parsed.mimeType.startsWith("image/")) continue;
          const bytes = Buffer.from(parsed.base64, "base64");
          if (bytes.byteLength === 0) continue;
          const prepared = await prepareModelCompatibleImage({
            bytes,
            mimeType: parsed.mimeType,
            name: upload.name,
            maxOutputBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
          });
          const id = createAttachmentId(`vibe-${ownerKey}`);
          if (!id) continue;
          const attachment: ChatImageAttachment = {
            type: "image",
            id: id as ChatImageAttachment["id"],
            name: prepared.name as ChatImageAttachment["name"],
            mimeType: prepared.mimeType as ChatImageAttachment["mimeType"],
            sizeBytes: NonNegativeInt.make(prepared.bytes.byteLength),
          };
          const filePath = resolveAttachmentPath({ attachmentsDir, attachment });
          if (!filePath) continue;
          await NodeFSP.writeFile(filePath, prepared.bytes);
          persisted.push(attachment);
        }
        return persisted;
      },
      catch: (cause) =>
        new VibeOperationError({
          operation: "saving item attachments",
          detail: cause instanceof Error ? cause.message : "Could not save item attachments.",
        }),
    });

  const removeAttachmentFiles = (attachments: ReadonlyArray<ChatImageAttachment>) =>
    Effect.tryPromise({
      try: async () => {
        if (attachments.length === 0) return;
        const attachmentsDir = attachmentsDirectory();
        for (const attachment of attachments) {
          const filePath = resolveAttachmentPath({ attachmentsDir, attachment });
          if (filePath) {
            await NodeFSP.unlink(filePath).catch(() => {});
          }
        }
      },
      catch: () => undefined,
    }).pipe(Effect.ignoreCause({ log: false }));

  const createItem: VibeBoardsShape["createItem"] = (input) =>
    withLock(
      Effect.gen(function* () {
        yield* requireProject(input.projectId);
        const board = yield* ensureBoard(input.projectId);
        const existing = yield* store
          .countItems(input.projectId)
          .pipe(Effect.mapError(storeFailure("counting items")));
        if (existing >= VIBE_MAX_ITEMS_PER_BOARD) {
          return yield* new VibeInvalidRequestError({
            detail: `A board holds at most ${VIBE_MAX_ITEMS_PER_BOARD} items. Delete finished ones to add more.`,
          });
        }
        const bounds = yield* store
          .queuePositionBounds(input.projectId)
          .pipe(Effect.mapError(storeFailure("reading the queue")));
        const now = yield* nowIso;
        const itemId = VibeItemId.make(NodeCrypto.randomUUID());
        const uploadedAttachments = yield* persistUploadedAttachments(itemId, input.attachments);
        const referencedAttachments = resolveExistingAttachmentIds(input.attachmentIds);
        const attachments = [...uploadedAttachments, ...referencedAttachments].slice(
          0,
          VIBE_MAX_ITEM_ATTACHMENTS,
        );
        const item: VibeItemRecord = {
          itemId,
          projectId: input.projectId,
          title: input.title,
          description: input.description.trim(),
          status: "queued",
          position: (bounds.max ?? 0) + 1,
          workerThreadId: null,
          advisorThreadId: null,
          workspaceKind: null,
          branch: null,
          baseBranch: null,
          worktreePath: null,
          reviewRound: 0,
          reviewRoundLimit: board.maxReviewRounds,
          submittedSummary: null,
          attention: null,
          mergedCommit: null,
          releaseApprovedAt: null,
          releaseThreadId: null,
          releaseDecision: null,
          releaseSummary: null,
          releaseVersion: null,
          mergePriority: false,
          itemType: input.itemType ?? null,
          priority: input.priority ?? null,
          tags: normalizeTags(input.tags),
          attachments,
          createdAt: now,
          updatedAt: now,
          startedAt: null,
          completedAt: null,
          activeReviewId: null,
          promptSeq: 0,
          promptText: null,
          promptMessageId: null,
          promptDispatchedAt: null,
          promptAttempts: 0,
          resumeNote: null,
          submittedAt: null,
          advisorPromptMessageId: null,
          advisorPromptDispatchedAt: null,
          advisorPromptAttempts: 0,
          advisorReason: null,
          releasePromptMessageId: null,
          releasePromptDispatchedAt: null,
          releasePromptAttempts: 0,
          releaseWorkspaceFingerprint: null,
          releaseAudit: null,
          releaseNudgedAt: null,
          releaseConflictFiles: [],
        };
        yield* store.insertItem(item).pipe(Effect.mapError(storeFailure("adding the item")));
        return item;
      }),
    ).pipe(
      Effect.tap((item) => finishChange(item.projectId)),
      Effect.map(toVibeItem),
    );

  const updateItem: VibeBoardsShape["updateItem"] = (input) =>
    withLock(
      Effect.gen(function* () {
        const item = yield* requireItem(input.itemId);
        const editingBrief = input.title !== undefined || input.description !== undefined;
        if (editingBrief && vibeItemHoldsAgentSlot(item.status)) {
          return yield* new VibeInvalidRequestError({
            detail:
              "An agent is working on this item. Edit the brief once it is done or needs you.",
          });
        }

        const existingAttachments = item.attachments ?? [];
        const removeIds = new Set(input.removeAttachmentIds ?? []);
        const removedAttachments = existingAttachments.filter((entry) => removeIds.has(entry.id));
        const keptAttachments = existingAttachments.filter((entry) => !removeIds.has(entry.id));
        const uploadedAttachments = yield* persistUploadedAttachments(
          item.itemId,
          input.addAttachments,
        );
        const existingIds = new Set(keptAttachments.map((entry) => entry.id));
        const referencedAttachments = resolveExistingAttachmentIds(input.addAttachmentIds).filter(
          (entry) => !existingIds.has(entry.id),
        );
        const addedAttachments = [...uploadedAttachments, ...referencedAttachments];
        const nextAttachments = [...keptAttachments, ...addedAttachments].slice(
          0,
          VIBE_MAX_ITEM_ATTACHMENTS,
        );

        const now = yield* nowIso;
        const next: VibeItemRecord = {
          ...item,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.description !== undefined ? { description: input.description.trim() } : {}),
          ...(input.itemType !== undefined ? { itemType: input.itemType } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.tags !== undefined ? { tags: normalizeTags(input.tags) } : {}),
          attachments: nextAttachments,
          updatedAt: now,
        };
        yield* store.saveItem(next).pipe(Effect.mapError(storeFailure("saving the item")));
        if (removedAttachments.length > 0) {
          yield* removeAttachmentFiles(removedAttachments);
        }

        const attachmentsChanged = addedAttachments.length > 0 || removedAttachments.length > 0;
        if (attachmentsChanged && vibeItemHoldsAgentSlot(item.status)) {
          let targetThreadId: ThreadId | null = null;
          if (item.status === "working") {
            targetThreadId = item.advisorThreadId ?? item.workerThreadId;
          } else if (item.status === "reviewing" && item.activeReviewId !== null) {
            const activeReview = yield* store
              .getReview(VibeReviewId.make(item.activeReviewId))
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isSome(activeReview) && activeReview.value.status === "running") {
              targetThreadId = activeReview.value.reviewerThreadId;
            }
          }
          const parts: Array<string> = [];
          if (addedAttachments.length > 0) {
            parts.push(`added ${addedAttachments.map((entry) => entry.name).join(", ")}`);
          }
          if (removedAttachments.length > 0) {
            parts.push(`removed ${removedAttachments.map((entry) => entry.name).join(", ")}`);
          }
          if (targetThreadId !== null && Option.isSome(engine)) {
            const messageId = MessageId.make(
              `${VIBE_PROMPT_MESSAGE_ID_PREFIX}attachments:${item.itemId}:${NodeCrypto.randomBytes(4).toString("hex")}`,
            );
            yield* engine.value
              .dispatch({
                type: "thread.turn.start",
                commandId: CommandId.make(`vibe-attachments:${messageId}`),
                threadId: targetThreadId,
                message: {
                  messageId,
                  role: "user",
                  text: `The user updated the attachments on "${next.title}": ${parts.join("; ")}. Take these updated attachments into account as you continue.`,
                  inputOrigin: "agent-loop",
                  attachments: [...addedAttachments],
                },
                runtimeMode: "full-access",
                interactionMode: "agent",
                createdAt: now,
              })
              .pipe(Effect.ignoreCause({ log: true }));
          }
          yield* addNote({
            item: next,
            kind: "system",
            text: `Attachments updated (${parts.join("; ")})${targetThreadId !== null ? "; notified active agent." : "."}`,
          });
        }
        return next;
      }),
    ).pipe(
      Effect.tap((item) => changed(item.projectId)),
      Effect.map(toVibeItem),
    );

  const dispatchThreadInterrupt = (
    threadId: ThreadId,
    request?: { readonly pauseId: string; readonly turnId: TurnId | undefined | null },
  ) =>
    Effect.gen(function* () {
      if (Option.isNone(engine)) {
        return yield* new VibeInvalidRequestError({
          detail: "The release turn cannot be interrupted here.",
        });
      }
      yield* engine.value.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make(
          request
            ? `vibe-cancel-release:${request.pauseId}:${request.turnId ?? "pending"}`
            : `vibe-interrupt:${threadId}:${NodeCrypto.randomBytes(4).toString("hex")}`,
        ),
        threadId,
        ...(request?.turnId ? { turnId: request.turnId } : {}),
        createdAt: yield* nowIso,
      });
    });

  const interruptThreadIfRunning = (threadId: ThreadId) =>
    dispatchThreadInterrupt(threadId).pipe(Effect.ignoreCause({ log: true }));

  const abandonActiveReview = Effect.fn("VibeBoards.abandonActiveReview")(function* (
    item: VibeItemRecord,
    now: string,
  ) {
    if (item.activeReviewId === null) {
      return { invalidated: false, reviewerThreadId: null as ThreadId | null };
    }
    const review = yield* store.getReview(VibeReviewId.make(item.activeReviewId));
    if (
      Option.isSome(review) &&
      review.value.itemId === item.itemId &&
      (review.value.status === "running" || review.value.status === "paused")
    ) {
      yield* store.saveReview({ ...review.value, status: "invalid", completedAt: now });
      return {
        invalidated: true,
        reviewerThreadId: review.value.status === "running" ? review.value.reviewerThreadId : null,
      };
    }
    return { invalidated: false, reviewerThreadId: null as ThreadId | null };
  });

  const moveItem: VibeBoardsShape["moveItem"] = (input) =>
    withLock(
      Effect.gen(function* () {
        const item = yield* requireItem(input.itemId);
        const returningToQueue = item.status === "working" || item.status === "reviewing";
        if (item.status !== "queued" && !returningToQueue) {
          return yield* new VibeInvalidRequestError({
            detail: "Only queued, in-progress, or in-review items can be moved into the queue.",
          });
        }
        if (item.status === "queued" && input.beforeItemId === input.itemId) {
          return { next: item, returningToQueue: false };
        }
        const listed = yield* store
          .listItems(item.projectId)
          .pipe(Effect.mapError(storeFailure("reading the queue")));
        const allQueued = listed.filter((entry) => entry.status === "queued");
        if (item.status === "queued") {
          const currentIndex = allQueued.findIndex((entry) => entry.itemId === item.itemId);
          const alreadyInPlace =
            currentIndex >= 0 &&
            (input.beforeItemId === null
              ? currentIndex === allQueued.length - 1
              : allQueued[currentIndex + 1]?.itemId === input.beforeItemId);
          if (alreadyInPlace) {
            return { next: item, returningToQueue: false };
          }
        }
        let queue = allQueued.filter((entry) => entry.itemId !== item.itemId);
        const now = yield* nowIso;
        const initialBeforeIndex =
          input.beforeItemId === null
            ? -1
            : queue.findIndex((entry) => entry.itemId === input.beforeItemId);
        if (input.beforeItemId !== null && initialBeforeIndex < 0) {
          return yield* new VibeInvalidRequestError({
            detail: "The item to move before is not queued on this board.",
          });
        }

        const threadsToInterrupt: Array<ThreadId> = [];
        if (returningToQueue) {
          if (item.advisorThreadId !== null) threadsToInterrupt.push(item.advisorThreadId);
          if (item.workerThreadId !== null) threadsToInterrupt.push(item.workerThreadId);
        }

        const { next, placedAtFront } = yield* store
          .withTransaction(
            Effect.gen(function* () {
              let bumpedReviewRoundLimit = item.reviewRoundLimit;
              if (returningToQueue && item.status === "reviewing" && item.activeReviewId !== null) {
                const abandoned = yield* abandonActiveReview(item, now);
                if (abandoned.reviewerThreadId !== null) {
                  threadsToInterrupt.push(abandoned.reviewerThreadId);
                }
                if (abandoned.invalidated) {
                  bumpedReviewRoundLimit = item.reviewRoundLimit + 1;
                }
              }

              let position: number;
              let placedAtFront = false;
              if (input.beforeItemId === null) {
                const last = queue.at(-1);
                position = (last?.position ?? 0) + 1;
                placedAtFront = queue.length === 0;
              } else {
                let beforeIndex = initialBeforeIndex;
                placedAtFront = beforeIndex === 0;
                const candidate = positionBefore(queue, beforeIndex);
                if (candidate === null) {
                  // Positions ran out of room after many moves into one gap; renumber.
                  queue = queue.map((entry, index) => ({
                    ...entry,
                    position: index + 1,
                    updatedAt: now,
                  }));
                  for (const entry of queue) {
                    yield* store.saveItem(entry);
                  }
                  beforeIndex = queue.findIndex((entry) => entry.itemId === input.beforeItemId);
                  position = positionBefore(queue, beforeIndex) ?? beforeIndex + 0.5;
                } else {
                  position = candidate;
                }
              }

              const next: VibeItemRecord = returningToQueue
                ? {
                    ...item,
                    status: "queued",
                    position,
                    activeReviewId: null,
                    reviewAcknowledgment: null,
                    attention: null,
                    promptText: null,
                    promptMessageId: null,
                    promptDispatchedAt: null,
                    promptAttempts: 0,
                    submittedAt: null,
                    advisorThreadId: null,
                    advisorPromptMessageId: null,
                    advisorPromptDispatchedAt: null,
                    advisorPromptAttempts: 0,
                    advisorReason: null,
                    reviewRoundLimit: bumpedReviewRoundLimit,
                    resumeNote:
                      item.status === "reviewing"
                        ? "Returned from review to the queue. Verify your changes once more and call vibe_submit_work when ready for review."
                        : "Returned to the queue while in progress. Pick up right where you left off.",
                    updatedAt: now,
                  }
                : { ...item, position, updatedAt: now };

              yield* store.saveItem(next);
              return { next, placedAtFront };
            }),
          )
          .pipe(Effect.mapError(storeFailure("moving the item")));

        if (returningToQueue) {
          for (const threadId of threadsToInterrupt) {
            yield* interruptThreadIfRunning(threadId);
          }
          const board = yield* ensureBoard(item.projectId);
          // If the returned item is now first in line, pause the board so the
          // scheduler doesn't immediately reclaim the exact same item with a
          // confusing resume prompt.
          if (placedAtFront && board.status === "running") {
            yield* store
              .saveBoard({ ...board, status: "paused", updatedAt: now })
              .pipe(Effect.mapError(storeFailure("pausing the board")));
            yield* addNote({
              item: next,
              kind: "system",
              text:
                item.status === "reviewing"
                  ? "Returned from review to the front of the queue (board paused)."
                  : "Returned to the front of the queue (board paused).",
            });
          } else {
            yield* addNote({
              item: next,
              kind: "system",
              text:
                item.status === "reviewing"
                  ? "Returned from review to the queue."
                  : "Returned to the queue.",
            });
          }
        }
        return { next, returningToQueue };
      }),
    ).pipe(
      Effect.tap(({ next, returningToQueue }) =>
        returningToQueue ? finishChange(next.projectId) : changed(next.projectId),
      ),
      Effect.map(({ next }) => toVibeItem(next)),
    );

  const recordReleaseMember: VibeBoardsShape["recordReleaseMember"] = (item, outcome, now) =>
    Effect.gen(function* () {
      const releases = (yield* store.listShippingReleases(item.projectId)).filter(
        (release) =>
          release.itemIds.includes(item.itemId) &&
          !release.memberOutcomes?.some((member) => member.itemId === item.itemId),
      );
      if (releases.length === 0) return;
      const items = new Map(
        (yield* store.listItems(item.projectId)).map((entry) => [entry.itemId, entry]),
      );
      const board = Option.getOrNull(yield* store.getBoard(item.projectId));
      const autoDeploy =
        board !== null && board.deployMode === "auto" && hasVibeDeployConfig(board);
      for (const release of releases) {
        const outcomes = new Map(release.memberOutcomes?.map((member) => [member.itemId, member]));
        outcomes.set(item.itemId, outcome);
        for (const id of release.itemIds) {
          if (outcomes.has(id)) continue;
          const entry = items.get(id);
          if (!entry) outcomes.set(id, { itemId: id, status: "removed" });
          else if (entry.status === "done" && entry.mergedCommit) {
            outcomes.set(id, { itemId: id, status: "landed", commit: entry.mergedCommit });
          }
        }
        const memberOutcomes = [...outcomes.values()];
        const landedCommits = [
          ...new Set([
            ...release.landedCommits,
            ...memberOutcomes.flatMap((member) =>
              member.status === "landed" ? [member.commit] : [],
            ),
          ]),
        ];
        const status = !release.itemIds.every((id) => outcomes.has(id))
          ? "shipping"
          : landedCommits.length > 0
            ? "shipped"
            : "cancelled";
        yield* store.saveRelease({
          ...release,
          memberOutcomes,
          landedCommits,
          releaseVersion:
            release.releaseVersion ?? (outcome.status === "landed" ? item.releaseVersion : null),
          status,
          shippedAt: status === "shipped" ? now : null,
          deployStatus:
            status === "shipped" && autoDeploy
              ? (release.deployStatus ?? "queued")
              : release.deployStatus,
        });
      }
    });

  const requireReviewerEdit = (item: VibeItemRecord, pauseId: string) => {
    const pause = reviewerEditPause(item);
    return pause?.id === pauseId
      ? Effect.succeed(pause)
      : Effect.fail(
          new VibeInvalidRequestError({
            detail: "This pause has changed. Open the item again.",
          }),
        );
  };

  const reviewerEditCheckout = (item: VibeItemRecord) =>
    item.worktreePath !== null
      ? Effect.succeed(item.worktreePath)
      : projections.getProjectShellById(item.projectId).pipe(
          Effect.mapError(storeFailure("finding the project checkout")),
          Effect.flatMap((project) =>
            Option.isSome(project)
              ? Effect.succeed(project.value.workspaceRoot)
              : Effect.fail(
                  new VibeNotFoundError({ detail: "The project checkout is unavailable." }),
                ),
          ),
        );

  const inspectPausedEdit: VibeBoardsShape["inspectReviewerEdit"] = (input) =>
    Effect.gen(function* () {
      const item = yield* requireItem(input.itemId);
      const pause = yield* requireReviewerEdit(item, input.pauseId);
      const checkout = yield* reviewerEditCheckout(item);
      const linked =
        pause.source === "review" && item.activeReviewId !== null
          ? yield* store
              .getReview(VibeReviewId.make(item.activeReviewId))
              .pipe(Effect.mapError(storeFailure("reading the paused review")))
          : Option.none<VibeReviewRecord>();
      const baseline =
        pause.source === "release"
          ? item.releaseWorkspaceFingerprint
          : (Option.getOrNull(linked)?.workspaceFingerprint ?? null);
      const diff = yield* inspectReviewerEdit(git, checkout, baseline).pipe(
        Effect.mapError(
          (error) =>
            new VibeOperationError({
              operation: "Reading checkout changes",
              detail: error.detail,
            }),
        ),
      );
      yield* requireReviewerEdit(yield* requireItem(item.itemId), pause.id);
      return diff;
    });

  const activeReleaseTurn = (item: VibeItemRecord) =>
    Effect.gen(function* () {
      if (item.releaseThreadId === null) return null;
      const threadId = item.releaseThreadId;
      const shell = Option.getOrNull(
        yield* projections
          .getThreadShellById(threadId)
          .pipe(Effect.mapError(storeFailure("checking the release turn"))),
      );
      if (shell === null || !vibeThreadHasActiveTurn(shell)) return null;
      const owner = Option.getOrNull(
        yield* store
          .getItemByReleaseThread(threadId)
          .pipe(Effect.mapError(storeFailure("checking the release chat owner"))),
      );
      if (owner?.status === "merging" && owner.itemId !== item.itemId) return null;
      const turnId =
        shell.session?.activeTurnId ??
        (shell.latestTurn?.state === "running" ? shell.latestTurn.turnId : undefined);
      return { threadId, turnId };
    });

  const persistReviewerEdit = (
    input: VibeReviewerEditDecisionInput,
    worktreePath: string | null,
    acknowledgment: { checkout: VibeCheckoutSnapshot; legacyTarget: string | null } | null,
  ) =>
    withLock(
      Effect.gen(function* () {
        const item = yield* requireItem(input.itemId);
        const pause = yield* requireReviewerEdit(item, input.pauseId);
        if (
          item.worktreePath !== worktreePath ||
          (input.decision === "resume" && pause.cancelling)
        ) {
          return yield* new VibeInvalidRequestError({
            detail: "This pause has changed. Open the item again.",
          });
        }

        const activeTurn = pause.source === "release" ? yield* activeReleaseTurn(item) : null;
        if (activeTurn !== null) {
          if (input.decision === "resume") {
            return yield* new VibeInvalidRequestError({
              detail: "Wait for the release turn to finish before resuming.",
            });
          }
          if (pause.cancelling) return { next: item, interrupt: activeTurn, notify: false };
          const next = {
            ...item,
            attention: { ...item.attention!, reviewerEditPause: { ...pause, cancelling: true } },
          };
          yield* store
            .saveItem(next)
            .pipe(Effect.mapError(storeFailure("requesting cancellation")));
          return { next, interrupt: activeTurn, notify: true };
        }

        const legacyTarget = acknowledgment?.legacyTarget ?? null;
        const releaseAudit =
          item.releaseAudit ??
          (legacyTarget === null ? null : { targetBranch: legacyTarget, targetCommit: null });
        if (
          acknowledgment !== null &&
          pause.source === "release" &&
          item.releaseDecision === "approved" &&
          releaseAudit === null
        ) {
          return yield* new VibeInvalidRequestError({
            detail: "The approved release has changed.",
          });
        }
        const now = yield* nowIso;
        const next = yield* store
          .withTransaction(
            Effect.gen(function* () {
              const updated = { ...item, attention: null, updatedAt: now };
              if (acknowledgment === null) {
                yield* abandonActiveReview(item, now);
                yield* recordReleaseMember(item, { itemId: item.itemId, status: "cancelled" }, now);
                const cancelled: VibeItemRecord = {
                  ...updated,
                  ...CLEARED_REVIEW_FIELDS,
                  ...CLEARED_RELEASE_STATE,
                  reviewRoundLimit: Math.max(item.reviewRoundLimit, item.reviewRound + 1),
                  attention: {
                    kind: "reviewer-edit-cancelled",
                    message: `You cancelled the paused ${pause.source}. Choose Retry now to start a fresh attempt in the same checkout.`,
                    at: now,
                  },
                };
                yield* store.saveItem(cancelled);
                return cancelled;
              }

              if (pause.source === "release") {
                if (item.releaseDecision === "approved" && releaseAudit !== null) {
                  const resumed: VibeItemRecord = {
                    ...updated,
                    status: "merging",
                    releaseAudit: {
                      ...releaseAudit,
                      acknowledgedCheckout: acknowledgment.checkout,
                    },
                  };
                  yield* store.saveItem(resumed);
                  return resumed;
                }
                if (item.releaseDecision === "changes-requested") {
                  const resumed: VibeItemRecord = {
                    ...updated,
                    ...CLEARED_REVIEW_FIELDS,
                    ...CLEARED_PROMPT_FIELDS,
                    ...CLEARED_RELEASE_AUDIT_FIELDS,
                    status: "working",
                    promptText: item.promptText,
                    reviewAcknowledgment: acknowledgment.checkout,
                  };
                  yield* store.saveItem(resumed);
                  return resumed;
                }
                const resumed: VibeItemRecord = {
                  ...updated,
                  ...CLEARED_RELEASE_AUDIT_FIELDS,
                  status: "merging",
                  releasePromptMessageId: null,
                  releasePromptDispatchedAt: null,
                  releasePromptAttempts: 0,
                  releaseNudgedAt: null,
                };
                yield* store.saveItem(resumed);
                return resumed;
              }

              const linked =
                item.activeReviewId === null
                  ? Option.none<VibeReviewRecord>()
                  : yield* store.getReview(VibeReviewId.make(item.activeReviewId));
              const review = Option.getOrNull(linked);
              if (review?.itemId === item.itemId && review.round === item.reviewRound) {
                if (review.grades.length > 0) {
                  // Keep the review paused until VibeScheduler commits the checkout and updates reviewedCommit.
                  yield* store.saveReview({
                    ...review,
                    status: "paused",
                    completedAt: null,
                  });
                  const resumed: VibeItemRecord = {
                    ...updated,
                    status: "reviewing",
                    reviewAcknowledgment: acknowledgment.checkout,
                  };
                  yield* store.saveItem(resumed);
                  return resumed;
                }
                yield* store.saveReview({
                  ...review,
                  status: "invalid",
                  completedAt: now,
                });
              }
              const resumed: VibeItemRecord = {
                ...updated,
                status: "working",
                activeReviewId:
                  review?.itemId === item.itemId && review.round === item.reviewRound
                    ? item.activeReviewId
                    : null,
                reviewAcknowledgment: acknowledgment.checkout,
                reviewRoundLimit: Math.max(item.reviewRoundLimit, item.reviewRound + 1),
                submittedAt: null,
                promptText: null,
                promptMessageId: null,
                promptDispatchedAt: null,
                promptAttempts: 0,
                resumeNote:
                  "The user accepted the changes made during review. Inspect the edits, verify the work again, and submit a fresh review.",
              };
              yield* store.saveItem(resumed);
              return resumed;
            }),
          )
          .pipe(Effect.mapError(storeFailure("saving the reviewer edit decision")));
        yield* addNote({
          item: next,
          kind: "system",
          text:
            input.decision === "resume"
              ? `The user accepted the worktree changes and resumed the ${pause.source}.`
              : `The user cancelled the paused ${pause.source}.`,
        }).pipe(Effect.ignoreCause({ log: true }));
        return { next, interrupt: null, notify: true };
      }),
    );

  const decideReviewerEdit: VibeBoardsShape["decideReviewerEdit"] = (input) =>
    Effect.gen(function* () {
      const initial = yield* requireItem(input.itemId);
      const initialPause = yield* requireReviewerEdit(initial, input.pauseId);
      let acknowledgment: { checkout: VibeCheckoutSnapshot; legacyTarget: string | null } | null =
        null;
      if (input.decision === "resume") {
        let legacyTarget: string | null = null;
        if (initialPause.cancelling) {
          return yield* new VibeInvalidRequestError({
            detail: "Cancellation is already in progress.",
          });
        }
        if (
          initialPause.source === "release" &&
          (initial.worktreePath === null || initial.releaseDecision !== "approved")
        ) {
          return yield* new VibeInvalidRequestError({
            detail: "The approved release worktree is unavailable.",
          });
        }
        if (initialPause.source === "release" && !initial.releaseAudit) {
          const board = Option.getOrNull(
            yield* store
              .getBoard(initial.projectId)
              .pipe(Effect.mapError(storeFailure("reading the release target"))),
          );
          legacyTarget = board?.targetBranch ?? initial.baseBranch;
          if (legacyTarget === null) {
            const context = yield* requireProject(initial.projectId);
            if (context.detection.kind !== "worktree") {
              return yield* new VibeInvalidRequestError({
                detail: "The release target branch is unavailable.",
              });
            }
            legacyTarget = context.detection.baseBranch;
          }
        }
        const checkout = yield* reviewerEditCheckout(initial);
        const snapshot = yield* snapshotVibeCheckout(git, checkout).pipe(
          Effect.mapError(
            (error) =>
              new VibeOperationError({
                operation: "Reading the checkout",
                detail: error.detail,
              }),
          ),
        );
        if (checkoutFingerprint(snapshot) !== input.checkoutToken) {
          return yield* new VibeReviewerEditStaleError({
            detail:
              "The checkout changed since it was inspected. Refresh the changes before resuming.",
          });
        }
        acknowledgment = { checkout: snapshot, legacyTarget };
      }

      const { next, interrupt, notify } = yield* persistReviewerEdit(
        input,
        initial.worktreePath,
        acknowledgment,
      );
      if (interrupt !== null) {
        yield* dispatchThreadInterrupt(interrupt.threadId, {
          pauseId: initialPause.id,
          turnId: interrupt.turnId,
        }).pipe(
          Effect.catch((error) =>
            withLock(
              Effect.gen(function* () {
                const current = yield* requireItem(input.itemId);
                const pause = reviewerEditPause(current);
                if (pause?.id === input.pauseId && pause.cancelling) {
                  yield* store
                    .saveItem({
                      ...current,
                      attention: {
                        ...current.attention!,
                        reviewerEditPause: { ...pause, cancelling: false },
                      },
                    })
                    .pipe(Effect.mapError(storeFailure("restoring the pause")));
                  yield* changed(current.projectId);
                }
                return yield* new VibeOperationError({
                  operation: "Stopping the release turn",
                  detail: String(error),
                });
              }),
            ),
          ),
        );
      }
      if (notify) yield* finishChange(next.projectId);
      return toVibeItem(next);
    });

  const deleteItem: VibeBoardsShape["deleteItem"] = (itemId) =>
    withLock(
      Effect.gen(function* () {
        const item = yield* requireItem(itemId);
        if (
          vibeItemHoldsAgentSlot(item.status) ||
          (reviewerEditPause(item)?.source === "release" &&
            (yield* activeReleaseTurn(item)) !== null)
        ) {
          return yield* new VibeInvalidRequestError({
            detail: "An agent is working on this item. Stop it in its chat first.",
          });
        }
        yield* store
          .withTransaction(
            Effect.gen(function* () {
              if (vibeItemAwaitsReviewerEditDecision(item)) {
                yield* abandonActiveReview(item, yield* nowIso);
              }
              yield* store.deleteItem(itemId);
              yield* recordReleaseMember(item, { itemId, status: "removed" }, yield* nowIso);
            }),
          )
          .pipe(Effect.mapError(storeFailure("deleting the item")));
        return item;
      }),
    ).pipe(Effect.flatMap((item) => finishChange(item.projectId)));

  // Called while holding the board lock so direct transitions and queue pickup
  // share the same capacity check.
  const requirePickupCapacity = (
    item: VibeItemRecord,
    board: VibeBoard,
    usesWorktrees: boolean,
    options?: { readonly ignoreMergePriority?: boolean },
  ) =>
    Effect.gen(function* () {
      const capacity = usesWorktrees ? Math.max(1, board.maxConcurrentAgents) : 1;
      const reserved = yield* store.listCapacityItems().pipe(
        Effect.map((items) => items.filter((entry) => entry.itemId !== item.itemId)),
        Effect.mapError(storeFailure("reading agent capacity")),
      );
      const boardItems = reserved.filter(
        (entry) => entry.projectId === item.projectId && vibeItemReservesAgentCapacity(entry),
      );
      if (!options?.ignoreMergePriority && boardItems.some((entry) => entry.mergePriority)) {
        return yield* new VibeInvalidRequestError({
          detail: "Resolve the priority merge item before starting more work on this board.",
        });
      }
      const activeOnBoard = boardItems.length;
      if (activeOnBoard >= capacity) {
        return yield* new VibeInvalidRequestError({
          detail: usesWorktrees
            ? `All ${capacity} agent ${capacity === 1 ? "slot is" : "slots are"} currently busy on this board.`
            : "This folder runs one active item at a time. Wait for the active item to finish or move it back to Queue.",
        });
      }
      const capacityByProject = new Map<ProjectId, number>();
      for (const entry of reserved) {
        capacityByProject.set(entry.projectId, (capacityByProject.get(entry.projectId) ?? 0) + 1);
      }
      let occupied = 0;
      for (const [projectId, count] of capacityByProject) {
        const project = yield* projections
          .getProjectShellById(projectId)
          .pipe(Effect.mapError(storeFailure("checking board capacity")));
        if (Option.isSome(project)) occupied += count;
      }
      if (occupied >= VIBE_MAX_CONCURRENT_AGENTS_GLOBAL) {
        return yield* new VibeInvalidRequestError({
          detail: "All agent slots on this host are currently reserved.",
        });
      }
    });

  const retryItem: VibeBoardsShape["retryItem"] = (itemId, placement) =>
    withLock(
      Effect.gen(function* () {
        const item = yield* requireItem(itemId);
        if (vibeItemAwaitsReviewerEditDecision(item)) {
          return yield* new VibeInvalidRequestError({
            detail: "Choose Resume anyway or Cancel on the paused item first.",
          });
        }
        if (item.status !== "needs-you" || item.attention === null) {
          return yield* new VibeInvalidRequestError({
            detail: "Only items that need you can be retried.",
          });
        }
        const board = yield* ensureBoard(item.projectId);
        const now = yield* nowIso;
        if (
          item.attention.kind === "merge-blocked" ||
          (vibeItemHasBlockedCheckoutCommit(item) && placement !== "end")
        ) {
          const retryReview = item.attention.kind === "review-commit-blocked";
          yield* requirePickupCapacity(item, board, item.workspaceKind === "worktree", {
            ignoreMergePriority: vibeItemHasBlockedCheckoutCommit(item),
          });
          // Keep the existing verdict and retry the failed Git step.
          const next: VibeItemRecord = {
            ...item,
            status: retryReview ? "reviewing" : "merging",
            attention: null,
            updatedAt: now,
          };
          yield* store.saveItem(next).pipe(Effect.mapError(storeFailure("retrying the item")));
          yield* addNote({
            item,
            kind: "system",
            text: retryReview ? "Retrying the acknowledged review commit." : "Retrying the merge.",
          });
          return next;
        }
        const bounds = yield* store
          .queuePositionBounds(item.projectId)
          .pipe(Effect.mapError(storeFailure("reading the queue")));
        const position = placement === "front" ? (bounds.min ?? 1) - 1 : (bounds.max ?? 0) + 1;
        const wasCommitBlocked = vibeItemHasBlockedCheckoutCommit(item);
        const wasReleaseCommitBlocked = item.attention.kind === "release-commit-blocked";
        const resumeNote =
          item.attention.kind === "reviewer-edit-cancelled"
            ? "A previous attempt on this checkout was cancelled after checkout changes. Inspect the current checkout and verify the work before submitting."
            : item.attention.kind === "review-not-submitted"
              ? `The last review could not be used: ${item.attention.message} If the work is complete, verify it once more and submit it again.`
              : `It stopped because: ${item.attention.message}`;
        const next: VibeItemRecord = {
          ...item,
          ...CLEARED_PROMPT_FIELDS,
          ...CLEARED_ADVISOR_FIELDS,
          status: "queued",
          position,
          attention: null,
          ...(wasCommitBlocked
            ? CLEARED_REVIEW_FIELDS
            : {
                activeReviewId: item.reviewAcknowledgment ? null : item.activeReviewId,
                reviewAcknowledgment: null,
              }),
          ...(wasReleaseCommitBlocked ? CLEARED_RELEASE_STATE : {}),
          ...(wasCommitBlocked || placement === "end" ? { mergePriority: false } : {}),
          // A deleted chat cannot be resumed, and a chat that could not be opened
          // (before any prompt) cannot be opened again under the same command:
          // either way the item starts a new chat in the same worktree.
          workerThreadId:
            item.attention.kind === "chat-deleted" ||
            (item.attention.kind === "setup-failed" && item.promptSeq === 0)
              ? null
              : item.workerThreadId,
          reviewRoundLimit:
            item.attention.kind === "review-cap"
              ? item.reviewRound + board.maxReviewRounds
              : wasCommitBlocked
                ? Math.max(item.reviewRoundLimit, item.reviewRound + 1)
                : item.reviewRoundLimit,
          resumeNote,
          updatedAt: now,
        };
        yield* store
          .withTransaction(
            Effect.gen(function* () {
              if (wasCommitBlocked) {
                yield* abandonActiveReview(item, now);
              }
              yield* store.saveItem(next);
              if (wasReleaseCommitBlocked) {
                yield* recordReleaseMember(next, { itemId: item.itemId, status: "cancelled" }, now);
              }
            }),
          )
          .pipe(Effect.mapError(storeFailure("retrying the item")));
        yield* addNote({
          item,
          kind: "system",
          text:
            placement === "front"
              ? "Retried: back at the front of the queue."
              : "Moved to the end of the queue.",
        });
        return next;
      }),
    ).pipe(
      Effect.tap((item) => finishChange(item.projectId)),
      Effect.map(toVibeItem),
    );

  const startItem: VibeBoardsShape["startItem"] = (itemId) =>
    Effect.gen(function* () {
      const initial = yield* requireItem(itemId);
      const context = yield* requireProject(initial.projectId);
      return yield* withLock(
        Effect.gen(function* () {
          const item = yield* requireItem(itemId);
          if (item.status !== "queued") {
            return yield* new VibeInvalidRequestError({
              detail: "Only queued items can be started manually.",
            });
          }
          const board = yield* ensureBoard(item.projectId);
          if (board.status !== "running") {
            return yield* new VibeInvalidRequestError({
              detail: "Resume the board before starting queued items.",
            });
          }
          yield* requirePickupCapacity(item, board, context.detection.kind === "worktree");
          const now = yield* nowIso;
          const started: VibeItemRecord = {
            ...item,
            status: "working",
            startedAt: item.startedAt ?? now,
            promptMessageId: null,
            updatedAt: now,
          };
          yield* store.saveItem(started).pipe(Effect.mapError(storeFailure("starting the item")));
          yield* addNote({
            item: started,
            kind: "system",
            text: "Started manually from the queue.",
          });
          return started;
        }),
      );
    }).pipe(
      Effect.tap((item) => finishChange(item.projectId)),
      Effect.map(toVibeItem),
    );

  const acceptItem: VibeBoardsShape["acceptItem"] = (input) =>
    withLock(
      Effect.gen(function* () {
        const item = yield* requireItem(input.itemId);
        if (vibeItemAwaitsReviewerEditDecision(item)) {
          return yield* new VibeInvalidRequestError({
            detail: "Choose Resume anyway or Cancel on the paused item first.",
          });
        }
        if (
          item.attention?.kind === "reviewer-edit-cancelled" ||
          vibeItemHasBlockedCheckoutCommit(item)
        ) {
          return yield* new VibeInvalidRequestError({
            detail:
              item.attention?.kind === "release-commit-blocked"
                ? "Use Retry merge to continue from this state."
                : "Use Retry now to continue from this state.",
          });
        }
        if (item.status === "done" || item.status === "merging") {
          return yield* new VibeInvalidRequestError({
            detail:
              item.status === "done"
                ? "This item is already done."
                : "This item is already merging into its base branch.",
          });
        }
        const board = yield* ensureBoard(item.projectId);
        const now = yield* nowIso;

        // Interrupt any active Builder, Advisor, or Reviewer chats cleanly.
        if (item.workerThreadId) yield* interruptThreadIfRunning(item.workerThreadId);
        if (item.advisorThreadId) yield* interruptThreadIfRunning(item.advisorThreadId);
        const abandonedReview = yield* abandonActiveReview(item, now).pipe(
          Effect.mapError(storeFailure("closing the active review")),
        );
        if (abandonedReview.reviewerThreadId !== null) {
          yield* interruptThreadIfRunning(abandonedReview.reviewerThreadId);
        }

        // Resolve the target graded review (explicit reviewId, or latest graded review).
        const allReviews = yield* store
          .listReviews(item.projectId)
          .pipe(Effect.mapError(storeFailure("listing reviews")));
        const itemReviews = allReviews.filter((entry) => entry.itemId === item.itemId);
        let targetReview: VibeReviewRecord | null = null;
        if (input.reviewId !== undefined) {
          targetReview = itemReviews.find((entry) => entry.reviewId === input.reviewId) ?? null;
          if (targetReview === null) {
            return yield* new VibeNotFoundError({
              detail: "That review round no longer exists for this item.",
            });
          }
          if (targetReview.status === "paused" || targetReview.status === "invalid") {
            return yield* new VibeInvalidRequestError({
              detail: "Paused or invalid review rounds cannot be accepted directly.",
            });
          }
        } else {
          const graded = itemReviews
            .filter(
              (entry) =>
                entry.grades.length > 0 && entry.status !== "invalid" && entry.status !== "paused",
            )
            .toSorted((left, right) => right.round - left.round);
          targetReview = graded[0] ?? null;
        }

        const lowest = targetReview ? lowestVibeGrade(targetReview.grades) : null;
        let resetNote = "";
        if (item.workspaceKind === "worktree" && item.worktreePath !== null) {
          if (targetReview?.reviewedCommit) {
            const reset = yield* resetVibeWorktreeToCommit(git, {
              worktree: item.worktreePath,
              commit: targetReview.reviewedCommit,
            }).pipe(
              Effect.mapError(
                (error) =>
                  new VibeOperationError({
                    operation: "resetting worktree to reviewed snapshot",
                    detail: error.detail,
                  }),
              ),
            );
            if (!reset.ok) {
              return yield* new VibeOperationError({
                operation: "resetting worktree to reviewed snapshot",
                detail: reset.detail,
              });
            }
            resetNote = ` Reset worktree to Round ${targetReview.round} (${targetReview.reviewedCommit.slice(0, 8)}).`;
          } else {
            yield* commitVibeWorktreeLeftovers(git, {
              worktree: item.worktreePath,
              title: item.title,
            }).pipe(Effect.ignoreCause({ log: true }));
          }
        }

        const isWorktree = item.workspaceKind === "worktree";
        const shouldMergeNow =
          isWorktree &&
          ((board.releaseApproval ?? "manual") === "auto" || input.shipImmediately === true);
        const nextStatus: VibeItemRecord["status"] = !isWorktree
          ? "done"
          : shouldMergeNow
            ? "merging"
            : "ready-to-release";

        const next: VibeItemRecord = {
          ...item,
          ...CLEARED_REVIEW_FIELDS,
          ...CLEARED_PROMPT_FIELDS,
          ...CLEARED_ADVISOR_FIELDS,
          ...CLEARED_RELEASE_AUDIT_FIELDS,
          status: nextStatus,
          attention: null,
          releaseApprovedAt: shouldMergeNow ? now : null,
          completedAt: nextStatus === "done" ? now : item.completedAt,
          updatedAt: now,
        };
        yield* store.saveItem(next).pipe(Effect.mapError(storeFailure("accepting the item")));

        if (shouldMergeNow) {
          yield* store
            .insertRelease(
              makeInitialReleaseRecord({
                releaseId: VibeReleaseId.make(NodeCrypto.randomUUID()),
                projectId: item.projectId,
                baseBranch: board.targetBranch ?? item.baseBranch,
                releaseVersion: null,
                status: "shipping",
                autoApproved: false,
                itemIds: [item.itemId],
                itemTitles: [item.title],
                landedCommits: [],
                createdAt: now,
                shippedAt: null,
              }),
            )
            .pipe(Effect.ignoreCause({ log: true }));
        }

        const gradeSummary =
          targetReview && lowest
            ? `Accepted Round ${targetReview.round} (min grade ${lowest}) as-is.`
            : "Accepted current work as-is.";
        const destinationNote = !isWorktree
          ? " Marked Done."
          : shouldMergeNow
            ? ` Merging into ${item.baseBranch ?? "base branch"}.`
            : " Staged in Release for approval.";
        yield* addNote({
          item: next,
          kind: "system",
          text: `${gradeSummary}${resetNote}${destinationNote}`,
        });
        return next;
      }),
    ).pipe(
      Effect.tap((item) => finishChange(item.projectId)),
      Effect.map(toVibeItem),
    );

  const itemImages: VibeBoardsShape["itemImages"] = (itemId) =>
    Effect.gen(function* () {
      const item = yield* requireItem(itemId);
      const reviews = yield* store
        .listReviews(item.projectId)
        .pipe(Effect.mapError(storeFailure("reading reviews")));
      const threadIds = [
        ...(item.workerThreadId ? [item.workerThreadId] : []),
        ...reviews
          .filter((review) => review.itemId === itemId)
          .map((review) => review.reviewerThreadId),
      ];
      const images = yield* store
        .listThreadImages({ threadIds, limit: ITEM_IMAGES_LIMIT })
        .pipe(Effect.mapError(storeFailure("reading the item's images")));
      return {
        images: images.map((image) => ({
          threadId: image.threadId,
          attachmentId: image.attachmentId,
          title: image.title,
          createdAt: image.createdAt,
        })),
      };
    });

  const autoIntake: VibeBoardsShape["autoIntake"] = (input) =>
    Effect.gen(function* () {
      const prompt = input.prompt.trim();
      const uploadCount = input.attachments?.length ?? 0;
      if (prompt.length === 0 && uploadCount === 0) {
        return yield* new VibeInvalidRequestError({
          detail: "Enter a request or attach media before submitting.",
        });
      }
      if (Option.isNone(engine)) {
        return yield* new VibeOperationError({
          operation: "starting Auto intake",
          detail: "Orchestration engine is unavailable on this host.",
        });
      }
      const context = yield* requireProject(input.projectId);
      const board = yield* ensureBoard(input.projectId);
      const latestModel = yield* store
        .latestProjectModelSelection(input.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none<ModelSelection>()));
      const modelSelection =
        input.modelSelection ??
        board.advisorModelSelection ??
        board.modelSelection ??
        context.defaultModelSelection ??
        Option.getOrNull(latestModel);
      if (modelSelection === null) {
        return yield* new VibeInvalidRequestError({
          detail: "Choose a Builder or Advisor model on the Vibe board before using Auto intake.",
        });
      }

      const intakeId = NodeCrypto.randomBytes(6).toString("hex");
      const attachments = yield* persistUploadedAttachments(
        `intake-${intakeId}`,
        input.attachments,
      );
      recordIntakeAttachments(attachments);

      const threadId = ThreadId.make(
        `${VIBE_INTAKE_THREAD_ID_PREFIX}${input.projectId}:${intakeId}`,
      );
      const firstLine = prompt.split(/\r?\n/u)[0]?.trim() ?? "";
      const title = clip(firstLine.length > 0 ? `Auto: ${firstLine}` : "Auto: Media request", 80);
      const now = yield* nowIso;
      yield* engine.value
        .dispatch({
          type: "thread.create",
          commandId: CommandId.make(`vibe-intake-thread:${threadId}`),
          threadId,
          projectId: input.projectId,
          title: title as VibeItem["title"],
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "agent",
          branch: null,
          worktreePath: null,
          createdAt: now,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new VibeOperationError({
                operation: "creating Auto intake chat",
                detail: error.message,
              }),
          ),
        );

      const messageId = MessageId.make(`${VIBE_PROMPT_MESSAGE_ID_PREFIX}intake:${intakeId}`);
      yield* engine.value
        .dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`vibe-intake-turn:${intakeId}`),
          threadId,
          message: {
            messageId,
            role: "user",
            text: vibeAutoIntakePrompt({
              projectTitle: context.title,
              prompt,
              attachments: attachments.map((entry) => ({ id: entry.id, name: entry.name })),
            }),
            inputOrigin: "agent-loop",
            attachments: [...attachments],
          },
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "agent",
          createdAt: now,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new VibeOperationError({
                operation: "starting Auto intake turn",
                detail: error.message,
              }),
          ),
        );

      return { threadId };
    });

  const listTrackedAutoTagThreads: VibeBoardsShape["listTrackedAutoTagThreads"] = () =>
    Effect.sync(() => [...activeAutoTagByProject.values()].map((entry) => entry.threadId));

  const untrackAutoTagThread: VibeBoardsShape["untrackAutoTagThread"] = (threadId) =>
    Effect.sync(() => {
      for (const [key, entry] of activeAutoTagByProject) {
        if (entry.threadId === threadId) {
          activeAutoTagByProject.delete(key);
        }
      }
    });

  const autoTag: VibeBoardsShape["autoTag"] = (input) =>
    withLock(
      Effect.gen(function* () {
        if (Option.isNone(engine)) {
          return yield* new VibeOperationError({
            operation: "auto-applying tags",
            detail: "Orchestration engine is unavailable on this host.",
          });
        }
        const existingRun = activeAutoTagByProject.get(input.projectId);
        if (existingRun) {
          const nowMs = yield* Clock.currentTimeMillis;
          const existingShell = yield* projections
            .getThreadShellById(existingRun.threadId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          const stillActive = Option.isSome(existingShell)
            ? existingShell.value.archivedAt === null &&
              (existingShell.value.session?.status === "starting" ||
                existingShell.value.session?.status === "running" ||
                existingShell.value.session?.activeTurnId != null ||
                existingShell.value.latestTurn?.state === "running" ||
                existingShell.value.pendingWork != null ||
                (existingShell.value.latestTurn === null &&
                  nowMs - existingRun.startedAtMs < 15_000))
            : nowMs - existingRun.startedAtMs < 15_000;
          if (stillActive) {
            return yield* new VibeInvalidRequestError({
              detail: "An auto-tag chat is already running for this board.",
            });
          }
          activeAutoTagByProject.delete(input.projectId);
        }

        const context = yield* requireProject(input.projectId);
        const board = yield* ensureBoard(input.projectId);
        const allItems = yield* store
          .listItems(input.projectId)
          .pipe(Effect.mapError(storeFailure("listing items")));
        const needsTags = (item: VibeItemRecord) =>
          item.itemType == null || item.priority == null || (item.tags?.length ?? 0) === 0;
        const targets =
          input.itemId !== undefined
            ? allItems.filter((item) => item.itemId === input.itemId)
            : allItems.filter(needsTags).slice(0, 40);
        if (targets.length === 0) {
          return yield* new VibeInvalidRequestError({
            detail:
              input.itemId !== undefined
                ? "That item no longer exists."
                : "Every item on this board already has tags applied.",
          });
        }
        const latestModel = yield* store
          .latestProjectModelSelection(input.projectId)
          .pipe(Effect.orElseSucceed(() => Option.none<ModelSelection>()));
        const modelSelection =
          board.advisorModelSelection ??
          board.modelSelection ??
          context.defaultModelSelection ??
          Option.getOrNull(latestModel);
        if (modelSelection === null) {
          return yield* new VibeInvalidRequestError({
            detail:
              "Choose a Builder or Advisor model on the Vibe board before auto-applying tags.",
          });
        }

        const tagRunId = NodeCrypto.randomBytes(6).toString("hex");
        const threadId = ThreadId.make(
          `${VIBE_TAG_THREAD_ID_PREFIX}${input.projectId}:${tagRunId}`,
        );
        const title =
          targets.length === 1
            ? clip(`Auto-tag: ${targets[0]!.title}`, 80)
            : `Auto-tag ${targets.length} Vibe items`;
        const now = yield* nowIso;
        yield* engine.value
          .dispatch({
            type: "thread.create",
            commandId: CommandId.make(`vibe-tag-thread:${threadId}`),
            threadId,
            projectId: input.projectId,
            title: title as VibeItem["title"],
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "agent",
            branch: null,
            worktreePath: null,
            createdAt: now,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new VibeOperationError({
                  operation: "creating Auto-tag chat",
                  detail: error.message,
                }),
            ),
          );

        const messageId = MessageId.make(`${VIBE_PROMPT_MESSAGE_ID_PREFIX}tag:${tagRunId}`);
        yield* engine.value
          .dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`vibe-tag-turn:${tagRunId}`),
            threadId,
            message: {
              messageId,
              role: "user",
              text: vibeAutoTagPrompt({
                projectTitle: context.title,
                items: targets.map((item) => ({
                  itemId: item.itemId,
                  title: item.title,
                  description: item.description,
                  itemType: item.itemType ?? null,
                  priority: item.priority ?? null,
                  tags: item.tags ?? [],
                })),
              }),
              inputOrigin: "agent-loop",
              attachments: [],
            },
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "agent",
            createdAt: now,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new VibeOperationError({
                  operation: "starting Auto-tag turn",
                  detail: error.message,
                }),
            ),
          );

        activeAutoTagByProject.set(input.projectId, {
          threadId,
          startedAtMs: yield* Clock.currentTimeMillis,
        });

        return {
          threadId,
          itemCount: NonNegativeInt.make(targets.length),
        } satisfies VibeAutoTagResult;
      }),
    );

  const renameTag: VibeBoardsShape["renameTag"] = (input) =>
    withLock(
      Effect.gen(function* () {
        yield* requireProject(input.projectId);
        const board = yield* ensureBoard(input.projectId);
        const fromLower = input.fromTag.trim().toLowerCase();
        const toTrimmed = input.toTag.trim() as VibeTag;
        const toLower = toTrimmed.toLowerCase();
        const now = yield* nowIso;

        const items = yield* store
          .listItems(input.projectId)
          .pipe(Effect.mapError(storeFailure("listing items")));
        for (const item of items) {
          const currentTags = item.tags ?? [];
          if (!currentTags.some((tag) => tag.trim().toLowerCase() === fromLower)) continue;
          const replaced = normalizeTags(
            currentTags.map((tag) => (tag.trim().toLowerCase() === fromLower ? toTrimmed : tag)),
          );
          yield* store
            .saveItem({
              ...item,
              tags: replaced,
              updatedAt: now,
            })
            .pipe(Effect.mapError(storeFailure("renaming item tag")));
        }

        const nextStyles: Record<string, VibeTagStyle> = { ...board.tagStyles };
        const fromKey = `tag:${fromLower}`;
        const toKey = `tag:${toLower}`;
        const existingFromStyle = nextStyles[fromKey];
        if (fromKey !== toKey) {
          delete nextStyles[fromKey];
        }
        const resolvedColor =
          input.color === null
            ? undefined
            : (input.color ?? nextStyles[toKey]?.color ?? existingFromStyle?.color);
        if (resolvedColor !== undefined) {
          nextStyles[toKey] = { color: resolvedColor };
        } else {
          delete nextStyles[toKey];
        }

        yield* store
          .saveBoard({
            ...board,
            tagStyles: nextStyles,
            updatedAt: now,
          })
          .pipe(Effect.mapError(storeFailure("saving tag styles")));
        return input.projectId;
      }),
    ).pipe(
      Effect.tap((projectId) => changed(projectId)),
      Effect.andThen(snapshot(input.projectId)),
    );

  const releasePreview: VibeBoardsShape["releasePreview"] = (projectId) =>
    Effect.gen(function* () {
      const context = yield* requireProject(projectId);
      const board = yield* ensureBoard(projectId);
      const [items, reviews, recentReleases] = yield* Effect.all([
        store.listItems(projectId),
        store.listReviews(projectId),
        store.listReleases(projectId, 20),
      ]).pipe(Effect.mapError(storeFailure("reading release preview")));

      const usesWorktrees = context.detection.kind === "worktree";
      const baseBranch =
        context.detection.kind === "worktree" ? context.detection.baseBranch : null;
      const availableBranches = usesWorktrees
        ? yield* listLocalBranches(git, context.workspaceRoot, baseBranch)
        : [];
      const targetBranch = board.targetBranch ?? baseBranch;
      const availableBranchSet = new Set(availableBranches);

      const latestPassedReviewByItem = new Map<string, VibeReviewRecord>();
      for (const review of reviews) {
        if (review.status !== "passed") continue;
        const current = latestPassedReviewByItem.get(review.itemId);
        if (!current || review.round >= current.round) {
          latestPassedReviewByItem.set(review.itemId, review);
        }
      }

      const inspectRecord = (item: VibeItemRecord) =>
        Effect.gen(function* (): Effect.fn.Return<VibeReleasePreviewItem, never> {
          const passedReview = latestPassedReviewByItem.get(item.itemId) ?? null;
          const lowestGrade = passedReview ? lowestVibeGrade(passedReview.grades) : null;
          const reviewSummary = passedReview?.summary ?? null;
          const compareBranch =
            targetBranch && availableBranchSet.has(targetBranch) ? targetBranch : item.baseBranch;
          const base = {
            itemId: item.itemId,
            title: item.title,
            status: item.status,
            itemType: item.itemType ?? null,
            priority: item.priority ?? null,
            tags: item.tags ?? [],
            branch: item.branch,
            baseBranch: targetBranch ?? item.baseBranch,
            lowestGrade,
            reviewSummary,
            releaseApprovedAt: item.releaseApprovedAt ?? null,
          };
          if (item.workspaceKind !== "worktree" || !item.worktreePath || !compareBranch) {
            return {
              ...base,
              commits: [],
              files: [],
              totalAdditions: NonNegativeInt.make(0),
              totalDeletions: NonNegativeInt.make(0),
              diff: "",
              diffTruncated: false,
              mergeStatus: "unknown",
              conflictFiles: [],
              error: null,
            };
          }
          const inspected = yield* inspectVibeItemChanges(git, {
            worktree: item.worktreePath,
            baseBranch: compareBranch,
          }).pipe(Effect.result);
          if (inspected._tag === "Failure") {
            return {
              ...base,
              commits: [],
              files: [],
              totalAdditions: NonNegativeInt.make(0),
              totalDeletions: NonNegativeInt.make(0),
              diff: "",
              diffTruncated: false,
              mergeStatus: "unknown",
              conflictFiles: [],
              error: inspected.failure.detail,
            };
          }
          return {
            ...base,
            commits: inspected.success.commits,
            files: inspected.success.files,
            totalAdditions: NonNegativeInt.make(inspected.success.totalAdditions),
            totalDeletions: NonNegativeInt.make(inspected.success.totalDeletions),
            diff: inspected.success.diff,
            diffTruncated: inspected.success.diffTruncated,
            mergeStatus: inspected.success.mergeStatus,
            conflictFiles: inspected.success.conflictFiles,
            error: null,
          };
        });

      const stagedRecords = items.filter((item) => item.status === "ready-to-release");
      const shippingRecords = items.filter(
        (item) =>
          item.status === "merging" ||
          ((item.status === "working" || item.status === "reviewing") &&
            item.releaseApprovedAt != null),
      );

      const stagedItems = yield* Effect.forEach(stagedRecords, inspectRecord);
      const shippingItems = yield* Effect.forEach(shippingRecords, inspectRecord);

      const fileCounts = new Map<string, number>();
      const uniqueFiles = new Set<string>();
      let totalAdditions = 0;
      let totalDeletions = 0;
      for (const entry of [...stagedItems, ...shippingItems]) {
        totalAdditions += entry.totalAdditions;
        totalDeletions += entry.totalDeletions;
        for (const file of entry.files) {
          uniqueFiles.add(file.path);
          fileCounts.set(file.path, (fileCounts.get(file.path) ?? 0) + 1);
        }
      }
      const overlappingFiles = [...fileCounts.entries()]
        .filter(([, count]) => count > 1)
        .map(([filePath]) => filePath)
        .toSorted();

      return {
        projectId,
        usesWorktrees,
        baseBranch,
        targetBranch,
        availableBranches,
        releaseApproval: board.releaseApproval ?? "manual",
        autoReleaseReview: board.autoReleaseReview !== false,
        deployMode: board.deployMode ?? "manual",
        deployWorkflowFiles: board.deployWorkflowFiles ?? [],
        deployPrompt: board.deployPrompt ?? null,
        deployModelSelection: board.deployModelSelection ?? null,
        stagedItems,
        shippingItems,
        overlappingFiles,
        totalFiles: NonNegativeInt.make(uniqueFiles.size),
        totalAdditions: NonNegativeInt.make(totalAdditions),
        totalDeletions: NonNegativeInt.make(totalDeletions),
        recentReleases: recentReleases.map(toVibeReleaseHistoryEntry),
      } satisfies VibeReleasePreviewResult;
    });

  const shipRelease: VibeBoardsShape["shipRelease"] = (input) =>
    withLock(
      Effect.gen(function* () {
        const context = yield* requireProject(input.projectId);
        const board = yield* ensureBoard(input.projectId);
        if (input.targetBranch !== undefined && !isValidVibeBranchName(input.targetBranch)) {
          return yield* new VibeInvalidRequestError({
            detail: `"${input.targetBranch}" is not a valid git branch name.`,
          });
        }
        const items = yield* store
          .listItems(input.projectId)
          .pipe(Effect.mapError(storeFailure("listing items")));
        const filterIds = input.itemIds ? new Set(input.itemIds) : null;
        const targets = items.filter(
          (item) =>
            item.status === "ready-to-release" &&
            (filterIds === null || filterIds.has(item.itemId)),
        );
        if (targets.length === 0) {
          return yield* new VibeInvalidRequestError({
            detail: "There are no Done items ready to ship in this release.",
          });
        }
        const now = yield* nowIso;
        if (input.targetBranch !== undefined && input.targetBranch !== board.targetBranch) {
          yield* store
            .saveBoard({
              ...board,
              targetBranch: input.targetBranch,
              updatedAt: now,
            })
            .pipe(Effect.mapError(storeFailure("saving target branch")));
        }
        const releaseId = VibeReleaseId.make(NodeCrypto.randomUUID());
        const baseBranch =
          input.targetBranch ??
          board.targetBranch ??
          targets[0]?.baseBranch ??
          (context.detection.kind === "worktree" ? context.detection.baseBranch : null);
        const requestedVersion = input.releaseVersion ?? null;
        const releaseEntry = makeInitialReleaseRecord({
          releaseId,
          projectId: input.projectId,
          baseBranch,
          releaseVersion: requestedVersion,
          status: "shipping",
          autoApproved: false,
          itemIds: targets.map((item) => item.itemId),
          itemTitles: targets.map((item) => item.title),
          landedCommits: [],
          createdAt: now,
          shippedAt: null,
        });
        yield* store
          .insertRelease(releaseEntry)
          .pipe(Effect.mapError(storeFailure("recording the release")));
        for (const item of targets) {
          const next: VibeItemRecord = {
            ...item,
            status: "merging",
            releaseApprovedAt: now,
            releaseThreadId: null,
            releaseDecision: null,
            releaseVersion: requestedVersion,
            releasePromptMessageId: null,
            releasePromptDispatchedAt: null,
            releasePromptAttempts: 0,
            releaseWorkspaceFingerprint: null,
            releaseAudit: null,
            releaseNudgedAt: null,
            releaseConflictFiles: [],
            updatedAt: now,
          };
          yield* store.saveItem(next).pipe(Effect.mapError(storeFailure("approving release item")));
          yield* addNote({
            item: next,
            kind: "system",
            text:
              board.autoReleaseReview !== false
                ? `Approved for release into ${baseBranch ?? "base branch"}; starting Release Agent audit.`
                : `Approved for release; merging into ${baseBranch ?? "base branch"}.`,
          });
        }
        return {
          releaseId,
          shippedCount: NonNegativeInt.make(targets.length),
        } satisfies VibeReleaseShipResult;
      }),
    ).pipe(Effect.tap(() => finishChange(input.projectId)));

  const rejectReleaseItem: VibeBoardsShape["rejectReleaseItem"] = (input) =>
    withLock(
      Effect.gen(function* () {
        const item = yield* requireItem(input.itemId);
        if (item.status !== "ready-to-release") {
          return yield* new VibeInvalidRequestError({
            detail: "Only items staged in Release can be sent back for revisions.",
          });
        }
        const now = yield* nowIso;
        const trimmedFeedback = input.feedback?.trim() ?? "";
        const promptText =
          trimmedFeedback.length > 0
            ? `Release review requested changes before shipping "${item.title}":\n\n${trimmedFeedback}\n\nApply these changes, verify your work, and call \`vibe_submit_work\` when ready, then end with AGENT_STOP on its own line.`
            : `Release review sent "${item.title}" back for another pass before shipping. Inspect your changes against ${item.baseBranch ?? "the base branch"}, polish anything incomplete, verify tests, and call \`vibe_submit_work\` when ready, then end with AGENT_STOP on its own line.`;
        const next: VibeItemRecord = {
          ...item,
          status: "working",
          releaseApprovedAt: null,
          activeReviewId: null,
          promptText,
          promptMessageId: null,
          promptDispatchedAt: null,
          promptAttempts: 0,
          submittedAt: null,
          reviewRoundLimit: Math.max(item.reviewRoundLimit, item.reviewRound + 2),
          updatedAt: now,
        };
        yield* store.saveItem(next).pipe(Effect.mapError(storeFailure("sending item back")));
        yield* addNote({
          item: next,
          kind: "system",
          text:
            trimmedFeedback.length > 0
              ? `Sent back from Release: ${clip(trimmedFeedback, 300)}`
              : "Sent back from Release for further revisions.",
        });
        return next;
      }),
    ).pipe(
      Effect.tap((item) => finishChange(item.projectId)),
      Effect.map(toVibeItem),
    );

  const itemForChat = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const asWorker = yield* store.getItemByWorkerThread(threadId);
      if (Option.isSome(asWorker)) {
        return {
          item: asWorker.value,
          review: null as VibeReviewRecord | null,
          isRelease: false,
        };
      }
      const asRelease = yield* store.getItemByReleaseThread(threadId);
      if (Option.isSome(asRelease)) {
        return {
          item: asRelease.value,
          review: null as VibeReviewRecord | null,
          isRelease: true,
        };
      }
      const review = yield* store.getReviewByThread(threadId);
      if (Option.isNone(review)) return null;
      const item = yield* store.getItem(review.value.itemId);
      return Option.isSome(item)
        ? { item: item.value, review: review.value, isRelease: false }
        : null;
    }).pipe(Effect.mapError(storeFailure("finding this chat's item")));

  const notVibeChat = () =>
    new VibeNotFoundError({ detail: "This chat is not working an item on a Vibe board." });

  const reportProgress: VibeBoardsShape["reportProgress"] = ({ threadId, text }) =>
    withLock(
      Effect.gen(function* () {
        if (isVibeDeployThreadId(threadId)) {
          const release = yield* store
            .getReleaseByDeployThread(threadId)
            .pipe(Effect.mapError(storeFailure("finding this chat's release deploy")));
          if (Option.isNone(release)) return yield* notVibeChat();
          if (release.value.deployStatus === "running" || release.value.deployStatus === "queued") {
            const summary = clip(text, VIBE_DEPLOY_SUMMARY_MAX_LENGTH);
            if (summary.length > 0) {
              yield* store
                .saveRelease({ ...release.value, deploySummary: summary })
                .pipe(Effect.mapError(storeFailure("saving deploy progress")));
            }
          }
          return release.value.projectId;
        }
        const owner = yield* itemForChat(threadId);
        if (owner === null) return yield* notVibeChat();
        yield* addNote({
          item: owner.item,
          kind: "progress",
          text: owner.review ? `Reviewer: ${text}` : owner.isRelease ? `Release: ${text}` : text,
        });
        return owner.item.projectId;
      }),
    ).pipe(Effect.flatMap((projectId) => changed(projectId)));

  const submitWork: VibeBoardsShape["submitWork"] = ({ threadId, summary }) =>
    withLock(
      Effect.gen(function* () {
        const item = yield* store
          .getItemByWorkerThread(threadId)
          .pipe(Effect.mapError(storeFailure("finding this chat's item")));
        if (Option.isNone(item)) return yield* notVibeChat();
        if (item.value.status !== "working") {
          return yield* new VibeInvalidRequestError({
            detail: `This item is ${item.value.status === "reviewing" ? "already in review" : `not being worked on (it is ${item.value.status})`}.`,
          });
        }
        const now = yield* nowIso;
        const next: VibeItemRecord = {
          ...item.value,
          submittedSummary: clip(summary, VIBE_REVIEW_SUMMARY_MAX_LENGTH),
          submittedAt: now,
          updatedAt: now,
        };
        yield* store.saveItem(next).pipe(Effect.mapError(storeFailure("handing the work in")));
        yield* addNote({
          item: next,
          kind: "system",
          text: "Handed in for review. The reviewer starts once this chat finishes its turn.",
        });
        return next;
      }),
    ).pipe(Effect.flatMap((item) => finishChange(item.projectId)));

  const submitReview: VibeBoardsShape["submitReview"] = ({ threadId, grades, summary }) =>
    withLock(
      Effect.gen(function* () {
        const review = yield* store
          .getReviewByThread(threadId)
          .pipe(Effect.mapError(storeFailure("finding this chat's review")));
        if (Option.isNone(review)) {
          return yield* new VibeNotFoundError({
            detail: "This chat is not reviewing a Vibe item.",
          });
        }
        const item = yield* requireItem(review.value.itemId);
        if (
          review.value.status !== "running" ||
          item.activeReviewId !== review.value.reviewId ||
          item.status !== "reviewing"
        ) {
          return yield* new VibeInvalidRequestError({ detail: "This review is already closed." });
        }
        if (review.value.grades.length > 0) {
          return yield* new VibeInvalidRequestError({
            detail: "Grades for this review were already submitted; a review is submitted once.",
          });
        }
        if (grades.length === 0 || grades.length > VIBE_MAX_REVIEW_DISCIPLINES) {
          return yield* new VibeInvalidRequestError({
            detail: `Grade between 1 and ${VIBE_MAX_REVIEW_DISCIPLINES} disciplines.`,
          });
        }
        const names = new Set(grades.map((entry) => entry.discipline.trim().toLowerCase()));
        if (names.size !== grades.length) {
          return yield* new VibeInvalidRequestError({
            detail: "Each discipline may be graded only once.",
          });
        }
        const next: VibeReviewRecord = {
          ...review.value,
          grades: grades.map((entry) => ({
            discipline: entry.discipline,
            grade: entry.grade,
            findings: entry.findings.trim(),
          })),
          summary: clip(summary, VIBE_REVIEW_SUMMARY_MAX_LENGTH),
        };
        yield* store.saveReview(next).pipe(Effect.mapError(storeFailure("saving the grades")));
        yield* addNote({
          item,
          kind: "system",
          text: `Review round ${review.value.round} graded: ${grades.map((entry) => `${entry.discipline} ${entry.grade}`).join(", ")}.`,
        });
        return item;
      }),
    ).pipe(Effect.flatMap((item) => finishChange(item.projectId)));

  const submitReleaseDecision: VibeBoardsShape["submitReleaseDecision"] = (input) =>
    withLock(
      Effect.gen(function* () {
        const found = yield* store
          .getItemByReleaseThread(input.threadId)
          .pipe(Effect.mapError(storeFailure("finding this release chat's item")));
        if (Option.isNone(found)) {
          return yield* new VibeNotFoundError({
            detail: "This chat is not auditing a Vibe release item.",
          });
        }
        const item = found.value;
        if (item.status !== "merging" || item.releaseThreadId !== input.threadId) {
          return yield* new VibeInvalidRequestError({
            detail: "This release audit is already closed.",
          });
        }
        if (item.releaseDecision !== null) {
          return yield* new VibeInvalidRequestError({
            detail: "A release decision was already submitted for this pass.",
          });
        }
        if (input.verdict === "approve" && item.releaseConflictFiles.length > 0) {
          return yield* new VibeInvalidRequestError({
            detail:
              "Git merge conflicts remain unresolved against the target branch. Call vibe_submit_release_decision with verdict='request_changes' so the Builder resolves them first.",
          });
        }

        const board = yield* ensureBoard(item.projectId);
        const context = yield* projectContext(item.projectId);
        const targetBranch =
          board.targetBranch ??
          item.baseBranch ??
          (Option.isSome(context) && context.value.detection.kind === "worktree"
            ? context.value.detection.baseBranch
            : "main");
        const now = yield* nowIso;
        const cleanSummary = clip(input.summary, VIBE_REVIEW_SUMMARY_MAX_LENGTH);
        const cleanVersion =
          input.releaseVersion && input.releaseVersion.trim().length > 0
            ? (input.releaseVersion.trim().slice(0, 64) as NonNullable<
                VibeItemRecord["releaseVersion"]
              >)
            : item.releaseVersion;

        if (input.verdict === "approve") {
          const approved: VibeItemRecord = {
            ...item,
            releaseDecision: "approved",
            releaseSummary: cleanSummary,
            releaseVersion: cleanVersion,
            updatedAt: now,
          };
          yield* store
            .saveItem(approved)
            .pipe(Effect.mapError(storeFailure("recording release approval")));
          yield* addNote({
            item: approved,
            kind: "system",
            text: `Release Agent approved merge into ${targetBranch}${cleanVersion ? ` (${cleanVersion})` : ""}: ${clip(cleanSummary, 300)}`,
          });
          return approved;
        }

        const blocker = input.blocker === true;
        const promptText = vibeWorkerReleaseKickbackPrompt({
          item: {
            title: item.title,
            description: item.description,
            targetGrade: board.targetGrade,
            workspace: {
              kind: item.workspaceKind ?? "worktree",
              directory:
                item.worktreePath ?? (Option.isSome(context) ? context.value.workspaceRoot : ""),
              branch: item.branch,
              baseBranch: targetBranch,
              folderReason: null,
            },
          },
          targetBranch,
          summary: cleanSummary,
          issues: input.issues ?? null,
          conflictFiles: item.releaseConflictFiles,
          blocker,
        });

        if (item.releaseWorkspaceFingerprint !== null && item.worktreePath !== null) {
          const currentFingerprint = yield* workspaceFingerprint(git, item.worktreePath).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (
            currentFingerprint === null ||
            currentFingerprint !== item.releaseWorkspaceFingerprint
          ) {
            const couldVerify = currentFingerprint !== null;
            const pauseMessage = couldVerify
              ? "Files changed during the release audit. Inspect the checkout to decide whether to continue."
              : "The checkout could not be verified after the release audit. Inspect the checkout to decide whether to continue.";
            const paused: VibeItemRecord = {
              ...item,
              status: "needs-you",
              priority: blocker ? "blocker" : (item.priority ?? null),
              mergePriority: true,
              releaseApprovedAt: null,
              releaseDecision: "changes-requested",
              releaseSummary: cleanSummary,
              promptText,
              attention: {
                kind: "reviewer-edited",
                message: pauseMessage,
                at: now,
                reviewerEditPause: {
                  id: NodeCrypto.randomUUID(),
                  source: "release",
                  verificationFailed: !couldVerify,
                },
              },
              updatedAt: now,
            };
            yield* store
              .saveItem(paused)
              .pipe(Effect.mapError(storeFailure("pausing after release edits")));
            yield* addNote({
              item: paused,
              kind: "system",
              text: `Needs you: ${pauseMessage}`,
            });
            return paused;
          }
        }

        const kickedBack: VibeItemRecord = {
          ...item,
          ...CLEARED_REVIEW_FIELDS,
          ...CLEARED_PROMPT_FIELDS,
          ...CLEARED_RELEASE_AUDIT_FIELDS,
          status: "working",
          priority: blocker ? "blocker" : (item.priority ?? null),
          mergePriority: true,
          releaseApprovedAt: null,
          releaseDecision: "changes-requested",
          releaseSummary: cleanSummary,
          promptText,
          updatedAt: now,
        };
        yield* store
          .saveItem(kickedBack)
          .pipe(Effect.mapError(storeFailure("sending item back from release")));

        let pausedCount = 0;
        if (blocker) {
          const allItems = yield* store
            .listItems(item.projectId)
            .pipe(Effect.mapError(storeFailure("listing board items")));
          const bounds = yield* store
            .queuePositionBounds(item.projectId)
            .pipe(Effect.mapError(storeFailure("reading queue bounds")));
          let nextPos = (bounds.min ?? 1) - 1;
          for (const other of allItems) {
            if (other.itemId === item.itemId) continue;
            if (other.status !== "working" && other.status !== "reviewing") continue;
            if (other.workerThreadId) yield* interruptThreadIfRunning(other.workerThreadId);
            if (other.advisorThreadId) yield* interruptThreadIfRunning(other.advisorThreadId);
            const abandonedOther = yield* abandonActiveReview(other, now).pipe(
              Effect.orElseSucceed(() => ({
                invalidated: false,
                reviewerThreadId: null as ThreadId | null,
              })),
            );
            if (abandonedOther.reviewerThreadId !== null) {
              yield* interruptThreadIfRunning(abandonedOther.reviewerThreadId);
            }
            const paused: VibeItemRecord = {
              ...other,
              ...CLEARED_REVIEW_FIELDS,
              ...CLEARED_PROMPT_FIELDS,
              ...CLEARED_ADVISOR_FIELDS,
              status: "queued",
              position: nextPos--,
              resumeNote: `Paused while priority merge blocker "${item.title}" was fixed; resuming now.`,
              updatedAt: now,
            };
            yield* store.saveItem(paused).pipe(Effect.ignoreCause({ log: true }));
            yield* addNote({
              item: paused,
              kind: "system",
              text: `Paused automatically while merge blocker "${item.title}" is resolved first.`,
            });
            pausedCount += 1;
          }
        }

        yield* addNote({
          item: kickedBack,
          kind: "system",
          text: blocker
            ? `Release Agent found a merge blocker and sent this item back with top priority${pausedCount > 0 ? ` (paused ${pausedCount} other active ${pausedCount === 1 ? "item" : "items"})` : ""}: ${clip(cleanSummary, 260)}`
            : `Release Agent requested fixes before merging into ${targetBranch}: ${clip(cleanSummary, 260)}`,
        });
        return kickedBack;
      }),
    ).pipe(Effect.flatMap((item) => finishChange(item.projectId)));

  const deployRelease: VibeBoardsShape["deployRelease"] = (input) =>
    withLock(
      Effect.gen(function* () {
        const stored = yield* store
          .getRelease(input.releaseId)
          .pipe(Effect.mapError(storeFailure("loading the release")));
        if (Option.isNone(stored)) {
          return yield* new VibeNotFoundError({ detail: "That release no longer exists." });
        }
        const release = stored.value;
        yield* requireProject(release.projectId);
        if (release.status !== "shipped") {
          return yield* new VibeInvalidRequestError({
            detail: "Wait for this release to finish shipping before deploying it.",
          });
        }
        const board = yield* ensureBoard(release.projectId);
        if (!hasVibeDeployConfig(board)) {
          return yield* new VibeInvalidRequestError({
            detail:
              "Configure at least one deploy workflow file or a custom deploy prompt before triggering a deploy.",
          });
        }
        if (release.deployStatus === "queued" || release.deployStatus === "running") {
          return yield* new VibeInvalidRequestError({
            detail: "A deploy is already queued or running for this release.",
          });
        }
        const next: VibeReleaseRecord = {
          ...release,
          deployStatus: "queued",
          deployThreadId: null,
          deploySummary: null,
          deployError: null,
          deployStartedAt: null,
          deployCompletedAt: null,
          deployPromptMessageId: null,
          deployPromptDispatchedAt: null,
          deployPromptAttempts: NonNegativeInt.make(0),
          deployNudgedAt: null,
        };
        yield* store
          .saveRelease(next)
          .pipe(Effect.mapError(storeFailure("queueing release deploy")));
        return next;
      }),
    ).pipe(
      Effect.tap((record) => finishChange(record.projectId)),
      Effect.map(toVibeReleaseHistoryEntry),
    );

  const submitDeployResult: VibeBoardsShape["submitDeployResult"] = (input) =>
    withLock(
      Effect.gen(function* () {
        const stored = yield* store
          .getReleaseByDeployThread(input.threadId)
          .pipe(Effect.mapError(storeFailure("loading the release deploy")));
        if (Option.isNone(stored)) {
          return yield* new VibeInvalidRequestError({
            detail: "This chat is not bound to an active Vibe release deploy.",
          });
        }
        const release = stored.value;
        if (release.deployStatus !== "running" && release.deployStatus !== "queued") {
          return yield* new VibeInvalidRequestError({
            detail: "This release deploy has already completed.",
          });
        }
        const cleanSummary = clip(input.summary, VIBE_DEPLOY_SUMMARY_MAX_LENGTH);
        if (cleanSummary.length === 0) {
          return yield* new VibeInvalidRequestError({
            detail: "Provide a concise summary of the deployment outcome.",
          });
        }
        const cleanError =
          input.status === "failed"
            ? clip(
                input.error && input.error.trim().length > 0 ? input.error : cleanSummary,
                VIBE_DEPLOY_SUMMARY_MAX_LENGTH,
              )
            : null;
        const now = yield* nowIso;
        const updated: VibeReleaseRecord = {
          ...release,
          deployStatus: input.status,
          deploySummary: cleanSummary,
          deployError: cleanError,
          deployCompletedAt: now,
        };
        yield* store
          .saveRelease(updated)
          .pipe(Effect.mapError(storeFailure("saving the deploy result")));
        return updated;
      }),
    ).pipe(Effect.flatMap((record) => finishChange(record.projectId)));

  return {
    withLock,
    changed,
    wake,
    takeWake,
    store,
    git,
    projectContext,
    ensureBoard,
    addNote,
    snapshot,
    overview,
    boardStream,
    overviewStream,
    updateBoard,
    createItem,
    updateItem,
    moveItem,
    deleteItem,
    decideReviewerEdit,
    inspectReviewerEdit: inspectPausedEdit,
    recordReleaseMember,
    retryItem,
    startItem,
    acceptItem,
    itemImages,
    autoIntake,
    autoTag,
    renameTag,
    listTrackedAutoTagThreads,
    untrackAutoTagThread,
    releasePreview,
    shipRelease,
    rejectReleaseItem,
    deployRelease,
    reportProgress,
    submitWork,
    submitReview,
    submitReleaseDecision,
    submitDeployResult,
  } satisfies VibeBoardsShape;
});

export const VibeBoardsLive = Layer.effect(VibeBoards, make);
