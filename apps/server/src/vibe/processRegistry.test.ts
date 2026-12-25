// @effect-diagnostics nodeBuiltinImport:off - Spawns and inspects real kernel processes.
// @effect-diagnostics globalConsole:off globalConsoleInEffect:off - Prints one-line benchmark metrics to the test log.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import { jobMarker, environmentOwner, type JobOwner } from "./posixJobs.ts";
import { checkoutIdentity, partialEvidence } from "./processEvidence.ts";
import {
  ownedCommand,
  stopGroups,
  parseWindowsJobs,
  currentSession,
  type JobProcess,
  processHost,
  windowsJobHost,
  darwinJobHost,
  bindProcessSession,
  forgetProcessSession,
} from "./processHost.ts";

import { ThreadId } from "@t3tools/contracts";
import {
  clearSharedHost,
  registerSharedHostChat,
  subscribeSharedHostObservations,
} from "../provider/sharedConversationRegistry.ts";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as LaunchGate from "./launchGate.ts";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodePath from "node:path";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { parseVibeChatInactiveDetail } from "@t3tools/shared/vibe";
import {
  decodeSnapshot,
  describeInactiveVibeChat,
  type InactiveVibeChatState,
  makeProcessRegistry,
  spawnTurnProcess,
  VIBE_PROCESS_INSPECT_TIMEOUT_MS,
  VIBE_PROCESS_STOP_TIMEOUT_MS,
  VibeInactiveOwnerError,
} from "./processRegistry.ts";
import { restartCutMessage } from "./restartCut.ts";
import * as Option from "effect/Option";
import { windowsJobCommand } from "./windowsJobs.ts";

const toJson = Schema.encodeSync(Schema.UnknownFromJsonString);
const fromJson = Schema.decodeUnknownSync(Schema.UnknownFromJsonString);

class FixtureFailure extends Data.TaggedError("FixtureFailure")<{ readonly reason: string }> {}

const job = { pid: 120, group: 120, session: 120, started: "100", executable: "runner" };
const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations();
  yield* sql`DELETE FROM vibe_process_sessions`;
  yield* sql`DELETE FROM vibe_items`;
  yield* sql`DELETE FROM vibe_boards`;
  yield* sql`DELETE FROM vibe_item_notes`;
  const cwd = NodePath.resolve("fixture");
  yield* sql`INSERT INTO vibe_boards(project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
 VALUES('p','running',2,'A',4,'now','now')`;
  for (const id of ["a", "b"]) {
    yield* sql`INSERT INTO vibe_items(item_id,project_id,title,description,status,position,worker_thread_id,worktree_path,review_round_limit,created_at,updated_at)
 VALUES(${id},'p','Example','','working',1,${"vibe-item:" + id},${cwd},4,'now','now')`;
  }
  const live = new Map<string, JobProcess[]>();
  const stopped: string[] = [];
  const host = {
    inspect: async (owners: readonly JobOwner[]) =>
      new Map(owners.map(({ token }) => [token, live.get(token) ?? []])),
    stop: async ({ token }: JobOwner) => {
      stopped.push(token);
      live.delete(token);
    },
  };
  const registry = (epoch: string) => makeProcessRegistry(sql, epoch, host);
  const first = registry("first");
  const start = Effect.fnUntraced(function* (thread: string, pid: number) {
    yield* first.start(thread, cwd);
    yield* first.finishLaunch(thread);
    const env: NodeJS.ProcessEnv = { SOLLA_THREAD_ID: thread };
    ownedCommand({ command: "runner", args: [], shell: false }, env);
    const token = currentSession(thread);
    assert.isDefined(token);
    live.set(token, [{ ...job, pid, group: pid, session: pid }]);
    return token;
  });
  return { sql, live, stopped, registry, first, start };
});

