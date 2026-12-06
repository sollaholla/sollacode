import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { makeThreadActivityPreparedQueries } from "./threadActivityPreparedQueries.ts";
import { makeThreadMessagePreparedQueries } from "./threadMessagePreparedQueries.ts";
import { makeThreadProvenancePreparedQueries } from "./threadProvenancePreparedQueries.ts";
import { makeThreadStateAndCheckpointPreparedQueries } from "./threadStateAndCheckpointPreparedQueries.ts";

export function makeThreadPreparedQueries(sql: SqlClient.SqlClient) {
  return {
    ...makeThreadProvenancePreparedQueries(sql),
    ...makeThreadMessagePreparedQueries(sql),
    ...makeThreadActivityPreparedQueries(sql),
    ...makeThreadStateAndCheckpointPreparedQueries(sql),
  };
}

export type ThreadPreparedQueries = ReturnType<typeof makeThreadPreparedQueries>;
