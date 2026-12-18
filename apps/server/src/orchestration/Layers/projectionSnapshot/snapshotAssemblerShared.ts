import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import type * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import type { ProjectionProjectDbRowSchema } from "./rowSchemas.ts";
import type { SnapshotPreparedQueries } from "./snapshotPreparedQueries.ts";
import type { ThreadPreparedQueries } from "./threadPreparedQueries.ts";

export interface SnapshotAssemblerDeps {
  readonly sql: SqlClient.SqlClient;
  readonly repositoryIdentityResolver: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"];
  readonly snapshotQueries: SnapshotPreparedQueries;
  readonly threadQueries: ThreadPreparedQueries;
}

const repositoryIdentityResolutionConcurrency = 4;

export function makeResolveRepositoryIdentitiesForProjects(
  repositoryIdentityResolver: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
) {
  return Effect.fn("ProjectionSnapshotQuery.resolveRepositoryIdentitiesForProjects")(function* (
    projectRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionProjectDbRowSchema>>,
    options?: {
      readonly includeDeleted?: boolean;
    },
  ) {
    const filteredProjectRows =
      options?.includeDeleted === true
        ? projectRows
        : projectRows.filter((row) => row.deletedAt === null);
    const uniqueWorkspaceRoots = [...new Set(filteredProjectRows.map((row) => row.workspaceRoot))];
    const repositoryIdentityByWorkspaceRoot = new Map(
      yield* Effect.forEach(
        uniqueWorkspaceRoots,
        (workspaceRoot) =>
          repositoryIdentityResolver
            .resolve(workspaceRoot)
            .pipe(Effect.map((identity) => [workspaceRoot, identity] as const)),
        { concurrency: repositoryIdentityResolutionConcurrency },
      ),
    );

    return new Map(
      filteredProjectRows.map((row) => [
        row.projectId,
        repositoryIdentityByWorkspaceRoot.get(row.workspaceRoot) ?? null,
      ]),
    );
  });
}

export type ResolveRepositoryIdentitiesForProjects = ReturnType<
  typeof makeResolveRepositoryIdentitiesForProjects
>;
