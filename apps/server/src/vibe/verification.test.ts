// @effect-diagnostics nodeBuiltinImport:off - Real subprocesses with deterministic file receipts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { expect, it } from "vite-plus/test";
import { verification, recoverVerification, reservedItems } from "./verification.ts";
import { ledger } from "./verificationStore.ts";
import { windowsJobCommand } from "./windowsJobs.ts";

async function fixture() {
  const root = await NodeFSP.mkdtemp(NodePath.join(process.cwd(), ".verification-"));
  const checkout = NodePath.join(root, "checkout");
  await NodeFSP.mkdir(checkout);
  const scope = { root, checkout, project: "studio", item: "build" };
  const dir = NodePath.join(root, "verification");
  const path = NodePath.join(dir, "jobs.sqlite");
  const jobId = "test";
  const launch = {
    action: "launch" as const,
    jobId,
    argv: [
      process.execPath,
      "-e",
      `
 const fs=require("node:fs");
 const watcher=fs.watch(".",()=>{if(fs.existsSync("finish")) watcher.close()});
 fs.writeFileSync("ready",String(process.pid));
 process.stdout.write("a".repeat(128*1024));
 `,
    ],
  };
  const list = () => verification(scope, { action: "list" });
  function wait(folder: string, ready: () => boolean) {
    return new Promise<void>((resolve, reject) => {
      const watcher = NodeFS.watch(folder, check);
      function check() {
        try {
          if (!ready()) return;
          watcher.close();
          resolve();
        } catch (error) {
          watcher.close();
          reject(error);
        }
      }
      check();
    });
  }
  const status = (value: string) =>
    wait(dir, () => {
      const db = ledger(path);
      try {
        return db.prepare("SELECT status FROM jobs").get()?.status === value;
      } finally {
        db.close();
      }
    });
  return {
    root,
    checkout,
    scope,
    dir,
    path,
    jobId,
    launch,
    list,
    status,
    wait,
    async cleanup() {
      if (NodeFS.existsSync(path)) {
        const snapshot = await list();
        if (snapshot.jobs.some((j) => ["running", "starting", "paused"].includes(j.status))) {
          await verification(scope, { action: "cancel", jobId });
          await status("cancelled");
        }
      }
      await NodeFSP.rm(root, { recursive: true });
    },
  };
}

