// @effect-diagnostics nodeBuiltinImport:off - Builds throwaway git repositories on disk.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { afterEach, beforeEach, describe, it, vi } from "vite-plus/test";

import {
  clearSpacePromises,
  driveOf,
  listSpacePromises,
  openSpaceClaim,
} from "../spacePromises.ts";
import { isWindows, sha256Hex } from "./files.ts";
import {
  type ReceiptCommits,
  type ReceiptStore,
  type VerificationReceipt,
  openReceiptStore,
  MAX_STORE_FILES,
  listReceipts,
  pruneReceipts,
  readReceipt,
  receiptProves,
  saveReceipt,
  storeArtifact,
} from "./receipts.ts";
import { removeRunFolder } from "./removal.ts";
import { collectResults } from "./runner.ts";
import { prepareRunDirectories, runLayout } from "./sandbox.ts";
import {
  GitUnanswered,
  type ObjectSource,
  ObjectStore,
  SnapshotRefused,
  changedPaths,
  git as runGit,
  redactPaths,
  gitArgs,
  gitEnv,
  openObjectStore,
  runnerGitDirectory,
  checkDiskBudget,
  createCommitTreeReader,
  openObjectBatch,
  planSnapshot,
  readVerifiedObjects,
  resolveCommit,
  writeSnapshot,
} from "./snapshot.ts";

const limits = { maxFiles: 1000, maxSnapshotBytes: 10 * 1024 * 1024 };

// The real git binary behind the one on PATH, pinned the way an owner pins it.
// Git for Windows keeps its DLLs beside mingw64\bin\git.exe, not libexec's copy.
const execPath = NodeChildProcess.execFileSync("git", ["--exec-path"]).toString().trim();
const gitPath = NodeFS.realpathSync(
  isWindows
    ? NodePath.resolve(execPath, "..", "..", "bin", "git.exe")
    : NodePath.join(execPath, "git"),
);
const pinnedGit = { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) };
const source = () => ({ repositoryRoot: repo, git: pinnedGit });

let root: string;
let repo: string;
const git = (...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd: repo,
    env: {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      // Git for Windows refuses `\\.\nul` (os.devNull there) but accepts `NUL`.
      GIT_CONFIG_GLOBAL: isWindows ? "NUL" : NodeOS.devNull,
      GIT_AUTHOR_NAME: "Example",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Example",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    },
  })
    .toString("utf8")
    .trim();
const write = (path: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, path)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(repo, path), text);
};
/** Commits the index; `stage` first adds the working tree, which crafted entries must skip. */
const commit = (stage = true) => {
  if (stage) git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "change");
  return git("rev-parse", "HEAD");
};
const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  NodeAssert.ok(error instanceof SnapshotRefused, String(error));
  return error.reason;
};

/**
 * Writes a pack holding one object, `oid`, stored as a delta against itself,
 * with a matching version 2 index. Git cannot resolve its type.
 */
function writeSelfDeltaPack(directory: string, oid: string) {
  const raw = Buffer.from(oid, "hex");
  const delta = Buffer.from([1, 1, 1, 0x78]);
  const entry = Buffer.concat([
    Buffer.from([(7 << 4) | delta.length]),
    raw,
    NodeZlib.deflateSync(delta),
  ]);
  const head = Buffer.alloc(12);
  head.write("PACK");
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(1, 8);
  const body = Buffer.concat([head, entry]);
  const packSum = NodeCrypto.createHash("sha1").update(body).digest();
  let crc = ~0;
  for (const byte of entry) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  const fanout = Buffer.alloc(1024);
  for (let index = 0; index < 256; index++)
    fanout.writeUInt32BE(index >= raw[0]! ? 1 : 0, index * 4);
  const words = Buffer.alloc(8);
  words.writeUInt32BE(~crc >>> 0, 0);
  words.writeUInt32BE(12, 4);
  const index = Buffer.concat([
    Buffer.from([0xff, 0x74, 0x4f, 0x63, 0, 0, 0, 2]),
    fanout,
    raw,
    words,
    packSum,
  ]);
  const name = NodePath.join(directory, `pack-${packSum.toString("hex")}`);
  NodeFS.mkdirSync(directory, { recursive: true });
  NodeFS.writeFileSync(`${name}.pack`, Buffer.concat([body, packSum]));
  NodeFS.writeFileSync(
    `${name}.idx`,
    Buffer.concat([index, NodeCrypto.createHash("sha1").update(index).digest()]),
  );
}

/** A pinned stand-in for git: a shell script, hashed like the real one. */
const pinnedScript = (name: string, body: string, mode = 0o755) => {
  const path = NodePath.join(root, name);
  NodeFS.writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode });
  return { ...source(), git: { path, sha256: sha256Hex(NodeFS.readFileSync(path)) } };
};

/**
 * Creates an empty file in a separate process. On Windows this test process
 * must never hand such a name to libuv itself.
 */
const createOutOfProcess = (directory: string, name: string) =>
  NodeChildProcess.execFileSync(process.execPath, [
    "-e",
    "require('node:fs').writeFileSync(require('node:path').join(process.argv[1], Buffer.from(process.argv[2], 'hex').toString('utf8')), '')",
    "--",
    directory,
    Buffer.from(name, "utf8").toString("hex"),
  ]);

beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "verification-snapshot-"));
  repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(repo);
  git("init", "-q");
});
afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