it.layer(NodeSqliteClient.layerMemory())("process recovery", (it) => {
  it.effect(
    "batches active sessions, skips idle ticks and services stops before the next sample",
    () =>
      Effect.gen(function* () {
        const { sql, start, live } = yield* fixture;
        const calls: number[] = [];
        const bytes: number[] = [];
        const registry = makeProcessRegistry(sql, "first", {
          inspect: async (owners) => {
            const result = new Map(owners.map(({ token }) => [token, live.get(token) ?? []]));
            calls.push(result.size);
            bytes.push(Buffer.byteLength(toJson([...result.values()])));
            return result;
          },
          stop: async (owner) => {
            live.delete(owner.token);
          },
        });
        const idle = performance.now();
        for (let i = 0; i < 2; i++) {
          yield* registry.sweep;
          yield* TestClock.adjust("2 seconds");
        }
        assert.deepEqual(calls, []);
        console.info(
          "registry idle",
          toJson({ ticks: 2, scans: calls.length, bytes: 0, ms: performance.now() - idle }),
        );
        const a = yield* start("vibe-item:a", 110);
        const b = yield* start("vibe-item:b", 111);
        const began = performance.now();
        // Sample at 0s. Pause between the 12s and 14s ticks, before the
        // next scheduled sample at 16s. Only the paused owner is due.
        for (let i = 0; i < 7; i++) {
          yield* registry.sweep;
          yield* TestClock.adjust("2 seconds");
        }
        assert.deepEqual(calls, [2]);
        assert.isTrue(live.has(a));
        const stopStart = performance.now();
        yield* sql`UPDATE vibe_items SET status='queued' WHERE item_id='a'`;
        yield* registry.sweep;
        assert.deepEqual(calls, [2, 1]);
        assert.deepEqual([...live.keys()], [b]);
        console.info(
          "registry fake clock",
          toJson({
            ticks: 8,
            sessions: calls[0],
            scheduledScans: calls.length - 1,
            scheduledBytes: bytes[0],
            stopSessions: calls[1],
            stopBytes: bytes[1],
            survivors: live.size,
            stopMs: performance.now() - stopStart,
            ms: performance.now() - began,
          }),
        );
        yield* TestClock.adjust("2 seconds");
        yield* registry.sweep;
        assert.deepEqual(calls, [2, 1, 2]);
      }),
  );
  it.effect("stops only the paused item even across immediate reclaim and restart", () =>
    Effect.gen(function* () {
      const { sql, live, registry, start, stopped } = yield* fixture;
      const a = yield* start("vibe-item:a", 110);
      const b = yield* start("vibe-item:b", 111);
      yield* sql`UPDATE vibe_items SET status='queued' WHERE item_id='a'`;
      yield* sql`UPDATE vibe_items SET status='working' WHERE item_id='a'`;
      yield* registry("second").sweep;
      assert.deepEqual(stopped, [a]);
      assert.isTrue(live.has(b));
      const [saved] = yield* sql<{
        snapshot: string;
      }>`SELECT snapshot FROM vibe_process_sessions WHERE token=${a}`;
      assert.include(saved?.snapshot, "runner");
    }),
  );
  it.effect("bounds hung host.inspect and host.stop calls so the exclusive lock cannot wedge", () =>
    Effect.gen(function* () {
      const { sql, start, live } = yield* fixture;
      const token = yield* start("vibe-item:a", 110);
      let hangInspect = true;
      let hangStop = true;
      let inspectCalls = 0;
      let stopCalls = 0;
      let resolveInspectEntered: (() => void) | undefined;
      let resolveStopEntered: (() => void) | undefined;
      const inspectEntered = new Promise<void>((resolve) => {
        resolveInspectEntered = resolve;
      });
      const stopEntered = new Promise<void>((resolve) => {
        resolveStopEntered = resolve;
      });
      const registry = makeProcessRegistry(sql, "first", {
        inspect: async (owners) => {
          inspectCalls += 1;
          if (hangInspect) {
            resolveInspectEntered?.();
            return await new Promise<Map<string, JobProcess[]>>(() => undefined);
          }
          return new Map(owners.map(({ token: t }) => [t, live.get(t) ?? []]));
        },
        stop: async (owner) => {
          stopCalls += 1;
          if (hangStop) {
            resolveStopEntered?.();
            return await new Promise<void>(() => undefined);
          }
          live.delete(owner.token);
        },
      });
      yield* registry.stop("vibe-item:a");

      // First sweep hangs in host.inspect -> times out at VIBE_PROCESS_INSPECT_TIMEOUT_MS and releases lock.
      const sweep1 = yield* Effect.forkChild(registry.sweep);
      yield* Effect.promise(() => inspectEntered);
      yield* TestClock.adjust(Duration.millis(VIBE_PROCESS_INSPECT_TIMEOUT_MS));
      yield* Fiber.join(sweep1);
      assert.strictEqual(inspectCalls, 1);

      // Next sweep inspects cleanly, then hangs in host.stop -> times out at VIBE_PROCESS_STOP_TIMEOUT_MS.
      hangInspect = false;
      const sweep2 = yield* Effect.forkChild(registry.sweep);
      yield* Effect.promise(() => stopEntered);
      yield* TestClock.adjust(Duration.millis(VIBE_PROCESS_STOP_TIMEOUT_MS));
      yield* Fiber.join(sweep2);
      assert.strictEqual(stopCalls, 1);

      // Registry is still healthy: third sweep completes stop and settles the session.
      hangStop = false;
      yield* registry.sweep;
      assert.isFalse(live.has(token));
    }),
  );
  it.effect(
    "reports a surviving job once through repeated recovery without starting or killing it",
    () =>
      Effect.gen(function* () {
        const { sql, registry, start, live, stopped } = yield* fixture;
        const token = yield* start("vibe-item:a", 110);
        const next = registry("second");
        // Startup clears the stale provider binding before resuming the chat.
        yield* next.stop("vibe-item:a");
        const resume = yield* next.recovery("vibe-item:a");
        assert.include(resume?.text, "interrupted");
        assert.include(resume?.text, "110");
        assert.include(resume?.text, "Do not duplicate");
        assert.include(resume?.text, "evidence only");
        yield* registry("third").sweep;
        assert.equal((yield* sql`SELECT * FROM vibe_item_notes`).length, 1);
        assert.deepEqual(stopped, []);
        assert.equal(live.size, 1);
        live.delete(token);
        yield* next.sweep;
        const final = yield* next.recovery("vibe-item:a");
        assert.isDefined(final);
        yield* final.acknowledge;
        assert.isUndefined(yield* next.recovery("vibe-item:a"));
      }),
  );
  it.effect("stops the current executable after exec and retries a racing transition", () =>
    Effect.gen(function* () {
      const { sql, first, start, live, registry, stopped } = yield* fixture;
      const token = yield* start("vibe-item:a", job.pid);
      yield* first.sweep;
      const compiler = { ...job, executable: "compiler" };
      const linker = { ...job, executable: "linker" };
      live.set(token, [compiler]);
      yield* sql`UPDATE vibe_items SET status='queued' WHERE item_id='a'`;
      const signals: number[] = [];
      const attempts: JobProcess[] = [];
      const racing = makeProcessRegistry(sql, "second", {
        inspect: async () => live,
        stop: async (owner, targets) => {
          assert.equal(owner.token, token);
          attempts.push(...targets);
          live.set(token, [linker]);
          stopGroups(targets, [linker], (pid) => signals.push(pid));
        },
      });
      yield* racing.sweep;
      assert.deepEqual(attempts, [compiler]);
      assert.deepEqual(signals, []);
      const [pending] = yield* sql<{ snapshot: string; settled: number }>`
        SELECT snapshot,settled FROM vibe_process_sessions WHERE token=${token}`;
      assert.equal(pending?.settled, 0);
      assert.include(pending?.snapshot, "compiler");
      yield* registry("third").sweep;
      assert.deepEqual(stopped, [token]);
      assert.isFalse(live.has(token));
      yield* registry("fourth").sweep;
      const [done] = yield* sql<{ settled: number; interrupted: string }>`
        SELECT settled,interrupted FROM vibe_process_sessions WHERE token=${token}`;
      assert.equal(done?.settled, 1);
      assert.include(done?.interrupted, "linker");
    }),
  );
  it.effect("reports the fresh executable on restart without rerunning alongside it", () =>
    Effect.gen(function* () {
      const { first, start, live, registry, stopped } = yield* fixture;
      const token = yield* start("vibe-item:a", job.pid);
      yield* first.sweep;
      live.set(token, [{ ...job, executable: "compiler" }]);
      const resume = yield* registry("second").recovery("vibe-item:a");
      assert.include(resume?.text, "Surviving processes compiler (120)");
      assert.include(resume?.text, "Wait for survivors");
      assert.notInclude(resume?.text, "Rerun interrupted checks");
      assert.deepEqual(stopped, []);
    }),
  );
  it.effect("retains both interrupted identities across staggered exits before dispatch", () =>
    Effect.gen(function* () {
      const { sql, first, start, live, registry } = yield* fixture;
      const token = yield* start("vibe-item:a", job.pid);
      const other = { ...job, pid: 121, started: "101", executable: "compiler" };
      live.set(token, [job, other]);
      yield* first.sweep;
      live.set(token, [other]);
      yield* registry("second").sweep;
      const notes = sql<{ note_id: string; created_at: string; text: string }>`
        SELECT note_id,created_at,text FROM vibe_item_notes WHERE item_id='a'`;
      const [initial] = yield* notes;
      assert.isDefined(initial);
      assert.include(initial.text, "Surviving processes compiler (121)");
      yield* TestClock.adjust("2 seconds");
      live.delete(token);
      yield* registry("third").sweep;
      const next = registry("fourth");
      const resume = yield* next.recovery("vibe-item:a");
      assert.isDefined(resume);
      assert.include(resume.text, "runner (120)");
      assert.include(resume.text, "compiler (121)");
      assert.include(resume.text, "Rerun interrupted checks");
      const [row] = yield* sql<{ snapshot: string; interrupted: string }>`
        SELECT snapshot,interrupted FROM vibe_process_sessions WHERE token=${token}`;
      assert.equal(row?.snapshot, "[]");
      assert.isDefined(row);
      assert.deepEqual(fromJson(row.interrupted), [job, other]);
      yield* resume.acknowledge;
      assert.isUndefined(yield* next.recovery("vibe-item:a"));
      yield* registry("fifth").sweep;
      const final = yield* notes;
      assert.equal(final.length, 1);
      assert.equal(final[0]?.note_id, initial.note_id);
      assert.equal(final[0]?.created_at, initial.created_at);
      assert.include(
        final[0]?.text,
        "Interrupted jobs last observed as runner (120), compiler (121)",
      );
      assert.include(final[0]?.text, "No surviving processes");
      assert.notInclude(final[0]?.text, "Surviving processes compiler");
    }),
  );
  it.effect("shares live warnings but directs settled reruns to the next Reviewer only", () =>
    Effect.gen(function* () {
      const { sql, registry, start, live } = yield* fixture;
      const reviewer = "vibe-review:a:2";
      yield* sql`UPDATE vibe_items SET status='reviewing',active_review_id='r' WHERE item_id='a'`;
      yield* sql`INSERT INTO vibe_reviews(review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
        VALUES('r','a',2,${reviewer},'running','A','[]','prompt','now')`;
      const token = yield* start(reviewer, job.pid);
      const next = registry("second");
      const warning = yield* next.recovery("vibe-item:a");
      assert.isDefined(warning);
      assert.include(warning.text, "Wait for survivors");
      yield* warning.acknowledge;
      live.delete(token);
      for (let i = 0; i < 2; i++) assert.isUndefined(yield* next.recovery("vibe-item:a"));
      const replacement = "vibe-review:a:3";
      yield* sql`UPDATE vibe_reviews SET reviewer_thread_id=${replacement} WHERE review_id='r'`;
      const rerun = yield* next.recovery(replacement);
      assert.isDefined(rerun);
      assert.include(rerun.text, "Rerun interrupted checks");
      yield* rerun.acknowledge;
      assert.isUndefined(yield* next.recovery(replacement));
    }),
  );
  it.effect(
    "keeps pending Reviewer evidence and delivery separate from newer Builder history",
    () =>
      Effect.gen(function* () {
        const { sql, registry, start, live } = yield* fixture;
        const reviewer = "vibe-review:a:1";
        yield* sql`UPDATE vibe_items SET status='reviewing',active_review_id='r' WHERE item_id='a'`;
        yield* sql`INSERT INTO vibe_reviews(review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
        VALUES('r','a',1,${reviewer},'running','A','[]','prompt','now')`;
        const token = yield* start(reviewer, job.pid);
        live.delete(token);
        yield* registry("second").sweep;
        const evidence = toJson([{ path: "partial.log", size: 3, tail: "YWJj" }]);
        yield* sql`UPDATE vibe_process_sessions SET evidence=${evidence} WHERE token=${token}`;
        const settleBuilders = Effect.fnUntraced(function* (count: number) {
          for (let i = 0; i < count; i++) {
            const builder = yield* start("vibe-item:a", 200 + i);
            live.delete(builder);
          }
          yield* registry("restart").sweep;
        });
        yield* settleBuilders(8);
        const pending = yield* registry("third").recovery(reviewer);
        assert.isDefined(pending);
        assert.include(pending.text, "Reviewer session interrupted");
        assert.notInclude(pending.text, "Builder session");
        // No acknowledgement if dispatch fails. Builder acknowledgement and
        // another batch of interruptions must leave that receipt intact.
        const builders = yield* registry("fourth").recovery("vibe-item:a");
        assert.isDefined(builders);
        assert.notInclude(builders.text, "Reviewer session");
        yield* builders.acknowledge;
        yield* settleBuilders(9);
        const [saved] = yield* sql<{ evidence: string; delivered: number }>`
        SELECT evidence,delivered FROM vibe_process_sessions WHERE token=${token}`;
        assert.equal(saved?.evidence, evidence);
        assert.equal(saved?.delivered, 0);
        const rerun = yield* registry("fifth").recovery(reviewer);
        assert.isDefined(rerun);
        assert.equal(rerun.text, pending.text);
        yield* rerun.acknowledge;
        assert.isUndefined(yield* registry("sixth").recovery(reviewer));
        const counts = yield* sql<{ delivered: number; n: number }>`
        SELECT delivered,count(*) AS n FROM vibe_process_sessions WHERE item_id='a'
        GROUP BY delivered ORDER BY delivered`;
        assert.deepEqual(counts, [
          { delivered: 0, n: 8 },
          { delivered: 1, n: 8 },
        ]);
      }),
  );
  it.effect("rotates a reconnect token without stopping a survivor from the prior server", () =>
    Effect.gen(function* () {
      const { start, live, stopped, registry } = yield* fixture;
      const thread = "vibe-item:a";
      const survivor = yield* start(thread, 110);
      const next = registry("next");
      const connect = Effect.fnUntraced(function* (pid: number) {
        yield* next.start(thread, NodePath.resolve("fixture"));
        yield* next.finishLaunch(thread);
        const token = currentSession(thread);
        assert.isDefined(token);
        live.set(token, [{ ...job, pid, group: pid, session: pid }]);
        return token;
      });
      const outgoing = yield* connect(111);
      const replacement = yield* connect(112);
      yield* next.sweep;
      const resume = yield* next.recovery(thread);
      assert.deepEqual(stopped, [outgoing]);
      assert.deepEqual([...live.keys()], [survivor, replacement]);
      assert.equal(currentSession(thread), replacement);
      assert.include(resume?.text, "Surviving processes runner (110)");
      assert.include(resume?.text, "Wait for survivors");
      assert.notInclude(resume?.text, "runner (112)");
    }),
  );
  it.effect("never stops a recycled pid and reports the original job as interrupted", () =>
    Effect.gen(function* () {
      const { sql, first, registry, start, live, stopped } = yield* fixture;
      const token = yield* start("vibe-item:a", 120);
      yield* first.sweep;
      live.set(token, [{ ...job, started: "200" }]);
      yield* sql`UPDATE vibe_items SET status='needs-you',attention_kind='stopped' WHERE item_id='a'`;
      yield* registry("next").sweep;
      assert.deepEqual(stopped, []);
      const [note] = yield* sql<{
        text: string;
      }>`SELECT text FROM vibe_item_notes WHERE item_id='a'`;
      assert.include(note?.text, "runner (120)");
      assert.include(note?.text, "No surviving processes");
    }),
  );
  if (windowsJobHost || darwinJobHost) {
    it.effect("leaves no registration behind if the launch gate cannot open", () =>
      Effect.gen(function* () {
        const { sql, first } = yield* fixture;
        const thread = "vibe-item:a";
        const cwd = NodePath.resolve("fixture");
        const gate = vi
          .spyOn(LaunchGate, "openLaunchGate")
          .mockRejectedValueOnce(new FixtureFailure({ reason: "unavailable" }));
        try {
          yield* first.start(thread, cwd).pipe(Effect.flip);
          assert.equal((yield* sql`SELECT token FROM vibe_process_sessions`).length, 0);
          yield* first.start(thread, cwd, Effect.succeed(true));
          const token = currentSession(thread);
          assert.isDefined(token);
          forgetProcessSession(thread, token);
        } finally {
          gate.mockRestore();
        }
      }),
    );
  }

  it.effect("retries immediately only after the reserved Windows launcher exits", () =>
    Effect.gen(function* () {
      const { first, live } = yield* fixture;
      const thread = "vibe-item:a";
      yield* first.start(thread, NodePath.resolve("fixture"));
      yield* first.finishLaunch(thread);
      const token = currentSession(thread);
      assert.isDefined(token);
      const reserve = (pid: number) => first.admit(thread, token, "pending", pid, "100");
      assert.isTrue(yield* reserve(job.pid));
      live.set(token, [job]);
      assert.isFalse(yield* reserve(121));
      live.delete(token);
      assert.isTrue(yield* reserve(121));
      assert.isFalse(yield* first.admit(thread, token, "assigned", job.pid, "100"));
      assert.isTrue(yield* first.admit(thread, token, "assigned", 121, "100"));
      forgetProcessSession(thread, token);
    }),
  );

  it.effect(
    "keeps a Windows launcher pending across restart and refuses late assignment after rapid requeue",
    () =>
      Effect.gen(function* () {
        const { sql, first } = yield* fixture;
        const thread = "vibe-item:a";
        const cwd = NodePath.resolve("fixture");
        yield* first.start(thread, cwd);
        yield* first.finishLaunch(thread);
        const token = currentSession(thread);
        assert.isDefined(token);
        const wrapper = { ...job, group: 0, executable: "powershell.exe" };
        const identity = wrapper.pid + ":" + wrapper.started;
        assert.isTrue(yield* first.admit(thread, token, "pending", wrapper.pid, wrapper.started));
        assert.isFalse(yield* first.admit(thread, token, "assigned", wrapper.pid, "999"));
        let running = true;
        // No job exists at this barrier. Inspection has only the durable
        // launcher identity. A kernel job stop can't kill an unassigned PID.
        const restarted = makeProcessRegistry(sql, "restart", {
          inspect: async (owners) =>
            new Map(
              owners.map((o) => [o.token, running && o.launcher === identity ? [wrapper] : []]),
            ),
          stop: async () => {},
        });
        yield* sql`UPDATE vibe_items SET status='queued' WHERE item_id='a'`;
        yield* sql`UPDATE vibe_items SET status='working' WHERE item_id='a'`;
        assert.isFalse(yield* first.admit(thread, token, "assigned", wrapper.pid, wrapper.started));
        yield* restarted.sweep;
        const [row] =
          yield* sql`SELECT settled,launcher FROM vibe_process_sessions WHERE token=${token}`;
        assert.equal(row?.settled, 0);
        assert.equal(row?.launcher, identity);
        yield* restarted.recovery(thread, { cwd }).pipe(Effect.flip);
        assert.isUndefined(currentSession(thread));
        running = false;
        const resume = yield* restarted.recovery(thread, { cwd });
        assert.include(resume?.text, "Rerun interrupted checks");
        const next = currentSession(thread);
        assert.isDefined(next);
        assert.notEqual(next, token);
        assert.isFalse(yield* first.admit(thread, token, "assigned", wrapper.pid, wrapper.started));
        assert.isTrue(yield* restarted.admit(thread, next, "pending", wrapper.pid, "999"));
        assert.isTrue(yield* restarted.admit(thread, next, "assigned", wrapper.pid, "999"));
        assert.isFalse(yield* restarted.admit(thread, next, "assigned", wrapper.pid, "999"));
        forgetProcessSession(thread, next);
      }),
  );

  if (darwinJobHost) {
    it.effect("shares one Darwin process walk across a board of small sessions", () =>
      Effect.gen(function* () {
        const owners = Array.from({ length: 32 }, (_, i) => ({
          token: NodeCrypto.randomBytes(16).toString("hex"),
          thread_id: "vibe-item:large-" + i,
        }));
        const metrics = { scans: 0, bytes: 0, skipped: 0 };
        const members = yield* Effect.promise(() =>
          processHost.inspect(owners, undefined, metrics),
        );
        assert.equal(members.size, 0);
        assert.equal(metrics.scans, 1);
      }),
    );
    it.effect(
      "recovers a clean-environment orphan from the committed Darwin launch after parent exit",
      () =>
        Effect.gen(function* () {
          const { sql, first } = yield* fixture;
          const thread = "vibe-item:a";
          yield* first.start(thread, NodePath.resolve("fixture"));
          const token = currentSession(thread);
          assert.isDefined(token);
          const env: NodeJS.ProcessEnv = { ...process.env, SOLLA_THREAD_ID: thread };
          const script = `
          const c=require("node:child_process").spawn(process.execPath,["-e",
            "console.log(process.pid);setTimeout(()=>process.exit(1),15000)"],
            {env:{},detached:true,stdio:["ignore",process.stdout,"inherit"]});
          c.unref();
        `;
          const launch = ownedCommand(
            { command: process.execPath, args: ["-e", script], shell: false },
            env,
          );
          const parent = NodeChildProcess.spawn(launch.command, launch.args, {
            env,
            detached: true,
            stdio: ["ignore", "pipe", "inherit"],
          });
          const exited = new Promise<void>((resolve) => parent.stdout.once("end", resolve));
          const [code, pid] = yield* Effect.promise(() =>
            Promise.all([
              new Promise<number | null>((resolve, reject) => {
                parent.once("exit", resolve);
                parent.once("error", reject);
              }),
              new Promise<number>((resolve, reject) => {
                parent.stdout.once("data", (d) => resolve(Number(String(d).trim())));
                parent.stdout.once("end", () => reject(Error("No child receipt")));
              }),
            ]),
          );
          assert.equal(code, 0);
          yield* first.finishLaunch(thread);
          forgetProcessSession(thread, token);
          const restarted = makeProcessRegistry(sql, "second");
          const warning = yield* restarted.recovery(thread);
          assert.include(warning?.text, "Surviving processes");
          assert.include(warning?.text, String(pid));
          // launchd adopted the orphan: the restart-impact list may name it.
          const [saved] = yield* sql<{
            snapshot: string;
          }>`SELECT snapshot FROM vibe_process_sessions WHERE token=${token}`;
          const members = Option.getOrThrow(decodeSnapshot(saved?.snapshot ?? ""));
          assert.isTrue(members.find((member) => member.pid === pid)?.detached);
          yield* sql`UPDATE vibe_items SET status='queued' WHERE item_id='a'`;
          yield* restarted.sweep;
          yield* Effect.promise(() => exited);
          yield* restarted.sweep;
          const [row] = yield* sql`SELECT settled FROM vibe_process_sessions WHERE token=${token}`;
          assert.equal(row?.settled, 1);
        }),
    );
  }

  it.effect("closes turn admission while a paused CLI is still spawning", () =>
    Effect.gen(function* () {
      const { first, live, stopped } = yield* fixture;
      const thread = "vibe-item:a";
      const cwd = NodePath.resolve("fixture");
      yield* first.start(thread, cwd);
      yield* first.finishLaunch(thread);
      const token = currentSession(thread);
      assert.isDefined(token);
      const env: NodeJS.ProcessEnv = { SOLLA_THREAD_ID: thread };
      const command = { command: "validator", args: [], shell: false };
      yield* spawnTurnProcess(command, env, () =>
        Effect.gen(function* () {
          assert.isDefined(env.SOLLA_JOB);
          yield* first.stop(thread);
          yield* first.sweep;
          // The kernel hasn't returned the new PID yet. An empty scan must
          // not settle this token or admit a concurrent retry.
          assert.isUndefined(currentSession(thread));
          yield* first.start(thread, cwd, Effect.succeed(true)).pipe(Effect.flip);
          live.set(token, [job]);
        }),
      );
      let launches = 0;
      const retry = () =>
        Effect.sync(() => {
          launches++;
        });
      yield* spawnTurnProcess(command, env, retry).pipe(Effect.flip);
      assert.equal(launches, 0);
      yield* first.sweep;
      assert.deepEqual(stopped, [token]);
      yield* first.sweep;
      yield* first.start(thread, cwd, Effect.succeed(true));
      const fresh = currentSession(thread);
      assert.isDefined(fresh);
      assert.notEqual(fresh, token);
      yield* spawnTurnProcess(command, env, () =>
        Effect.fail(new FixtureFailure({ reason: "spawn failed" })),
      ).pipe(Effect.flip);
      yield* spawnTurnProcess(command, env, retry);
      assert.equal(launches, 1);
      forgetProcessSession(thread, fresh);
    }),
  );

  it.effect("keeps a stop pending while an Advisor is launching", () =>
    Effect.gen(function* () {
      const { sql, first, live, stopped } = yield* fixture;
      const thread = "vibe-advisor:a";
      yield* sql`UPDATE vibe_items SET advisor_thread_id=${thread} WHERE item_id='a'`;
      yield* first.start(thread, NodePath.resolve("fixture"));
      yield* first.stop(thread);
      yield* first.sweep;
      const [row] = yield* sql<{
        token: string;
      }>`SELECT token FROM vibe_process_sessions WHERE settled=0`;
      assert.isDefined(row);
      live.set(row.token, [job]);
      yield* first.finishLaunch(thread);
      yield* first.sweep;
      assert.deepEqual(stopped, [row.token]);
    }),
  );
  it.effect("retries after a crash between the summary and termination", () =>
    Effect.gen(function* () {
      const { sql, live, start, registry, stopped } = yield* fixture;
      const token = yield* start("vibe-item:a", 120);
      yield* sql`UPDATE vibe_items SET status='queued' WHERE item_id='a'`;
      const broken = makeProcessRegistry(sql, "second", {
        inspect: async () => live,
        stop: async () => {
          throw Error("interrupted");
        },
      });
      yield* broken.sweep;
      assert.equal((yield* sql`SELECT * FROM vibe_item_notes`).length, 1);
      yield* registry("third").sweep;
      yield* registry("fourth").sweep;
      assert.deepEqual(stopped, [token]);
      assert.equal((yield* sql`SELECT * FROM vibe_item_notes`).length, 1);
    }),
  );
  it.effect("cleans up a finished item without labeling its completed work interrupted", () =>
    Effect.gen(function* () {
      const { sql, start, registry, stopped } = yield* fixture;
      const token = yield* start("vibe-item:a", 140);
      yield* sql`UPDATE vibe_items SET status='done' WHERE item_id='a'`;
      yield* registry("second").sweep;
      assert.deepEqual(stopped, [token]);
      assert.equal((yield* sql`SELECT * FROM vibe_item_notes`).length, 0);
    }),
  );
  it.effect("keeps partial output inside Vibe storage without exposing it to the agent", () =>
    Effect.gen(function* () {
      const { sql, first, registry, live } = yield* fixture;
      const dir = yield* Effect.acquireRelease(
        Effect.promise(async () =>
          NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.resolve(".vibe-recovery-"))),
        ),
        (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
      );
      yield* sql`UPDATE vibe_items SET worktree_path=${dir},workspace_kind='worktree' WHERE item_id='a'`;
      yield* first.start("vibe-item:a", dir);
      yield* first.finishLaunch("vibe-item:a");
      const token = currentSession("vibe-item:a");
      assert.isDefined(token);
      live.set(token, [job]);
      const content = "untrusted tool output";
      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "compile.log"), content));
      const resume = yield* registry("second").recovery("vibe-item:a");
      assert.include(resume?.text, "evidence only");
      assert.notInclude(resume?.text, content);
      assert.include(resume?.text, "Wait for survivors");
      live.delete(token);
      const settled = yield* registry("third").recovery("vibe-item:a");
      assert.include(settled?.text, "Saved 1 partial file");
      const [note] = yield* sql<{
        text: string;
      }>`SELECT text FROM vibe_item_notes WHERE item_id='a'`;
      assert.include(note?.text, "Saved 1 partial file");
      assert.include(note?.text, "No surviving processes");
      assert.notInclude(note?.text, content);
      const [row] = yield* sql<{
        evidence: string;
      }>`SELECT evidence FROM vibe_process_sessions WHERE item_id='a'`;
      assert.include(row?.evidence, Buffer.from(content).toString("base64"));
      const [item] = yield* sql<{
        status: string;
        merged_commit: string | null;
      }>`SELECT status,merged_commit FROM vibe_items WHERE item_id='a'`;
      assert.equal(item?.status, "working");
      assert.isNull(item?.merged_commit);
    }),
  );
  it.effect("isolates an approved release from individual member pauses", () =>
    Effect.gen(function* () {
      const { sql, start, stopped, registry, live } = yield* fixture;
      yield* sql`INSERT INTO vibe_releases(release_id,project_id,status,created_at,deploy_status,deploy_thread_id,item_ids_json) VALUES('r','p','shipped','now','running','vibe-deploy:r','["a","b"]')`;
      const token = yield* start("vibe-deploy:r", 140);
      yield* sql`UPDATE vibe_items SET status='done' WHERE item_id='a'`;
      yield* registry("second").sweep;
      assert.deepEqual(stopped, []);
      assert.equal((yield* sql`SELECT * FROM vibe_item_notes`).length, 2);
      yield* sql`UPDATE vibe_releases SET deploy_status='failed' WHERE release_id='r'`;
      yield* registry("third").sweep;
      assert.deepEqual(stopped, [token]);
      assert.isFalse(live.has(token));
      yield* registry("fourth").sweep;
      const notes = yield* sql<{ text: string }>`SELECT text FROM vibe_item_notes`;
      assert.equal(notes.length, 2);
      for (const note of notes) {
        assert.include(note.text, "Deploy session interrupted");
        assert.include(note.text, "No surviving processes");
      }
    }),
  );
  it.effect(
    "refuses a Reviewer whose stopped round ended with the item's Retry, then starts its next round",
    () =>
      Effect.gen(function* () {
        const { sql, first, start, live } = yield* fixture;
        const reviewer = "vibe-review:a";
        const cwd = NodePath.resolve("fixture");
        yield* sql`DELETE FROM vibe_reviews`;
        yield* sql`UPDATE vibe_items SET status='reviewing',active_review_id='r5' WHERE item_id='a'`;
        yield* sql`INSERT INTO vibe_reviews(review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
          VALUES('r5','a',5,${reviewer},'running','A','[]','prompt','now')`;
        // The provider process dies mid-turn. While the round still runs, the
        // retried turn registers a fresh session.
        const died = yield* start(reviewer, job.pid);
        live.delete(died);
        yield* first.start(reviewer, cwd);
        yield* first.finishLaunch(reviewer);
        const retried = currentSession(reviewer);
        assert.isDefined(retried);
        assert.notEqual(retried, died);
        // A stop in the Reviewer chat invalidates the round, as the scheduler does.
        yield* sql`UPDATE vibe_reviews SET status='invalid' WHERE review_id='r5'`;
        yield* sql`UPDATE vibe_items SET status='needs-you',attention_kind='stopped',active_review_id=NULL
          WHERE item_id='a'`;
        const registered = (yield* sql`SELECT token FROM vibe_process_sessions`).length;

        for (const refusal of [
          first.start(reviewer, cwd),
          first.start(reviewer, cwd, Effect.succeed(true)),
          first.recovery(reviewer, { cwd }).pipe(Effect.asVoid),
        ]) {
          const error = yield* Effect.flip(refusal);
          assert.instanceOf(error, VibeInactiveOwnerError);
          assert.deepEqual(parseVibeChatInactiveDetail(error.message), {
            remedy: "retry",
            message:
              "This Vibe item needs you before this chat can continue. Its review round is no longer running. Retry the item to continue.",
          });
        }
        assert.equal((yield* sql`SELECT token FROM vibe_process_sessions`).length, registered);
        assert.equal(currentSession(reviewer), retried);

        // Retry sends the item back to work; its next round reuses this chat.
        yield* sql`INSERT INTO vibe_reviews(review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
          VALUES('r6','a',6,${reviewer},'running','A','[]','prompt','now')`;
        yield* sql`UPDATE vibe_items SET status='reviewing',attention_kind=NULL,active_review_id='r6'
          WHERE item_id='a'`;
        yield* first.start(reviewer, cwd);
        yield* first.finishLaunch(reviewer);
        const next = currentSession(reviewer);
        assert.isDefined(next);
        assert.notEqual(next, retried);
        forgetProcessSession(reviewer, next);
      }),
  );
  it.effect("lets a Reviewer finish the question its item went on without, and nothing more", () =>
    Effect.gen(function* () {
      const { sql, first, registry, start, live, stopped } = yield* fixture;
      const asking = "vibe-review:a";
      const cwd = NodePath.resolve("fixture");
      yield* sql`DELETE FROM vibe_reviews`;
      yield* sql`UPDATE vibe_items SET status='reviewing',active_review_id='r1' WHERE item_id='a'`;
      yield* sql`INSERT INTO vibe_reviews(review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
        VALUES('r1','a',1,${asking},'running','A','[]','prompt','now')`;
      const graded = yield* start(asking, job.pid);
      yield* TestClock.adjust("1 second");
      const leftOpenAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`UPDATE vibe_reviews SET status='passed',question_left_open_at=${leftOpenAt}`;
      yield* sql`UPDATE vibe_items SET status='ready-to-release',active_review_id=NULL,
        worktree_path=${NodePath.resolve("item-checkout")} WHERE item_id='a'`;
      yield* first.sweep;
      assert.deepEqual(stopped, [graded], "the review's own session ends with it");

      // The answer arrives after the item moved on: its turn runs, outside the item's checkout.
      yield* TestClock.adjust("1 second");
      const note = yield* first.recovery(asking, { cwd });
      assert.include(note?.text ?? "", "Review round 1 is closed and its grades stand.");
      assert.include(note?.text ?? "", "do not edit, commit or delete project files");
      const reply = yield* start(asking, job.pid + 1);
      const [session] = yield* sql<{ worktree: string }>`
        SELECT worktree FROM vibe_process_sessions WHERE token=${reply}`;
      assert.equal(session?.worktree, cwd);

      // A failed round looks the same from here: back with its Builder, or in round 2 elsewhere.
      for (const lane of ["working", "reviewing"]) {
        yield* sql`UPDATE vibe_items SET status=${lane} WHERE item_id='a'`;
        const again = yield* first.recovery(asking);
        assert.include(again?.text ?? "", "Review round 1 is closed", lane);
      }

      // The item changing lanes does not cut the reply short.
      yield* sql`UPDATE vibe_items SET status='merging' WHERE item_id='a'`;
      yield* first.sweep;
      assert.deepEqual(stopped, [graded]);
      assert.isTrue(live.has(reply));

      // The next round's Reviewer is not told to rerun what the old chat was doing.
      live.delete(reply);
      yield* registry("second").sweep;
      const next = "vibe-review:a:2:next";
      yield* sql`UPDATE vibe_items SET status='reviewing',active_review_id='r2' WHERE item_id='a'`;
      yield* sql`INSERT INTO vibe_reviews(review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
        VALUES('r2','a',2,${next},'running','A','[]','prompt','now')`;
      assert.isUndefined(yield* registry("third").recovery(next));

      // A closed review that left no question behind stays closed.
      yield* sql`UPDATE vibe_reviews SET question_left_open_at=NULL WHERE review_id='r1'`;
      assert.instanceOf(yield* Effect.flip(first.start(asking, cwd)), VibeInactiveOwnerError);
    }),
  );
  it.effect("keeps the plain ownership refusal when the item state cannot be read", () =>
    Effect.gen(function* () {
      const { sql } = yield* fixture;
      yield* sql`UPDATE vibe_items SET status='done' WHERE item_id='a'`;
      let explanationReads = 0;
      // Fail only the explanation read; the ownership lookup itself succeeds.
      const failing = new Proxy(sql, {
        apply: (target, self, args: unknown[]) => {
          const strings = args[0];
          if (Array.isArray(strings) && strings.join("?").includes("LEFT JOIN vibe_reviews r")) {
            explanationReads++;
            return Effect.fail(new FixtureFailure({ reason: "database locked" }));
          }
          return Reflect.apply(target, self, args);
        },
      });
      const error = yield* Effect.flip(
        makeProcessRegistry(failing, "first").start("vibe-review:a", NodePath.resolve("fixture")),
      );
      assert.equal(explanationReads, 1);
      assert.equal(error._tag, "VibeProcessError");
      assert.equal(error.message, "Inactive Vibe owner");
    }),
  );
  it.effect("explains every inactive Vibe chat with one remedy", () =>
    Effect.sync(() => {
      const item = (status: string, extra: Partial<InactiveVibeChatState> = {}) => ({
        status,
        workerThreadId: "vibe-item:a:2",
        advisorThreadId: null,
        reviewStatus: null,
        ...extra,
      });
      const cases: ReadonlyArray<
        readonly [string, InactiveVibeChatState | undefined, string, string]
      > = [
        ["vibe-deploy:release", undefined, "ended", "The deploy it ran is no longer running."],
        ["vibe-review:a", undefined, "ended", "Its item is no longer on the board."],
        ["vibe-item:a:1", item("working"), "ended", "The item continues in a newer Builder chat."],
        ["vibe-review:a", item("done"), "ended", "The item is finished."],
        ["vibe-item:a:2", item("needs-you"), "retry", "Retry the item to continue."],
        ["vibe-advisor:a", item("needs-you"), "retry", "Retry the item to continue."],
        [
          "vibe-review:a",
          item("needs-you"),
          "retry",
          "Its review round is no longer running. Retry the item to continue.",
        ],
        [
          "vibe-review:a",
          item("reviewing", { reviewStatus: "running" }),
          "ended",
          "The current review runs in another chat.",
        ],
        [
          "vibe-review:a",
          item("reviewing", { reviewStatus: "paused" }),
          "wait",
          "The current review round is not running. The board sends its next prompt here.",
        ],
        [
          "vibe-review:a",
          item("working"),
          "wait",
          "The item is back with its Builder. The next review round starts here after it hands in.",
        ],
        ...["queued", "working"].map(
          (status) =>
            [
              "vibe-review:a",
              item(status, { reviewNext: true }),
              "wait",
              "This item's review was cancelled. A new round starts when the board picks the item up, unless the work or instructions changed.",
            ] as const,
        ),
        [
          "vibe-item:a:2",
          item("queued"),
          "wait",
          "The item is queued behind other board work. It starts when the board picks it up.",
        ],
        [
          "vibe-advisor:a",
          item("working"),
          "wait",
          "The board has not asked this Advisor for anything yet.",
        ],
        [
          "vibe-review:a",
          item("merging"),
          "wait",
          "The item is merging. The board sends this chat its next prompt when it needs it.",
        ],
      ];
      for (const [thread, state, remedy, explanation] of cases) {
        assert.deepEqual(
          parseVibeChatInactiveDetail(describeInactiveVibeChat(thread, state)),
          {
            remedy,
            message: describeInactiveVibeChat(thread, state),
          },
          thread + " " + state?.status,
        );
        assert.isTrue(describeInactiveVibeChat(thread, state).endsWith(" " + explanation));
      }
    }),
  );
  it.effect(
    "tracks active Vibe ownership across resumable needs-you kinds and promotes queued workers on explicit user resume",
    () =>
      Effect.gen(function* () {
        const { sql, first } = yield* fixture;
        assert.isTrue(yield* first.isActiveOwner("ordinary-thread"));
        assert.isTrue(yield* first.isActiveOwner("vibe-item:a"));

        for (const kind of [
          "usage-limit",
          "turn-failed",
          "no-submit",
          "dispatch-failed",
          "stopped",
          "owner-question",
          "review-cap",
          "scheduler-timeout",
          "merge-blocked",
        ]) {
          yield* sql`UPDATE vibe_items SET status='needs-you', attention_kind=${kind} WHERE item_id='a'`;
          assert.isTrue(
            yield* first.isActiveOwner("vibe-item:a"),
            `expected needs-you (${kind}) worker to stay resumable`,
          );
        }

        // Non-resumable attention kinds and queued/done items are inactive owners.
        yield* sql`UPDATE vibe_items SET status='needs-you', attention_kind='reviewer-edited' WHERE item_id='a'`;
        assert.isFalse(yield* first.isActiveOwner("vibe-item:a"));
        yield* sql`UPDATE vibe_items SET status='queued', attention_kind=NULL WHERE item_id='a'`;
        assert.isFalse(yield* first.isActiveOwner("vibe-item:a"));
        assert.isFalse(yield* first.activateQueuedForUserResume("ordinary-thread"));

        // Blocked while a pending interrupt exists on the board.
        yield* sql`INSERT INTO vibe_pending_interrupts(project_id,thread_id,command_id,requested_at) VALUES('p','vibe-item:b','cmd-1','now')`;
        assert.isFalse(yield* first.activateQueuedForUserResume("vibe-item:a"));
        yield* sql`DELETE FROM vibe_pending_interrupts`;

        // Blocked while another priority deploy-recovery item is active on the board.
        yield* sql`UPDATE vibe_items SET deploy_recovery_json='{"releaseId":"r1"}', merge_priority=1, status='working' WHERE item_id='b'`;
        assert.isFalse(yield* first.activateQueuedForUserResume("vibe-item:a"));
        yield* sql`UPDATE vibe_items SET deploy_recovery_json=NULL, merge_priority=0 WHERE item_id='b'`;

        // A vetoed deploy-recovery hold stays parked even when its own chat is messaged.
        yield* sql`UPDATE vibe_items SET deploy_recovery_json='{"releaseId":"r0","holdVetoedAt":"2026-12-16T10:00:00.000Z"}' WHERE item_id='a'`;
        assert.isFalse(yield* first.activateQueuedForUserResume("vibe-item:a"));
        yield* sql`UPDATE vibe_items SET deploy_recovery_json=NULL WHERE item_id='a'`;

        // Unblocked queued worker promotes cleanly to working and becomes an active owner.
        assert.isTrue(yield* first.activateQueuedForUserResume("vibe-item:a"));
        assert.isTrue(yield* first.isActiveOwner("vibe-item:a"));
        const [promoted] = yield* sql<{ status: string }>`
          SELECT status FROM vibe_items WHERE item_id='a'
        `;
        assert.equal(promoted?.status, "working");

        // Waiting on an owner question must keep the live worker CLI alive instead of stopping it.
        const { start, stopped } = yield* fixture;
        const token = yield* start("vibe-item:a", 150);
        yield* sql`UPDATE vibe_items SET status='needs-you', attention_kind='owner-question' WHERE item_id='a'`;
        yield* first.sweep;
        const [row] = yield* sql<{ stopping: number; settled: number }>`
          SELECT stopping, settled FROM vibe_process_sessions WHERE token=${token}
        `;
        assert.equal(row?.stopping, 0);
        assert.equal(row?.settled, 0);
        assert.deepEqual(stopped, []);
      }),
  );

  it.effect("keeps a failed job inspection distinct from a confirmed exit", () =>
    Effect.gen(function* () {
      const { sql, start, first, live } = yield* fixture;
      const token = yield* start("vibe-item:a", 410);
      const unavailable = makeProcessRegistry(sql, "first", {
        inspect: async () => {
          throw new Error("inspection unavailable");
        },
        stop: async () => {},
      });
      assert.isTrue(yield* first.hasLiveProcesses("vibe-item:a"));
      yield* Effect.flip(unavailable.hasLiveProcesses("vibe-item:a"));
      live.delete(token);
      assert.isFalse(yield* first.hasLiveProcesses("vibe-item:a"));
    }),
  );

  it.effect("signals verified live jobs to the owning shared chat during normal sweeps", () =>
    Effect.gen(function* () {
      const { first, start } = yield* fixture;
      const worker = ThreadId.make("vibe-item:a");
      const host = ThreadId.make("solla-shared:live-test");
      registerSharedHostChat(host, worker);
      const seen = vi.fn();
      const unsubscribe = subscribeSharedHostObservations(host, seen);
      try {
        const token = yield* start(worker, 412);
        yield* first.sweep;
        assert.isTrue(
          seen.mock.calls.some(
            ([id, event]) =>
              id === worker &&
              event.kind === "process.alive" &&
              event.processId === token &&
              event.pid === 412,
          ),
        );
      } finally {
        unsubscribe();
        clearSharedHost(host);
      }
    }),
  );

  it.effect("records one Builder interrupt across two cleanup tokens and a Needs you note", () =>
    Effect.gen(function* () {
      const { sql, registry, start, live } = yield* fixture;
      const first = yield* start("vibe-item:a", 401);
      live.delete(first);
      yield* registry("r1").sweep;
      const second = yield* start("vibe-item:a", 402);
      live.delete(second);
      yield* sql`UPDATE vibe_items SET status='needs-you',attention_kind='turn-failed',
      attention_at=last_worker_activity_at,worker_activity_state=NULL WHERE item_id='a'`;
      yield* sql`INSERT INTO vibe_item_notes(note_id,item_id,kind,text,created_at,detail_only)
      SELECT 'failure','a','system','Needs you: Turn failed',attention_at,0 FROM vibe_items WHERE item_id='a'`;
      yield* registry("r2").sweep;
      const counts = yield* sql<{
        repeat_count: number;
      }>`SELECT repeat_count FROM vibe_item_notes WHERE item_id='a' AND interrupt_key IS NOT NULL`;
      assert.deepEqual(
        counts.map((n) => n.repeat_count),
        [1],
      );
      const [cleanup] = yield* sql<{
        settled: number;
      }>`SELECT settled FROM vibe_process_sessions WHERE token=${second}`;
      assert.equal(cleanup?.settled, 1);
    }),
  );

  it.effect(
    "rolls up consecutive identical interrupts, breaks on progress, and escalates to needs-you after 3 zero-progress strikes",
    () =>
      Effect.gen(function* () {
        const { sql, registry, start, live } = yield* fixture;
        const interruptOnce = Effect.fnUntraced(function* (epoch: string, pid: number) {
          const token = yield* start("vibe-item:a", pid);
          live.delete(token);
          yield* registry(epoch).sweep;
        });

        yield* interruptOnce("r1", 301);
        yield* interruptOnce("r2", 302);
        const afterTwo = yield* sql<{
          text: string;
          repeat_count: number;
          first_created_at: string;
          last_occurred_at: string;
        }>`
          SELECT text, repeat_count, first_created_at, last_occurred_at
          FROM vibe_item_notes WHERE item_id='a'
        `;
        assert.equal(afterTwo.length, 1);
        assert.equal(afterTwo[0]?.repeat_count, 2);
        assert.include(afterTwo[0]?.text, "(2 times)");
        assert.isDefined(afterTwo[0]?.first_created_at);
        assert.isDefined(afterTwo[0]?.last_occurred_at);
        const [itemAfterTwo] = yield* sql<{
          status: string;
          worker_activity_state: string | null;
          consecutive_interrupt_count: number;
        }>`
          SELECT status, worker_activity_state, consecutive_interrupt_count
          FROM vibe_items WHERE item_id='a'
        `;
        assert.equal(itemAfterTwo?.status, "working");
        assert.equal(itemAfterTwo?.worker_activity_state, "retrying");
        assert.equal(itemAfterTwo?.consecutive_interrupt_count, 2);

        // Third zero-progress interrupt escalates to needs-you / stalled.
        yield* interruptOnce("r3", 303);
        const [stalledItem] = yield* sql<{
          status: string;
          worker_activity_state: string | null;
          consecutive_interrupt_count: number;
          attention_kind: string | null;
          attention_message: string | null;
          restart_cut_at: string | null;
        }>`
          SELECT status, worker_activity_state, consecutive_interrupt_count, attention_kind,
            attention_message, restart_cut_at
          FROM vibe_items WHERE item_id='a'
        `;
        // Every interrupt here came from a new server, so the card says so.
        assert.include(stalledItem?.attention_message, restartCutMessage("builder"));
        assert.include(stalledItem?.attention_message, "3 consecutive times");
        assert.isNotNull(stalledItem?.restart_cut_at);
        assert.equal(stalledItem?.status, "needs-you");
        assert.equal(stalledItem?.worker_activity_state, "stalled");
        assert.equal(stalledItem?.consecutive_interrupt_count, 3);
        assert.equal(stalledItem?.attention_kind, "turn-failed");

        // Intervening progress note breaks the rollup sequence on next interrupt.
        yield* sql`
          UPDATE vibe_items
          SET status='working', worker_activity_state='running', consecutive_interrupt_count=0, attention_kind=NULL
          WHERE item_id='a'
        `;
        yield* sql`
          INSERT INTO vibe_item_notes(note_id,item_id,kind,text,created_at,detail_only)
          VALUES('progress-1','a','progress','Made progress','2099-01-01T00:00:00.000Z',0)
        `;
        yield* interruptOnce("r4", 304);
        const notesAfterProgress = yield* sql<{ repeat_count: number; kind: string }>`
          SELECT repeat_count, kind FROM vibe_item_notes WHERE item_id='a'
        `;
        assert.equal(notesAfterProgress.length, 3);
      }),
  );

  it.effect(
    "keeps re-reconciling the same unsettled token idempotent and does not stall an active review on a non-owner builder interrupt",
    () =>
      Effect.gen(function* () {
        const { sql, registry, start, live } = yield* fixture;
        // Start a builder session whose process survives across two sweeps (unsettled token).
        const token = yield* start("vibe-item:a", 401);
        yield* registry("idem-1").sweep;
        yield* registry("idem-1").sweep;
        const [afterRepeatSweep] = yield* sql<{
          consecutive_interrupt_count: number;
          worker_activity_state: string | null;
        }>`
          SELECT consecutive_interrupt_count, worker_activity_state
          FROM vibe_items WHERE item_id='a'
        `;
        const notesAfterRepeat = yield* sql<{ repeat_count: number | null }>`
          SELECT repeat_count FROM vibe_item_notes WHERE item_id='a'
        `;
        assert.equal(notesAfterRepeat.length, 1);
        assert.equal(notesAfterRepeat[0]?.repeat_count, 1);
        assert.equal(afterRepeatSweep?.consecutive_interrupt_count, 1);
        assert.equal(afterRepeatSweep?.worker_activity_state, "retrying");

        // Move the item into active review and ensure a stale builder interrupt does not increment or stall it.
        live.delete(token);
        yield* sql`
          UPDATE vibe_items
          SET status='reviewing', worker_activity_state='running', consecutive_interrupt_count=2
          WHERE item_id='a'
        `;
        const staleBuilderToken = yield* start("vibe-item:a", 402);
        live.delete(staleBuilderToken);
        yield* registry("idem-2").sweep;
        const [reviewingItem] = yield* sql<{
          status: string;
          worker_activity_state: string | null;
          consecutive_interrupt_count: number;
        }>`
          SELECT status, worker_activity_state, consecutive_interrupt_count
          FROM vibe_items WHERE item_id='a'
        `;
        assert.equal(reviewingItem?.status, "reviewing");
        assert.equal(reviewingItem?.worker_activity_state, "running");
        assert.equal(reviewingItem?.consecutive_interrupt_count, 2);
      }),
  );

  it.effect(
    "updates surviving-process rollup rows on settle while preserving repeat counts, invalidates stalled active reviews, enforces exact thread ownership, and reports sweep outcomes",
    () =>
      Effect.gen(function* () {
        const { sql, registry, start, live } = yield* fixture;

        // Surviving process token 1 then surviving token 2 rolls up into one row, and settling token 2 updates that row with (2 times) preserved.
        const t1 = yield* start("vibe-item:a", 501);
        const o1 = yield* registry("surv-1").sweep;
        assert.deepEqual([...o1.changedProjects], ["p"]);
        assert.isFalse(o1.stalledAny);
        const t2 = yield* start("vibe-item:a", 502);
        yield* registry("surv-2").sweep;
        live.delete(t2);
        yield* registry("surv-3").sweep;
        const rolledNotes = yield* sql<{
          text: string;
          repeat_count: number;
          interrupt_key: string | null;
        }>`SELECT text, repeat_count, interrupt_key FROM vibe_item_notes WHERE item_id='a'`;
        assert.equal(rolledNotes.length, 1);
        assert.equal(rolledNotes[0]?.repeat_count, 2);
        assert.include(rolledNotes[0]?.text, "(2 times)");
        assert.include(rolledNotes[0]?.text, "No surviving processes");
        assert.equal(rolledNotes[0]?.interrupt_key, "Builder|interrupted|none|jobs");
        live.delete(t1);
        yield* registry("surv-4").sweep;

        // Stale same-role builder thread (different from current worker_thread_id) must not increment consecutive_interrupt_count.
        yield* sql`
          UPDATE vibe_items
          SET status='working', worker_thread_id='vibe-item:a:old', worker_activity_state='running', consecutive_interrupt_count=2
          WHERE item_id='a'
        `;
        const staleSameRole = yield* start("vibe-item:a:old", 503);
        yield* sql`
          UPDATE vibe_items
          SET worker_thread_id='vibe-item:a:current'
          WHERE item_id='a'
        `;
        live.delete(staleSameRole);
        yield* registry("stale-role").sweep;
        const [afterStaleRole] = yield* sql<{
          status: string;
          consecutive_interrupt_count: number;
        }>`SELECT status, consecutive_interrupt_count FROM vibe_items WHERE item_id='a'`;
        assert.equal(afterStaleRole?.status, "working");
        assert.equal(afterStaleRole?.consecutive_interrupt_count, 2);

        // Stalling an active reviewing item invalidates the active vibe_reviews row, clears active_review_id, and signals stalledAny.
        const reviewerThread = "vibe-review:b:1";
        yield* sql`
          UPDATE vibe_items
          SET status='reviewing', active_review_id='rev-b-1', worker_activity_state='retrying', consecutive_interrupt_count=2
          WHERE item_id='b'
        `;
        yield* sql`
          INSERT INTO vibe_reviews(review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
          VALUES('rev-b-1','b',1,${reviewerThread},'running','A','[]','prompt-b','now')
        `;
        const revToken = yield* start(reviewerThread, 504);
        live.delete(revToken);
        const stallOutcome = yield* registry("rev-stall").sweep;
        assert.deepEqual([...stallOutcome.changedProjects], ["p"]);
        assert.isTrue(stallOutcome.stalledAny);
        const [stalledReviewItem] = yield* sql<{
          status: string;
          active_review_id: string | null;
          worker_activity_state: string | null;
          consecutive_interrupt_count: number;
          attention_message: string | null;
        }>`
          SELECT status, active_review_id, worker_activity_state, consecutive_interrupt_count, attention_message
          FROM vibe_items WHERE item_id='b'
        `;
        assert.equal(stalledReviewItem?.status, "needs-you");
        assert.isNull(stalledReviewItem?.active_review_id);
        assert.equal(stalledReviewItem?.worker_activity_state, "stalled");
        assert.equal(stalledReviewItem?.consecutive_interrupt_count, 3);
        assert.include(stalledReviewItem?.attention_message, "Reviewer interrupted");
        const [invalidReview] = yield* sql<{
          status: string;
          completed_at: string | null;
        }>`SELECT status, completed_at FROM vibe_reviews WHERE review_id='rev-b-1'`;
        assert.equal(invalidReview?.status, "invalid");
        assert.isNotNull(invalidReview?.completed_at);
        const revNotes = yield* sql<{ text: string }>`
          SELECT text FROM vibe_item_notes WHERE item_id='b' ORDER BY rowid DESC LIMIT 1
        `;
        assert.include(revNotes[0]?.text, "Reviewer session interrupted");
      }),
  );
});
it("revalidates the exact process before signaling a detached POSIX group", () => {
  const sent: number[] = [];
  stopGroups([job], [{ ...job, started: "101" }], (pid) => sent.push(pid));
  stopGroups([job], [{ ...job, executable: "other" }], (pid) => sent.push(pid));
  assert.deepEqual(sent, []);
  stopGroups([job], [job], (pid) => sent.push(pid));
  assert.deepEqual(sent, [-120]);
  const shared = { ...job, session: 10 };
  stopGroups([shared], [shared], (pid) => sent.push(pid));
  assert.deepEqual(sent, [-120, 120]);
});
it("streams exact Linux environment entries across reads, including late duplicates", async () => {
  const owner = { token: "a".repeat(32), thread_id: "vibe-item:a" };
  const marker = jobMarker(owner);
  const owners = new Map([[marker, owner]]);
  const jobEntry = "SOLLA_JOB=" + marker + "\0";
  const thread = "SOLLA_THREAD_ID=vibe-item:a\0";
  const large = Array.from(
    { length: 11 },
    (_, i) => "VALUE" + i + "=" + "x".repeat(100 * 1024) + "\0",
  ).join("");
  const dir = await NodeFSP.mkdtemp(NodePath.resolve(".vibe-env-"));
  const path = NodePath.join(dir, "environ");
  const metrics = { scans: 0, bytes: 0, skipped: 0 };
  const scan = async (value: string, size = 65536) => {
    await NodeFSP.writeFile(path, value);
    const file = await NodeFSP.open(path, "r");
    try {
      return await environmentOwner(file, owners, Buffer.allocUnsafe(size), metrics);
    } finally {
      await file.close();
    }
  };
  try {
    assert.equal(await scan(jobEntry + thread, 1), owner);
    assert.equal(await scan(large + thread + jobEntry), owner);
    assert.equal(await scan(thread + jobEntry + large), owner);
    assert.isUndefined(await scan(thread + jobEntry + large + jobEntry));
    assert.isUndefined(await scan(thread + jobEntry + large + thread));
    assert.isUndefined(await scan(thread + jobEntry + "truncated"));
    assert.isUndefined(await scan(thread + "NOTE=example " + jobEntry));
    const before = metrics.bytes;
    assert.isUndefined(await scan(thread + jobEntry + large.repeat(8)));
    assert.equal(metrics.bytes - before, 8 * 1024 * 1024 + 1);
    assert.equal(metrics.skipped, 1);
    assert.equal(await scan(large + jobEntry + thread), owner);
    console.info("Linux environment stream", toJson({ fixtureBytes: large.length, ...metrics }));
  } finally {
    await NodeFSP.unlink(path);
    await NodeFSP.rmdir(dir);
  }
});

