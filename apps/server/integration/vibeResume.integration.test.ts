// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ChildProcessSpawner } from "effect/unstable/process";
import { CommandId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { it, assert, describe } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Deferred, Schema, Stream, Clock, DateTime, Effect, Layer, Option } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { VibeBoards, VibeBoardsLive } from "../src/vibe/VibeBoards.ts";
import { VibeScheduler, VibeSchedulerLive } from "../src/vibe/VibeScheduler.ts";
import { VibeStoreLive } from "../src/persistence/Layers/VibeStore.ts";
import { GitVcsDriver } from "../src/vcs/GitVcsDriver.ts";
import { makeOrchestrationIntegrationHarness } from "./OrchestrationEngineHarness.integration.ts";

// Run with an isolated Codex home and the installed CLI. Only the model is a fixture.
// The optional trace bridges separate server and browser test processes.
const encodeTrace = Schema.encodeEffect(Schema.UnknownFromJsonString);
const tracePath = process.env.VIBE_CODEX_TRACE;
describe.skipIf(!tracePath)("Codex builder delivery", () => {
  it.effect(
    "resumes once after a pre-start cancellation",
    () =>
      Effect.gen(function* () {
        const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex-resume-"));
        let requests = 0;
        // Hold the model response until the running projection and receipt have been read.
        const response = Promise.withResolvers<void>();
        const server = NodeHttp.createServer((req, res) => {
          req.resume();
          if (!req.url?.endsWith("/responses")) {
            res.writeHead(404);
            res.end();
            return;
          }
          requests++;
          res.writeHead(200, { "content-type": "text/event-stream" });
          void response.promise.then(() => {
            for (const frame of [
              { type: "response.created", response: { id: "r1" } },
              {
                type: "response.output_item.done",
                item: {
                  type: "message",
                  id: "m1",
                  role: "assistant",
                  content: [{ type: "output_text", text: "OK" }],
                },
              },
              {
                type: "response.completed",
                response: {
                  id: "r1",
                  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                },
              },
            ])
              res.write("data: " + JSON.stringify(frame) + "\n\n");
            res.end();
          });
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            response.resolve();
            server.close();
            server.closeAllConnections();
            NodeFS.rmSync(home, { recursive: true, force: true });
          }),
        );
        yield* Effect.promise(
          () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
        );
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        NodeFS.writeFileSync(
          NodePath.join(home, "config.toml"),
          `model_provider="fixture"
[model_providers.fixture]
name="fixture"
base_url="http://127.0.0.1:${address.port}/v1"
wire_api="responses"
[analytics]
enabled=false
`,
        );
        const h = yield* Effect.acquireRelease(
          TestClock.withLive(
            makeOrchestrationIntegrationHarness({
              realCodex: true,
              codexHome: home,
              deferStart: true,
            }),
          ),
          (h) => TestClock.withLive(h.dispose),
        );
        yield* TestClock.setTime((yield* TestClock.withLive(Clock.currentTimeMillis)) - 5000);
        const projectId = ProjectId.make("resume");
        yield* h.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("project"),
          projectId,
          title: "Delivery",
          workspaceRoot: h.workspaceDir,
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          createdAt: DateTime.formatIso(yield* DateTime.now),
        });
        // Use folder mode so the fixture never provisions a linked checkout.
        const { boards, scheduler } = yield* h.run(
          Effect.gen(function* () {
            return { boards: yield* VibeBoards, scheduler: yield* VibeScheduler };
          }).pipe(
            Effect.provide(
              VibeSchedulerLive.pipe(
                Layer.provideMerge(VibeBoardsLive),
                Layer.provide(VibeStoreLive),
                Layer.provide(
                  Layer.mock(GitVcsDriver)({
                    execute: () =>
                      Effect.succeed({
                        exitCode: ChildProcessSpawner.ExitCode(128),
                        stdoutTruncated: false,
                        stderrTruncated: false,
                        stdout: "",
                        stderr: "not a git repository",
                      }),
                  }),
                ),
              ),
            ),
          ),
        );

        const { itemId } = yield* boards.createItem({
          projectId,
          title: "Delivery",
          description: "Reply OK.",
        });
        const read = boards.store.getItem(itemId).pipe(Effect.map(Option.getOrThrow));
        yield* scheduler.drain;
        yield* scheduler.drain;
        const first = yield* read;
        const threadId = first.workerThreadId;
        const original = first.promptMessageId;
        assert.ok(threadId && original);
        yield* h.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        });
        const cancelled = Option.getOrThrow(
          yield* boards.store.getPromptTurn({ threadId, messageId: original }),
        );
        assert.equal(cancelled.state, "cancelled");
        assert.isNull(cancelled.turnId);
        yield* TestClock.adjust(5000);
        yield* scheduler.drain;
        const stopped = yield* read;
        assert.equal(stopped.status, "needs-you");
        const retry = boards.retryItem(itemId, "front").pipe(Effect.result);
        const results = yield* Effect.all([retry, retry], { concurrency: "unbounded" });
        yield* scheduler.drain;
        yield* scheduler.drain;
        assert.deepEqual(results.map((r) => r._tag).sort(), ["Failure", "Success"]);
        const resumed = yield* read;
        assert.equal(resumed.status, "working");
        assert.equal(resumed.workerThreadId, threadId);
        const messageId = resumed.promptMessageId;
        assert.ok(messageId && messageId !== original);
        const turn = boards.store
          .getPromptTurn({ threadId, messageId })
          .pipe(Effect.map(Option.getOrThrow));
        const queued = yield* turn;
        assert.isNull(queued.turnId);
        assert.equal(queued.state, "pending");
        const before = Option.getOrThrow(yield* h.snapshotQuery.getThreadDetailById(threadId));
        const message = before.messages.find((m) => m.id === messageId);
        assert.ok(message);
        assert.isFalse(before.activities.some((a) => a.kind === "message.delivered"));
        const starts: string[] = [];
        yield* Stream.runForEach(h.providerService.streamEvents, (e) =>
          Effect.sync(() => {
            if (e.type === "turn.started" && e.turnId) starts.push(e.turnId);
          }),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        // Subscribe before starting either worker. The response stays gated until
        // both the delivery receipt and the running session are persisted.
        const delivered = yield* Deferred.make<void>();
        const running = yield* Deferred.make<void>();
        const completed = yield* Deferred.make<void>();
        yield* Stream.runForEach(h.engine.streamDomainEvents, (event) => {
          if (
            event.type === "thread.activity-appended" &&
            event.payload.threadId === threadId &&
            event.payload.activity.kind === "message.delivered"
          )
            return Deferred.succeed(delivered, undefined);
          if (event.type !== "thread.session-set" || event.payload.threadId !== threadId)
            return Effect.void;
          const session = event.payload.session;
          if (session.lastError) {
            const error = new Error(session.lastError);
            return Effect.forEach(
              [delivered, running, completed],
              (signal) => Deferred.die(signal, error),
              { discard: true },
            );
          }
          if (session.status === "running" && session.activeTurnId)
            return Deferred.succeed(running, undefined);
          if (session.status === "ready")
            return Deferred.isDone(running).pipe(
              Effect.flatMap((started) =>
                started ? Deferred.succeed(completed, undefined) : Effect.void,
              ),
            );
          return Effect.void;
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* h.start;
        yield* Deferred.await(delivered);
        yield* Deferred.await(running);
        const after = Option.getOrThrow(yield* h.snapshotQuery.getThreadDetailById(threadId));
        const active = yield* turn;
        assert.ok(active.turnId);
        assert.equal(active.state, "running");
        const receipts = after.activities.filter((a) => a.kind === "message.delivered");
        assert.lengthOf(receipts, 1);
        assert.equal(receipts[0]?.turnId, active.turnId);
        assert.deepInclude(receipts[0]?.payload, { messageId });
        response.resolve();
        yield* Deferred.await(completed);
        const finished = Option.getOrThrow(yield* h.snapshotQuery.getThreadDetailById(threadId));
        assert.equal(finished.latestTurn?.state, "completed");
        assert.equal(finished.latestTurn?.turnId, active.turnId);
        assert.deepEqual(starts, [active.turnId]);
        assert.equal(requests, 1);
        // The starting session can be shorter than a snapshot read. Replay its persisted event.
        const events = yield* Stream.runCollect(h.engine.readEvents(0));
        const sessions = Array.from(events)
          .filter((e) => e.type === "thread.session-set")
          .map((e) => e.payload.session);
        const starting = sessions.find((s) => s.status === "starting");
        assert.ok(starting);
        if (tracePath)
          NodeFS.writeFileSync(
            tracePath,
            yield* encodeTrace({
              starts,
              final: finished.latestTurn,
              original,
              cancelled,
              stopped: stopped.status,
              retries: results.map((r) => r._tag),
              messageId,
              createdAt: message.createdAt,
              queued,
              before: {
                activities: before.activities,
                session: starting,
                latestTurn: before.latestTurn,
              },
              after: {
                activities: after.activities,
                session: after.session,
                latestTurn: after.latestTurn,
              },
              turn: active,
              requests,
            }),
            { flag: "wx" },
          );
      }).pipe(Effect.provide(NodeServices.layer)),
    35000,
  );
});