describe("snapshots", () => {
  it("writes exactly the committed bytes, never the working tree", async () => {
    write("src/app.py", "print('committed')\n");
    write("tools/run", "#!/usr/bin/env python3\n");
    NodeFS.chmodSync(NodePath.join(repo, "tools/run"), 0o755);
    write(".gitattributes", "*.py filter=example export-ignore\n");
    const sha = commit();
    // Uncommitted and ignored edits never reach a snapshot.
    write("src/app.py", "print('edited')\n");
    write("untracked.txt", "x");
    const identity = await resolveCommit(source(), sha);
    NodeAssert.equal(identity.tree, git("rev-parse", `${sha}^{tree}`));
    const plan = await planSnapshot(source(), identity, undefined, limits);
    const out = NodePath.join(root, "out");
    NodeFS.mkdirSync(out);
    const claim = openSpaceClaim();
    checkDiskBudget(out, plan, 0, { drive: await driveOf(out), claim });
    claim.release();
    await writeSnapshot(source(), identity, plan, out);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(out, "src/app.py"), "utf8"),
      "print('committed')\n",
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(out, "untracked.txt")), false);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(out, ".git")), false);
    if (NodeOS.userInfo().uid >= 0)
      NodeAssert.equal(NodeFS.statSync(NodePath.join(out, "tools/run")).mode & 0o111, 0o111);
  });

  it("copies only the owner's include roots and says so", async () => {
    write("Packages/a.txt", "a");
    write("Assets/huge.bin", "b".repeat(1000));
    const identity = await resolveCommit(source(), commit());
    const plan = await planSnapshot(source(), identity, ["Packages"], limits);
    NodeAssert.deepEqual(plan.roots, ["Packages"]);
    NodeAssert.deepEqual(
      plan.entries.map((entry) => entry.path),
      ["Packages/a.txt"],
    );
    NodeAssert.match(
      await refusal(planSnapshot(source(), identity, ["Missing"], limits)),
      /include root/u,
    );
  });

  it("refuses links, submodules, colliding names and oversized trees before writing", async () => {
    write("a.txt", "a");
    NodeFS.symlinkSync("/etc/hosts", NodePath.join(repo, "link"));
    const linked = await resolveCommit(source(), commit());
    NodeAssert.match(
      await refusal(planSnapshot(source(), linked, undefined, limits)),
      /symbolic link/u,
    );
    git("rm", "-q", "--cached", "link");
    NodeFS.rmSync(NodePath.join(repo, "link"));
    const blob = NodeChildProcess.execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      input: "x",
    })
      .toString("utf8")
      .trim();
    git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD")},vendor/sub`);
    const submodule = await resolveCommit(source(), commit(false));
    NodeAssert.match(
      await refusal(planSnapshot(source(), submodule, undefined, limits)),
      /submodule/u,
    );
    git("rm", "-q", "--cached", "vendor/sub");
    git("update-index", "--add", "--cacheinfo", `100644,${blob},Readme.md`);
    git("update-index", "--add", "--cacheinfo", `100644,${blob},README.md`);
    const colliding = await resolveCommit(source(), commit(false));
    NodeAssert.match(
      await refusal(planSnapshot(source(), colliding, undefined, limits)),
      /colliding/u,
    );
    git("rm", "-q", "--cached", "README.md");
    const small = await resolveCommit(source(), commit(false));
    NodeAssert.match(
      await refusal(
        planSnapshot(source(), small, undefined, { maxFiles: 1, maxSnapshotBytes: 1e6 }),
      ),
      /too many files/u,
    );
    NodeAssert.match(
      await refusal(
        planSnapshot(source(), small, undefined, { maxFiles: 100, maxSnapshotBytes: 0 }),
      ),
      /larger than its limit/u,
    );
    const plan = await planSnapshot(source(), small, undefined, limits);
    const space = { drive: await driveOf(root), claim: openSpaceClaim() };
    NodeAssert.throws(
      () => checkDiskBudget(root, plan, Number.MAX_SAFE_INTEGER, space),
      /not enough free disk space \(need [\d.]+ GiB, have [\d.]+ GiB\)/u,
    );
    NodeAssert.equal(listSpacePromises(space.drive)(), 0);
  });

  it("counts what other checkouts still have to write, and keeps its own room from them", async () => {
    write("a.bin", "a".repeat(3000));
    const identity = await resolveCommit(source(), commit());
    const plan = await planSnapshot(source(), identity, undefined, limits);
    const drive = await driveOf(root);
    const claim = openSpaceClaim();
    const other = openSpaceClaim();
    const moreThanAnyDrive = 2 ** 52;
    try {
      other.take("another drive", moreThanAnyDrive);
      checkDiskBudget(root, plan, 0, { drive, claim });
      const promised = listSpacePromises(drive)();
      NodeAssert.ok(promised > plan.bytes, String(promised));

      other.take(drive, moreThanAnyDrive);
      const late = { drive, claim: openSpaceClaim() };
      NodeAssert.throws(
        () => checkDiskBudget(root, plan, 0, late),
        /not enough free disk space \(need .* GiB, have .* GiB, but another checkout that is still being created needs .* GiB of it\)/u,
      );
      other.release();
      NodeAssert.equal(listSpacePromises(drive)(), promised);
      checkDiskBudget(root, plan, 0, late);
      late.claim.release();
    } finally {
      clearSpacePromises();
    }
  });

  it("materializes intra-repo file symlinks, skips intra-repo directory/dangling links and ad-hoc submodules, and still refuses escaping symlinks", async () => {
    write("AGENTS.md", "repo instructions\n");
    write(".agents/skills/demo.md", "skill\n");
    NodeFS.symlinkSync("AGENTS.md", NodePath.join(repo, "CLAUDE.md"));
    NodeFS.mkdirSync(NodePath.join(repo, ".claude"), { recursive: true });
    NodeFS.symlinkSync("../.agents/skills", NodePath.join(repo, ".claude", "skills"));
    const clean = await resolveCommit(source(), commit());
    const plan = await planSnapshot(source(), clean, undefined, limits);
    NodeAssert.ok(plan.entries.some((entry) => entry.path === "CLAUDE.md"));
    NodeAssert.ok(!plan.entries.some((entry) => entry.path === ".claude/skills"));
    const out = NodePath.join(root, "materialized");
    NodeFS.mkdirSync(out, { mode: 0o700 });
    await writeSnapshot(source(), clean, plan, out);
    NodeAssert.equal(NodeFS.lstatSync(NodePath.join(out, "CLAUDE.md")).isSymbolicLink(), false);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(out, "CLAUDE.md"), "utf8"),
      "repo instructions\n",
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(out, ".claude", "skills")), false);

    // A symlink with a relative escape outside the repository is still refused.
    NodeFS.symlinkSync("../outside.txt", NodePath.join(repo, "escape.md"));
    const escaping = await resolveCommit(source(), commit());
    NodeAssert.match(
      await refusal(planSnapshot(source(), escaping, undefined, limits)),
      /symbolic link/u,
    );
    git("rm", "-q", "--cached", "escape.md");
    NodeFS.rmSync(NodePath.join(repo, "escape.md"));

    // A dangling intra-repo symlink (including a trailing newline in the target blob) is skipped.
    const trailingNewlineLink = NodeChildProcess.execFileSync(
      "git",
      ["hash-object", "-w", "--stdin"],
      { cwd: repo, input: "AGENTS.md\n" },
    )
      .toString("utf8")
      .trim();
    git("update-index", "--add", "--cacheinfo", `120000,${trailingNewlineLink},CLAUDE.md`);
    git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD")},vendor/sub`);
    const withSubmodule = await resolveCommit(source(), commit(false));
    // Default strict mode still refuses submodules.
    NodeAssert.match(
      await refusal(planSnapshot(source(), withSubmodule, undefined, limits)),
      /submodule/u,
    );
    // Ad-hoc mode skips submodules and dangling intra-repo links cleanly.
    const adHocPlan = await planSnapshot(source(), withSubmodule, undefined, limits, undefined, {
      skipSubmodules: true,
    });
    NodeAssert.ok(adHocPlan.entries.some((entry) => entry.path === "AGENTS.md"));
    NodeAssert.ok(!adHocPlan.entries.some((entry) => entry.path === "CLAUDE.md"));
    NodeAssert.ok(!adHocPlan.entries.some((entry) => entry.path === "vendor/sub"));
  });

  it("refuses unsafe paths a commit can carry", async () => {
    const blob = NodeChildProcess.execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      input: "x",
    })
      .toString("utf8")
      .trim();
    git("update-index", "--add", "--cacheinfo", `100644,${blob},.solla-verify/output/summary.json`);
    const reserved = await resolveCommit(source(), commit(false));
    NodeAssert.match(
      await refusal(planSnapshot(source(), reserved, undefined, limits)),
      /unsafe path/u,
    );
  });

  it("keeps committed names byte for byte, including a leading BOM", async () => {
    const blob = NodeChildProcess.execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      input: "x",
    })
      .toString()
      .trim();
    git("update-index", "--add", "--cacheinfo", `100644,${blob},\uFEFFapp.py`);
    const identity = await resolveCommit(source(), commit(false));
    const plan = await planSnapshot(source(), identity, undefined, limits);
    NodeAssert.deepEqual(
      plan.entries.map((entry) => entry.path),
      ["\uFEFFapp.py"],
    );
  });

  it("refuses abbreviated, unknown or symbolic commits", async () => {
    write("a.txt", "a");
    const sha = commit();
    for (const bad of [sha.slice(0, 12), "HEAD", "main", "f".repeat(40)])
      await refusal(resolveCommit(source(), bad));
  });

  it("refuses content that does not match its blob id", async () => {
    write("a.txt", "honest");
    const identity = await resolveCommit(source(), commit());
    const plan = await planSnapshot(source(), identity, undefined, limits);
    const forged = {
      ...plan,
      entries: plan.entries.map((entry) => ({ ...entry, oid: "0".repeat(entry.oid.length) })),
    };
    const out = NodePath.join(root, "out");
    NodeFS.mkdirSync(out);
    await refusal(writeSnapshot(source(), identity, forged, out));
  });

  it("refuses a tree object rewritten in place under its original id", async () => {
    write("src/app.py", "honest\n");
    const identity = await resolveCommit(source(), commit());
    const subtree = git("rev-parse", `${identity.commit}:src`);
    // A second tree with different content, whose loose file then replaces the first one's.
    write("src/app.py", "swapped\n");
    const other = git("rev-parse", `${commit()}:src`);
    const loose = (oid: string) =>
      NodePath.join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2));
    NodeFS.chmodSync(loose(subtree), 0o644);
    NodeFS.copyFileSync(loose(other), loose(subtree));
    NodeAssert.match(
      await refusal(planSnapshot(source(), identity, undefined, limits)),
      /does not match its id/u,
    );
  });

  it("never reads the repository's own git config", async () => {
    write("a.txt", "a");
    const sha = commit();
    // Settings git would refuse or follow (a future format, an include) are not read at all.
    NodeFS.appendFileSync(
      NodePath.join(repo, ".git", "config"),
      "[core]\n\trepositoryformatversion = 99\n[include]\n\tpath = /nonexistent/config\n",
    );
    const identity = await resolveCommit(source(), sha);
    NodeAssert.equal(
      (await planSnapshot(source(), identity, undefined, limits)).entries[0]?.path,
      "a.txt",
    );
    NodeAssert.deepEqual(await changedPaths(source(), sha, sha, 10), {
      paths: [],
      truncated: false,
    });
  });

  it("refuses alternate object stores", async () => {
    write("a.txt", "a");
    const sha = commit();
    NodeFS.mkdirSync(NodePath.join(repo, ".git", "objects", "info"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(repo, ".git", "objects", "info", "alternates"),
      "/elsewhere\n",
    );
    NodeAssert.match(await refusal(resolveCommit(source(), sha)), /alternate object stores/u);
  });

  it.skipIf(NodePath.sep !== "/")("refuses links inside the object store", async () => {
    write("a.txt", "a");
    const sha = commit();
    const outside = NodePath.join(root, "share");
    NodeFS.mkdirSync(outside);
    NodeFS.symlinkSync(outside, NodePath.join(repo, ".git", "objects", "zz"));
    NodeAssert.match(await refusal(resolveCommit(source(), sha)), /link or special file/u);
  });

  it("gives host git only its own folder and the system folders on PATH", () => {
    const source = { git: "C:/Tools/Git/mingw64/bin/git.exe", gitDir: "C:/g", objects: "C:/o" };
    const windows = gitEnv(source, 1024, true);
    NodeAssert.deepEqual(windows.PATH?.split(";").slice(0, 1), ["C:/Tools/Git/mingw64/bin"]);
    NodeAssert.equal(windows.PATH?.split(";").length, 3);
    NodeAssert.equal(gitEnv(source, 1024, false).PATH, "/usr/bin:/bin");
    for (const env of [windows, gitEnv(source, 1024, false)])
      NodeAssert.ok(!String(env.PATH).includes(process.env.PATH ?? "\u0000"));
  });

  it("never hands git a device path for its config or hooks", () => {
    // Git for Windows exits 128 on `\\.\nul`, the value of os.devNull there.
    const source = { git: "C:/Tools/Git/mingw64/bin/git.exe", gitDir: "C:/g", objects: "C:/o" };
    for (const windows of [true, false]) {
      const env = gitEnv(source, 1024, windows);
      NodeAssert.equal(env.GIT_CONFIG_GLOBAL, NodePath.join("C:/g", "empty-config"));
      NodeAssert.ok(!JSON.stringify(env).toLowerCase().includes("nul"));
    }
    const args = gitArgs("C:/g", ["--version"]);
    NodeAssert.ok(args.includes("core.hooksPath=" + NodePath.join("C:/g", "no-hooks")));
    NodeAssert.ok(!args.some((arg) => arg.includes(NodeOS.devNull)));
  });

  it("keeps git's empty config and hooks inside its private directory, and real git runs there", () => {
    const gitDir = runnerGitDirectory("sha1");
    try {
      NodeAssert.equal(NodeFS.readFileSync(NodePath.join(gitDir, "empty-config"), "utf8"), "");
      NodeAssert.equal(NodeFS.readdirSync(NodePath.join(gitDir, "no-hooks")).length, 0);
      const run = (args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync(pinnedGit.path, gitArgs(gitDir, args), {
          cwd: gitDir,
          env: gitEnv(
            { git: pinnedGit.path, gitDir, objects: NodePath.join(repo, ".git", "objects") },
            64 * 1024 * 1024,
          ),
        }).toString();
      NodeAssert.match(run(["--version"]), /^git version \d+\.\d+/u);
      // Reads the global config file itself, the step Git for Windows failed on.
      NodeAssert.equal(run(["config", "--global", "--list"]), "");
    } finally {
      NodeFS.rmSync(gitDir, { recursive: true, force: true });
    }
  });

  it("reports a pinned git that cannot start as unsupported, on every platform", async () => {
    const objects = NodePath.join(repo, ".git", "objects");
    // A folder in git's place fails as Node emits it; a NUL in the path, as Node throws it.
    for (const [path, code] of [
      [root, /could not start \([A-Z_]+\)/u],
      [NodePath.join(root, "git\0"), /could not start \(ERR_INVALID_ARG_VALUE\)/u],
    ] as const) {
      const store = ObjectStore.checked(objects, path);
      NodeAssert.match(await refusal(runGit(["--version"], { store })), code);
    }
  });

  it.skipIf(NodePath.sep !== "/")("drops a line cut off by the stderr cap", async () => {
    write("a.txt", "a");
    const sha = commit();
    // Control bytes fill the cap but collapse to nothing, then the cap cuts a path in half.
    const noisy = pinnedScript(
      "noisy-git",
      `head -c 2040 /dev/zero | tr '\\0' '\\001' >&2; echo >&2; printf 'at %s' "$GIT_OBJECT_DIRECTORY" >&2; exit 2`,
    );
    NodeAssert.equal(await refusal(resolveCommit(noisy, sha)), "git --version failed (exit 2)");
  });

  it("keeps host paths out of git's words", () => {
    const home = isWindows ? "C:\\Users\\me" : "/Users/me";
    const project = NodePath.join(home, "proj");
    const said = `fatal: loose object 1f (stored in ${NodePath.join(project, ".git", "objects", "1f", "00")}) is corrupt; see ${home.replaceAll("\\", "/")}/x.(y)`;
    const redacted = redactPaths(said, [
      [project, "<repository>"],
      [home, "~"],
      [NodePath.parse(home).root, "<root>"],
    ]);
    NodeAssert.ok(!redacted.includes("Users"), redacted);
    NodeAssert.match(redacted, /stored in <repository>[\\/]\.git/u);
    NodeAssert.match(redacted, /see ~\/x\.\(y\)$/u);
    // A line break in a path, here or behind a link, leaves nothing to show.
    // Windows names cannot hold one.
    if (NodePath.sep === "/") {
      const broken = NodePath.join(root, "line\nbreak");
      NodeFS.mkdirSync(broken);
      const link = NodePath.join(root, "plain-link");
      NodeFS.symlinkSync(broken, link);
      NodeAssert.equal(redactPaths(`at ${link}`, [[link, "<repository>"]]), "");
    }
  });

  it.skipIf(NodePath.sep !== "/")(
    "keeps git's reason when a hostile object breaks it",
    async () => {
      write("a.txt", "hello world\n");
      const identity = await resolveCommit(source(), commit());
      const plan = await planSnapshot(source(), identity, undefined, limits);
      const blob = git("rev-parse", "HEAD:a.txt").trim();
      const object = NodePath.join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2));
      NodeFS.chmodSync(object, 0o644);
      // Truncated: git announces the blob, then cannot finish streaming it.
      const deflated = NodeZlib.deflateSync("blob 12\0hello world\n");
      NodeFS.writeFileSync(object, deflated.subarray(0, deflated.length - 6));
      const out = NodePath.join(root, "out-corrupt");
      NodeFS.mkdirSync(out);
      NodeAssert.match(
        await refusal(writeSnapshot(source(), identity, plan, out)),
        /^git cat-file failed \(exit 128\): fatal: unable to stream [0-9a-f]+ to stdout$/u,
      );
    },
  );

  it.skipIf(NodePath.sep !== "/")("refuses a git that runs but reports no version", async () => {
    write("a.txt", "a");
    const sha = commit();
    NodeAssert.equal(
      await refusal(resolveCommit(pinnedScript("quiet-git", "echo hello"), sha)),
      "git did not report a version",
    );
  });

  it.skipIf(NodePath.sep !== "/")(
    "reports a pinned git that cannot start as unsupported, not failed",
    async () => {
      write("a.txt", "a");
      const sha = commit();
      NodeAssert.match(
        await refusal(resolveCommit(pinnedScript("no-exec-git", "exit 0", 0o644), sha)),
        /git --version could not start \(EACCES\)/u,
      );
    },
  );

  it.skipIf(NodePath.sep !== "/")(
    "keeps git's reason when cat-file fails while writing",
    async () => {
      write("a.txt", "a");
      const identity = await resolveCommit(source(), commit());
      const plan = await planSnapshot(source(), identity, undefined, limits);
      // Behaves like git except for the blob stream, which dies with a message.
      const failing = pinnedScript(
        "failing-git",
        `for a in "$@"; do if [ "$a" = "--batch" ]; then echo "fatal: cat-file died in $PWD reading $GIT_OBJECT_DIRECTORY of $(dirname "$(dirname "$GIT_OBJECT_DIRECTORY")")" >&2; exit 128; fi; done\nexec "${pinnedGit.path}" "$@"`,
      );
      const out = NodePath.join(root, "out-failing");
      NodeFS.mkdirSync(out);
      NodeAssert.match(
        await refusal(writeSnapshot(failing, identity, plan, out)),
        /^git cat-file failed \(exit 128\): fatal: cat-file died in <git-dir> reading <objects> of <repository>$/u,
      );
    },
  );

  it.skipIf(NodePath.sep !== "/")("ends the blob read when cat-file cannot start", async () => {
    write("a.txt", "a");
    const identity = await resolveCommit(source(), commit());
    const plan = await planSnapshot(source(), identity, undefined, limits);
    const out = NodePath.join(root, "out-no-exec");
    NodeFS.mkdirSync(out);
    // Hashes like a pinned git, but Node can only report EACCES after spawning.
    const unstartable = pinnedScript("no-exec-cat-file", "exit 0", 0o644);
    NodeAssert.equal(
      await refusal(writeSnapshot(unstartable, identity, plan, out)),
      "git cat-file could not start (EACCES)",
    );
  });

  it.skipIf(NodePath.sep !== "/")("reports why the pinned git could not run", async () => {
    write("a.txt", "a");
    const sha = commit();
    const broken = NodePath.join(root, "broken-git");
    NodeFS.writeFileSync(
      broken,
      '#!/bin/sh\necho "fatal: unable to access config" >&2\nexit 128\n',
      {
        mode: 0o755,
      },
    );
    const reason = await refusal(
      resolveCommit(
        { ...source(), git: { path: broken, sha256: sha256Hex(NodeFS.readFileSync(broken)) } },
        sha,
      ),
    );
    NodeAssert.match(reason, /git --version failed \(exit 128\): fatal: unable to access config/u);
  });

  it("runs only the owner's pinned git", async () => {
    write("a.txt", "a");
    const sha = commit();
    NodeAssert.match(
      await refusal(
        resolveCommit({ ...source(), git: { ...pinnedGit, sha256: "0".repeat(64) } }, sha),
      ),
      /pinned hash/u,
    );
  });

  it.skipIf(NodePath.sep !== "/")(
    "refuses a linked info directory before reading inside it",
    async () => {
      write("a.txt", "a");
      const sha = commit();
      const outside = NodePath.join(root, "share");
      NodeFS.mkdirSync(outside);
      NodeFS.writeFileSync(NodePath.join(outside, "alternates"), "/elsewhere\n");
      const info = NodePath.join(repo, ".git", "objects", "info");
      NodeFS.rmSync(info, { recursive: true, force: true });
      NodeFS.symlinkSync(outside, info);
      NodeAssert.match(await refusal(resolveCommit(source(), sha)), /link or special file/u);
    },
  );

  it("refuses alternates whatever their letter case", async () => {
    write("a.txt", "a");
    const sha = commit();
    const info = NodePath.join(repo, ".git", "objects", "info");
    NodeFS.mkdirSync(info, { recursive: true });
    for (const name of [
      "ALTERNATES",
      "Http-Alternates",
      "alternates.",
      "alternate\u017F",
      "http-alternate\u017F",
    ]) {
      NodeFS.writeFileSync(NodePath.join(info, name), "/elsewhere\n");
      NodeAssert.match(await refusal(resolveCommit(source(), sha)), /alternate object stores/u);
      NodeFS.rmSync(NodePath.join(info, name));
    }
  });

  it("checks the object store again for every operation", async () => {
    write("a.txt", "a");
    const sha = commit();
    const identity = await resolveCommit(source(), sha);
    await planSnapshot(source(), identity, undefined, limits);
    NodeFS.mkdirSync(NodePath.join(repo, ".git", "objects", "info"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(repo, ".git", "objects", "info", "alternates"),
      "/elsewhere\n",
    );
    NodeAssert.match(
      await refusal(planSnapshot(source(), identity, undefined, limits)),
      /alternate object stores/u,
    );
    NodeAssert.equal(await changedPaths(source(), sha, sha, 10), undefined);
  });

  it("refuses object-store names that could abort the server on Windows", async () => {
    write("a.txt", "a");
    const sha = commit();
    createOutOfProcess(NodePath.join(repo, ".git", "objects", "info"), "\u{F0000}");
    NodeAssert.match(await refusal(resolveCommit(source(), sha)), /unusable file name/u);
  });

  it("bounds the object store walk and stops when aborted", async () => {
    write("a.txt", "a");
    commit();
    const extra = NodePath.join(repo, ".git", "objects", "info");
    NodeFS.mkdirSync(extra, { recursive: true });
    for (let index = 0; index < 20; index++)
      NodeFS.writeFileSync(NodePath.join(extra, `unreferenced-${index}`), "");
    NodeAssert.match(await refusal(openObjectStore(source(), undefined, 10)), /too many files/u);
    NodeAssert.ok(await openObjectStore(source()));
    NodeAssert.equal(await refusal(openObjectStore(source(), AbortSignal.abort())), "stopped");
  });

  it("stops git looping on a delta whose base is itself", async () => {
    write("a.txt", "hi\n");
    const sha = commit();
    const oid = git("rev-parse", `${sha}:a.txt`);
    NodeFS.rmSync(NodePath.join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
    writeSelfDeltaPack(NodePath.join(repo, ".git", "objects", "pack"), oid);
    const identity = await resolveCommit(source(), sha);
    // Git grows its delta stack until the allocation cap ends it.
    await refusal(planSnapshot(source(), identity, undefined, limits));
  });

  it("caps git's memory when a small blob is a delta of a large base", async () => {
    const lines = Array.from({ length: 200_000 }, (_, index) => `line ${index}\n`).join("");
    write("data.txt", lines);
    commit();
    write("data.txt", lines.slice(0, 80_000));
    const sha = commit();
    git("repack", "-adfq", "--window=10", "--depth=10");
    const small = git("rev-parse", `${sha}:data.txt`);
    const pack = NodeFS.readdirSync(NodePath.join(repo, ".git", "objects", "pack")).find((name) =>
      name.endsWith(".idx"),
    )!;
    // Precondition: the small blob is stored as a delta against the large one.
    NodeAssert.match(
      git("verify-pack", "-v", NodePath.join(".git", "objects", "pack", pack)),
      new RegExp(`^${small} blob\\s+\\d+ \\d+ \\d+ 1 `, "mu"),
    );
    const identity = await resolveCommit(source(), sha);
    const plan = await planSnapshot(source(), identity, undefined, limits);
    const capped = NodePath.join(root, "capped");
    NodeFS.mkdirSync(capped);
    await refusal(writeSnapshot(source(), identity, plan, capped, undefined, 64 * 1024));
    const normal = NodePath.join(root, "normal");
    NodeFS.mkdirSync(normal);
    await writeSnapshot(source(), identity, plan, normal);
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(normal, "data.txt"), "utf8").length, 80_000);
  });

  it("bounds directory expansion before it allocates, even with no files", async () => {
    const make = (input: string) =>
      NodeChildProcess.execFileSync("git", ["mktree"], { cwd: repo, input }).toString().trim();
    const empty = make("");
    const blob = NodeChildProcess.execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      input: "x",
    })
      .toString()
      .trim();
    const fanOut = (child: string) =>
      Array.from({ length: 20 }, (_, index) => `040000 tree ${child}\td${index}\n`).join("");
    // 20 directories each naming the same 20-directory subtree: 400 entries from two small trees.
    const top = make(fanOut(make(fanOut(empty))) + `100644 blob ${blob}\tf.txt\n`);
    const sha = git("commit-tree", top, "-m", "fan-out");
    const identity = await resolveCommit(source(), sha);
    NodeAssert.match(
      await refusal(planSnapshot(source(), identity, undefined, { ...limits, maxFiles: 50 })),
      /too many entries/u,
    );
    NodeAssert.equal(
      (await planSnapshot(source(), identity, undefined, { ...limits, maxFiles: 500 })).entries
        .length,
      1,
    );
  });

  it("stops git work once the run is aborted", async () => {
    write("a.txt", "a");
    const sha = commit();
    const identity = await resolveCommit(source(), sha);
    const stopped = AbortSignal.abort();
    NodeAssert.equal(await refusal(resolveCommit(source(), sha, stopped)), "stopped");
    NodeAssert.equal(
      await refusal(planSnapshot(source(), identity, undefined, limits, stopped)),
      "stopped",
    );
    const controller = new AbortController();
    const pending = resolveCommit(source(), sha, controller.signal);
    controller.abort();
    NodeAssert.equal(await refusal(pending), "stopped");
  });

  it("lists paths changed between two commits", async () => {
    write("a.txt", "a");
    const first = commit();
    write("docs/b.md", "b");
    const second = commit();
    NodeAssert.deepEqual(await changedPaths(source(), first, second, 10), {
      paths: ["docs/b.md"],
      truncated: false,
    });
    NodeAssert.equal(await changedPaths(source(), "HEAD", second, 10), undefined);
  });
});

