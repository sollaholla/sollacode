import * as NodeCrypto from "node:crypto";

import {
  type ThreadArtifact,
  type ThreadArtifactCancelRequestResult,
  type ThreadArtifactDeleteResult,
  type ThreadArtifactDetail,
  type ThreadArtifactError,
  ThreadArtifactId,
  type ThreadArtifactListInput,
  type ThreadArtifactListResult,
  type ThreadArtifactRequestInput,
  type ThreadArtifactRequestRevisionInput,
  type ThreadArtifactStreamItem,
  ThreadArtifactInvalidInputError,
  ThreadArtifactNotFoundError,
  ThreadArtifactQuotaExceededError,
  type ThreadArtifactRevision,
  ThreadArtifactStorageError,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { derivePendingArtifactKey, derivePendingArtifactTitle } from "./artifactRequestPrompts.ts";
import {
  makeThreadArtifactQueries,
  mapStorage,
  toArtifact,
  toPendingCreateSummary,
  toPendingRequest,
  toSummary,
  type ArtifactRequestRowType,
} from "./threadArtifactQueries.ts";
import {
  migrateDefaultArtifactIcons,
  removeArtifactDirectory,
  removePrunedRevisionDirectories,
  stageAndCommitRevisionFiles,
} from "./threadArtifactStorage.ts";
import {
  DEFAULT_ARTIFACT_ICON_SVG,
  THREAD_ARTIFACT_ICON_MAX_BYTES,
  THREAD_ARTIFACT_ICON_MAX_NODES,
  THREAD_ARTIFACT_LARGE_FILE_MAX_BYTES,
  THREAD_ARTIFACT_MAX_FILES,
  THREAD_ARTIFACT_MAX_REVISIONS,
  THREAD_ARTIFACT_NORMAL_FILE_MAX_BYTES,
  THREAD_ARTIFACT_REVISION_MAX_BYTES,
  THREAD_ARTIFACT_THREAD_MAX_BYTES,
  sanitizeArtifactIconSvg,
  validatePendingRequestText,
  validatePublishInput,
  type ThreadArtifactPublishFile,
  type ThreadArtifactPublishInput,
} from "./threadArtifactValidation.ts";

export {
  DEFAULT_ARTIFACT_ICON_SVG,
  THREAD_ARTIFACT_ICON_MAX_BYTES,
  THREAD_ARTIFACT_ICON_MAX_NODES,
  THREAD_ARTIFACT_LARGE_FILE_MAX_BYTES,
  THREAD_ARTIFACT_MAX_FILES,
  THREAD_ARTIFACT_MAX_REVISIONS,
  THREAD_ARTIFACT_NORMAL_FILE_MAX_BYTES,
  THREAD_ARTIFACT_REVISION_MAX_BYTES,
  THREAD_ARTIFACT_THREAD_MAX_BYTES,
  sanitizeArtifactIconSvg,
  type ThreadArtifactPublishFile,
  type ThreadArtifactPublishInput,
};

export interface ThreadArtifactArchiveInput {
  readonly threadId: ThreadId;
  readonly artifactId: ThreadArtifactId;
  readonly archived: boolean;
}

export interface ThreadArtifactCleanupResult {
  readonly artifactCount: number;
  readonly revisionCount: number;
}

export interface ThreadArtifactServiceShape {
  readonly list: (
    input: ThreadArtifactListInput,
  ) => Effect.Effect<ThreadArtifactListResult, ThreadArtifactError>;
  readonly get: (input: {
    readonly threadId: ThreadId;
    readonly artifactId: ThreadArtifactId;
  }) => Effect.Effect<ThreadArtifactDetail, ThreadArtifactError>;
  readonly publish: (
    input: ThreadArtifactPublishInput,
  ) => Effect.Effect<ThreadArtifactDetail, ThreadArtifactError>;
  /** Creates an immediate work-in-progress artifact placeholder awaiting revision 1. */
  readonly createPendingRequest: (
    input: ThreadArtifactRequestInput,
  ) => Effect.Effect<ThreadArtifactDetail, ThreadArtifactError>;
  /** Marks an existing published artifact as having an active revision request. */
  readonly createRevisionRequest: (
    input: ThreadArtifactRequestRevisionInput,
  ) => Effect.Effect<ThreadArtifactDetail, ThreadArtifactError>;
  /** Cancels a pending artifact create placeholder or clears a pending revision badge. */
  readonly cancelPendingRequest: (input: {
    readonly threadId: ThreadId;
    readonly artifactId: ThreadArtifactId;
  }) => Effect.Effect<ThreadArtifactCancelRequestResult, ThreadArtifactError>;
  readonly setArchived: (
    input: ThreadArtifactArchiveInput,
  ) => Effect.Effect<ThreadArtifactDetail, ThreadArtifactError>;
  /** Irreversibly removes one artifact: every revision's bytes and rows. */
  readonly deleteArtifact: (input: {
    readonly threadId: ThreadId;
    readonly artifactId: ThreadArtifactId;
  }) => Effect.Effect<ThreadArtifactDeleteResult, ThreadArtifactError>;
  readonly subscribe: (
    input: ThreadArtifactListInput,
  ) => Stream.Stream<ThreadArtifactStreamItem, ThreadArtifactError>;
  /** Internal irreversible cleanup, used only after the owning thread is deleted. */
  readonly cleanupDeletedThread: (
    threadId: ThreadId,
  ) => Effect.Effect<ThreadArtifactCleanupResult, ThreadArtifactStorageError>;
}

export class ThreadArtifactService extends Context.Service<
  ThreadArtifactService,
  ThreadArtifactServiceShape
>()("t3/artifacts/ThreadArtifactService") {}

export const makeThreadArtifactService = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;

  const storageDeps = {
    fileSystem,
    pathService,
    artifactsDir: config.artifactsDir,
  };
  yield* migrateDefaultArtifactIcons({ ...storageDeps, sql });

  const changes = yield* PubSub.unbounded<ThreadId>();
  const queries = makeThreadArtifactQueries(sql);

  const get = Effect.fn("ThreadArtifactService.get")(function* (input: {
    readonly threadId: ThreadId;
    readonly artifactId: ThreadArtifactId;
  }) {
    yield* queries.requireLiveThread(input.threadId);
    const artifactRow = yield* queries
      .getArtifactRow(input)
      .pipe(Effect.mapError(mapStorage("reading metadata")));
    const requestRow = yield* queries
      .getRequestRow(input)
      .pipe(Effect.mapError(mapStorage("reading pending request metadata")));
    if (Option.isNone(artifactRow)) {
      if (Option.isSome(requestRow) && requestRow.value.requestKind === "create") {
        return {
          ...toPendingCreateSummary(requestRow.value),
          revisions: [],
        } satisfies ThreadArtifactDetail;
      }
      return yield* new ThreadArtifactNotFoundError(input);
    }
    const revisions = yield* queries
      .listRevisionRows({ artifactId: input.artifactId })
      .pipe(Effect.mapError(mapStorage("reading revisions")));
    const currentRevision = revisions.find(
      (revision) => revision.revision === artifactRow.value.currentRevision,
    );
    if (!currentRevision) {
      return yield* new ThreadArtifactStorageError({
        operation: "resolving the current revision",
        cause: new Error("Current artifact revision metadata is missing."),
      });
    }
    const pendingRequest =
      Option.isSome(requestRow) && requestRow.value.requestKind === "revise"
        ? toPendingRequest(requestRow.value)
        : null;
    const artifact = toArtifact(artifactRow.value, pendingRequest);
    return {
      ...toSummary(artifact, currentRevision as ThreadArtifactRevision),
      revision: currentRevision as ThreadArtifactRevision,
      revisions: revisions as ReadonlyArray<ThreadArtifactRevision>,
    } satisfies ThreadArtifactDetail;
  });

  const list = Effect.fn("ThreadArtifactService.list")(function* (input: ThreadArtifactListInput) {
    yield* queries.requireLiveThread(input.threadId);
    const [rows, requestRows] = yield* Effect.all([
      queries
        .listArtifactRows({
          threadId: input.threadId,
          includeArchived: input.includeArchived === true,
        })
        .pipe(Effect.mapError(mapStorage("listing artifacts"))),
      queries
        .listRequestRows({ threadId: input.threadId })
        .pipe(Effect.mapError(mapStorage("listing pending artifact requests"))),
    ]);
    const requestsById = new Map(requestRows.map((row) => [row.artifactId, row]));
    const publishedIds = new Set(rows.map((row) => row.artifactId));
    const published = yield* Effect.forEach(rows, (row) =>
      queries.listRevisionRows({ artifactId: row.artifactId }).pipe(
        Effect.mapError(mapStorage("listing current revisions")),
        Effect.flatMap((revisions) => {
          const revision = revisions.find((entry) => entry.revision === row.currentRevision);
          const pending = requestsById.get(row.artifactId);
          const pendingRequest =
            pending?.requestKind === "revise" ? toPendingRequest(pending) : null;
          return revision
            ? Effect.succeed(
                toSummary(toArtifact(row, pendingRequest), revision as ThreadArtifactRevision),
              )
            : new ThreadArtifactStorageError({
                operation: "resolving a current revision",
                cause: new Error(`Revision ${row.currentRevision} is missing.`),
              });
        }),
      ),
    );
    const pendingCreates = requestRows
      .filter((row) => row.requestKind === "create" && !publishedIds.has(row.artifactId))
      .map(toPendingCreateSummary);
    const artifacts = [...published, ...pendingCreates].toSorted(
      (left, right) =>
        right.artifact.updatedAt.localeCompare(left.artifact.updatedAt) ||
        left.artifact.artifactId.localeCompare(right.artifact.artifactId),
    );
    return { threadId: input.threadId, artifacts } satisfies ThreadArtifactListResult;
  });

  const publish = Effect.fn("ThreadArtifactService.publish")(function* (
    input: ThreadArtifactPublishInput,
  ) {
    yield* queries.requireLiveThread(input.threadId);
    const { title, description, normalizedFiles, byteLength, entryPath, entry } =
      yield* validatePublishInput(pathService, input);

    const existingByKey = yield* queries
      .getArtifactRowByKey({
        threadId: input.threadId,
        key: input.key,
      })
      .pipe(Effect.mapError(mapStorage("checking the artifact key")));
    const pendingById = input.artifactId
      ? yield* queries
          .getRequestRow({
            threadId: input.threadId,
            artifactId: input.artifactId,
          })
          .pipe(Effect.mapError(mapStorage("checking pending artifact request")))
      : Option.none<ArtifactRequestRowType>();
    const pendingByKey = yield* queries
      .getRequestRowByKey({
        threadId: input.threadId,
        key: input.key,
      })
      .pipe(Effect.mapError(mapStorage("checking pending artifact request key")));
    const artifactId =
      input.artifactId ??
      Option.getOrUndefined(existingByKey)?.artifactId ??
      (Option.isSome(pendingByKey) && pendingByKey.value.requestKind === "create"
        ? pendingByKey.value.artifactId
        : undefined) ??
      ThreadArtifactId.make(NodeCrypto.randomUUID());
    const existing = yield* queries
      .getArtifactRow({ threadId: input.threadId, artifactId })
      .pipe(Effect.mapError(mapStorage("checking the artifact")));
    const fulfillingPendingCreate =
      Option.isNone(existing) &&
      ((Option.isSome(pendingById) &&
        pendingById.value.requestKind === "create" &&
        pendingById.value.artifactId === artifactId) ||
        (Option.isSome(pendingByKey) &&
          pendingByKey.value.requestKind === "create" &&
          pendingByKey.value.artifactId === artifactId));
    if (
      input.artifactId &&
      ((Option.isNone(existing) && !fulfillingPendingCreate) ||
        (Option.isSome(existingByKey) && existingByKey.value.artifactId !== input.artifactId))
    ) {
      return yield* new ThreadArtifactNotFoundError({
        threadId: input.threadId,
        artifactId: input.artifactId,
      });
    }
    if (Option.isSome(existing) && existing.value.key !== input.key) {
      return yield* new ThreadArtifactInvalidInputError({
        field: "key",
        reason: "does not match the existing artifact",
      });
    }
    if (Option.isSome(existing) && existing.value.kind !== input.kind) {
      return yield* new ThreadArtifactInvalidInputError({
        field: "kind",
        reason: "cannot change an existing artifact's kind",
      });
    }
    const existingRevisions = Option.isSome(existing)
      ? yield* queries
          .listRevisionRows({ artifactId })
          .pipe(Effect.mapError(mapStorage("counting revisions")))
      : [];
    // A rolling window, not a ceiling: an artifact republished on a schedule
    // must keep its id and key forever, so the oldest revisions make way for
    // the new one. Rows are listed newest first, and the current revision is
    // always the newest, so it is never among them.
    const keptRevisions = existingRevisions.slice(0, THREAD_ARTIFACT_MAX_REVISIONS - 1);
    const prunedRevisions = existingRevisions.slice(THREAD_ARTIFACT_MAX_REVISIONS - 1);
    const prunedBytes = prunedRevisions.reduce(
      (sum, revisionEntry) => sum + revisionEntry.byteLength,
      0,
    );
    const total = yield* queries
      .threadBytes({ threadId: input.threadId })
      .pipe(Effect.mapError(mapStorage("measuring thread storage")));
    if (total.value - prunedBytes + byteLength > THREAD_ARTIFACT_THREAD_MAX_BYTES) {
      return yield* new ThreadArtifactQuotaExceededError({
        quota: "thread-bytes",
        actual: total.value - prunedBytes + byteLength,
        maximum: THREAD_ARTIFACT_THREAD_MAX_BYTES,
      });
    }

    const revision = (Option.isSome(existing) ? existing.value.currentRevision : 0) + 1;
    const now = DateTime.formatIso(yield* DateTime.now);
    const safeIcon = input.iconSvg ? sanitizeArtifactIconSvg(input.iconSvg) : null;
    const iconSource = safeIcon ? "provided" : "generated";
    const iconSvg = safeIcon ?? DEFAULT_ARTIFACT_ICON_SVG;
    const { revisionDirectory } = yield* stageAndCommitRevisionFiles(storageDeps, {
      artifactId,
      revision,
      entryPath,
      normalizedFiles,
      iconSvg,
    });

    const artifact: ThreadArtifact = {
      artifactId,
      threadId: input.threadId,
      key: input.key,
      title,
      description,
      kind: input.kind,
      currentRevision: revision,
      pendingRequest: null,
      archivedAt: null,
      createdAt: Option.isSome(existing)
        ? existing.value.createdAt
        : Option.isSome(pendingById) && pendingById.value.artifactId === artifactId
          ? pendingById.value.createdAt
          : Option.isSome(pendingByKey) && pendingByKey.value.artifactId === artifactId
            ? pendingByKey.value.createdAt
            : now,
      updatedAt: now,
    };
    const artifactRevision: ThreadArtifactRevision = {
      artifactId,
      revision,
      entryPath,
      contentType: entry.contentType,
      byteLength,
      fileCount: normalizedFiles.length,
      iconSource,
      createdAt: now,
    };
    yield* queries
      .commitPublishedRevision({
        isNewArtifact: Option.isNone(existing),
        artifact,
        artifactRevision,
        prunedRevisions,
      })
      .pipe(
        Effect.tapError(() =>
          fileSystem
            .remove(revisionDirectory, { recursive: true, force: true })
            .pipe(Effect.ignore),
        ),
      );
    yield* removePrunedRevisionDirectories(storageDeps, artifactId, prunedRevisions);
    yield* PubSub.publish(changes, input.threadId);
    return {
      ...toSummary(artifact, artifactRevision),
      revisions: [artifactRevision, ...keptRevisions],
    };
  });

  const createPendingRequest = Effect.fn("ThreadArtifactService.createPendingRequest")(function* (
    input: ThreadArtifactRequestInput,
  ) {
    yield* queries.requireLiveThread(input.threadId);
    const { prompt, requestedTitle } = yield* validatePendingRequestText(input);
    const artifactId = ThreadArtifactId.make(NodeCrypto.randomUUID());
    const key = derivePendingArtifactKey(requestedTitle, prompt, artifactId.slice(0, 8));
    const title = derivePendingArtifactTitle(requestedTitle, prompt);
    const now = DateTime.formatIso(yield* DateTime.now);
    const row: ArtifactRequestRowType = {
      artifactId,
      threadId: input.threadId,
      key,
      requestKind: "create",
      title,
      requestedTitle,
      prompt,
      createdAt: now,
      updatedAt: now,
    };
    yield* queries.insertPendingRequestRow(row);
    yield* PubSub.publish(changes, input.threadId);
    return {
      ...toPendingCreateSummary(row),
      revisions: [],
    } satisfies ThreadArtifactDetail;
  });

  const createRevisionRequest = Effect.fn("ThreadArtifactService.createRevisionRequest")(function* (
    input: ThreadArtifactRequestRevisionInput,
  ) {
    yield* queries.requireLiveThread(input.threadId);
    const { prompt, requestedTitle } = yield* validatePendingRequestText(input);
    const artifactRow = yield* queries
      .getArtifactRow({
        threadId: input.threadId,
        artifactId: input.artifactId,
      })
      .pipe(Effect.mapError(mapStorage("reading artifact for revision request")));
    if (Option.isNone(artifactRow)) {
      const pending = yield* queries
        .getRequestRow({
          threadId: input.threadId,
          artifactId: input.artifactId,
        })
        .pipe(Effect.mapError(mapStorage("checking pending artifact request")));
      if (Option.isSome(pending)) {
        return yield* new ThreadArtifactInvalidInputError({
          field: "artifactId",
          reason: "cannot request a revision before the first revision is published",
        });
      }
      return yield* new ThreadArtifactNotFoundError({
        threadId: input.threadId,
        artifactId: input.artifactId,
      });
    }
    if (artifactRow.value.archivedAt !== null) {
      return yield* new ThreadArtifactInvalidInputError({
        field: "artifactId",
        reason: "archived artifacts must be restored before requesting a revision",
      });
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* queries.upsertRevisionRequestRow({
      artifactId: artifactRow.value.artifactId,
      threadId: input.threadId,
      key: artifactRow.value.key,
      title: artifactRow.value.title,
      requestedTitle,
      prompt,
      now,
    });
    yield* PubSub.publish(changes, input.threadId);
    return yield* get({ threadId: input.threadId, artifactId: input.artifactId });
  });

  const cancelPendingRequest = Effect.fn("ThreadArtifactService.cancelPendingRequest")(
    function* (input: { readonly threadId: ThreadId; readonly artifactId: ThreadArtifactId }) {
      yield* queries.requireLiveThread(input.threadId);
      const [artifactRow, requestRow] = yield* Effect.all([
        queries
          .getArtifactRow(input)
          .pipe(Effect.mapError(mapStorage("reading artifact metadata"))),
        queries.getRequestRow(input).pipe(Effect.mapError(mapStorage("reading pending request"))),
      ]);
      if (Option.isNone(artifactRow) && Option.isNone(requestRow)) {
        return yield* new ThreadArtifactNotFoundError(input);
      }
      yield* queries.deletePendingRequestRow(input, "cancelling a pending artifact request");
      yield* PubSub.publish(changes, input.threadId);
      return {
        threadId: input.threadId,
        artifactId: input.artifactId,
        removedArtifact: Option.isNone(artifactRow),
      } satisfies ThreadArtifactCancelRequestResult;
    },
  );

  const setArchived = Effect.fn("ThreadArtifactService.setArchived")(function* (
    input: ThreadArtifactArchiveInput,
  ) {
    const current = yield* get(input);
    if (current.revision === null) {
      return yield* new ThreadArtifactInvalidInputError({
        field: "artifactId",
        reason: "cannot archive an artifact before it is published",
      });
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* queries.updateArtifactArchivedAt({
      threadId: input.threadId,
      artifactId: input.artifactId,
      archived: input.archived,
      now,
    });
    yield* PubSub.publish(changes, input.threadId);
    return {
      ...current,
      artifact: {
        ...current.artifact,
        archivedAt: input.archived ? now : null,
        updatedAt: now,
      },
    };
  });

  const deleteArtifact = Effect.fn("ThreadArtifactService.deleteArtifact")(function* (input: {
    readonly threadId: ThreadId;
    readonly artifactId: ThreadArtifactId;
  }) {
    yield* queries.requireLiveThread(input.threadId);
    const [artifactRow, requestRow] = yield* Effect.all([
      queries.getArtifactRow(input).pipe(Effect.mapError(mapStorage("reading metadata"))),
      queries.getRequestRow(input).pipe(Effect.mapError(mapStorage("reading pending request"))),
    ]);
    if (Option.isNone(artifactRow)) {
      if (Option.isSome(requestRow)) {
        yield* queries.deletePendingRequestRow(input, "removing pending artifact request");
        yield* PubSub.publish(changes, input.threadId);
        return { threadId: input.threadId, artifactId: input.artifactId };
      }
      return yield* new ThreadArtifactNotFoundError(input);
    }
    // Bytes before rows, like cleanupDeletedThread: a crash in between leaves
    // metadata pointing at nothing — which reads loudly as an error — rather
    // than orphaned bytes nothing would ever reclaim.
    yield* removeArtifactDirectory(storageDeps, {
      artifactId: input.artifactId,
      operation: "removing artifact bytes",
      warningMessage: "skipping unsafe artifact storage directory during delete",
      warningContext: input,
    });
    yield* queries.deletePublishedArtifactRows(input);
    yield* PubSub.publish(changes, input.threadId);
    return { threadId: input.threadId, artifactId: input.artifactId };
  });

  const cleanupDeletedThread = Effect.fn("ThreadArtifactService.cleanupDeletedThread")(function* (
    threadId: ThreadId,
  ) {
    const rows = yield* queries.listDeletedThreadArtifacts(threadId);
    yield* Effect.forEach(
      rows,
      (row) =>
        removeArtifactDirectory(storageDeps, {
          artifactId: row.artifactId,
          operation: "removing deleted-thread artifact bytes",
          warningMessage: "skipping unsafe artifact storage directory during cleanup",
          warningContext: { threadId, artifactId: row.artifactId },
        }),
      { concurrency: 1, discard: true },
    );
    yield* queries.deleteThreadArtifactRows(threadId);
    yield* PubSub.publish(changes, threadId);
    return {
      artifactCount: rows.length,
      revisionCount: rows.reduce((total, row) => total + row.revisionCount, 0),
    };
  });

  const subscribe: ThreadArtifactServiceShape["subscribe"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* queries.requireLiveThread(input.threadId);
        const subscription = yield* PubSub.subscribe(changes);
        const updates = Stream.fromSubscription(subscription).pipe(
          Stream.filter((threadId) => threadId === input.threadId),
          Stream.mapEffect(() => list(input)),
          Stream.map((snapshot) => ({ _tag: "snapshot" as const, snapshot })),
        );
        return Stream.concat(
          Stream.fromEffect(list(input)).pipe(
            Stream.map((snapshot) => ({ _tag: "snapshot" as const, snapshot })),
          ),
          updates,
        );
      }),
    );

  return {
    list,
    get,
    publish,
    createPendingRequest,
    createRevisionRequest,
    cancelPendingRequest,
    setArchived,
    deleteArtifact,
    subscribe,
    cleanupDeletedThread,
  } satisfies ThreadArtifactServiceShape;
});

export const layer = Layer.effect(ThreadArtifactService, makeThreadArtifactService);