it("strips stale launch credentials from an untracked chat", () => {
  const env: NodeJS.ProcessEnv = {
    SOLLA_THREAD_ID: "ordinary",
    SOLLA_GATE_KEY: "stale",
    SOLLA_GATE_PORT: "1",
    solla_gate_grant: "stale",
    SOLLA_JOB: "stale",
    SOLLA_JOB_FILE: "runner",
    SOLLA_JOB_ARGS: "unused",
    SOLLA_KEEP: "stale",
  };
  ownedCommand({ command: "runner", args: [], shell: false }, env);
  assert.deepEqual(env, { SOLLA_THREAD_ID: "ordinary" });
});

it("parses only known Windows job members, never a command name", () => {
  const token = "a".repeat(32);
  assert.throws(() => parseWindowsJobs(token + " 1 110 0 app", new Set([token])));
  const executable = String.raw`C:\Example Tools\runner.exe`;
  // The detached flag is required, so an older listing cannot shift the path.
  assert.throws(() =>
    parseWindowsJobs(token + " 420 132123456789012345 " + executable, new Set([token])),
  );
  assert.throws(() =>
    parseWindowsJobs(token + " 420 132123456789012345 2 " + executable, new Set([token])),
  );
  assert.deepEqual(
    parseWindowsJobs(
      [
        token + " 420 132123456789012345 0 " + executable,
        token + " 421 132123456789012346 1 " + String.raw`C:\Unity\1 Unity.exe`,
      ].join("\r\n"),
      new Set([token]),
    ).get(token),
    [
      { pid: 420, started: "132123456789012345", executable, group: 0 },
      {
        pid: 421,
        started: "132123456789012346",
        executable: String.raw`C:\Unity\1 Unity.exe`,
        group: 0,
        detached: true,
      },
    ],
  );
  assert.throws(() => parseWindowsJobs("x".repeat(1024 * 1024 + 1), new Set([token])));
});

