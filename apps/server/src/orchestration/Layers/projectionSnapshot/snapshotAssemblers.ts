import { makeEntityLookupAssemblers } from "./entityLookupAssemblers.ts";
import { makeFullSnapshotAssemblers } from "./fullSnapshotAssemblers.ts";
import { makeProjectStatisticsAssembler } from "./projectStatisticsAssembler.ts";
import { makeShellSnapshotAssemblers } from "./shellSnapshotAssemblers.ts";
import {
  makeResolveRepositoryIdentitiesForProjects,
  type SnapshotAssemblerDeps,
} from "./snapshotAssemblerShared.ts";

export function makeSnapshotAssemblers(deps: SnapshotAssemblerDeps) {
  const resolveRepositoryIdentitiesForProjects = makeResolveRepositoryIdentitiesForProjects(
    deps.repositoryIdentityResolver,
  );

  const fullSnapshots = makeFullSnapshotAssemblers({
    sql: deps.sql,
    snapshotQueries: deps.snapshotQueries,
    resolveRepositoryIdentitiesForProjects,
  });

  const shellSnapshots = makeShellSnapshotAssemblers({
    sql: deps.sql,
    snapshotQueries: deps.snapshotQueries,
    resolveRepositoryIdentitiesForProjects,
  });

  const entityLookups = makeEntityLookupAssemblers({
    sql: deps.sql,
    repositoryIdentityResolver: deps.repositoryIdentityResolver,
    snapshotQueries: deps.snapshotQueries,
    threadQueries: deps.threadQueries,
  });

  const projectStatistics = makeProjectStatisticsAssembler(deps.sql);

  return {
    getSnapshot: fullSnapshots.getSnapshot,
    getCommandReadModel: fullSnapshots.getCommandReadModel,
    getShellSnapshot: shellSnapshots.getShellSnapshot,
    getArchivedShellSnapshot: shellSnapshots.getArchivedShellSnapshot,
    getSnapshotSequence: entityLookups.getSnapshotSequence,
    getCounts: entityLookups.getCounts,
    searchThreads: entityLookups.searchThreads,
    getActiveProjectByWorkspaceRoot: entityLookups.getActiveProjectByWorkspaceRoot,
    getProjectShellById: entityLookups.getProjectShellById,
    getFirstActiveThreadIdByProjectId: entityLookups.getFirstActiveThreadIdByProjectId,
    getThreadCheckpointContext: entityLookups.getThreadCheckpointContext,
    getFullThreadDiffContext: entityLookups.getFullThreadDiffContext,
    getThreadShellById: entityLookups.getThreadShellById,
    getThreadLifecycleState: entityLookups.getThreadLifecycleState,
    getProjectStatisticsRows: projectStatistics.getProjectStatisticsRows,
  };
}
