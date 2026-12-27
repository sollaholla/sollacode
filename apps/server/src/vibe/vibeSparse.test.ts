// @effect-diagnostics nodeBuiltinImport:off - Real isolated linked Git checkouts.
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeChildProcess from "node:child_process";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { driveOf, listSpacePromises, openSpaceClaim } from "./spacePromises.ts";
import type { VibeGitRunner } from "./vibeGit.ts";
import {
  checkFiles,
  manageSparse,
  managedPath,
  journalPath,
  readJournal,
  pendingSparseItems,
  rejectReparse,
} from "./vibeSparse.ts";
import { storagePolicy } from "./vibeStoragePolicy.ts";

it("normalizes Windows drive and long paths and rejects siblings, traversal and streams", () => {
  const root = "C:\\Managed";
  expect(managedPath(root, "\\\\?\\c:\\MANAGED\\repo\\" + "a".repeat(240))).toBe(true);
  for (const bad of [
    "D:\\Managed\\repo\\a",
    "C:\\Managed2\\repo\\a",
    "C:\\Managed\\..\\repo\\a",
    "C:\\Managed\\repo\\a:stream",
  ])
    expect(managedPath(root, bad)).toBe(false);
});
it.runIf(NodePath.sep === "\\")(
  "detects Windows reparse attributes independently of lstat",
  async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-reparse-"));
    try {
      const folder = NodePath.join(root, "ordinary");
      const junction = NodePath.join(root, "junction");
      NodeFS.mkdirSync(folder);
      NodeFS.symlinkSync(folder, junction, "junction");
      await expect(rejectReparse([folder])).resolves.toBeUndefined();
      await expect(rejectReparse([folder, junction])).rejects.toThrow();
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);
it("never accepts patterns or traversal from configuration", () => {
  for (const path of [
    "../assets",
    "/assets",
    "A/**",
    ".git",
    "a\n!/*",
    "NUL",
    "a\\b",
    "a:stream",
  ]) {
    expect(
      storagePolicy(
        "demo",
        JSON.stringify({
          demo: {
            reserveBytes: 1,
            sparse: { repository: process.cwd(), thresholdBytes: 1, drop: [path] },
          },
        }),
      ),
    ).toBe("invalid");
  }
  expect(storagePolicy("demo", "{}")).toBeNull();
});

it.effect(
  "preserves local files, evidence, shared config and other checkouts across retention and restart",
  () =>
    Effect.gen(function* () {
      const stateDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sparse-")),
      );
      const root = NodePath.join(stateDir, "repo"),
        worktreesDir = NodePath.join(stateDir, "managed"),
        path = NodePath.join(worktreesDir, "repo", "vibe-demo");
      const command = (cwd: string, args: readonly string[], input?: string) => {
        const r = NodeChildProcess.spawnSync("git", args, { cwd, input, encoding: "utf8" });
        return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
      };
      const git: VibeGitRunner = {
        run: (cwd, args, options) => Effect.sync(() => command(cwd, args, options?.stdin)),
        createWorktree: () => Effect.die("unused"),
      };
      const run = (...args: string[]) => {
        const r = command(root, args);
        expect(r.exitCode, r.stderr).toBe(0);
        return r.stdout.trim();
      };
      try {
        NodeFS.mkdirSync(NodePath.join(root, "assets", "pics"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(root, "assets", "proof.png"), "proof");
        NodeFS.writeFileSync(NodePath.join(root, "assets", "pics", "second.png"), "second");
        NodeFS.writeFileSync(NodePath.join(root, "assets", "data.bin"), "data");
        NodeFS.writeFileSync(NodePath.join(root, "code"), "code");
        NodeFS.writeFileSync(NodePath.join(root, ".gitignore"), "*.tmp\n");
        run("init", "-b", "main");
        run("add", ".");
        run(
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--no-gpg-sign",
          "-m",
          "seed",
        );
        const merged = run("rev-parse", "HEAD");
        run("worktree", "add", "-b", "vibe/demo", path);
        const t = {
          stateDir,
          worktreesDir,
          root,
          path,
          branch: "vibe/demo",
          base: "main",
          merged,
          itemId: "item",
        };
        const policy = {
          reserveBytes: 1,
          sparse: { repository: root, thresholdBytes: 1, drop: ["assets"] },
        };
        const manage = (
          action: "retain" | "restore" | "probe" = "retain",
          target = t,
          confirm = true,
          config: typeof policy | null = policy,
          reserve = 1,
        ) =>
          manageSparse(
            git,
            target,
            config,
            reserve,
            action,
            "_assets/proof.png_ and **[capture](assets/pics/second.png)**",
            Effect.succeed(confirm),
          );
        expect((yield* manage("retain", t, true, null)).kind).toBe("full");
        expect((yield* manage()).message).toContain("extensions");
        run("config", "extensions.worktreeConfig", "true");
        const shared = NodeFS.readFileSync(NodePath.join(root, ".git", "config"));
        const asset = NodePath.join(path, "assets", "data.bin");
        const evidence = NodePath.join(path, "assets", "proof.png");
        const stamp = NodeFS.statSync(evidence).mtimeMs;
        NodeFS.writeFileSync(NodePath.join(path, "assets", "local.tmp"), "ignored");
        NodeFS.writeFileSync(NodePath.join(path, "assets", "notes"), "untracked");
        NodeFS.writeFileSync(asset, "edit");
        expect((yield* manage()).message).toContain("Dirty");
        NodeFS.writeFileSync(asset, "data");
        expect((yield* manage("retain", { ...t, merged: "0".repeat(40) })).message).toContain(
          "Unmerged",
        );
        expect((yield* manage("retain", { ...t, path: root })).message).toContain("Outside");
        const link = path + "-link";
        NodeFS.symlinkSync(path, link, "junction");
        expect((yield* manage("retain", { ...t, path: link })).message).toContain("Linked");
        run("worktree", "lock", path);
        expect((yield* manage()).message).toContain("Pinned");
        run("worktree", "unlock", path);
        expect((yield* manage("retain", t, false)).message).toContain("ownership");
        expect(NodeFS.existsSync(asset)).toBe(true);
        let claims = 0;
        const claimed = yield* manageSparse(
          git,
          t,
          policy,
          1,
          "retain",
          "_assets/proof.png_",
          Effect.sync(() => ++claims === 1),
        );
        expect(claimed.message).toContain("ownership");
        expect(claims).toBe(2);
        expect(NodeFS.existsSync(asset)).toBe(true);
        const lateLock = yield* manageSparse(
          git,
          t,
          policy,
          1,
          "retain",
          "_assets/proof.png_",
          Effect.sync(() => {
            run("worktree", "lock", path);
            return true;
          }),
        );
        expect(lateLock.message).toContain("Pinned");
        yield* Effect.logInfo("C4 late changes", {
          claimChecks: claims,
          ownership: claimed.message,
          metadata: lateLock.message,
        });
        expect(NodeFS.existsSync(journalPath(stateDir, t.itemId, path))).toBe(false);
        run("worktree", "unlock", path);
        const kept = yield* manage();
        expect(kept.kind, kept.message).toBe("retained");
        expect(NodeFS.existsSync(asset)).toBe(false);
        expect(NodeFS.readFileSync(evidence, "utf8")).toBe("proof");
        expect(NodeFS.statSync(evidence).mtimeMs).toBe(stamp);
        expect(
          NodeFS.readFileSync(NodePath.join(path, "assets", "pics", "second.png"), "utf8"),
        ).toBe("second");
        expect(NodeFS.readFileSync(NodePath.join(path, "assets", "local.tmp"), "utf8")).toBe(
          "ignored",
        );
        expect(NodeFS.readFileSync(NodePath.join(path, "assets", "notes"), "utf8")).toBe(
          "untracked",
        );
        expect(NodeFS.readFileSync(NodePath.join(root, "assets", "data.bin"), "utf8")).toBe("data");
        expect(NodeFS.readFileSync(NodePath.join(path, "code"), "utf8")).toBe("code");
        expect(NodeFS.readFileSync(NodePath.join(root, ".git", "config"))).toEqual(shared);
        const log = journalPath(stateDir, t.itemId, t.path);
        const journal = yield* Effect.promise(() => readJournal(log));
        expect(journal?.files).toEqual(["assets/data.bin"]);
        yield* Effect.logInfo("C3 retained evidence and local files", {
          dropped: journal?.files,
          proofTimestampUnchanged: NodeFS.statSync(evidence).mtimeMs === stamp,
        });
        expect((yield* manage("restore", t, true, null, Number.MAX_SAFE_INTEGER)).kind).toBe(
          "low-disk",
        );
        const drive = yield* Effect.promise(() => driveOf(path));
        const other = openSpaceClaim();
        other.take(drive, 2 ** 52);
        for (const action of ["probe", "restore"] as const) {
          const waiting = yield* manage(action, t, true, null);
          expect(waiting.kind).toBe("low-disk");
          expect(waiting.message).toContain("Another checkout that is still being created");
        }
        other.release();
        expect((yield* manage("probe", t, true, null)).kind).toBe("full");
        expect(listSpacePromises(drive)()).toBe(0);
        // A real restore holds its room while it works, here until it is told to stop.
        let held = 0;
        const stopped = yield* manageSparse(
          git,
          t,
          null,
          1,
          "restore",
          "",
          Effect.sync(() => {
            held = listSpacePromises(drive)();
            return false;
          }),
        );
        expect(stopped.message).toContain("ownership");
        expect(held).toBe(journal!.bytes + 256 * 1024 ** 2);
        expect(listSpacePromises(drive)()).toBe(0);
        const saveIdentity = (identity: string) =>
          NodeFS.writeFileSync(log, JSON.stringify({ ...journal, identity }));
        // Another inode is another checkout; a new device number is only a restart.
        saveIdentity(journal!.identity.replace(/^(\d+):\d+/u, "$1:1"));
        expect((yield* manage("restore", t, true, null)).message).toContain("Checkout changed");
        saveIdentity(journal!.identity.replace(/(?<=^|\/)\d+:/gu, "999999:"));
        const restored = yield* manage("restore", t, true, null);
        expect(restored.kind, restored.message).toBe("full");
        expect(NodeFS.readFileSync(asset, "utf8")).toBe("data");
        // Main's removal refuses either leftover, so a restore must not leave them.
        const admin = NodePath.join(root, ".git", "worktrees", "vibe-demo");
        const worktreeConfig = NodePath.join(admin, "config.worktree");
        expect(NodeFS.existsSync(worktreeConfig)).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(admin, "info"))).toBe(false);
        expect(command(path, ["config", "--worktree", "demo.owner", "kept"]).exitCode).toBe(0);
        expect((yield* manage()).message).toContain("Existing worktree config");
        expect(NodeFS.readFileSync(asset, "utf8")).toBe("data");
        NodeFS.unlinkSync(worktreeConfig);
        expect((yield* manage()).kind).toBe("retained");
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        NodeFS.writeFileSync(log, JSON.stringify({ ...journal, phase: "applying" }));
        expect(yield* Effect.promise(() => pendingSparseItems(stateDir))).toEqual([t.itemId]);
        expect((yield* manage()).kind).toBe("full");
        expect(NodeFS.existsSync(log)).toBe(false);
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        NodeFS.writeFileSync(log, JSON.stringify({ ...journal, phase: "applying" }));
        NodeFS.unlinkSync(asset);
        const interrupted = yield* manage();
        expect(interrupted.kind, interrupted.message).toBe("full");
        yield* Effect.logInfo("C6 interrupted before index commit", {
          recovery: interrupted.kind,
          journalRemaining: NodeFS.existsSync(log),
        });
        expect(NodeFS.readFileSync(asset, "utf8")).toBe("data");
        expect(NodeFS.existsSync(worktreeConfig)).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(admin, "info"))).toBe(false);
      } finally {
        NodeFS.rmSync(stateDir, { recursive: true, force: true });
      }
    }),
  30000,
);

it("C4 traces ancestor checks and never probes a leaf through an external link", async () => {
  const dir = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sparse-trace-")),
  );
  try {
    const path = NodePath.join(dir, "managed");
    const external = NodePath.join(dir, "external");
    NodeFS.mkdirSync(path);
    NodeFS.mkdirSync(external);
    NodeFS.writeFileSync(NodePath.join(external, "proof.png"), "external");
    NodeFS.symlinkSync(external, NodePath.join(path, "assets"), "junction");
    for (const mode of ["present", "absent", "recover"] as const) {
      const probes: string[] = [];
      await expect(
        checkFiles({ path }, ["assets/proof.png", "assets/deeper/leaf"], mode, (entry) => {
          probes.push(NodePath.relative(path, entry));
          return NodeFSP.lstat(entry);
        }),
      ).rejects.toThrow("Unsafe tracked path");
      expect(probes).toEqual(["assets"]);
    }
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
