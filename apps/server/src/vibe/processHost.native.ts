// @effect-diagnostics nodeBuiltinImport:off - Plain node --test harness that drives real kernel processes.
// Run directly with node --test on each kernel, without providers or a build.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeUtil from "node:util";
import { spawnClaudeProcessGroup } from "../provider/claudeProcessGroup.ts";
import { darwinBoot, verifyDarwinRoot, type JobOwner } from "./posixJobs.ts";
import {
  bindProcessSession,
  forgetProcessSession,
  ownedCommand,
  processHost,
  windowsJobHost,
  darwinJobHost,
} from "./processHost.ts";
import { powershell } from "./windowsJobs.ts";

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

async function fixture(label: string, launches = 1) {
  const owner: JobOwner = {
    token: NodeCrypto.randomBytes(16).toString("hex"),
    thread_id: "vibe-item:" + label,
  };
  const phases: string[] = [];
  await bindProcessSession(owner.thread_id, owner.token, async (phase, pid, birth) => {
    phases.push(phase);
    if (phase === "darwin") {
      if (!(await verifyDarwinRoot(pid, birth)) || (await verifyDarwinRoot(pid, "1"))) return false;
      owner.roots = owner.roots ? owner.roots + "," + birth : (await darwinBoot()) + ":" + birth;
    }
    if (phase === "pending") owner.launcher = pid + ":" + birth;
    if (phase === "assigned") {
      if (owner.launcher !== pid + ":" + birth) return false;
      owner.launcher = null;
    }
    return true;
  });
  const children = [];
  try {
    for (let i = 0; i < launches; i++) {
      phases.length = 0;
      children.push(await launchChild(owner));
      if (windowsJobHost) NodeAssert.deepEqual(phases, ["pending", "assigned"]);
      if (darwinJobHost) NodeAssert.deepEqual(phases, ["darwin"]);
    }
    return { owner, children };
  } finally {
    forgetProcessSession(owner.thread_id, owner.token);
  }
}

async function launchChild(owner: JobOwner) {
  const env = { ...process.env, SOLLA_THREAD_ID: owner.thread_id };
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
  NodeAssert.equal(exit, 0);
  NodeAssert.ok(Number.isSafeInteger(pid) && pid > 1);
  return { pid, ended };
}

NodeTest.test(
  "stops both retained-session descendants after launcher exit and spares a peer",
  { timeout: 45000 },
  async (t) => {
    const launchesStarted = performance.now();
    const a = await fixture("one", 2);
    const b = await fixture("two");
    t.diagnostic("Two launches on one session and a peer launcher exited before inspection.");
    const metrics = { scans: 0, bytes: 0, skipped: 0 };
    const began = performance.now();
    const inspect = async () => {
      const result = await processHost.inspect([a.owner, b.owner], undefined, metrics);
      for (const members of result.values()) members.sort((x, y) => x.pid - y.pid);
      return result;
    };
    const saved = await inspect();
    const selected = saved.get(a.owner.token) ?? [];
    NodeAssert.deepEqual(
      new Set(selected.map((p) => p.pid)),
      new Set(a.children.map((c) => c.pid)),
    );
    const first = selected[0];
    const second = saved.get(b.owner.token)?.find((p) => p.pid === b.children[0]?.pid);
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
        launchMs: began - launchesStarted,
        detached: 3,
        ...metrics,
        ms: performance.now() - began,
      }),
    );
    let stopped = false;
    try {
      await processHost.stop(a.owner, [{ ...first, started: "1" }]);
      await processHost.stop(a.owner, [second]);
      NodeAssert.deepEqual(await inspect(), saved);
      t.diagnostic("Recycled creation time and foreign job rejected. All three children alive.");
      const start = performance.now();
      await processHost.stop(a.owner, selected);
      await Promise.all(a.children.map((c) => c.ended));
      stopped = true;
      const after = await inspect();
      NodeAssert.equal(after.has(a.owner.token), false);
      NodeAssert.deepEqual(after.get(b.owner.token), [second]);
      t.diagnostic(
        JSON.stringify({
          selectedExited: true,
          selectedCount: selected.length,
          peerAlive: true,
          stopMs: performance.now() - start,
        }),
      );
    } finally {
      if (!stopped) await processHost.stop(a.owner, selected);
      await processHost.stop(b.owner, [second]);
      await Promise.all(b.children.map((c) => c.ended));
    }
  },
);

