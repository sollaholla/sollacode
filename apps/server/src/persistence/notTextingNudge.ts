import {
  TEXTING_DISABLED_MESSAGE_ID_PREFIX,
  TEXTING_ENABLED_MESSAGE_ID_PREFIX,
} from "@t3tools/shared/automaticMessages";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { Fragment } from "effect/unstable/sql/Statement";

/**
 * True unless the message only told an agent that its texting was turned on or
 * off. Lookups for a newer request use it: that note asks for nothing, so work
 * waiting to resume or retry must still go ahead of it.
 */
export const notTextingNudge = (sql: SqlClient.SqlClient, messageId: Fragment) => sql`(
  ${messageId} NOT GLOB ${`${TEXTING_ENABLED_MESSAGE_ID_PREFIX}*`}
  AND ${messageId} NOT GLOB ${`${TEXTING_DISABLED_MESSAGE_ID_PREFIX}*`}
)`;
