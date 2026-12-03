import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId, VmAgentId, type VmAgent, type VmAgentStreamEvent } from "@t3tools/contracts";
import { Effect, Layer, Option } from "effect";
import { describe } from "vite-plus/test";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { syncAgentChatTitles } from "./agentChatTitles.ts";
import { VmManager } from "./VmManager.ts";

const agent = (name: string, threadId: string | null) =>
  ({ vmAgentId: VmAgentId.make(`agent-${name}`), name, threadId }) as unknown as VmAgent;

describe("agent chat titles", () => {
  it.effect("retitles chats that kept an old name, at startup and on a rename", () =>
    Effect.gen(function* () {
      const titles = new Map([
        ["thread-ada", "Personal Assistant"],
        ["thread-max", "Max"],
      ]);
      const dispatched: Array<{ threadId: string; title: string }> = [];
      let listener: ((event: VmAgentStreamEvent) => Effect.Effect<void>) | null = null;
      const layers = Layer.mergeAll(
        Layer.mock(VmAgentStore)({
          list: () => Effect.succeed([agent("Ada", "thread-ada"), agent("Max", "thread-max")]),
        }),
        Layer.mock(VmManager)({
          subscribeAgents: (next) =>
            Effect.sync(() => {
              listener = next;
              return () => {
                listener = null;
              };
            }),
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: (threadId) =>
            Effect.succeed(
              titles.has(threadId)
                ? Option.some({ title: titles.get(threadId)! } as never)
                : Option.none(),
            ),
        }),
        Layer.mock(OrchestrationEngineService)({
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type === "thread.meta.update" && command.title !== undefined) {
                dispatched.push({ threadId: command.threadId, title: command.title });
                titles.set(command.threadId, command.title);
              }
              return { sequence: 1 };
            }),
        }),
      );
      yield* syncAgentChatTitles.pipe(Effect.provide(layers));
      assert.deepStrictEqual(dispatched, [{ threadId: "thread-ada", title: "Ada" }]);

      yield* listener!({ type: "upsert", agent: agent("Maxine", "thread-max") });
      yield* listener!({ type: "upsert", agent: agent("Nobody", null) });
      assert.deepStrictEqual(dispatched.at(-1), {
        threadId: ThreadId.make("thread-max"),
        title: "Maxine",
      });
      assert.strictEqual(dispatched.length, 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
