// @effect-diagnostics nodeBuiltinImport:off - Test exercises host filesystem scratch helpers directly.
// @effect-diagnostics globalDate:off - Test constructs fixed timestamps for fs.utimes age checks.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ThreadId } from "@t3tools/contracts";

import {
  cleanupDeletedWorktreeProcesses,
  DEFAULT_EPHEMERAL_ARTIFACT_POLICIES,
  deriveJobScratchDir,
  deriveWorktreeScratchDir,
  detectDeletedWorktreeProcesses,
  enforceBoundedArtifactRetention,
  extractManagedVibeWorktreePath,
  provisionManagedScratchDir,
  pruneWorktreeSollaCache,
  resolveDefaultExternalWorktreeCacheRules,
  resolveManagedScratchRoot,
  resolveObsoletePreRenameCacheRoots,
  retireExternalWorktreeCaches,
  retireManagedScratchDir,
  SOLLA_SCRATCH_DIR_ENV,
  sweepObsoletePreRenameCaches,
  sweepOrphanedExternalWorktreeCaches,
  sweepOrphanedScratchDirs,
  withSollaScratchEnv,
} from "./vibeScratch.ts";
import { withSollaThreadTag } from "../provider/sollaThreadTag.ts";
import { WORKSPACE_STORAGE_POLICY } from "../provider/workspaceStoragePolicy.ts";
import {
  VIBE_BUILDER_SCRATCH_RULE,
  VIBE_RELEASE_SCRATCH_RULE,
  VIBE_TEMP_SCRATCH_RULE,
} from "./scratchPolicy.ts";
import { vibeDeployAgentPrompt } from "./vibePrompts.ts";
import { hostVerificationEnv, sandboxEnv } from "./verification/sandbox.ts";

