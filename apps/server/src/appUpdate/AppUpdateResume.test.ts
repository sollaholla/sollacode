import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId, type OrchestrationCommand } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import packageJson from "../../package.json" with { type: "json" };
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  AppUpdateResumeLive,
  rememberAppUpdateResume,
  resumeMessageText,
  shouldResumeAfterUpdate,
} from "./AppUpdateResume.ts";

const idle = { archivedAt: null, latestTurn: { state: "completed" }, session: null };

it("resumes only chats the startup resume will not", () => {
  assert.isTrue(shouldResumeAfterUpdate(idle as never));
  assert.isFalse(
    shouldResumeAfterUpdate({
      archivedAt: null,
      latestTurn: { state: "incomplete" },
      session: null,
    } as never),
  );
  assert.isFalse(
    shouldResumeAfterUpdate({
      archivedAt: null,
      latestTurn: { state: "completed" },
      session: { status: "running" },
    } as never),
  );
  assert.isFalse(
    shouldResumeAfterUpdate({
      archivedAt: "2026-11-16T00:00:00.000Z",
      latestTurn: null,
      session: null,
    } as never),
  );
  assert.include(resumeMessageText("1.2.3", "1.2.3"), "finished installing");
  assert.include(resumeMessageText("1.2.4", "1.2.3"), "did not take");
});

it.effect("the new server resumes the chat that installed the update, once", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread-installer");
    yield* rememberAppUpdateResume({ threadId, version: packageJson.version });
    const dispatchDone = yield* Deferred.make<void>();
    const dispatched: Array<OrchestrationCommand> = [];
    const layer = AppUpdateResumeLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionSnapshotQuery)({
            getThreadShellById: () =>
              Effect.succeed(
                Option.some({
                  ...idle,
                  modelSelection: { instanceId: "codex", model: "gpt" },
                  runtimeMode: "full-access",
                  interactionMode: "agent",
                } as never),
              ),
          }),
          Layer.mock(OrchestrationEngineService)({
            dispatch: (command) =>
              Effect.gen(function* () {
                dispatched.push(command);
                yield* Deferred.succeed(dispatchDone, undefined);
                return { sequence: 1 };
              }),
          }),
        ),
      ),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(layer);
        yield* TestClock.adjust("13 seconds");
        yield* Deferred.await(dispatchDone);
      }),
    );
    assert.strictEqual(dispatched.length, 1);
    const command = dispatched[0]!;
    if (command.type !== "thread.turn.start") throw new Error("expected a turn start");
    assert.strictEqual(command.threadId, threadId);
    assert.include(command.message.text, "finished installing");
    // The record is gone, so a second start resumes nothing.
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    assert.isFalse(yield* fs.exists(`${config.stateDir}/app-update-resume.json`));
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3code-app-update-resume-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
