import { type OrchestrationCommand, ThreadId, VmAgentId, VmId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStoreLive } from "../../persistence/Layers/VmAgents.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as NodeSqliteClient from "../../persistence/NodeSqliteClient.ts";
import { VmAgentStore } from "../../persistence/Services/VmAgents.ts";
import { remoteMessagesHistoryLayer } from "../RemoteMessagesHistory.ts";
import type { RemoteMessagesRequest } from "../remoteMessagesProtocol.ts";
import { handleRemoteMessages } from "../remoteMessagesRoute.ts";

type TurnStart = Extract<OrchestrationCommand, { type: "thread.turn.start" }>;

/**
 * An agent's computer whose engine writes through the same database, as the
 * real one does. `nudges` holds every note it dispatched, repeats included:
 * the real engine runs a repeated command id only once.
 */
export const makeConnectedAgentHost = Effect.fn("makeConnectedAgentHost")(function* (
  status: "running" | "stopped",
) {
  const vmAgentId = VmAgentId.make("studio-agent");
  const threadId = ThreadId.make("studio-thread");
  const nudges: Array<TurnStart> = [];
  const database = yield* Layer.build(Layer.fresh(NodeSqliteClient.layerMemory()));
  const services = yield* Layer.build(
    Layer.mergeAll(
      remoteMessagesHistoryLayer,
      VmAgentStoreLive,
      Layer.mock(ProjectionSnapshotQuery)({
        getThreadShellById: () =>
          Effect.succeed(
            Option.some({ runtimeMode: "full-access", interactionMode: "default" } as never),
          ),
      }),
      Layer.unwrap(
        Effect.map(Effect.service(SqlClient.SqlClient), (sql) =>
          Layer.mock(OrchestrationEngineService)({
            // One connection: this never returns while a caller still holds a transaction.
            dispatch: (command) =>
              sql.withTransaction(sql`SELECT 1`).pipe(
                Effect.orDie,
                Effect.map(() => {
                  if (command.type === "thread.turn.start") nudges.push(command);
                  return { sequence: nudges.length };
                }),
              ),
          }),
        ),
      ),
    ).pipe(Layer.provideMerge(Layer.succeedContext(database))),
  );
  yield* runMigrations().pipe(Effect.provide(services));
  const agents = yield* Effect.service(VmAgentStore).pipe(Effect.provide(services));
  const addAgent = (id: VmAgentId, name: string) =>
    agents.insert({
      vmAgentId: id,
      threadId: id === vmAgentId ? threadId : ThreadId.make(`thread-${id}`),
      vmId: VmId.make(`vm-${id}`),
      name,
      handle: name.toLowerCase(),
      purpose: "Test the texting nudges.",
      icon: null,
      status,
      controlMode: "agent",
      guestIp: null,
      lastError: null,
      createdAt: "2026-11-01T12:00:00.000Z",
      updatedAt: "2026-11-01T12:00:00.000Z",
    });
  yield* addAgent(vmAgentId, "Studio");
  return {
    vmAgentId,
    threadId,
    nudges,
    addAgent,
    handle: (request: RemoteMessagesRequest) =>
      handleRemoteMessages(request).pipe(Effect.provide(services)),
  };
});