const tempDirs: Array<string> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("vibeScratch", () => {
  it("resolves managed scratch roots outside repo and userdata and derives deterministic dirs", () => {
    const baseDirRoot = resolveManagedScratchRoot({
      platform: "darwin",
      homeDir: "/Users/tester",
      stateDir: "/Users/tester/.solla-code/userdata",
      baseDir: "/Users/tester/.solla-code",
    });
    expect(baseDirRoot).toBe("/Users/tester/.solla-code/scratch");
    expect(baseDirRoot.includes("userdata")).toBe(false);

    const fallbackRoot = resolveManagedScratchRoot({
      platform: "darwin",
      homeDir: "/Users/tester",
    });
    expect(fallbackRoot).toBe(NodePath.join(NodeOS.tmpdir(), "solla-vibe-scratch"));
    expect(fallbackRoot.includes("userdata")).toBe(false);

    const linuxRoot = resolveManagedScratchRoot({
      platform: "linux",
      homeDir: "/home/tester",
      osTmpDir: "/var/tmp/xdg-cache",
    });
    expect(linuxRoot.includes("userdata")).toBe(false);

    const wtDirA = deriveWorktreeScratchDir(
      baseDirRoot,
      "/Users/tester/.solla-code/worktrees/proj/vibe-fix-12345678",
    );
    const wtDirB = deriveWorktreeScratchDir(
      baseDirRoot,
      "/Users/tester/.solla-code/worktrees/proj/vibe-fix-12345678",
    );
    const revDir = deriveWorktreeScratchDir(
      baseDirRoot,
      "/Users/tester/.solla-code/worktrees/proj/vibe-review-12345678",
      {
        kind: "review",
      },
    );
    const jobDir = deriveJobScratchDir(baseDirRoot, "deploy", "vibe-deploy:rel-1");

    expect(wtDirA).toBe(wtDirB);
    expect(wtDirA.startsWith(`${baseDirRoot}/worktree-`)).toBe(true);
    expect(revDir.startsWith(`${baseDirRoot}/review-`)).toBe(true);
    expect(jobDir.startsWith(`${baseDirRoot}/deploy-`)).toBe(true);
  });

  it("provisions private 0700 scratch dirs with owner metadata and rejects symlink/escape paths", async () => {
    const base = await makeTempDir("vibe-scratch-provision-");
    const scratchRoot = NodePath.join(base, "scratch");
    const worktreePath = NodePath.join(base, "worktrees", "proj", "vibe-item-12345678");
    const scratchDir = deriveWorktreeScratchDir(scratchRoot, worktreePath);

    const created = await provisionManagedScratchDir({
      scratchRoot,
      scratchDir,
      owner: {
        kind: "worktree",
        worktreePath,
        threadId: "vibe-item:12345678:abcd",
      },
    });
    expect(created).toBe(scratchDir);
    const stat = await NodeFSP.lstat(scratchDir);
    expect(stat.isDirectory()).toBe(true);
    // eslint-disable-next-line t3code/no-global-process-runtime -- Verify POSIX mode bits only when running on non-Windows host.
    if (process.platform !== "win32") {
      expect(stat.mode & 0o777).toBe(0o700);
    }

    const ownerRaw = await NodeFSP.readFile(
      NodePath.join(scratchDir, ".solla-scratch-owner.json"),
      "utf8",
    );
    expect(JSON.parse(ownerRaw)).toMatchObject({
      version: 1,
      kind: "worktree",
      worktreePath,
      threadId: "vibe-item:12345678:abcd",
    });

    // Rejects path escaping managed root.
    await expect(
      provisionManagedScratchDir({
        scratchRoot,
        scratchDir: NodePath.join(base, "escaped-dir"),
        owner: { kind: "worktree", worktreePath },
      }),
    ).rejects.toThrow(/escapes managed root/i);

    // Rejects symlink standing in place of scratchDir.
    const realTarget = NodePath.join(base, "real-target");
    await NodeFSP.mkdir(realTarget, { recursive: true });
    const symlinkScratch = NodePath.join(scratchRoot, "worktree-symlink");
    await NodeFSP.symlink(realTarget, symlinkScratch);
    await expect(
      provisionManagedScratchDir({
        scratchRoot,
        scratchDir: symlinkScratch,
        owner: { kind: "worktree", worktreePath },
      }),
    ).rejects.toThrow(/symlink/i);
  });

  it("exports SOLLA_SCRATCH_DIR through env helpers, verification sandboxes, and standing prompts", () => {
    const tagged = withSollaThreadTag(
      { PATH: "/usr/bin" },
      "vibe-item:1:abc" as ThreadId,
      "/tmp/scratch-1",
    );
    expect(tagged[SOLLA_SCRATCH_DIR_ENV]).toBe("/tmp/scratch-1");
    expect(tagged.SOLLA_THREAD_ID).toBe("vibe-item:1:abc");

    const envOnly = withSollaScratchEnv({ FOO: "bar" }, "/tmp/scratch-2");
    expect(envOnly[SOLLA_SCRATCH_DIR_ENV]).toBe("/tmp/scratch-2");
    expect(withSollaScratchEnv({ FOO: "bar" }, null)[SOLLA_SCRATCH_DIR_ENV]).toBeUndefined();

    const sbEnv = sandboxEnv(
      {
        root: "/tmp/vr/run1",
        work: "/tmp/vr/run1/work",
        output: "/tmp/vr/run1/output",
        home: "/tmp/vr/run1/home",
        tmp: "/tmp/vr/run1/tmp",
        codexHome: "/tmp/vr/run1/codex",
        localAppData: "/tmp/vr/run1/localappdata",
        canary: "/tmp/vr/run1/canary",
      },
      { PATH: "/usr/bin" },
    );
    expect(sbEnv[SOLLA_SCRATCH_DIR_ENV]).toBe("/tmp/vr/run1/tmp");

    const hostEnv = hostVerificationEnv({
      tmpDir: "/tmp/vr/host-tmp",
      scratchDir: "/tmp/managed/scratch-host",
      baseEnv: { PATH: "/usr/bin" },
    });
    expect(hostEnv[SOLLA_SCRATCH_DIR_ENV]).toBe("/tmp/managed/scratch-host");

    expect(WORKSPACE_STORAGE_POLICY).toContain("SOLLA_SCRATCH_DIR");
    expect(VIBE_BUILDER_SCRATCH_RULE).toContain("SOLLA_SCRATCH_DIR");
    expect(VIBE_TEMP_SCRATCH_RULE).toContain("SOLLA_SCRATCH_DIR");
    expect(VIBE_RELEASE_SCRATCH_RULE).toContain("SOLLA_SCRATCH_DIR");
    const deployPrompt = vibeDeployAgentPrompt({
      projectTitle: "App",
      workspaceRoot: "/repo",
      releaseId: "rel-1",
      releaseVersion: "0.1.2",
      targetBranch: "main",
      itemTitles: ["Item"],
      landedCommits: ["abcdef123456"],
      workflowFiles: [],
      customPrompt: null,
    });
    expect(deployPrompt).toContain("SOLLA_SCRATCH_DIR");
  });

  it("retires inactive scratch dirs while skipping open handles and never following symlinks", async () => {
    const base = await makeTempDir("vibe-scratch-retire-");
    const scratchRoot = NodePath.join(base, "scratch");
    const scratchDir = deriveWorktreeScratchDir(scratchRoot, NodePath.join(base, "wt-gone"));
    await provisionManagedScratchDir({
      scratchRoot,
      scratchDir,
      owner: { kind: "worktree", worktreePath: NodePath.join(base, "wt-gone") },
    });
    await NodeFSP.writeFile(NodePath.join(scratchDir, "build.log"), "ok", "utf8");

    // Open-handle guard preserves active scratch dir.
    const blocked = await retireManagedScratchDir(scratchDir, {
      hasOpenHandles: async () => true,
    });
    expect(blocked).toEqual({ removed: false, skippedReason: "open-handles" });
    await expect(NodeFSP.access(scratchDir)).resolves.toBeUndefined();

    // Symlink target is never followed or deleted.
    const outsideTarget = NodePath.join(base, "precious-user-data");
    await NodeFSP.mkdir(outsideTarget, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(outsideTarget, "keep.txt"), "safe", "utf8");
    const linkDir = NodePath.join(scratchRoot, "worktree-link");
    await NodeFSP.symlink(outsideTarget, linkDir);
    const linkResult = await retireManagedScratchDir(linkDir, {
      hasOpenHandles: async () => false,
    });
    expect(linkResult).toEqual({ removed: false, skippedReason: "symlink" });
    expect(await NodeFSP.readFile(NodePath.join(outsideTarget, "keep.txt"), "utf8")).toBe("safe");

    // Once inactive with no open handles, scratch dir is removed cleanly.
    const removed = await retireManagedScratchDir(scratchDir, {
      hasOpenHandles: async () => false,
    });
    expect(removed).toEqual({ removed: true });
    await expect(NodeFSP.access(scratchDir)).rejects.toThrow();
  });

  it("sweeps orphaned scratch dirs while protecting live worktrees, active jobs, and open handles", async () => {
    const base = await makeTempDir("vibe-scratch-sweep-");
    const scratchRoot = NodePath.join(base, "scratch");
    const liveWorktree = NodePath.join(base, "wt-live");
    await NodeFSP.mkdir(liveWorktree, { recursive: true });
    const goneWorktree = NodePath.join(base, "wt-gone");
    const openWorktree = NodePath.join(base, "wt-open");

    const liveScratch = deriveWorktreeScratchDir(scratchRoot, liveWorktree);
    const goneScratch = deriveWorktreeScratchDir(scratchRoot, goneWorktree);
    const openScratch = deriveWorktreeScratchDir(scratchRoot, openWorktree);
    const activeJobScratch = deriveJobScratchDir(scratchRoot, "deploy", "deploy-active");
    const goneJobScratch = deriveJobScratchDir(scratchRoot, "deploy", "deploy-old");

    await provisionManagedScratchDir({
      scratchRoot,
      scratchDir: liveScratch,
      owner: { kind: "worktree", worktreePath: liveWorktree },
    });
    await provisionManagedScratchDir({
      scratchRoot,
      scratchDir: goneScratch,
      owner: { kind: "worktree", worktreePath: goneWorktree },
    });
    await provisionManagedScratchDir({
      scratchRoot,
      scratchDir: openScratch,
      owner: { kind: "worktree", worktreePath: openWorktree },
    });
    await provisionManagedScratchDir({
      scratchRoot,
      scratchDir: activeJobScratch,
      owner: { kind: "deploy", jobId: "deploy-active" },
    });
    await provisionManagedScratchDir({
      scratchRoot,
      scratchDir: goneJobScratch,
      owner: { kind: "deploy", jobId: "deploy-old" },
    });

    const swept = await sweepOrphanedScratchDirs({
      scratchRoot,
      activeWorktreePaths: new Set([liveWorktree]),
      activeJobIds: new Set(["deploy-active"]),
      hasOpenHandles: async (dir) => dir === openScratch,
    });

    expect(new Set(swept.removed)).toEqual(new Set([goneScratch, goneJobScratch]));
    expect(swept.skippedActive).toContain(liveScratch);
    expect(swept.skippedActive).toContain(activeJobScratch);
    expect(swept.skippedActive).toContain(openScratch);
    await expect(NodeFSP.access(liveScratch)).resolves.toBeUndefined();
    await expect(NodeFSP.access(activeJobScratch)).resolves.toBeUndefined();
    await expect(NodeFSP.access(openScratch)).resolves.toBeUndefined();
    await expect(NodeFSP.access(goneScratch)).rejects.toThrow();
    await expect(NodeFSP.access(goneJobScratch)).rejects.toThrow();
  });

  it("detects and safely terminates processes pointing into already-deleted Vibe worktrees only", async () => {
    const managedRoot = "/Users/tester/.solla-code/worktrees";
    const deletedWt = `${managedRoot}/t3-fork/vibe-old-task-deadbeef`;
    const liveWt = `${managedRoot}/t3-fork/vibe-live-task-12345678`;

    expect(extractManagedVibeWorktreePath(`${deletedWt}/apps/web`, [managedRoot])).toBe(deletedWt);
    expect(
      extractManagedVibeWorktreePath("/Users/tester/Documents/t3-fork", [managedRoot]),
    ).toBeNull();

    const processes = [
      { pid: 100, ppid: 1, command: "node server.js", cwd: "/Users/tester/Documents/t3-fork" },
      { pid: 200, ppid: 100, command: "node worker.js", cwd: liveWt },
      { pid: 300, ppid: 1, command: `node ${deletedWt}/node_modules/.bin/vp dev`, cwd: deletedWt },
      {
        pid: 301,
        ppid: 300,
        command: `esbuild --service --dir=${deletedWt}/apps/web`,
        cwd: "/tmp",
      },
      { pid: 400, ppid: 1, command: "vim /Users/tester/notes.txt", cwd: "/Users/tester" },
    ];

    const detected = await detectDeletedWorktreeProcesses({
      managedWorktreesDirs: [managedRoot],
      processes,
      pathExists: (p) => p === liveWt,
      selfPid: 100,
    });
    expect(detected.map((d) => ({ pid: d.pid, via: d.matchedVia }))).toEqual([
      { pid: 300, via: "cwd" },
      { pid: 301, via: "argv" },
    ]);

    const signaled: Array<{ pid: number; signal: string }> = [];
    const cleaned = await cleanupDeletedWorktreeProcesses({
      managedWorktreesDirs: [managedRoot],
      processes,
      pathExists: (p) => p === liveWt,
      selfPid: 100,
      signalProcess: (pid, signal) => {
        signaled.push({ pid, signal });
      },
    });
    // Children (higher PID) signaled before parents.
    expect(signaled).toEqual([
      { pid: 301, signal: "SIGTERM" },
      { pid: 300, signal: "SIGTERM" },
    ]);
    expect(cleaned.terminatedPids).toEqual([301, 300]);
    expect(cleaned.failedPids).toEqual([]);
  });

  it("cleans obsolete pre-rename Electron caches without touching userdata or symlinks", async () => {
    const homeDir = await makeTempDir("vibe-legacy-cache-");
    const legacyRoot = resolveObsoletePreRenameCacheRoots({ homeDir, platform: "darwin" })[0]!;
    await NodeFSP.mkdir(NodePath.join(legacyRoot, "Cache"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(legacyRoot, "Cache", "data_0"), "x".repeat(256));
    await NodeFSP.mkdir(NodePath.join(legacyRoot, "GPUCache"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(legacyRoot, "GPUCache", "index"), "y".repeat(128));
    // Non-cache file (e.g. unexpected userdata) must never be deleted.
    await NodeFSP.writeFile(NodePath.join(legacyRoot, "Cookies"), "secret-cookie", "utf8");

    const skippedActive = await sweepObsoletePreRenameCaches({
      homeDir,
      platform: "darwin",
      legacyProcessRunning: true,
    });
    expect(skippedActive.removedPaths).toEqual([]);

    const cleaned = await sweepObsoletePreRenameCaches({
      homeDir,
      platform: "darwin",
      hasOpenHandles: async () => false,
    });
    expect(cleaned.removedPaths.length).toBe(2);
    expect(cleaned.reclaimedBytes).toBeGreaterThanOrEqual(384);
    expect(await NodeFSP.readFile(NodePath.join(legacyRoot, "Cookies"), "utf8")).toBe(
      "secret-cookie",
    );
  });

  it("enforces bounded age and byte-budget retention on ephemeral artifact dirs", async () => {
    const dir = await makeTempDir("vibe-ephemeral-retention-");
    const nowMs = Date.now();
    const hour = 60 * 60 * 1_000;
    const oldExpired = NodePath.join(dir, "expired.png");
    const oldOverBudget = NodePath.join(dir, "old-over-budget.png");
    const activeProtected = NodePath.join(dir, "active.png");
    const freshProtected = NodePath.join(dir, "fresh.png");

    await NodeFSP.writeFile(oldExpired, "a".repeat(200));
    await NodeFSP.writeFile(oldOverBudget, "b".repeat(200));
    await NodeFSP.writeFile(activeProtected, "c".repeat(200));
    await NodeFSP.writeFile(freshProtected, "d".repeat(200));

    const setAge = async (file: string, ageMs: number) => {
      const ts = new Date(nowMs - ageMs);
      await NodeFSP.utimes(file, ts, ts);
    };
    await setAge(oldExpired, 10 * 24 * hour);
    await setAge(oldOverBudget, 5 * hour);
    await setAge(activeProtected, 10 * 24 * hour);
    await setAge(freshProtected, 10 * 60 * 1_000);

    const res = await enforceBoundedArtifactRetention({
      directory: dir,
      policy: {
        ...DEFAULT_EPHEMERAL_ARTIFACT_POLICIES["browser-artifacts"],
        maxBytes: 450,
        maxAgeMs: 7 * 24 * hour,
        minAgeMs: 2 * hour,
      },
      nowMs,
      activeNames: new Set(["active.png"]),
      hasOpenHandles: async () => false,
    });

    expect(new Set(res.removedPaths)).toEqual(new Set([oldExpired, oldOverBudget]));
    await expect(NodeFSP.access(activeProtected)).resolves.toBeUndefined();
    await expect(NodeFSP.access(freshProtected)).resolves.toBeUndefined();
  });

  it("prunes worktree .solla-cache safely while skipping symlinks and open handles", async () => {
    const worktree = await makeTempDir("vibe-wt-solla-cache-");
    const cacheDir = NodePath.join(worktree, ".solla-cache");
    await NodeFSP.mkdir(NodePath.join(cacheDir, "build"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(cacheDir, "build", "artifact.bin"), "x".repeat(512));

    const busy = await pruneWorktreeSollaCache(worktree, {
      hasOpenHandles: async () => true,
    });
    expect(busy).toEqual({ removed: false, reclaimedBytes: 0, skippedReason: "open-handles" });

    const pruned = await pruneWorktreeSollaCache(worktree, {
      hasOpenHandles: async () => false,
    });
    expect(pruned.removed).toBe(true);
    expect(pruned.reclaimedBytes).toBeGreaterThanOrEqual(512);
    await expect(NodeFSP.access(cacheDir)).rejects.toThrow();

    // Symlinked .solla-cache must never be traversed or deleted.
    const outside = await makeTempDir("vibe-outside-target-");
    await NodeFSP.writeFile(NodePath.join(outside, "keep.txt"), "keep", "utf8");
    await NodeFSP.symlink(outside, cacheDir);
    const symlinkRes = await pruneWorktreeSollaCache(worktree, {
      hasOpenHandles: async () => false,
    });
    expect(symlinkRes).toEqual({ removed: false, reclaimedBytes: 0, skippedReason: "symlink" });
    expect(await NodeFSP.readFile(NodePath.join(outside, "keep.txt"), "utf8")).toBe("keep");
  });

  it("retires external per-worktree caches only for inactive worktrees inside canonical cache root", async () => {
    const homeDir = await makeTempDir("vibe-ext-cache-home-");
    const rules = resolveDefaultExternalWorktreeCacheRules({ homeDir, platform: "darwin" });
    expect(rules.length).toBeGreaterThan(0);
    const rule = rules[0]!;
    await NodeFSP.mkdir(rule.cacheRoot, { recursive: true });

    const retiredWt = "/tmp/worktrees/demo-retired";
    const activeWt = "/tmp/worktrees/demo-active";
    const retiredEntry = rule.entryNameForWorktree(retiredWt)!;
    const activeEntry = rule.entryNameForWorktree(activeWt)!;
    const retiredDir = NodePath.join(rule.cacheRoot, retiredEntry);
    const activeDir = NodePath.join(rule.cacheRoot, activeEntry);
    await NodeFSP.mkdir(retiredDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(retiredDir, "shader.bin"), "a".repeat(300));
    await NodeFSP.mkdir(activeDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(activeDir, "shader.bin"), "b".repeat(300));

    // Active worktree cache must never be retired.
    const skipActive = await retireExternalWorktreeCaches({
      worktreePath: activeWt,
      rules,
      activeWorktreePaths: new Set([activeWt]),
      platform: "darwin",
      hasOpenHandles: async () => false,
    });
    expect(skipActive.removedPaths).toEqual([]);
    await expect(NodeFSP.access(activeDir)).resolves.toBeUndefined();

    // Retired worktree cache is safely reclaimed while sibling active cache remains intact.
    const retired = await retireExternalWorktreeCaches({
      worktreePath: retiredWt,
      rules,
      activeWorktreePaths: new Set([activeWt]),
      platform: "darwin",
      hasOpenHandles: async () => false,
    });
    expect(retired.removedPaths.length).toBe(1);
    expect(retired.reclaimedBytes).toBeGreaterThanOrEqual(300);
    await expect(NodeFSP.access(retiredDir)).rejects.toThrow();
    await expect(NodeFSP.access(activeDir)).resolves.toBeUndefined();

    // Symlinked cache entry must be skipped and target preserved.
    const outside = await makeTempDir("vibe-ext-outside-");
    await NodeFSP.writeFile(NodePath.join(outside, "safe.txt"), "safe", "utf8");
    await NodeFSP.symlink(outside, retiredDir);
    const symlinkSkip = await retireExternalWorktreeCaches({
      worktreePath: retiredWt,
      rules,
      activeWorktreePaths: new Set([activeWt]),
      platform: "darwin",
      hasOpenHandles: async () => false,
    });
    expect(symlinkSkip.removedPaths).toEqual([]);
    expect(symlinkSkip.skippedPaths.length).toBe(1);
    expect(await NodeFSP.readFile(NodePath.join(outside, "safe.txt"), "utf8")).toBe("safe");
  });

  it("sweeps aged orphaned external caches while preserving active checkouts, fresh caches, open handles, and symlinks", async () => {
    const homeDir = await makeTempDir("vibe-ext-sweep-home-");
    const rules = resolveDefaultExternalWorktreeCacheRules({ homeDir, platform: "darwin" });
    const rule = rules[0]!;
    await NodeFSP.mkdir(rule.cacheRoot, { recursive: true });

    const nowMs = Date.now();
    const hour = 60 * 60 * 1_000;
    const activeMain = await makeTempDir("vibe-active-main-");
    const activeEntry = rule.entryNameForWorktree(activeMain)!;
    const orphanAgedEntry = "0000000000000001";
    const orphanFreshEntry = "0000000000000002";
    const orphanBusyEntry = "0000000000000003";
    const orphanLinkEntry = "0000000000000004";

    const activeDir = NodePath.join(rule.cacheRoot, activeEntry);
    const agedDir = NodePath.join(rule.cacheRoot, orphanAgedEntry);
    const freshDir = NodePath.join(rule.cacheRoot, orphanFreshEntry);
    const busyDir = NodePath.join(rule.cacheRoot, orphanBusyEntry);
    const linkDir = NodePath.join(rule.cacheRoot, orphanLinkEntry);
    const outside = await makeTempDir("vibe-ext-sweep-outside-");

    for (const dir of [activeDir, agedDir, freshDir, busyDir]) {
      await NodeFSP.mkdir(dir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(dir, "cache.bin"), "z".repeat(400));
    }
    await NodeFSP.writeFile(NodePath.join(outside, "keep.txt"), "keep", "utf8");
    await NodeFSP.symlink(outside, linkDir);

    const oldTime = new Date(nowMs - 3 * hour);
    for (const dir of [activeDir, agedDir, busyDir]) {
      await NodeFSP.utimes(NodePath.join(dir, "cache.bin"), oldTime, oldTime);
      await NodeFSP.utimes(dir, oldTime, oldTime);
    }

    const canonicalAgedDir = await NodeFSP.realpath(agedDir);
    const swept = await sweepOrphanedExternalWorktreeCaches({
      rules,
      activeWorktreePaths: new Set([activeMain]),
      minAgeMs: hour,
      nowMs,
      platform: "darwin",
      hasOpenHandles: async (dir) => dir.endsWith(orphanBusyEntry),
    });

    expect(swept.removedPaths).toEqual([canonicalAgedDir]);
    expect(swept.reclaimedBytes).toBeGreaterThanOrEqual(400);
    await expect(NodeFSP.access(agedDir)).rejects.toThrow();
    await expect(NodeFSP.access(activeDir)).resolves.toBeUndefined();
    await expect(NodeFSP.access(freshDir)).resolves.toBeUndefined();
    await expect(NodeFSP.access(busyDir)).resolves.toBeUndefined();
    expect(await NodeFSP.readFile(NodePath.join(outside, "keep.txt"), "utf8")).toBe("keep");
  });
});