describe("object batch", () => {
  const looseObject = (oid: string) =>
    NodePath.join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2));
  const objectIds = (type: "tree" | "blob") =>
    git("cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)")
      .split("\n")
      .filter((line) => line.startsWith(`${type} `))
      .map((line) => line.slice(type.length + 1));
  /** A git that notes its process id before it becomes the real one. */
  const watchedGit = (last = `exec '${gitPath}' "$@"`) => {
    const log = NodePath.join(root, "git-pids");
    const pinned = pinnedScript("watched-git", `echo $$ >> '${log}'; ${last}`);
    return {
      pinned,
      pids: () =>
        NodeFS.existsSync(log)
          ? NodeFS.readFileSync(log, "utf8").trim().split("\n").map(Number)
          : [],
    };
  };
  const isRunning = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  const batchFor = async (from = source(), signal?: AbortSignal, timeoutMs?: number) =>
    openObjectBatch(await openObjectStore(from), "sha1", signal, timeoutMs);

  it("reads exactly what one git per lookup reads, loose or packed", async () => {
    write("empty.txt", "");
    write("no-newline.txt", "no newline at the end");
    write("lines.txt", "a\n\nb\n\n");
    write("deep/er/still.txt", "deep\n");
    // Larger than one pipe read, and full of bytes that look like replies.
    NodeFS.writeFileSync(
      NodePath.join(repo, "large.bin"),
      Buffer.from(Array.from({ length: 300_000 }, (_, index) => (index * 7) % 256)),
    );
    write("reply.txt", `${"0".repeat(40)} blob 3\nabc\n${"0".repeat(40)} missing\n`);
    commit();
    const store = await openObjectStore(source());
    for (const packed of [false, true]) {
      if (packed) git("repack", "-adfq");
      const batch = openObjectBatch(store, "sha1");
      for (const type of ["blob", "tree"] as const) {
        const ids = objectIds(type);
        NodeAssert.ok(ids.length > 1);
        const expected = await readVerifiedObjects(store, "sha1", ids, type);
        NodeAssert.deepEqual(await batch.read(ids, type), expected);
        // One at a time and all at once give the same bytes, in any order.
        const singles = await Promise.all(ids.toReversed().map((id) => batch.read([id], type)));
        for (const single of singles)
          for (const [id, body] of single) NodeAssert.deepEqual(body, expected.get(id));
      }
      await batch.close();
    }
  });

  it("refuses missing, mistyped, oversized and rewritten objects, then reads on", async () => {
    write("a.txt", "honest\n");
    write("b.txt", "another\n");
    write("c.txt", "c\n");
    const sha = commit();
    const [a, b, c] = ["a.txt", "b.txt", "c.txt"].map((path) => git("rev-parse", `${sha}:${path}`));
    NodeFS.chmodSync(looseObject(b!), 0o644);
    NodeFS.copyFileSync(looseObject(c!), looseObject(b!));
    const batch = await batchFor();
    const absent = "1".repeat(40);
    NodeAssert.equal(await refusal(batch.read([a!, absent], "blob")), "blob not found");
    NodeAssert.equal(await refusal(batch.read([a!], "tree")), "unreadable tree object");
    NodeAssert.equal(await refusal(batch.read([a!], "blob", 3)), "blob objects too large");
    NodeAssert.match(await refusal(batch.read([a!, b!], "blob")), /does not match its id/u);
    // Only an id may be written into git's command stream.
    NodeAssert.equal(await refusal(batch.read([`${a}\ninfo ${c}`], "blob")), "blob not found");
    NodeAssert.equal((await batch.read([a!, c!], "blob")).get(c!)?.toString(), "c\n");
    await batch.close();
    NodeAssert.equal(await refusal(batch.read([a!], "blob")), "stopped");
  });

  it.skipIf(NodePath.sep !== "/")(
    "serves every lookup from one git, which closing or stopping ends",
    async () => {
      for (let index = 0; index < 30; index++) write(`d${index}/f${index}.txt`, `${index}\n`);
      const identity = await resolveCommit(source(), commit());
      const { pinned, pids } = watchedGit();
      const store = await openObjectStore(pinned);
      const stop = new AbortController();
      for (const [signal, end] of [
        [undefined, undefined],
        [stop.signal, () => stop.abort()],
      ] as const) {
        const before = pids().length;
        const reader = createCommitTreeReader(store, identity, signal);
        NodeAssert.equal(pids().length, before, "git waits for the first read");
        for (let index = 0; index < 30; index++) {
          const entry = await reader.lookup(`d${index}/f${index}.txt`);
          NodeAssert.equal((await reader.readBlob(entry!.oid, 100))?.toString(), `${index}\n`);
        }
        const started = pids().slice(before);
        NodeAssert.equal(started.length, 1);
        NodeAssert.ok(isRunning(started[0]!));
        end?.();
        await reader.close();
        NodeAssert.ok(!isRunning(started[0]!));
      }
    },
  );

  it.skipIf(NodePath.sep !== "/")("stops a read that is still waiting for git", async () => {
    const { pinned, pids } = watchedGit("exec sleep 600");
    for (const how of ["abort", "close"] as const) {
      const stop = new AbortController();
      const batch = await batchFor(pinned, stop.signal);
      const pending = refusal(batch.read(["1".repeat(40)], "blob"));
      const expected = how === "abort" ? 1 : 2;
      await vi.waitFor(() => NodeAssert.equal(pids().length, expected));
      if (how === "abort") stop.abort();
      else await batch.close();
      NodeAssert.equal(await pending, "stopped");
      await batch.close();
      NodeAssert.ok(!isRunning(pids().at(-1)!));
    }
  });

  it.skipIf(NodePath.sep !== "/")(
    "tells a git the computer had no time for from one that failed",
    async () => {
      const failureOf = async (last: string, timeoutMs?: number) => {
        const { pinned } = watchedGit(last);
        const batch = await batchFor(pinned, undefined, timeoutMs);
        const error = await batch.read(["1".repeat(40)], "blob").then(
          () => undefined,
          (cause: unknown) => cause,
        );
        await batch.close();
        NodeAssert.ok(error instanceof SnapshotRefused, String(error));
        return { unanswered: error instanceof GitUnanswered, reason: error.reason };
      };
      NodeAssert.deepEqual(await failureOf("exec sleep 600", 50), {
        unanswered: true,
        reason: "git cat-file timed out",
      });
      NodeAssert.equal((await failureOf("kill -KILL $$")).unanswered, true);
      NodeAssert.equal((await failureOf("kill -SEGV $$")).unanswered, false);
      NodeAssert.deepEqual(await failureOf("echo 'fatal: bad object' >&2; exit 128"), {
        unanswered: false,
        reason: "git cat-file failed (exit 128): fatal: bad object",
      });
    },
  );

  it.skipIf(NodePath.sep !== "/")("starts another git after one dies between reads", async () => {
    write("a.txt", "a\n");
    const oid = git("rev-parse", `${commit()}:a.txt`);
    const { pinned, pids } = watchedGit();
    const batch = await batchFor(pinned);
    await batch.read([oid], "blob");
    process.kill(pids()[0]!, "SIGKILL");
    await vi.waitFor(() => NodeAssert.ok(!isRunning(pids()[0]!)));
    NodeAssert.equal((await batch.read([oid], "blob")).get(oid)?.toString(), "a\n");
    NodeAssert.equal(pids().length, 2);
    await batch.close();
  });

  it("never reports an unanswered read as an unreadable or missing object", async () => {
    write("dir/a.txt", "a\n");
    const identity = await resolveCommit(source(), commit());
    const store = await openObjectStore(source());
    const oid = git("rev-parse", `${identity.commit}:dir/a.txt`);
    const readerWith = (error: Error) => {
      const objects: ObjectSource = {
        read: () => Promise.reject(error),
        close: () => Promise.resolve(),
      };
      return createCommitTreeReader(store, identity, undefined, objects);
    };
    const outOfHandles = Object.assign(new Error("too many open files"), { code: "EMFILE" });
    for (const busy of [new GitUnanswered("git cat-file timed out"), outOfHandles]) {
      const reader = readerWith(busy);
      await NodeAssert.rejects(reader.readBlob(oid, 100), busy);
      await NodeAssert.rejects(reader.walkSubtree("", { maxFiles: 10 }), busy);
      await NodeAssert.rejects(reader.walkSubtree("dir", { maxFiles: 10 }), busy);
    }
    const broken = readerWith(new SnapshotRefused("blob not found"));
    NodeAssert.equal(broken.sawUnreadable(), false);
    NodeAssert.equal(await broken.readBlob(oid, 100), undefined);
    NodeAssert.equal(broken.sawUnreadable(), true);
    // Too large is a fact about the commit, so what is worked out around it lasts.
    const reader = createCommitTreeReader(store, identity);
    NodeAssert.equal(await reader.readBlob(oid, 1), undefined);
    NodeAssert.equal(reader.sawUnreadable(), false);
    await reader.close();
  });
});