if (darwinJobHost) {
  NodeTest.test("executes a provider path containing an equals sign", async () => {
    const thread = "vibe-item:equals";
    const token = NodeCrypto.randomBytes(16).toString("hex");
    const env = { ...process.env, SOLLA_THREAD_ID: thread };
    const dir = await NodeFSP.mkdtemp(NodePath.resolve(".vibe-launch="));
    const path = NodePath.join(dir, "fixture");
    try {
      await NodeFSP.writeFile(path, '#!/bin/sh\nprintf "%s" "$1"\n', { mode: 0o700, flag: "wx" });
      await bindProcessSession(thread, token, async (phase) => phase === "darwin");
      const command = ownedCommand(
        { command: path, args: ["literal argument"], shell: false },
        env,
      );
      const output = await new Promise<string>((resolve, reject) => {
        NodeChildProcess.execFile(
          command.command,
          command.args,
          { env, timeout: 10000 },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
      });
      NodeAssert.equal(output, "literal argument");
    } finally {
      forgetProcessSession(thread, token);
      await NodeFSP.unlink(path);
      await NodeFSP.rmdir(dir);
    }
  });

  NodeTest.test("admits a launcher started through the Claude group shell", async () => {
    const thread = "vibe-item:claude-group";
    const token = NodeCrypto.randomBytes(16).toString("hex");
    const verdicts: boolean[] = [];
    await bindProcessSession(thread, token, async (phase, pid, birth) => {
      const ok = phase === "darwin" && (await verifyDarwinRoot(pid, birth));
      verdicts.push(ok);
      return ok;
    });
    try {
      const child = spawnClaudeProcessGroup({
        command: process.execPath,
        args: ["-e", "process.stdin.resume();process.stdin.on('end',()=>process.exit(0))"],
        env: { ...process.env, SOLLA_THREAD_ID: thread },
        signal: AbortSignal.timeout(10000),
      } as Parameters<typeof spawnClaudeProcessGroup>[0]);
      const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
      // EOF is buffered in the pipe until the provider replaces the launcher.
      child.stdin.end();
      NodeAssert.equal(await exited, 0);
      NodeAssert.deepEqual(verdicts, [true]);
    } finally {
      forgetProcessSession(thread, token);
    }
  });

  NodeTest.test("preserves exported shell variables without leaking gate credentials", async () => {
    const thread = "vibe-item:environment";
    const token = NodeCrypto.randomBytes(16).toString("hex");
    const variables = { CDPATH: "/tmp", IFS: " \t\n", ENV: "example", BASH_ENV: "example" };
    const env = { ...process.env, ...variables, SOLLA_THREAD_ID: thread };
    await bindProcessSession(thread, token, async (phase) => phase === "darwin");
    try {
      const check = `
        const assert=require("node:assert/strict");
        for (const [key,value] of Object.entries(${JSON.stringify(variables)})) assert.equal(process.env[key],value);
        assert.ok(!Object.keys(process.env).some(k=>k.startsWith("SOLLA_GATE_")));
      `;
      const command = ownedCommand(
        { command: process.execPath, args: ["-e", check], shell: false },
        env,
      );
      await new Promise<void>((resolve, reject) => {
        NodeChildProcess.execFile(command.command, command.args, { env, timeout: 10000 }, (error) =>
          error ? reject(error) : resolve(),
        );
      });
    } finally {
      forgetProcessSession(thread, token);
    }
  });
}

if (windowsJobHost) {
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

  NodeTest.test(
    "a Windows wrapper revoked at assigned terminates its suspended child before execution",
    {
      timeout: 45000,
    },
    async (t) => {
      const owner: JobOwner = {
        thread_id: "vibe-item:assigned-barrier",
        token: NodeCrypto.randomBytes(16).toString("hex"),
      };
      const env = { ...process.env, SOLLA_THREAD_ID: owner.thread_id };
      const assigned = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<boolean>();
      await bindProcessSession(owner.thread_id, owner.token, async (phase, pid, birth) => {
        if (phase === "pending") {
          owner.launcher = pid + ":" + birth;
          return true;
        }
        if (phase === "assigned") {
          assigned.resolve();
          return resume.promise;
        }
        return false;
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
          assigned.promise,
          ended.then(() => {
            throw Error("Exited before assigned barrier");
          }),
        ]);
        const live = (await processHost.inspect([owner])).get(owner.token) ?? [];
        // Both the pending wrapper and the suspended assigned child are observable.
        NodeAssert.ok(live.some((p) => p.pid === wrapper.pid));
        NodeAssert.ok(live.some((p) => p.pid !== wrapper.pid));
        forgetProcessSession(owner.thread_id, owner.token);
        resume.resolve(true);
        NodeAssert.notEqual(await ended, 0);
        NodeAssert.equal(output, false);
        owner.launcher = null;
        NodeAssert.equal((await processHost.inspect([owner])).size, 0);
        t.diagnostic(
          "Suspended child observed in job at assigned barrier. Revocation terminated it before resume.",
        );
      } finally {
        forgetProcessSession(owner.thread_id, owner.token);
        resume.resolve(false);
        if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill();
      }
    },
  );

  NodeTest.test(
    "releases the Windows job keeper after detached descendants exit naturally",
    {
      timeout: 45000,
    },
    async (t) => {
      const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-keeper-"));
      const trigger = NodePath.join(dir, "done");
      const owner: JobOwner = {
        thread_id: "vibe-item:keeper-release",
        token: NodeCrypto.randomBytes(16).toString("hex"),
      };
      const waitScript = `
        const fs = require("node:fs");
        const trigger = ${JSON.stringify(trigger)};
        const watcher = fs.watch(${JSON.stringify(dir)}, () => {
          if (fs.existsSync(trigger)) { watcher.close(); process.exit(0); }
        });
        process.stdout.write(String(process.pid));
        if (fs.existsSync(trigger)) { watcher.close(); process.exit(0); }
        setTimeout(() => process.exit(2), 60000);
      `;
      const spawnDetached = `
        const { spawn } = require("node:child_process");
        const child = spawn(process.execPath, ["-e", ${JSON.stringify(waitScript)}],
          { detached: true, windowsHide: true, stdio: ["ignore", process.stdout, "inherit"] });
        child.unref();
      `;
      await bindProcessSession(owner.thread_id, owner.token, async (phase, pid, birth) => {
        if (phase === "pending") owner.launcher = pid + ":" + birth;
        if (phase === "assigned") {
          if (owner.launcher !== pid + ":" + birth) return false;
          owner.launcher = null;
        }
        return true;
      });
      const env = { ...process.env, SOLLA_THREAD_ID: owner.thread_id };
      const command = ownedCommand(
        { command: process.execPath, args: ["-e", spawnDetached], shell: false },
        env,
      );
      let childPid = 0;
      try {
        const parent = NodeChildProcess.spawn(command.command, command.args, {
          env,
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
        NodeAssert.equal(exit, 0);
        childPid = pid;
        forgetProcessSession(owner.thread_id, owner.token);

        const before = (await processHost.inspect([owner])).get(owner.token) ?? [];
        NodeAssert.deepEqual(
          before.map((p) => p.pid),
          [childPid],
        );

        await NodeFSP.writeFile(trigger, "");
        await ended;

        // Wait boundedly in one PowerShell call for the detached keeper to close
        // Local\SollaVibeKeep-<token> and exit after the last job member exits.
        const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
          powershell,
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `$ProgressPreference='SilentlyContinue'; $state='open'; for ($i=0; $i -lt 100; $i++) { $e=$null; if ([Threading.EventWaitHandle]::TryOpenExisting('Local\\SollaVibeKeep-${owner.token}', [ref]$e)) { $e.Dispose(); Start-Sleep -Milliseconds 50 } else { $state='gone'; break } }; $state`,
          ],
          { windowsHide: true, timeout: 15000, encoding: "utf8" },
        );
        NodeAssert.equal(stdout.trim(), "gone");
        NodeAssert.equal((await processHost.inspect([owner])).size, 0);
        t.diagnostic(
          "Keeper released job marker and exited after detached child exited naturally.",
        );
      } finally {
        forgetProcessSession(owner.thread_id, owner.token);
        if (childPid > 1) {
          try {
            process.kill(childPid);
          } catch {
            // Already exited.
          }
        }
        await NodeFSP.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      }
    },
  );
}
