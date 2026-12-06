/**
 * Device registry and notification hooks for the phones Spark is paired on.
 *
 * Each paired phone registers with the session it paired with, so revoking that
 * session in Settings → Connections removes it. Spark does not send Apple push
 * notifications via user-supplied APNs `.p8` keys, so push delivery is inactive
 * and Spark never takes over note-to-self in Messages (Mac).
 */
import * as NodeCrypto from "node:crypto";

import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import {
  AuthOrchestrationReadScope,
  SparkError,
  SparkNotificationPreferences,
  type AuthSessionId,
  type SparkDevice,
  type SparkDeviceRegisterInput,
  type SparkStatus,
} from "@t3tools/contracts";

import type { PushAttention } from "../notifications/WebPush.ts";

/** Bounded like web push: a host with this many phones has a stale-device problem. */
const MAX_DEVICES = 32;

const decodePreferences = Schema.decodeUnknownOption(
  Schema.fromJsonString(SparkNotificationPreferences),
);
const encodePreferences = Schema.encodeSync(Schema.fromJsonString(SparkNotificationPreferences));
const isSparkError = Schema.is(SparkError);

/** What Spark is told about, beyond web push's kinds. */
export interface SparkAttention extends Omit<PushAttention, "kind"> {
  readonly kind: PushAttention["kind"] | "reply";
  /** The agent the notification is about, for per-agent muting and opening its channel. */
  readonly vmAgentId?: string;
  /** The chat to open. */
  readonly threadId?: string;
  /** Defaults to this host's. */
  readonly environmentId?: string;
}

