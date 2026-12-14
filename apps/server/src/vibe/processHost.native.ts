// Run directly with node --test on each kernel, without providers or a build.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { darwinBoot, type JobOwner } from "./posixJobs.ts";
import {
  bindProcessSession,
  forgetProcessSession,
  ownedCommand,
  processHost,
  windowsJobHost,
  darwinJobHost,
} from "./processHost.ts";

// The launcher exits before inspection. Only its detached child keeps stdout
// open, so EOF is an exit receipt. The watchdog also bounds failed-test cleanup.
const launcher = String.raw`
  const {spawn} = require("node:child_process");
  const env = {};
  if (process.platform === "linux") {
    for (let i=0; i<11; i++) env["LARGE"+i] = "x".repeat(100*1024);
  }
  if (process.platform !== "darwin") Object.assign(env, process.env);
  const child = spawn(process.execPath, ["-e", "process.stdout.write(String(process.pid));setTimeout(()=>process.exit(2),60000)"],
    { detached:true, windowsHide:true, env, stdio:["ignore",process.stdout,"inherit"] });
  child.unref();
`;

async function fixture(label: string) {
  const owner: JobOwner = {
    token: NodeCrypto.randomBytes(16).toString("hex"),
    thread_id: "vibe-item:" + label,
  };
  const env = { ...process.env, SOLLA_THREAD_ID: owner.thread_id };
  const phases: string[] = [];
  await bindProcessSession(owner.thread_id, owner.token, async (phase, pid, birth) => {
    phases.push(phase);
    if (phase === "darwin") owner.roots = (await darwinBoot()) + ":" + birth;
    if (phase === "pending") owner.launcher = pid + ":" + birth;
    if (phase === "assigned") {
      if (owner.launcher !== pid + ":" + birth) return false;
      owner.launcher = null;
    }
    return true;
  });
  const command = ownedCommand(
    { command: process.execPath, args: ["-e", launcher], shell: false },
    env,
  );

  const parent = NodeChildProcess.spawn(command.command, command.args, {
    env,
    detached: !windowsJobHost,
    windowsHide: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const ended = new Promise<void>((resolve, reject) => {
    parent.stdout.once("end", resolve);
    parent.stdout.once("error", reject);
  });
  const [exit, pid] = await Promise.all([
    new Promise<number | null>((resolve, reject) => {
      parent.once("exit", resolve);
      parent.once("error", reject);
    }),
    new Promise<number>((resolve, reject) => {
      parent.stdout.once("data", (data: Buffer) => resolve(Number(data.toString().trim())));
      parent.stdout.once("end", () => reject(Error("Missing detached child")));
    }),
  ]);
  forgetProcessSession(owner.thread_id, owner.token);
  NodeAssert.equal(exit, 0);
  if (windowsJobHost) NodeAssert.deepEqual(phases, ["pending", "assigned"]);
  if (darwinJobHost) NodeAssert.deepEqual(phases, ["darwin"]);
  NodeAssert.ok(Number.isSafeInteger(pid) && pid > 1);
  return { owner, pid, ended };
}

NodeTest.test(
  "stops only the selected detached descendant after both launchers exit",
  { timeout: 45000 },
  async (t) => {
    const a = await fixture("one");
    const b = await fixture("two");
    t.diagnostic("Both provider launchers exited before inspection.");
    const metrics = { scans: 0, bytes: 0, skipped: 0 };
    const began = performance.now();
    const inspect = () => processHost.inspect([a.owner, b.owner], undefined, metrics);
    const saved = await inspect();
    const first = saved.get(a.owner.token)?.find((p) => p.pid === a.pid);
    const second = saved.get(b.owner.token)?.find((p) => p.pid === b.pid);
    NodeAssert.ok(first && second);
    NodeAssert.equal(first.executable, second.executable);
    if (!windowsJobHost) NodeAssert.equal(first.group, first.pid);
    // eslint-disable-next-line t3code/no-global-process-runtime -- Exercise the real host kernel.
    const kernel = process.platform;
    if (kernel === "linux") NodeAssert.ok(metrics.bytes > 2 * 1024 * 1024);
    t.diagnostic(
      JSON.stringify({
        kernel,
        jobs: 2,
        detached: 2,
        ...metrics,
        ms: performance.now() - began,
      }),
    );
    let stopped = false;
    try {
      await processHost.stop(a.owner, [{ ...first, started: "1" }]);
      await processHost.stop(a.owner, [second]);
      NodeAssert.deepEqual(await inspect(), saved);
      t.diagnostic("Recycled creation time and foreign job rejected. Both children alive.");
      const start = performance.now();
      await processHost.stop(a.owner, [first]);
      await a.ended;
      stopped = true;
      const after = await inspect();
      NodeAssert.equal(after.has(a.owner.token), false);
      NodeAssert.deepEqual(after.get(b.owner.token), [second]);
      t.diagnostic(
        JSON.stringify({
          selectedExited: true,
          peerAlive: true,
          stopMs: performance.now() - start,
        }),
      );
    } finally {
      if (!stopped) await processHost.stop(a.owner, [first]);
      await processHost.stop(b.owner, [second]);
      await b.ended;
    }
  },
);

if (windowsJobHost)
  NodeTest.test(
    "a Windows wrapper held before assignment cannot launch after revocation",
    {
      timeout: 45000,
    },
    async (t) => {
      const owner: JobOwner = {
        thread_id: "vibe-item:barrier",
        token: NodeCrypto.randomBytes(16).toString("hex"),
      };
      const env = { ...process.env, SOLLA_THREAD_ID: owner.thread_id };
      const registered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<boolean>();
      await bindProcessSession(owner.thread_id, owner.token, async (phase, pid, birth) => {
        if (phase !== "pending") return false;
        owner.launcher = pid + ":" + birth;
        registered.resolve();
        return resume.promise;
      });
      const command = ownedCommand(
        {
          command: process.execPath,
          args: ["-e", "console.log('unexpected provider start')"],
          shell: false,
        },
        env,
      );
      const wrapper = NodeChildProcess.spawn(command.command, command.args, {
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      let output = false;
      wrapper.stdout.on("data", () => {
        output = true;
      });
      const ended = new Promise<number | null>((resolve, reject) => {
        wrapper.once("error", reject);
        wrapper.once("close", resolve);
      });
      try {
        await Promise.race([
          registered.promise,
          ended.then(() => {
            throw Error("Exited before registration");
          }),
        ]);
        const live = await processHost.inspect([owner]);
        NodeAssert.equal(live.get(owner.token)?.[0]?.pid, wrapper.pid);
        forgetProcessSession(owner.thread_id, owner.token);
        resume.resolve(true);
        NodeAssert.notEqual(await ended, 0);
        NodeAssert.equal(output, false);
        NodeAssert.equal((await processHost.inspect([owner])).size, 0);
        t.diagnostic(
          "Pending launcher observed before assignment. Admission revoked, wrapper exited without provider.",
        );
      } finally {
        forgetProcessSession(owner.thread_id, owner.token);
        resume.resolve(false);
        if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill();
      }
    },
  );
