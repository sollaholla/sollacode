import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * An old virtual binding has no native history to resume. Use the existing
 * one-shot handoff so the first send brings only that chat's bounded history.
 * Preserve any pending recovery already recorded by the provider.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE provider_session_runtime
    SET runtime_payload_json = json_remove(
      CASE WHEN json_extract(runtime_payload_json, '$.sharedBackend') = 1
           AND (resume_cursor_json IS NULL OR resume_cursor_json = 'null')
           AND json_extract(runtime_payload_json, '$.pendingContextRecovery') IS NULL
        THEN json_set(runtime_payload_json, '$.pendingContextRecovery', json_object(
          'version', 1, 'kind', 'native-resume-timeout',
          'sourceMessageId', NULL,
          'providerInstanceId', coalesce(provider_instance_id, provider_name),
          'createdAt', last_seen_at
        ))
        ELSE runtime_payload_json
      END, '$.sharedBackend'
    )
    WHERE CASE WHEN json_valid(runtime_payload_json)
      THEN json_type(runtime_payload_json, '$.sharedBackend') IS NOT NULL
      ELSE 0 END
  `;
});