it("compiles the parent lookup inside the one Windows job helper and degrades on failure", ({
  skip,
}) => {
  // Every wrapper launch and scan compiles exactly one C# type. The parent
  // lookup lives in it, so a scan pays no second compile.
  const launch = windowsJobCommand({ command: "runner.exe", args: [], shell: false }, {});
  const encoded = launch.args[launch.args.indexOf("-EncodedCommand") + 1]!;
  const program = Buffer.from(encoded, "base64").toString("utf16le");
  assert.strictEqual(program.match(/Add-Type/gu)?.length, 1);
  const source = /Add-Type -TypeDefinition @'\r?\n([\s\S]*?)\r?\n'@/u.exec(program)?.[1];
  assert.include(source, "public static long Parent(IntPtr process)");
  const script = `Add-Type -TypeDefinition @'\n${source}\n'@\n[VibeJob]::Parent([Diagnostics.Process]::GetCurrentProcess().Handle)`;
  for (const shell of ["powershell.exe", "pwsh"]) {
    const result = NodeChildProcess.spawnSync(
      shell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    if (result.error && "code" in result.error && result.error.code === "ENOENT") continue;
    assert.strictEqual(result.status, 0, result.stderr);
    const parent = Number(result.stdout.trim());
    // Off Windows ntdll is missing: the lookup reads as unknown, never throws.
    // oxlint-disable-next-line t3code/no-global-process-runtime -- The helper targets the real kernel.
    if (process.platform === "win32") assert.isAbove(parent, 0);
    else assert.strictEqual(parent, -1);
    return;
  }
  skip("PowerShell is unavailable");
});

it("retains bounded partial evidence without following links or changing originals", async () => {
  const root = await NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.resolve(".vibe-evidence-")));
  try {
    const identity = await checkoutIdentity(root);
    const path = NodePath.join(root, "partial.xml");
    const raw = "<results>" + "x".repeat(12000);
    await NodeFSP.writeFile(path, raw);
    await NodeFSP.writeFile(NodePath.join(root, "private.txt"), "ignore");
    if (!windowsJobHost) await NodeFSP.symlink("private.txt", NodePath.join(root, "alias.log"));
    await NodeFSP.link(NodePath.join(root, "private.txt"), NodePath.join(root, "linked.log"));
    const evidence = await partialEvidence(root, identity, 0);
    assert.deepEqual(evidence, [
      {
        path: "partial.xml",
        size: raw.length,
        tail: Buffer.from(raw.slice(-8192)).toString("base64"),
      },
    ]);
    assert.equal(await NodeFSP.readFile(path, "utf8"), raw);
    assert.deepEqual(await partialEvidence(root, "different", 0), []);
    // A restart can change the device number but not the folder's inode.
    const { dev, ino } = await NodeFSP.lstat(root, { bigint: true });
    assert.deepEqual(await partialEvidence(root, `${dev + 2n}:${ino}`, 0), evidence);
    assert.deepEqual(await partialEvidence(root, `${dev}:${ino + 1n}`, 0), []);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

it(
  windowsJobHost ? "contains a fixture in a Windows job" : "stops an isolated POSIX fixture group",
  async () => {
    const thread = "vibe-item:fixture";
    const token = NodeCrypto.randomBytes(16).toString("hex");
    await bindProcessSession(thread, token, async () => true);
    const env = { ...process.env, SOLLA_THREAD_ID: thread };
    const launch = ownedCommand(
      {
        command: process.execPath,
        args: ["-e", "process.stdin.resume();console.log(process.pid)"],
        shell: false,
      },
      env,
    );
    const child = NodeChildProcess.spawn(launch.command, launch.args, {
      env,
      detached: !windowsJobHost,
      windowsHide: true,
      stdio: "pipe",
    });
    const exit = new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
      child.once("exit", (code, signal) => resolve([code, signal]));
      child.once("error", reject);
    });
    try {
      const data = await Promise.race([
        new Promise<Buffer>((resolve) => child.stdout.once("data", resolve)),
        exit.then(() => {
          throw Error("Fixture exited before startup");
        }),
      ]);
      const pid = Number(String(data).trim());
      const saved =
        (await processHost.inspect([{ token, thread_id: thread }], [pid])).get(token) ?? [];
      assert.isTrue(saved.some((p) => p.pid === pid));
      if (!windowsJobHost) {
        assert.equal(pid, child.pid);
        assert.equal(saved[0]?.group, child.pid);
      }
      await processHost.stop({ token, thread_id: thread }, saved);
      const [code, signal] = await exit;
      if (windowsJobHost) assert.notEqual(code, 0);
      else assert.equal(signal, "SIGKILL");
    } finally {
      forgetProcessSession(thread, token);
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  },
  30000,
);

it.skipIf(windowsJobHost)(
  "rejects embedded ownership on a foreign leader and batches large unrelated environments",
  async () => {
    const a = { token: NodeCrypto.randomBytes(16).toString("hex"), thread_id: "vibe-item:one" };
    const b = { token: NodeCrypto.randomBytes(16).toString("hex"), thread_id: "vibe-item:two" };
    const start = (env: NodeJS.ProcessEnv) =>
      NodeChildProcess.spawn(
        process.execPath,
        ["-e", "process.stdin.resume();console.log('ready')"],
        {
          detached: true,
          stdio: "pipe",
          env,
        },
      );
    const children: ReturnType<typeof start>[] = [];
    const signals: number[] = [];
    const metrics = { scans: 0, bytes: 0, skipped: 0 };
    try {
      const idle = performance.now();
      await processHost.inspect([], undefined, metrics);
      console.info("idle", toJson({ ...metrics, ms: performance.now() - idle }));
      assert.equal(metrics.scans, 0);
      const tag = jobMarker(a);
      children.push(start({ SOLLA_THREAD_ID: a.thread_id, SOLLA_JOB: tag }));
      children.push(start({ SOLLA_THREAD_ID: b.thread_id, SOLLA_JOB: jobMarker(b) }));
      children.push(start({ NOTE: "example SOLLA_JOB=" + tag }));
      // Each entry fits Linux's per-string limit. The two unrelated
      // environments together exceed 1 MiB.
      const large = Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => ["LARGE" + i, "x".repeat(110000)]),
      );
      children.push(start({ ...large, SOLLA_THREAD_ID: b.thread_id, SOLLA_JOB: tag }));
      children.push(
        start({ ...large, NOTE: "example SOLLA_JOB=" + tag, SOLLA_THREAD_ID: a.thread_id }),
      );
      await Promise.all(
        children.map(
          (c) =>
            new Promise<void>((resolve, reject) => {
              c.once("error", reject);
              c.once("exit", () => reject(Error("Fixture exited")));
              c.stdout.once("data", () => resolve());
            }),
        ),
      );
      const pids = children.map((c) => Number(c.pid));
      const started = performance.now();
      const first = await processHost.inspect([a, b], pids, metrics);
      console.info(
        "two sessions, five fixture groups",
        toJson({ ...metrics, ms: performance.now() - started }),
      );
      assert.equal(metrics.scans, 1);
      assert.isAbove(metrics.bytes, 1024 * 1024);
      assert.deepEqual(
        first.get(a.token)?.map((p) => p.pid),
        [pids[0]],
      );
      assert.deepEqual(
        first.get(b.token)?.map((p) => p.pid),
        [pids[1]],
      );
      const saved = first.get(a.token)?.[0];
      assert.isDefined(saved);
      // Even a recorded PID must independently pass fresh kernel membership.
      await processHost.stop(
        a,
        pids.slice(2).map((pid) => ({ ...saved, pid, group: pid, session: pid })),
        (pid) => signals.push(pid),
      );
      assert.deepEqual(signals, []);
      const secondStart = performance.now();
      const again = await processHost.inspect([a, b], pids, metrics);
      assert.deepEqual(again, first);
      assert.equal(metrics.scans, 2);
      console.info(
        "repeat scan",
        toJson({
          ...metrics,
          signals: signals.length,
          repeatMs: performance.now() - secondStart,
        }),
      );
    } finally {
      for (const child of children) child.stdin.end();
      await Promise.all(
        children.map((c) =>
          c.exitCode !== null || c.signalCode !== null || !c.pid
            ? Promise.resolve()
            : new Promise<void>((resolve) => c.once("exit", () => resolve())),
        ),
      );
    }
  },
);