it("leaves default restarts untouched and isolates opt-in per project", async () => {
  const f = await fixture();
  try {
    await recoverVerification(f.root);
    expect(await f.list()).toEqual({ enabled: false, jobs: [] });
    await expect(verification(f.scope, f.launch)).rejects.toThrow("off");
    expect(NodeFS.existsSync(f.dir)).toBe(false);
    await verification({ ...f.scope, project: "other" }, { action: "enable" });
    await expect(verification(f.scope, f.launch)).rejects.toThrow("off");
    expect((await f.list()).jobs).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

it("survives launcher exit, verifies live identity, pauses, resumes and records one bounded result", async () => {
  const f = await fixture();
  try {
    await verification(f.scope, { action: "enable" });
    await NodeUtil.promisify(NodeChildProcess.execFile)(process.execPath, [
      "--input-type=module",
      "-e",
      `
    import {verification} from ${JSON.stringify(new URL("./verification.ts", import.meta.url).href)};
    await verification(${JSON.stringify(f.scope)},${JSON.stringify(f.launch)});
   `,
    ]);
    await f.wait(f.checkout, () => NodeFS.existsSync(NodePath.join(f.checkout, "ready")));
    await recoverVerification(f.root);
    expect(reservedItems(f.root, f.scope.project).has(f.scope.item)).toBe(true);
    await expect(
      verification({ ...f.scope, item: "another" }, { action: "cancel", jobId: f.jobId }),
    ).rejects.toThrow("cannot be controlled");
    expect((await f.list()).jobs[0]).toMatchObject({ id: f.jobId, status: "running" });
    await expect(verification(f.scope, f.launch)).rejects.toThrow("ID");
    await verification(f.scope, { action: "pause", jobId: f.jobId });
    await f.status("paused");
    await verification(f.scope, { action: "resume", jobId: f.jobId });
    await f.status("running");
    await NodeFSP.writeFile(NodePath.join(f.checkout, "finish"), "");
    await f.status("passed");
    const result = await f.list();
    expect(result.jobs).toHaveLength(1);
    expect(reservedItems(f.root, f.scope.project).size).toBe(0);
    expect(result.jobs[0]).toMatchObject({
      id: f.jobId,
      status: "passed",
      exitCode: 0,
      output: "a".repeat(2048),
    });
    expect(await f.list()).toEqual(result);
    await expect(verification(f.scope, f.launch)).rejects.toThrow("ID");
  } finally {
    await f.cleanup();
  }
});

it("cancels the group including the grandchild while paused", async () => {
  const f = await fixture();
  try {
    await verification(f.scope, { action: "enable" });
    await verification(f.scope, {
      ...f.launch,
      argv: [
        process.execPath,
        "-e",
        `
     require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(f.launch.argv[2])}]);
   `,
      ],
    });
    await f.wait(f.checkout, () => NodeFS.existsSync(NodePath.join(f.checkout, "ready")));
    const pid = Number(await NodeFSP.readFile(NodePath.join(f.checkout, "ready"), "utf8"));
    await verification(f.scope, { action: "pause", jobId: f.jobId });
    await f.status("paused");
    await verification(f.scope, { action: "cancel", jobId: f.jobId });
    await f.status("cancelled");
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    await f.cleanup();
  }
});

it("never infers success after a missing supervisor", async () => {
  const f = await fixture();
  try {
    await verification(f.scope, { action: "enable" });
    const db = ledger(f.path);
    db.prepare(
      "INSERT INTO jobs(id,project,item,command,started,token,worker,identity,status) VALUES(?,?,?,?,?,?,?,?,?)",
    ).run(
      f.jobId,
      f.scope.project,
      f.scope.item,
      "[]",
      new Date().toISOString(),
      "a".repeat(32),
      "b".repeat(32),
      JSON.stringify({ pid: process.pid, started: "stale" }),
      "running",
    );
    db.close();
    await recoverVerification(f.root);
    expect((await f.list()).jobs[0]).toMatchObject({ status: "lost", exitCode: null });
  } finally {
    await f.cleanup();
  }
});

it("joins a named Windows job before executing any command without breakaway", () => {
  const env: NodeJS.ProcessEnv = {};
  const cmd = windowsJobCommand({ command: "tool.exe", args: ["a b"], shell: false }, env);
  const script = Buffer.from(cmd.args.at(-1)!, "base64").toString("utf16le");
  expect(script).toContain("Local\\SollaVibe-");
  expect(script.indexOf("::AssignProcessToJobObject")).toBeLessThan(script.indexOf("::Start("));
  expect(script).not.toMatch(/breakaway/iu);
});

it("atomically refuses racing launch attempts and records nonzero failure", async () => {
  const f = await fixture();
  try {
    await verification(f.scope, { action: "enable" });
    const request = { ...f.launch, argv: [process.execPath, "-e", "process.exitCode=7"] };
    const attempts = await Promise.allSettled([
      verification(f.scope, request),
      verification(f.scope, request),
    ]);
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    await f.status("failed");
    expect((await f.list()).jobs[0]).toMatchObject({ status: "failed", exitCode: 7 });
  } finally {
    await f.cleanup();
  }
});

it("refuses relative executables and keeps cancellation available after disabling", async () => {
  const f = await fixture();
  try {
    await verification(f.scope, { action: "enable" });
    await expect(verification(f.scope, { ...f.launch, argv: ["./test"] })).rejects.toThrow(
      "absolute",
    );
    await verification(f.scope, f.launch);
    await f.wait(f.checkout, () => NodeFS.existsSync(NodePath.join(f.checkout, "ready")));
    await verification(f.scope, { action: "disable" });
    await expect(verification(f.scope, { ...f.launch, jobId: "another" })).rejects.toThrow("off");
    await verification(f.scope, { action: "cancel", jobId: f.jobId });
    await f.status("cancelled");
  } finally {
    await f.cleanup();
  }
});
