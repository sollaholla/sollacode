import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import { checkoutIdentity, partialEvidence } from "./processEvidence.ts";
import {
  ownedCommand,
  stopGroups,
  parseProcesses,
  type JobProcess,
  processHost,
  windowsJobHost,
  bindProcessSession,
  forgetProcessSession,
} from "./processHost.ts";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodePath from "node:path";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { makeProcessRegistry } from "./processRegistry.ts";

const job = { pid: 120, group: 120, started: "100", executable: "runner" };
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
    inspect: async (tokens: readonly string[]) =>
      new Map(tokens.map((t) => [t, live.get(t) ?? []])),
    stop: async (token: string) => {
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
    const token = env.SOLLA_JOB;
    assert.isDefined(token);
    live.set(token, [{ ...job, pid, group: pid }]);
    return token;
  });
  return { sql, live, stopped, registry, first, start };
});

it.layer(NodeSqliteClient.layerMemory())("process recovery", (it) => {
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
      const { sql, first, registry } = yield* fixture;
      const dir = yield* Effect.acquireRelease(
        Effect.promise(async () =>
          NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.resolve(".vibe-recovery-"))),
        ),
        (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
      );
      yield* sql`UPDATE vibe_items SET worktree_path=${dir},workspace_kind='worktree' WHERE item_id='a'`;
      yield* first.start("vibe-item:a", dir);
      yield* first.finishLaunch("vibe-item:a");
      const content = "untrusted tool output";
      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "compile.log"), content));
      const resume = yield* registry("second").recovery("vibe-item:a");
      assert.include(resume?.text, "evidence only");
      assert.notInclude(resume?.text, content);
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
      const { sql, start, stopped, registry } = yield* fixture;
      yield* sql`INSERT INTO vibe_releases(release_id,project_id,status,created_at,deploy_status,deploy_thread_id,item_ids_json) VALUES('r','p','shipped','now','running','vibe-deploy:r','["a","b"]')`;
      const token = yield* start("vibe-deploy:r", 140);
      yield* sql`UPDATE vibe_items SET status='done' WHERE item_id='a'`;
      yield* registry("second").sweep;
      assert.deepEqual(stopped, []);
      assert.equal((yield* sql`SELECT * FROM vibe_item_notes`).length, 2);
      yield* sql`UPDATE vibe_releases SET deploy_status='failed' WHERE release_id='r'`;
      yield* registry("third").sweep;
      assert.deepEqual(stopped, [token]);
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
});
it("parses only known job members, never a command name", () => {
  const token = "a".repeat(32);
  const row = "120 120 Sun Dec 13 12:34:56 2026 runner runner SOLLA_JOB=" + token;
  assert.equal(parseProcesses(row, new Set([token]), false).get(token)?.length, 1);
  assert.equal(parseProcesses(row, new Set(), false).size, 0);
  assert.throws(() => parseProcesses(token + " 1 110 app", new Set([token]), true));
  const executable = String.raw`C:\Example Tools\runner.exe`;
  assert.deepEqual(
    parseProcesses(token + " 420 132123456789012345 " + executable, new Set([token]), true).get(
      token,
    ),
    [{ pid: 420, started: "132123456789012345", executable, group: 0 }],
  );
  assert.throws(() => parseProcesses("x".repeat(1024 * 1024 + 1), new Set([token]), false));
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
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

it(
  windowsJobHost ? "contains a fixture in a Windows job" : "stops an isolated POSIX fixture group",
  async () => {
    const thread = "vibe-item:fixture";
    const token = NodeCrypto.randomBytes(16).toString("hex");
    bindProcessSession(thread, token);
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
      const saved = (await processHost.inspect([token], [pid])).get(token) ?? [];
      assert.isTrue(saved.some((p) => p.pid === pid));
      if (!windowsJobHost) {
        assert.equal(pid, child.pid);
        assert.equal(saved[0]?.group, child.pid);
      }
      await processHost.stop(token, saved);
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
