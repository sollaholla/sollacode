import { CommandId, type VmAgent } from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as OrchestrationEngine from "../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { VmManager } from "./VmManager.ts";

/**
 * Keeps each agent's chat titled with the agent's name. The chat was named
 * once, when the agent was created, and renaming the agent never followed, so
 * every surface that names a chat by its title (Accounts in Settings, the
 * thread list, other chats' `list_threads`) kept the old name. Runs once at
 * startup to repair chats renamed before this existed, then on every change
 * to the agent registry.
 */
export const syncAgentChatTitles = Effect.gen(function* () {
  const agents = yield* VmAgentStore;
  const manager = yield* VmManager;
  const engine = yield* OrchestrationEngine.OrchestrationEngineService;
  const projection = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const crypto = yield* Crypto.Crypto;

  const retitle = (agent: VmAgent) =>
    Effect.gen(function* () {
      if (agent.threadId === null) return;
      const thread = yield* projection.getThreadShellById(agent.threadId);
      if (Option.isNone(thread) || thread.value.title === agent.name) return;
      yield* engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make(`agent-chat-title:${yield* crypto.randomUUIDv4}`),
        threadId: agent.threadId,
        title: agent.name,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to retitle an agent's chat", {
          cause,
          vmAgentId: agent.vmAgentId,
        }),
      ),
    );

  yield* Effect.forEach(yield* agents.list(), retitle, { discard: true });
  const unsubscribe = yield* manager.subscribeAgents((event) =>
    event.type === "snapshot"
      ? Effect.forEach(event.agents, retitle, { discard: true })
      : event.type === "upsert"
        ? retitle(event.agent)
        : Effect.void,
  );
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
});
