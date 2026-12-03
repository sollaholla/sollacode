import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Repair arrays written as JSON strings by migration 026 on some SQLite versions. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    UPDATE projection_threads
    SET model_selection_json = json_set(model_selection_json, '$.options', json(json_extract(model_selection_json, '$.options')))
    WHERE CASE
        WHEN json_type(model_selection_json, '$.options') = 'text'
          AND json_valid(json_extract(model_selection_json, '$.options'))
        THEN json_type(json_extract(model_selection_json, '$.options')) = 'array'
        ELSE false
      END
  `;

  yield* sql`
    UPDATE projection_projects
    SET default_model_selection_json = json_set(default_model_selection_json, '$.options', json(json_extract(default_model_selection_json, '$.options')))
    WHERE CASE
        WHEN json_type(default_model_selection_json, '$.options') = 'text'
          AND json_valid(json_extract(default_model_selection_json, '$.options'))
        THEN json_type(json_extract(default_model_selection_json, '$.options')) = 'array'
        ELSE false
      END
  `;

  yield* sql`
    UPDATE orchestration_events
    SET payload_json = json_set(payload_json, '$.modelSelection.options', json(json_extract(payload_json, '$.modelSelection.options')))
    WHERE event_type IN ('thread.created', 'thread.meta-updated', 'thread.turn-start-requested')
      AND CASE
        WHEN json_type(payload_json, '$.modelSelection.options') = 'text'
          AND json_valid(json_extract(payload_json, '$.modelSelection.options'))
        THEN json_type(json_extract(payload_json, '$.modelSelection.options')) = 'array'
        ELSE false
      END
  `;

  yield* sql`
    UPDATE orchestration_events
    SET payload_json = json_set(payload_json, '$.defaultModelSelection.options', json(json_extract(payload_json, '$.defaultModelSelection.options')))
    WHERE event_type IN ('project.created', 'project.meta-updated')
      AND CASE
        WHEN json_type(payload_json, '$.defaultModelSelection.options') = 'text'
          AND json_valid(json_extract(payload_json, '$.defaultModelSelection.options'))
        THEN json_type(json_extract(payload_json, '$.defaultModelSelection.options')) = 'array'
        ELSE false
      END
  `;
});
