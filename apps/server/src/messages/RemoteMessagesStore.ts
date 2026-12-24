import * as NodeCrypto from "node:crypto";
import { VmAgentMessagesError, type VmAgentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  REMOTE_MESSAGES_BATCH_SIZE,
  REMOTE_MESSAGES_LEASE_MS,
  REMOTE_MESSAGES_MAX_PENDING,
  RemoteMessagesContacts,
  RemoteMessagesImages,
  type RemoteMessagesImage,
} from "./remoteMessagesProtocol.ts";

type Direction = "to-agent" | "to-mac";

const ContactsJson = Schema.fromJsonString(RemoteMessagesContacts);
const decodeContacts = Schema.decodeUnknownSync(ContactsJson);
const encodeContacts = Schema.encodeSync(ContactsJson);
const ImagesJson = Schema.fromJsonString(RemoteMessagesImages);
const encodeImages = Schema.encodeSync(ImagesJson);

export const makeRemoteMessagesStore = (sql: SqlClient.SqlClient) => {
  const sender = (vmAgentId: VmAgentId, now: number) =>
    sql<{ readonly routeId: string }>`
      SELECT route_id AS "routeId" FROM vm_agent_messages_remote_sender
      WHERE vm_agent_id = ${vmAgentId} AND expires_at > ${now}
    `.pipe(Effect.map((rows) => rows[0]?.routeId ?? null));

  const register = (vmAgentId: VmAgentId, routeId: string, now: number) =>
    sql`
      INSERT INTO vm_agent_messages_remote_sender (vm_agent_id, route_id, expires_at)
      VALUES (${vmAgentId}, ${routeId}, ${now + REMOTE_MESSAGES_LEASE_MS})
      ON CONFLICT (vm_agent_id) DO UPDATE SET
        route_id = excluded.route_id, expires_at = excluded.expires_at
      WHERE expires_at <= ${now}
         OR (route_id = excluded.route_id AND expires_at <= ${now + 60 * 60 * 1_000})
    `;

  const setContacts = (
    vmAgentId: VmAgentId,
    routeId: string,
    contacts: typeof RemoteMessagesContacts.Type,
  ) => {
    const json = encodeContacts(contacts);
    return sql`UPDATE vm_agent_messages_remote_sender SET contacts_json = ${json}
      WHERE vm_agent_id = ${vmAgentId} AND route_id = ${routeId} AND contacts_json <> ${json}`;
  };

  const getContacts = (vmAgentId: VmAgentId, now: number) =>
    sql<{ readonly json: string }>`
      SELECT contacts_json AS json FROM vm_agent_messages_remote_sender
      WHERE vm_agent_id = ${vmAgentId} AND expires_at > ${now}
    `.pipe(Effect.map((rows) => (rows[0] === undefined ? null : decodeContacts(rows[0].json))));

  const put = (
    direction: Direction,
    routeId: string,
    id: string,
    text: string,
    now: number,
    contactId: string | null = null,
    attachmentsJson: string | null = null,
  ) =>
    sql`
      INSERT INTO vm_agent_messages_remote_queue (route_id, message_id, direction, text, created_at, target_id, attachments_json)
      VALUES (${routeId}, ${id}, ${direction}, ${text}, ${now}, ${contactId}, ${attachmentsJson})
      ON CONFLICT (route_id, direction, message_id) DO NOTHING
    `;

  const pending = (direction: Direction, routeId: string, now: number, after = 0) =>
    sql<{
      readonly sequence: number;
      readonly id: string;
      readonly text: string;
      readonly contactId: string | null;
      readonly attachmentsJson: string | null;
    }>`
      SELECT sequence, message_id AS id, text, target_id AS "contactId", attachments_json AS "attachmentsJson"
      FROM vm_agent_messages_remote_queue
      WHERE route_id = ${routeId} AND direction = ${direction}
        AND sequence > ${after} AND created_at >= ${now - REMOTE_MESSAGES_LEASE_MS}
      ORDER BY sequence
      LIMIT ${REMOTE_MESSAGES_BATCH_SIZE}
    `;

  const removeThrough = (direction: Direction, routeId: string, through: number) =>
    sql`
      DELETE FROM vm_agent_messages_remote_queue
      WHERE route_id = ${routeId} AND direction = ${direction} AND sequence <= ${through}
    `;

  const prune = (now: number) => sql`
    DELETE FROM vm_agent_messages_remote_queue WHERE created_at < ${now - REMOTE_MESSAGES_LEASE_MS}
  `;

  const queueText = Effect.fn("RemoteMessages.queueText")(function* (
    vmAgentId: VmAgentId,
    text: string,
    contactId: string | null = null,
    images: ReadonlyArray<RemoteMessagesImage> = [],
  ) {
    const now = yield* Clock.currentTimeMillis;
    const messageId = NodeCrypto.randomUUID();
    const attachmentsJson = images.length > 0 ? encodeImages([...images]) : null;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const routeId = yield* sender(vmAgentId, now);
          if (routeId === null) return false;
          if (contactId !== null) {
            const contacts = yield* getContacts(vmAgentId, now);
            if (
              !contacts?.some((contact) => contact.id === contactId && contact.mode === "reply")
            ) {
              return yield* new VmAgentMessagesError({
                detail: "The Mac has not authorized this agent to reply to that contact.",
              });
            }
          }
          const rows = yield* sql<{ readonly count: number }>`
        SELECT count(*) AS count FROM vm_agent_messages_remote_queue
        WHERE route_id = ${routeId} AND direction = 'to-mac'
          AND created_at >= ${now - REMOTE_MESSAGES_LEASE_MS}
      `;
          if ((rows[0]?.count ?? 0) >= REMOTE_MESSAGES_MAX_PENDING) {
            return yield* new VmAgentMessagesError({
              detail: "Too many texts are waiting for the Mac. Try again once it has caught up.",
            });
          }
          yield* put("to-mac", routeId, messageId, text, now, contactId, attachmentsJson);
          return true;
        }),
      )
      .pipe(
        Effect.catchTag("SqlError", () =>
          Effect.fail(new VmAgentMessagesError({ detail: "Couldn't queue the text for the Mac." })),
        ),
      );
  });

  /** Ends a route; true only when there was one to end. */
  const revoke = (vmAgentId: VmAgentId, routeId: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const removed = yield* sql<{ readonly routeId: string }>`
        DELETE FROM vm_agent_messages_remote_sender
        WHERE vm_agent_id = ${vmAgentId} AND route_id = ${routeId}
        RETURNING route_id AS "routeId"
      `;
        if (removed.length > 0) {
          yield* removeThrough("to-mac", routeId, Number.MAX_SAFE_INTEGER);
        }
        return removed.length > 0;
      }),
    );

  return {
    sender,
    register,
    setContacts,
    getContacts,
    put,
    pending,
    removeThrough,
    prune,
    queueText,
    revoke,
  };
};