describe("receipts", () => {
  let store: ReceiptStore;
  const base = (): VerificationReceipt => ({
    version: 1,
    receiptId: "a".repeat(32),
    key: "k".repeat(64),
    status: "passed",
    repositoryRoot: "/work/example",
    commit: "c".repeat(40),
    commandId: "unit-tests",
    commandHash: "h".repeat(64),
    required: true,
    adapter: { codexPath: "/x", codexSha256: "s".repeat(64), platform: "macos", windowsMxc: false },
    selfTest: { passed: true, checks: [] },
    process: {
      exitCode: 0,
      signal: null,
      timedOut: false,
      outputLimit: false,
      survivors: false,
      durationMs: 1,
    },
    unittest: {
      ran: 3,
      failures: 0,
      errors: 0,
      skipped: 0,
      expectedFailures: 0,
      unexpectedSuccesses: 0,
      ok: true,
    },
    artifacts: [],
    startedAt: "2026-01-01T00:00:00.000Z",
  });
  beforeEach(() => {
    const opened = openReceiptStore(NodePath.join(root, "state"));
    NodeAssert.ok(opened);
    store = opened;
  });

  it("proves a pass only for its commit and definition, with intact artifacts", async () => {
    const artifact = storeArtifact(store, "a".repeat(32), "summary.json", Buffer.from("{}"));
    NodeAssert.equal(artifact.sha256, sha256Hex("{}"));
    const receipt = { ...base(), artifacts: [artifact] };
    saveReceipt(store, receipt);
    NodeAssert.deepEqual(await readReceipt(store, receipt.receiptId), receipt);
    const expected = { commit: receipt.commit, commandHash: receipt.commandHash };
    NodeAssert.equal(await receiptProves(store, receipt, expected), true);
    NodeAssert.equal(
      await receiptProves(store, receipt, { ...expected, commit: "d".repeat(40) }),
      false,
    );
    NodeAssert.equal(await receiptProves(store, receipt, { ...expected, commandHash: "x" }), false);
    for (const changed of [
      { status: "failed" as const },
      { selfTest: { passed: false, checks: [] } },
      { process: { ...receipt.process!, exitCode: 1 } },
      { unittest: { ...receipt.unittest!, skipped: 1 } },
      { unittest: { ...receipt.unittest!, ran: 0 } },
      { unittest: { ...receipt.unittest!, errors: 1 } },
    ])
      NodeAssert.equal(await receiptProves(store, { ...receipt, ...changed }, expected), false);
    NodeFS.appendFileSync(NodePath.join(store.artifacts, receipt.receiptId, "summary.json"), " ");
    NodeAssert.equal(await receiptProves(store, receipt, expected), false);
  });

  it("keeps the newest receipts within count and byte limits, and every running one", async () => {
    const save = (id: string, status: "passed" | "running", bytes: number, age: number) => {
      const artifacts = bytes ? [storeArtifact(store, id, "out.txt", Buffer.alloc(bytes))] : [];
      saveReceipt(store, { ...base(), receiptId: id, status, artifacts });
      const when = 1_767_225_600 - age;
      NodeFS.utimesSync(NodePath.join(store.receipts, id + ".json"), when, when);
    };
    save("1".repeat(32), "passed", 10, 1);
    save("2".repeat(32), "running", 0, 2);
    save("3".repeat(32), "passed", 10, 3);
    save("4".repeat(32), "passed", 10, 4);
    save("5".repeat(32), "running", 0, 5);
    await pruneReceipts(store, 2, 1024);
    NodeAssert.deepEqual(
      (await listReceipts(store)).map((receipt) => receipt.receiptId[0]),
      ["1", "2", "3", "5"],
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(store.artifacts, "4".repeat(32))), false);
    await pruneReceipts(store, 10, 15);
    NodeAssert.deepEqual(
      (await listReceipts(store)).map((receipt) => receipt.receiptId[0]),
      ["1", "2", "5"],
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(store.artifacts, "3".repeat(32))), false);
  });

  describe("looking up one commit", () => {
    const wanted = "c".repeat(40);
    const other = "d".repeat(40);
    const path = (id: string) => NodePath.join(store.receipts, id + ".json");
    const save = (digit: string, commit: string, age = 0) => {
      const id = digit.repeat(32);
      saveReceipt(store, { ...base(), receiptId: id, commit });
      const when = 1_767_225_600 - age;
      NodeFS.utimesSync(path(id), when, when);
      return id;
    };
    /** The ids found for `wanted`, and the ids whose files were opened to find them. */
    const lookUp = async (known: ReceiptCommits) => {
      const open = vi.spyOn(NodeFS.promises, "open");
      try {
        const found = await listReceipts(store, { commit: wanted, known });
        return {
          found: found.map((receipt) => receipt.receiptId[0]).join(""),
          opened: open.mock.calls.map(([file]) => NodePath.basename(String(file))[0]).join(""),
        };
      } finally {
        open.mockRestore();
      }
    };

    it("opens only that commit's receipts once the others are known", async () => {
      save("1", wanted, 1);
      save("2", other, 2);
      save("3", wanted, 3);
      const known: ReceiptCommits = new Map();
      NodeAssert.deepEqual(await lookUp(known), { found: "13", opened: "123" });
      NodeAssert.deepEqual(await lookUp(known), { found: "13", opened: "13" });
      // Startup reads every receipt anyway, and leaves the same knowledge behind.
      const fromStartup: ReceiptCommits = new Map();
      NodeAssert.equal((await listReceipts(store, { known: fromStartup })).length, 3);
      NodeAssert.deepEqual(await lookUp(fromStartup), { found: "13", opened: "13" });
    });

    it("finds a receipt added, replaced or repaired since the last look", async () => {
      const replaced = save("1", other, 1);
      const damaged = save("2", wanted, 2);
      const known: ReceiptCommits = new Map();
      const whole = NodeFS.readFileSync(path(damaged));
      NodeFS.writeFileSync(path(damaged), "{ half");
      NodeAssert.equal((await lookUp(known)).found, "");
      save("3", wanted, 3);
      NodeAssert.equal((await lookUp(known)).found, "3");
      // The replacement has the same size and the same modified time.
      save("1", wanted, 1);
      NodeAssert.equal(known.get(replaced)?.commit, other);
      NodeFS.writeFileSync(path(damaged), whole);
      NodeAssert.equal((await lookUp(known)).found.split("").toSorted().join(""), "123");
    });

    it("never returns a receipt the lookup only claims to have", async () => {
      const removed = save("1", wanted, 1);
      save("2", wanted, 2);
      const mislabelled = save("3", other, 3);
      const known: ReceiptCommits = new Map();
      await lookUp(known);
      NodeFS.rmSync(path(removed));
      save("2", other, 2);
      known.set(mislabelled, { ...known.get(mislabelled)!, commit: wanted });
      NodeAssert.equal((await lookUp(known)).found, "");
      NodeAssert.equal(known.has(removed), false);
    });

    it("stops at an abort and keeps what it had learned", async () => {
      save("1", other, 1);
      save("2", other, 2);
      const known: ReceiptCommits = new Map();
      const stop = new AbortController();
      const open = NodeFS.promises.open.bind(NodeFS.promises);
      const spy = vi.spyOn(NodeFS.promises, "open").mockImplementation((...input) => {
        stop.abort();
        return open(...input);
      });
      try {
        await NodeAssert.rejects(
          listReceipts(store, { commit: wanted, known, signal: stop.signal }),
          { name: "AbortError" },
        );
        NodeAssert.equal(spy.mock.calls.length, 1);
      } finally {
        spy.mockRestore();
      }
      NodeAssert.deepEqual(await lookUp(known), { found: "", opened: "2" });
    });
  });

  it("never removes an artifact it did not write", async () => {
    const id = "c".repeat(32);
    storeArtifact(store, id, "stdout.txt", Buffer.from("first"));
    NodeAssert.throws(() => storeArtifact(store, id, "stdout.txt", Buffer.from("second")));
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(store.artifacts, id, "stdout.txt"), "utf8"),
      "first",
    );
  });

  it("keeps a receipt whose output tails are all control characters", async () => {
    const noisy = {
      ...base(),
      receiptId: "f".repeat(32),
      stdoutTail: "\u0001".repeat(16 * 1024),
      stderrTail: "\u0001".repeat(16 * 1024),
    };
    saveReceipt(store, noisy);
    NodeAssert.deepEqual(await readReceipt(store, noisy.receiptId), noisy);
  });

  it("refuses malformed receipt files and ids", async () => {
    NodeFS.writeFileSync(NodePath.join(store.receipts, "b".repeat(32) + ".json"), "{}");
    NodeAssert.equal(await readReceipt(store, "b".repeat(32)), undefined);
    NodeAssert.equal(await readReceipt(store, "../x"), undefined);
  });

  it("keeps an ad-hoc receipt's criterion IDs and refuses one with anything else", async () => {
    const bound = { ...base(), receiptId: "6".repeat(32), adHoc: true, criteria: ["C1", "C12"] };
    saveReceipt(store, bound);
    NodeAssert.deepEqual(await readReceipt(store, bound.receiptId), bound);
    for (const [index, criteria] of [[], ["lint"], ["C0"], ["C1", "C1"]].entries()) {
      const receiptId = String(index).repeat(32).replace(/^./u, "e");
      const file = NodePath.join(store.receipts, receiptId + ".json");
      NodeFS.writeFileSync(file, JSON.stringify({ ...bound, receiptId, criteria }));
      NodeAssert.equal(await readReceipt(store, receiptId), undefined);
    }
  });
});

