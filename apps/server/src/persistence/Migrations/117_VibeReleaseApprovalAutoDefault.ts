import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Switches existing Vibe boards from the legacy `'manual'` release approval
 * default to `'auto'` so every project defaults to auto-release. Runs once;
 * projects explicitly switched back to `'manual'` afterward persist that choice.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    UPDATE vibe_boards
    SET release_approval = 'auto'
    WHERE release_approval = 'manual'
  `;
});
