import { repairMuseActivityChronology } from "./repairMuseActivityChronology.ts";
import { repairPromotedAgentSideChats } from "./repairPromotedAgentSideChats.ts";
import { type OrchestrationEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { ActivityFullOutputRepositoryLive } from "../../persistence/Layers/ActivityFullOutputs.ts";
import { ProjectionPendingApprovalRepositoryLive } from "../../persistence/Layers/ProjectionPendingApprovals.ts";
import { ProjectionProjectRepositoryLive } from "../../persistence/Layers/ProjectionProjects.ts";
import { ProjectionStateRepositoryLive } from "../../persistence/Layers/ProjectionState.ts";
import { ProjectionThreadActivityRepositoryLive } from "../../persistence/Layers/ProjectionThreadActivities.ts";
import { ProjectionThreadMessageRepositoryLive } from "../../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionThreadProposedPlanRepositoryLive } from "../../persistence/Layers/ProjectionThreadProposedPlans.ts";
import { ProjectionThreadSessionRepositoryLive } from "../../persistence/Layers/ProjectionThreadSessions.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { ProjectionThreadRepositoryLive } from "../../persistence/Layers/ProjectionThreads.ts";
import { ThreadWorkObligationRepositoryLive } from "../../persistence/Layers/ThreadWorkObligations.ts";
import { ServerConfig } from "../../config.ts";
import {
  OrchestrationProjectionPipeline,
  type OrchestrationProjectionPipelineShape,
} from "../Services/ProjectionPipeline.ts";
import {
  type AttachmentSideEffects,
  createEmptyAttachmentSideEffects,
  hasAttachmentSideEffects,
  runAttachmentSideEffects,
} from "./ProjectionAttachmentSideEffects.ts";
import {
  makeProjectionPipelineContext,
  ORCHESTRATION_PROJECTOR_NAMES,
  type ProjectorDefinition,
} from "./projectionPipeline/pipelineContext.ts";
import { makeEntityProjectors } from "./projectionPipeline/entityProjectors.ts";
import { makeTurnAndSessionProjectors } from "./projectionPipeline/turnAndSessionProjectors.ts";
import { makeThreadWorkProjector } from "./projectionPipeline/threadWorkProjector.ts";
import { makeBootRecovery } from "./projectionPipeline/bootRecovery.ts";

export {
  ORCHESTRATION_PROJECTOR_NAMES,
  settledTurnStateForSessionStatus,
} from "./projectionPipeline/pipelineContext.ts";

const makeOrchestrationProjectionPipeline = Effect.fn("makeOrchestrationProjectionPipeline")(
  function* () {
    const ctx = yield* makeProjectionPipelineContext();
    const {
      sql,
      eventStore,
      projectionStateRepository,
      fileSystem,
      path,
      serverConfig,
      refreshThreadShellSummaries,
    } = ctx;

    const {
      applyProjectsProjection,
      applyThreadsProjection,
      applyThreadMessagesProjection,
      applyThreadProposedPlansProjection,
      applyThreadActivitiesProjection,
    } = makeEntityProjectors(ctx);

    const {
      applyThreadSessionsProjection,
      applyThreadTurnsProjection,
      applyCheckpointsProjection,
      applyPendingApprovalsProjection,
    } = makeTurnAndSessionProjectors(ctx);

    const { applyThreadWorkProjection } = makeThreadWorkProjector(ctx);
    const { backfillCurrentThreadWork, reconcileOrphanedInFlightWork } = makeBootRecovery(ctx);

    const projectors: ReadonlyArray<ProjectorDefinition> = [
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.projects,
        apply: applyProjectsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadSessions,
        apply: applyThreadSessionsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadTurns,
        apply: applyThreadTurnsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadMessages,
        apply: applyThreadMessagesProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans,
        apply: applyThreadProposedPlansProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadActivities,
        apply: applyThreadActivitiesProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.checkpoints,
        apply: applyCheckpointsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.pendingApprovals,
        apply: applyPendingApprovalsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threads,
        apply: (event, attachmentSideEffects) =>
          applyThreadsProjection(event, attachmentSideEffects, false),
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadWork,
        apply: applyThreadWorkProjection,
      },
    ];

    const runProjectorsForEvent = Effect.fn("runProjectorsForEvent")(function* (
      selectedProjectors: ReadonlyArray<ProjectorDefinition>,
      event: OrchestrationEvent,
    ) {
      const attachmentSideEffects = createEmptyAttachmentSideEffects();

      // No projector reads projection_state, and the cursors commit or roll
      // back with the projections in this transaction, so advancing them all
      // after the last projector stores the same rows as advancing each one
      // after its own projection.
      yield* sql.withTransaction(
        Effect.forEach(
          selectedProjectors,
          (projector) => projector.apply(event, attachmentSideEffects),
          { concurrency: 1, discard: true },
        ).pipe(
          Effect.andThen(
            projectionStateRepository.upsertMany({
              projectors: selectedProjectors.map((projector) => projector.name),
              lastAppliedSequence: event.sequence,
              updatedAt: event.occurredAt,
            }),
          ),
        ),
      );

      // Streamed text and tool activity never touch attachment files, and
      // that is nearly every event: skip setting up the file effects.
      if (!hasAttachmentSideEffects(attachmentSideEffects)) {
        return;
      }
      yield* runAttachmentSideEffects(attachmentSideEffects).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("failed to apply projected attachment side-effects", {
            projectors: selectedProjectors.map((projector) => projector.name),
            sequence: event.sequence,
            eventType: event.type,
            cause,
          }),
        ),
      );
    });

    const bootstrapProjectors = Effect.gen(function* () {
      const bootstrapDefinitions = projectors.map((projector) =>
        projector.name === ORCHESTRATION_PROJECTOR_NAMES.threads
          ? {
              ...projector,
              apply: (event: OrchestrationEvent, attachmentSideEffects: AttachmentSideEffects) =>
                applyThreadsProjection(event, attachmentSideEffects, true),
            }
          : projector,
      );
      const stateRows = yield* projectionStateRepository.listAll();
      const lastAppliedByProjector = new Map(
        stateRows.map((row) => [row.projector, row.lastAppliedSequence]),
      );
      const firstUnappliedSequence = Math.min(
        ...bootstrapDefinitions.map((projector) => lastAppliedByProjector.get(projector.name) ?? 0),
      );
      const shellSummaryThreadIds = new Set<string>();

      yield* Stream.runForEach(
        eventStore.readFromSequence(firstUnappliedSequence, Number.MAX_SAFE_INTEGER),
        (event) => {
          const selectedProjectors = bootstrapDefinitions.filter(
            (projector) => (lastAppliedByProjector.get(projector.name) ?? 0) < event.sequence,
          );
          if (selectedProjectors.length === 0) return Effect.void;

          if (
            event.aggregateKind === "thread" &&
            selectedProjectors.some(
              (projector) => projector.name === ORCHESTRATION_PROJECTOR_NAMES.threads,
            )
          ) {
            shellSummaryThreadIds.add(event.aggregateId);
          }

          return runProjectorsForEvent(selectedProjectors, event).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                for (const projector of selectedProjectors) {
                  lastAppliedByProjector.set(projector.name, event.sequence);
                }
              }),
            ),
          );
        },
      );

      // Replay defers summary derivation because several projector tables must
      // reach the same sequence first. Only threads touched by this replay can
      // have changed; refreshing every historical thread made an already
      // caught-up startup perform five writes per thread for no state change.
      yield* refreshThreadShellSummaries(shellSummaryThreadIds);
    });

    const projectEvent: OrchestrationProjectionPipelineShape["projectEvent"] = (event) =>
      runProjectorsForEvent(projectors, event).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ServerConfig, serverConfig),
        Effect.asVoid,
        Effect.catchTag("SqlError", (sqlError) =>
          Effect.fail(toPersistenceSqlError("ProjectionPipeline.projectEvent:query")(sqlError)),
        ),
      );

    const bootstrap: OrchestrationProjectionPipelineShape["bootstrap"] = bootstrapProjectors.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ServerConfig, serverConfig),
      Effect.andThen(
        repairMuseActivityChronology().pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      ),
      Effect.andThen(
        repairPromotedAgentSideChats().pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      ),
      Effect.andThen(backfillCurrentThreadWork),
      Effect.asVoid,
      Effect.tap(() =>
        Effect.logDebug("orchestration projection pipeline bootstrapped").pipe(
          Effect.annotateLogs({ projectors: projectors.length }),
        ),
      ),
      Effect.catchTag("SqlError", (sqlError) =>
        Effect.fail(toPersistenceSqlError("ProjectionPipeline.bootstrap:query")(sqlError)),
      ),
    );

    return {
      bootstrap,
      reconcileOrphanedInFlightWork,
      projectEvent,
    } satisfies OrchestrationProjectionPipelineShape;
  },
);

export const OrchestrationProjectionPipelineLive = Layer.effect(
  OrchestrationProjectionPipeline,
  makeOrchestrationProjectionPipeline(),
).pipe(
  Layer.provideMerge(ProjectionProjectRepositoryLive),
  Layer.provideMerge(ProjectionThreadRepositoryLive),
  Layer.provideMerge(ProjectionThreadMessageRepositoryLive),
  Layer.provideMerge(ProjectionThreadProposedPlanRepositoryLive),
  Layer.provideMerge(ProjectionThreadActivityRepositoryLive),
  Layer.provideMerge(ActivityFullOutputRepositoryLive),
  Layer.provideMerge(ProjectionThreadSessionRepositoryLive),
  Layer.provideMerge(ProjectionTurnRepositoryLive),
  Layer.provideMerge(ProjectionPendingApprovalRepositoryLive),
  Layer.provideMerge(ProjectionStateRepositoryLive),
  Layer.provideMerge(ThreadWorkObligationRepositoryLive),
);