describe("result collection", () => {
  const posixLinks = NodeOS.userInfo().uid >= 0;
  const setup = () => {
    const layout = runLayout(NodePath.join(root, "run"));
    NodeFS.mkdirSync(layout.work, { recursive: true });
    const outside = NodePath.join(root, "other-checkout", ".solla-verify");
    NodeFS.mkdirSync(NodePath.join(outside, "output"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(outside, "output", "summary.json"), "secret");
    return { layout, outside };
  };

  it("collects real result files", async () => {
    const { layout } = setup();
    prepareRunDirectories(layout);
    NodeFS.writeFileSync(NodePath.join(layout.output, "summary.json"), "{}");
    const results = await collectResults(layout, ["summary.json", "missing.json"], 1024);
    NodeAssert.deepEqual(
      results.files.map(([name, data]) => [name, data.toString("utf8")]),
      [["summary.json", "{}"]],
    );
    NodeAssert.deepEqual(results.missing, ["missing.json"]);
  });

  it.skipIf(!posixLinks)("refuses a runner directory or output replaced by a link", async () => {
    const { layout, outside } = setup();
    NodeFS.symlinkSync(outside, NodePath.join(layout.work, ".solla-verify"));
    NodeAssert.deepEqual((await collectResults(layout, ["summary.json"], 1024)).missing, [
      "summary.json",
    ]);
    // The other checkout's directory is untouched: only the link moved.
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(outside, "output", "summary.json"), "utf8"),
      "secret",
    );

    NodeFS.rmSync(NodePath.join(layout.root, "collected"), { recursive: true, force: true });
    NodeFS.mkdirSync(NodePath.join(layout.work, ".solla-verify"));
    NodeFS.symlinkSync(
      NodePath.join(outside, "output"),
      NodePath.join(layout.work, ".solla-verify", "output"),
    );
    NodeAssert.deepEqual((await collectResults(layout, ["summary.json"], 1024)).missing, [
      "summary.json",
    ]);
  });

  it.skipIf(!posixLinks)("refuses a result that is a link or a hard link", async () => {
    const { layout, outside } = setup();
    prepareRunDirectories(layout);
    NodeFS.symlinkSync(
      NodePath.join(outside, "output", "summary.json"),
      NodePath.join(layout.output, "a.json"),
    );
    NodeFS.linkSync(
      NodePath.join(outside, "output", "summary.json"),
      NodePath.join(layout.output, "b.json"),
    );
    NodeAssert.deepEqual((await collectResults(layout, ["a.json", "b.json"], 1024)).missing, [
      "a.json",
      "b.json",
    ]);
  });
});

