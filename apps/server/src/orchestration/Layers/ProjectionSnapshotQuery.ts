import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ActivityFullOutputRepository } from "../../persistence/Services/ActivityFullOutputs.ts";
import { ActivityFullOutputRepositoryLive } from "../../persistence/Layers/ActivityFullOutputs.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../Services/ProjectionSnapshotQuery.ts";
import { makeSnapshotPreparedQueries } from "./projectionSnapshot/snapshotPreparedQueries.ts";
import { makeThreadPreparedQueries } from "./projectionSnapshot/threadPreparedQueries.ts";
import { makeSnapshotAssemblers } from "./projectionSnapshot/snapshotAssemblers.ts";
import { makeThreadDetailQueries } from "./projectionSnapshot/threadDetailQueries.ts";

export {
  dropSupersededToolUpdates,
  formatLatestToolSummary,
  THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
  THREAD_DETAIL_SNAPSHOT_CHECKPOINT_LIMIT,
  THREAD_DETAIL_SNAPSHOT_MESSAGE_LIMIT,
  THREAD_INGESTION_MESSAGE_LIMIT,
  trimSnapshotToolRawOutput,
} from "./projectionSnapshot/rowSchemas.ts";

const makeProjectionSnapshotQuery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const activityFullOutputRepository = yield* ActivityFullOutputRepository;
  const repositoryIdentityResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;

  const snapshotQueries = makeSnapshotPreparedQueries(sql);
  const threadQueries = makeThreadPreparedQueries(sql);

  const snapshotAssemblers = makeSnapshotAssemblers({
    sql,
    repositoryIdentityResolver,
    snapshotQueries,
    threadQueries,
  });

  const threadDetailQueries = makeThreadDetailQueries({
    sql,
    activityFullOutputRepository,
    snapshotQueries,
    threadQueries,
    getSnapshotSequence: snapshotAssemblers.getSnapshotSequence,
  });

  return {
    ...snapshotAssemblers,
    ...threadDetailQueries,
  } satisfies ProjectionSnapshotQueryShape;
});

export const OrchestrationProjectionSnapshotQueryLive = Layer.effect(
  ProjectionSnapshotQuery,
  makeProjectionSnapshotQuery,
).pipe(Layer.provide(ActivityFullOutputRepositoryLive));