/** The agent and chat an attention is about, from its fields or its web path. */
export function sparkTarget(attention: SparkAttention): {
  readonly vmAgentId: string | undefined;
  readonly threadId: string | undefined;
  readonly callId: string | undefined;
} {
  const callId = /^\/call\/[^/]+\/([^/?#]+)/.exec(attention.path)?.[1];
  const agentFromPath = /^\/agents\/[^/]+\/([^/?#]+)/.exec(attention.path)?.[1];
  const threadFromPath = /^\/([^/]+)\/([^/?#]+)$/.exec(attention.path)?.[2];
  return {
    vmAgentId:
      attention.vmAgentId ?? (agentFromPath ? decodeURIComponent(agentFromPath) : undefined),
    threadId:
      attention.threadId ??
      (threadFromPath &&
      !attention.path.startsWith("/agents/") &&
      !attention.path.startsWith("/call/")
        ? decodeURIComponent(threadFromPath)
        : undefined),
    callId: callId === undefined ? undefined : decodeURIComponent(callId),
  };
}

/**
 * The question or approval a request notification is about, from its key
 * (`input:<threadId>:<requestId>` or `approval:<threadId>:<requestId>`), so a
 * tap lands on that item in Spark's "Waiting on you".
 */
export function sparkRequestId(
  attention: Pick<SparkAttention, "kind" | "key">,
): string | undefined {
  if (attention.kind !== "request") return undefined;
  return /^(?:input|approval):[^:]+:(.+)$/.exec(attention.key)?.[1];
}

/** The APNs JSON for one attention. Exported for tests. */
export function sparkPayload(attention: SparkAttention): string {
  const ringing = attention.kind === "call";
  const quiet = attention.kind === "call-ended";
  const { vmAgentId, threadId, callId } = sparkTarget(attention);
  const requestId = sparkRequestId(attention);
  return JSON.stringify({
    aps: {
      alert: { title: attention.title.slice(0, 120), body: attention.body.slice(0, 600) },
      ...(quiet ? {} : { sound: ringing ? "spark-ring.caf" : "default" }),
      "thread-id": vmAgentId ?? threadId ?? "spark",
      ...(ringing ? { category: "SPARK_CALL" } : {}),
      ...(attention.kind === "reply" ? { category: "SPARK_REPLY" } : {}),
      "interruption-level":
        ringing || attention.kind === "request" ? "time-sensitive" : quiet ? "passive" : "active",
    },
    spark: {
      kind: attention.kind,
      ...(attention.environmentId === undefined ? {} : { environmentId: attention.environmentId }),
      ...(vmAgentId === undefined ? {} : { vmAgentId }),
      ...(threadId === undefined ? {} : { threadId }),
      ...(callId === undefined ? {} : { callId }),
      ...(requestId === undefined ? {} : { requestId }),
    },
  });
}

/** Whether a phone's preferences let this attention through. */
export function sparkWants(
  preferences: SparkNotificationPreferences,
  attention: Pick<SparkAttention, "kind" | "vmAgentId">,
): boolean {
  switch (attention.kind) {
    case "reply":
      return (
        preferences.replies &&
        (attention.vmAgentId === undefined ||
          !preferences.mutedAgents.some((agentId) => agentId === attention.vmAgentId))
      );
    case "call":
    case "call-ended":
    case "missed-call":
      return preferences.calls;
    default:
      return preferences.requests;
  }
}

const deviceIdFor = (token: string) =>
  NodeCrypto.createHash("sha256").update(token).digest("hex").slice(0, 32);

const failure = (message: string) => new SparkError({ message });
const genericFailure = () => failure("Spark couldn't do that. Try again.");
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

/**
 * Whether a paired phone is receiving Spark push notifications.
 *
 * Push notifications are not currently supported for Spark, so Spark never
 * takes over the note-to-self chat in Settings → Messages (Mac).
 */
export const sparkTakesOverNoteToSelf = (_sql: SqlClient.SqlClient) => Effect.succeed(false);

interface DeviceRow {
  readonly id: string;
  readonly sessionId: string;
  readonly token: string;
  readonly apnsEnvironment: "sandbox" | "production";
  readonly bundleId: string;
  readonly label: string;
  readonly preferences: string;
  readonly pushState: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
}

const DEFAULT_PREFERENCES: SparkNotificationPreferences = {
  replies: true,
  requests: true,
  calls: true,
  mutedAgents: [],
};

export class SparkPush extends Context.Service<
  SparkPush,
  {
    readonly status: Effect.Effect<SparkStatus, SparkError>;
    readonly register: (
      sessionId: AuthSessionId,
      input: SparkDeviceRegisterInput,
    ) => Effect.Effect<
      { readonly device: SparkDevice; readonly pushConfigured: boolean },
      SparkError
    >;
    /** The phone signing out: its own devices only. */
    readonly unregister: (sessionId: AuthSessionId) => Effect.Effect<void, SparkError>;
    /** Settings → Spark removing a phone, and revoking its pairing session. */
    readonly removeDevice: (id: string) => Effect.Effect<AuthSessionId | null, SparkError>;
    readonly publish: (attention: SparkAttention) => Effect.Effect<void>;
    readonly cancel: (key: string) => Effect.Effect<void>;
    readonly flush: Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/spark/SparkPush") {}

export const makeSparkPush = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const toDevice = (row: DeviceRow): SparkDevice => ({
    id: row.id,
    label: row.label,
    bundleId: row.bundleId,
    apnsEnvironment: row.apnsEnvironment,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    pushState: "unconfigured",
    preferences: Option.getOrElse(decodePreferences(row.preferences), () => DEFAULT_PREFERENCES),
  });

  const listDevices = sql<DeviceRow>`
    SELECT id, session_id AS "sessionId", token, apns_environment AS "apnsEnvironment",
      bundle_id AS "bundleId", label, preferences_json AS preferences, push_state AS "pushState",
      created_at AS "createdAt", last_seen_at AS "lastSeenAt"
    FROM spark_devices ORDER BY created_at`;

  /** Devices whose pairing was revoked or expired are pruned from the list. */
  const pruneRevoked = Effect.gen(function* () {
    const now = yield* nowIso;
    yield* sql`DELETE FROM spark_devices WHERE session_id NOT IN (
      SELECT session_id FROM auth_sessions WHERE revoked_at IS NULL AND expires_at > ${now}
      AND EXISTS (SELECT 1 FROM json_each(scopes) WHERE value = ${AuthOrchestrationReadScope})
    )`;
  });

  const status = Effect.gen(function* () {
    yield* pruneRevoked;
    const devices = yield* listDevices;
    return {
      apns: null,
      devices: devices.map(toDevice),
      takesOverNoteToSelf: false,
    };
  }).pipe(Effect.mapError(genericFailure));

  const register = Effect.fn("SparkPush.register")(
    function* (sessionId: AuthSessionId, input: SparkDeviceRegisterInput) {
      const id = deviceIdFor(input.token);
      const now = yield* nowIso;
      const others = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM spark_devices WHERE id != ${id}`;
      if ((others[0]?.count ?? 0) >= MAX_DEVICES) {
        return yield* failure("This computer has reached its limit of Spark phones.");
      }
      // One row per phone: a reinstall gets a new token, and the old row of
      // the same pairing session goes with it.
      yield* sql`DELETE FROM spark_devices WHERE session_id = ${sessionId} AND id != ${id}`;
      yield* sql`INSERT INTO spark_devices (id, session_id, token, apns_environment, bundle_id, label,
          preferences_json, push_state, created_at, last_seen_at)
        VALUES (${id}, ${sessionId}, ${input.token}, ${input.apnsEnvironment}, ${input.bundleId},
          ${input.label}, ${encodePreferences(input.preferences)}, 'pending', ${now}, ${now})
        ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id,
          apns_environment = excluded.apns_environment, bundle_id = excluded.bundle_id,
          label = excluded.label, preferences_json = excluded.preferences_json,
          push_state = 'pending', last_seen_at = excluded.last_seen_at`;
      const rows = yield* sql<DeviceRow>`
        SELECT id, session_id AS "sessionId", token, apns_environment AS "apnsEnvironment",
          bundle_id AS "bundleId", label, preferences_json AS preferences,
          push_state AS "pushState", created_at AS "createdAt", last_seen_at AS "lastSeenAt"
        FROM spark_devices WHERE id = ${id}`;
      const row = rows[0];
      if (row === undefined) return yield* genericFailure();
      return {
        device: toDevice(row),
        pushConfigured: false,
      };
    },
    Effect.mapError((error) => (isSparkError(error) ? error : genericFailure())),
  );

  const unregister = (sessionId: AuthSessionId) =>
    sql`DELETE FROM spark_devices WHERE session_id = ${sessionId}`.pipe(
      Effect.mapError(genericFailure),
      Effect.asVoid,
    );

  const removeDevice = (id: string) =>
    Effect.gen(function* () {
      const rows = yield* sql<{ sessionId: AuthSessionId }>`
        SELECT session_id AS "sessionId" FROM spark_devices WHERE id = ${id}`;
      yield* sql`DELETE FROM spark_devices WHERE id = ${id}`;
      return rows[0]?.sessionId ?? null;
    }).pipe(Effect.mapError(genericFailure));

  return SparkPush.of({
    status,
    register,
    unregister,
    removeDevice,
    publish: () => Effect.void,
    cancel: () => Effect.void,
    flush: Effect.void,
    drain: Effect.void,
  });
});

export const SparkPushLive = Layer.effect(SparkPush, makeSparkPush);
