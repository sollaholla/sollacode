import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Queued jobs have no trusted inputs to launch. A running job may already
  // be executing on a provider and remains observable until the turn settles.
  yield* sql`
    UPDATE vibe_releases AS release
    SET deploy_status = 'approval-required',
        deploy_error = 'Review the deployment instructions and approve deployment after the upgrade.'
    WHERE deploy_execution_json IS NULL AND (
      deploy_status = 'queued' OR (
        status = 'shipping' AND deploy_status IS NULL AND EXISTS (
          SELECT 1 FROM vibe_boards AS board
          WHERE board.project_id = release.project_id AND board.scoped_settings = 0
            AND board.deploy_mode = 'auto'
            AND (board.deploy_workflow_files_json <> '[]' OR length(trim(board.deploy_prompt)) > 0)
        )
      )
    )
  `;
});