describe("run folder removal", () => {
  it("removes a run folder through a separate process", async () => {
    const folder = NodePath.join(root, "runs", "r1");
    NodeFS.mkdirSync(NodePath.join(folder, "work", "deep"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(folder, "work", "deep", "x"), "x");
    NodeAssert.equal(await removeRunFolder(folder), true);
    NodeAssert.equal(NodeFS.existsSync(folder), false);
  });

  it("prunes an artifact folder holding unexpected names without touching them in process", async () => {
    const store = openReceiptStore(NodePath.join(root, "state"));
    NodeAssert.ok(store);
    const id = "d".repeat(32);
    NodeFS.writeFileSync(NodePath.join(store.receipts, id + ".json"), "{}");
    const folder = NodePath.join(store.artifacts, id);
    NodeFS.mkdirSync(NodePath.join(folder, "nested"), { recursive: true });
    createOutOfProcess(folder, "\u{F0000}");
    await pruneReceipts(store);
    NodeAssert.equal(NodeFS.existsSync(folder), false);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(store.receipts, id + ".json")), false);
  });

  it.skipIf(NodePath.sep !== "/")("never enters an artifact folder that is a link", async () => {
    const store = openReceiptStore(NodePath.join(root, "state"));
    NodeAssert.ok(store);
    const id = "e".repeat(32);
    NodeFS.writeFileSync(NodePath.join(store.receipts, id + ".json"), "{}");
    const outside = NodePath.join(root, "outside");
    NodeFS.mkdirSync(outside);
    NodeFS.writeFileSync(NodePath.join(outside, "keep.txt"), "keep");
    NodeFS.symlinkSync(outside, NodePath.join(store.artifacts, id));
    await pruneReceipts(store);
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(outside, "keep.txt"), "utf8"), "keep");
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(store.artifacts, id)), false);
  });

  it("refuses a receipt folder flooded past its file limit", async () => {
    const store = openReceiptStore(NodePath.join(root, "state"));
    NodeAssert.ok(store);
    for (let index = 0; index <= MAX_STORE_FILES; index++)
      NodeFS.writeFileSync(NodePath.join(store.receipts, `junk-${index}`), "");
    await NodeAssert.rejects(listReceipts(store), /too many files/u);
  });

  it("spawns nothing when there is no folder to remove", async () => {
    NodeAssert.equal(
      await removeRunFolder(NodePath.join(root, "absent"), {
        execPath: NodePath.join(root, "missing"),
      }),
      true,
    );
  });

  it("sets a folder aside when the removal process fails", async () => {
    const runs = NodePath.join(root, "runs");
    const folder = NodePath.join(runs, "r2");
    NodeFS.mkdirSync(folder, { recursive: true });
    NodeAssert.equal(
      await removeRunFolder(folder, { execPath: NodePath.join(root, "missing") }),
      false,
    );
    NodeAssert.equal(NodeFS.existsSync(folder), false);
    NodeAssert.ok(NodeFS.readdirSync(runs).some((name) => name.startsWith(".discarded-")));
  });
});
