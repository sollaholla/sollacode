import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

/** Folders one Vibe board creates its worktrees in now, or did before. */
export interface ProjectWorktreeFolders {
  readonly worktreesDir: string | null;
  readonly formerWorktreesDirs: ReadonlyArray<string>;
}

const decodeRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      worktreesDir: Schema.NullOr(Schema.String),
      formerWorktreesDirs: Schema.fromJsonString(Schema.Array(Schema.String)),
    }),
  ),
);

/** Reads every board that has, or had, a worktree folder of its own. */
export const readProjectWorktreeFolders = (sql: SqlClient.SqlClient) =>
  sql`
    SELECT
      worktrees_dir AS "worktreesDir",
      former_worktrees_dirs_json AS "formerWorktreesDirs"
    FROM vibe_boards
    WHERE worktrees_dir IS NOT NULL
      OR former_worktrees_dirs_json != '[]'
  `.pipe(Effect.flatMap(decodeRows));
