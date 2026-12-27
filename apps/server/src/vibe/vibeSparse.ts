// @effect-diagnostics nodeBuiltinImport:off - Check the physical checkout and journal outside Git.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";
import { identityWithoutDevice } from "./fileIdentity.ts";
import type { VibeGitRunner } from "./vibeGit.ts";
import { isValidVibeBranchName } from "./vibeGit.ts";
import { literalPath, type StoragePolicy } from "./vibeStoragePolicy.ts";
import { makeSpaceCheck, scopedSpaceClaim } from "./vibeStorage.ts";

const space = makeSpaceCheck();
const limit = 16 * 1024 ** 2;
const maxEntries = 200_000;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
type Target = {
  worktreesDir: string;
  stateDir: string;
  itemId: string;
  root: string;
  path: string;
  branch: string;
  base: string;
  merged: string | null;
};

export function pathKey(path: string) {
  const local = path.replace(/^\\\\\?\\(?=[a-z]:\\)/iu, "");
  return /^[a-z]:[\\/]/iu.test(local)
    ? NodePath.win32.normalize(local).toLowerCase()
    : NodePath.normalize(local);
}

export function managedPath(root: string, path: string) {
  if (/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/u.test(path)) return false;
  const win = /^[a-z]:\\/iu.test(pathKey(root));
  const api = win ? NodePath.win32 : NodePath.posix;
  const rel = api.relative(pathKey(root), pathKey(path));
  return (
    api.isAbsolute(pathKey(root)) &&
    api.isAbsolute(pathKey(path)) &&
    !api.isAbsolute(rel) &&
    rel.split(api.sep).length === 2 &&
    !rel.startsWith(".." + api.sep) &&
    (!win || !/[:. ](?:\\|$)|:/u.test(rel))
  );
}

// lstat exposes junctions, but not every Windows reparse tag. Large cones go
// in sequential chunks so no single PowerShell pass nears its timeout, and the
// whole check fails closed after a minute because callers hold the board lock.
export async function rejectReparse(paths: string[], chunk = 4096, budgetMs = 60_000) {
  if (NodePath.sep !== "\\") return;
  const deadline = performance.now() + budgetMs;
  for (let i = 0; i < paths.length; i += chunk) {
    if (performance.now() > deadline) throw new Error("Reparse check exceeded its time budget");
    await reparseChunk(paths.slice(i, i + chunk));
  }
}

async function reparseChunk(paths: string[]) {
  await new Promise<void>((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      NodePath.join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference='Stop'; foreach($p in ([Console]::In.ReadToEnd() | ConvertFrom-Json)){if(([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint)){exit 1}}",
      ],
      { timeout: 15000, maxBuffer: 4096, windowsHide: true },
      (error) => (error ? reject(error) : resolve()),
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(
      JSON.stringify(paths).replace(/[^\x20-\x7e]/gu, (c) =>
        c
          .split("")
          .map((x) => "\\u" + x.charCodeAt(0).toString(16).padStart(4, "0"))
          .join(""),
      ),
    );
  });
}

async function identity(t: Target) {
  if (!managedPath(t.worktreesDir, t.path)) throw new Error("outside managed worktrees");
  const paths = [t.worktreesDir, NodePath.dirname(t.path), t.path, NodePath.join(t.path, ".git")];
  const stats = [];
  for (const path of paths) {
    const stat = await NodeFSP.lstat(path, { bigint: true });
    if (
      path === paths[3]
        ? !stat.isFile() || stat.size > 32768n || stat.nlink !== 1n
        : !stat.isDirectory()
    )
      throw new Error("linked checkout");
    await rejectReparse([path]);
    if (pathKey(await NodeFSP.realpath(path)) !== pathKey(path))
      throw new Error("aliased checkout");
    stats.push(stat);
  }
  return stats.map((s) => String(s.dev) + ":" + s.ino).join("/") + ":" + stats[3]!.ctimeNs;
}

export function journalPath(stateDir: string, itemId: string, path: string) {
  return NodePath.join(
    stateDir,
    "vibe-sparse-" +
      NodeCrypto.createHash("sha256")
        .update(itemId)
        .update("\0")
        .update(pathKey(path))
        .digest("hex") +
      ".json",
  );
}
interface Journal {
  phase: "applying" | "retained" | "restoring";
  itemId: string;
  identity: string;
  head: string;
  files: string[];
  bytes: number;
}
export async function readJournal(file: string): Promise<Journal | null> {
  const stat = await NodeFSP.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > limit) throw new Error("invalid journal");
  const record: Journal = JSON.parse(await NodeFSP.readFile(file, "utf8"));
  if (
    !["applying", "retained", "restoring"].includes(record.phase) ||
    typeof record.itemId !== "string" ||
    record.itemId.length > 256 ||
    typeof record.identity !== "string" ||
    typeof record.head !== "string" ||
    !oid.test(record.head) ||
    !Number.isSafeInteger(record.bytes) ||
    record.bytes < 0 ||
    !Array.isArray(record.files) ||
    record.files.length > maxEntries ||
    !record.files.every(literalPath)
  )
    throw new Error("invalid journal");
  return record;
}
// Look at bounded headers only. Recover interrupted Done items ahead of the
// normal cleanup cursor, even after the owner has removed the policy.
export async function pendingSparseItems(stateDir: string) {
  const pending: string[] = [];
  let seen = 0;
  for await (const entry of await NodeFSP.opendir(stateDir)) {
    if (++seen > 4096 || pending.length >= 8) break;
    if (!entry.isFile() || !/^vibe-sparse-[0-9a-f]{64}\.json$/u.test(entry.name)) continue;
    const path = NodePath.join(stateDir, entry.name);
    const handle = await NodeFSP.open(path, "r");
    try {
      const header = Buffer.alloc(32);
      await handle.read(header, 0, header.length, 0);
      if (header.toString().startsWith('{"phase":"retained"')) continue;
    } finally {
      await handle.close();
    }
    const journal = await readJournal(path).catch(() => null);
    if (journal && journal.phase !== "retained") pending.push(journal.itemId);
  }
  return pending;
}
async function writeJournal(file: string, record: Journal) {
  const data = JSON.stringify({
    phase: record.phase,
    itemId: record.itemId,
    identity: record.identity,
    head: record.head,
    bytes: record.bytes,
    files: record.files,
  });
  if (Buffer.byteLength(data) > limit) throw new Error("journal too large");
  const tmp = file + "." + NodeCrypto.randomUUID();
  const handle = await NodeFSP.open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await NodeFSP.rename(tmp, file);
  } catch (error) {
    await NodeFSP.unlink(tmp).catch(() => undefined);
    throw error;
  }
}

const run = Effect.fn("Vibe.sparseGit")(function* (
  git: VibeGitRunner,
  cwd: string,
  args: string[],
  stdin?: string,
) {
  const result = yield* git.run(
    cwd,
    [
      "--no-replace-objects",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.ignoreCase=false",
      "-c",
      "core.hooksPath=" + (NodePath.sep === "\\" ? "NUL" : "/dev/null"),
      ...args,
    ],
    {
      timeoutMs: 60000,
      maxOutputBytes: limit,
      env: { GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
      ...(stdin ? { stdin } : {}),
    },
  );
  if (result.exitCode !== 0 || result.stdoutTruncated || result.stdout.includes("\ufffd"))
    return yield* Effect.fail("Git refused " + args[0]);
  return result.stdout;
});

const verify = Effect.fn("Vibe.verifySparseTarget")(function* (
  git: VibeGitRunner,
  t: Target,
  restore: boolean,
  interrupted?: ReadonlySet<string>,
) {
  const id = yield* Effect.tryPromise(() => identity(t)).pipe(
    Effect.mapError(() => "Linked, junctioned or unreadable worktree."),
  );
  const common = (yield* run(git, t.root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ])).trim();
  const admin = (yield* run(git, t.path, ["rev-parse", "--absolute-git-dir"])).trim();
  if (
    !common ||
    pathKey(
      (yield* run(git, t.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim(),
    ) !== pathKey(common) ||
    pathKey(NodePath.dirname(admin)) !== pathKey(NodePath.join(common, "worktrees")) ||
    pathKey((yield* run(git, t.path, ["rev-parse", "--show-toplevel"])).trim()) !==
      pathKey(t.path) ||
    (yield* run(git, t.path, ["symbolic-ref", "HEAD"])).trim() !== "refs/heads/" + t.branch
  )
    return yield* Effect.fail("Unverified checkout or branch.");
  const residue = yield* Effect.tryPromise(async () => {
    let found = false;
    const back = NodePath.join(admin, "gitdir");
    for (const dir of [NodePath.dirname(admin), admin]) {
      if (!(await NodeFSP.lstat(dir)).isDirectory()) throw new Error();
      await rejectReparse([dir]);
    }
    const existing = [back, NodePath.join(admin, "commondir")];
    for (const p of existing) if (!(await NodeFSP.lstat(p)).isFile()) throw new Error();
    await rejectReparse(existing);
    if (
      !(await NodeFSP.stat(back)).isFile() ||
      (await NodeFSP.stat(back)).size > 32768 ||
      pathKey((await NodeFSP.readFile(back, "utf8")).trim()) !==
        pathKey(NodePath.join(t.path, ".git"))
    )
      throw new Error();
    for (const name of ["locked", "index", "config.worktree", "info", "info/sparse-checkout"]) {
      const p = NodePath.join(admin, name);
      const s = await NodeFSP.lstat(p).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
      if (!s) continue;
      found ||= name !== "index";
      if (name === "locked" || (name === "info" ? !s.isDirectory() : !s.isFile() || s.nlink !== 1))
        throw new Error();
      if (name === "info") await rejectReparse([p]);
      else existing.push(p);
    }
    await rejectReparse(existing);
    return found;
  }).pipe(Effect.mapError(() => "Pinned, linked or unverified Git metadata."));
  if (
    (yield* run(git, t.root, ["config", "--local", "--bool", "extensions.worktreeConfig"]).pipe(
      Effect.orElseSucceed(() => ""),
    )).trim() !== "true"
  )
    return yield* Effect.fail("Owner must enable extensions.worktreeConfig first.");
  const head = (yield* run(git, t.path, ["rev-parse", "HEAD"])).trim();
  if (!oid.test(head)) return yield* Effect.fail("Unknown HEAD.");
  if (!restore) {
    const target = "refs/heads/" + t.base;
    for (const sha of new Set([t.merged, head])) {
      if (
        !sha ||
        !oid.test(sha) ||
        !(yield* run(git, t.root, ["merge-base", "--is-ancestor", sha, target]).pipe(
          Effect.isSuccess,
        ))
      )
        return yield* Effect.fail("Unmerged commit.");
    }
  }
  const changes = yield* run(git, t.path, [
    "status",
    "--porcelain=v1",
    "-z",
    "-uno",
    "--ignore-submodules=none",
  ]);
  if (
    changes &&
    (!interrupted ||
      changes
        .split("\0")
        .some((row) => row && (!row.startsWith(" D ") || !interrupted.has(row.slice(3)))))
  )
    return yield* Effect.fail("Dirty tracked files.");
  return { identity: id, head, admin, residue };
});

// Git keeps config.worktree and info/sparse-checkout after disable, and main's
// removal refuses any checkout with either. Retention only starts without
// them, so after a verified restore they hold nothing but Git's sparse state.
const clearResidue = Effect.fn("Vibe.clearSparseResidue")(function* (
  git: VibeGitRunner,
  path: string,
  admin: string,
) {
  const names = (yield* run(git, path, ["config", "--worktree", "--list", "--name-only", "-z"]))
    .split("\0")
    .filter(Boolean);
  const ours = new Set(["core.sparsecheckout", "core.sparsecheckoutcone", "index.sparse"]);
  if (names.some((name) => !ours.has(name.toLowerCase())))
    return yield* Effect.fail("Kept other worktree settings.");
  yield* Effect.tryPromise(async () => {
    const info = NodePath.join(admin, "info");
    const entries = await NodeFSP.readdir(info).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (entries && entries.some((name) => name !== "sparse-checkout")) throw new Error();
    if (entries?.length) await NodeFSP.unlink(NodePath.join(info, "sparse-checkout"));
    if (entries) await NodeFSP.rmdir(info);
    await NodeFSP.unlink(NodePath.join(admin, "config.worktree")).catch(
      (e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      },
    );
  }).pipe(Effect.mapError(() => "Kept other sparse metadata."));
});

const skipped = Effect.fn("Vibe.skipped")(function* (git: VibeGitRunner, path: string) {
  const rows = (yield* run(git, path, ["ls-files", "-v", "-z"])).split("\0");
  if (rows.length > maxEntries + 1 || rows.pop() !== "")
    return yield* Effect.fail("Index too large.");
  const files = new Set<string>();
  for (const row of rows) {
    if (row.startsWith("S ")) files.add(row.slice(2));
    else if (!row.startsWith("H "))
      return yield* Effect.fail("Hidden or conflicted index entries.");
  }
  return files;
});

// A leaf lstat follows every intermediate link. Complete one level, including
// the Windows attribute check, before issuing any requests for the next level.
export async function checkFiles(
  t: Pick<Target, "path">,
  files: string[],
  mode: "present" | "absent" | "recover",
  probe = (path: string) => NodeFSP.lstat(path),
) {
  const levels: Set<string>[] = [];
  let count = 0;
  for (const file of files) {
    const parts = file.split("/");
    if (parts.length > 64) throw new Error("Path too deep");
    let path = t.path;
    for (let depth = 0; depth < parts.length - 1; depth++) {
      path = NodePath.join(path, parts[depth]!);
      const level = (levels[depth] ??= new Set<string>());
      if (!level.has(path) && ++count > maxEntries) throw new Error("Too many directories");
      level.add(path);
    }
  }
  const absent = new Set<string>();
  const missing: string[] = [];
  async function inspect(entries: string[], directory: boolean) {
    const existing: string[] = [];
    for (let i = 0; i < entries.length; i += 32) {
      await Promise.all(
        entries.slice(i, i + 32).map(async (entry) => {
          const path = directory ? entry : NodePath.join(t.path, entry);
          const stat = absent.has(NodePath.dirname(path))
            ? undefined
            : await probe(path).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") throw error;
              });
          if (!stat) {
            if (mode === "present") throw new Error("Missing tracked path");
            if (directory) absent.add(path);
            else missing.push(entry);
            return;
          }
          if (directory ? !stat.isDirectory() : !stat.isFile() || mode === "absent")
            throw new Error("Unsafe tracked path");
          existing.push(path);
        }),
      );
    }
    await rejectReparse(existing);
  }
  for (const level of levels) await inspect([...level], true);
  await inspect(files, false);
  return missing;
}

// Compare both sides with the same Markdown edge punctuation removed. A
// collision can only retain extra files, never enlarge the owner's drop list.
function evidenceKey(word: string) {
  let start = 0,
    end = word.length;
  while (start < end && word[start] === "_") start++;
  while (end > start && (word[end - 1] === "_" || word[end - 1] === ".")) end--;
  return word.slice(start, end);
}
function plan(tree: string, policy: NonNullable<StoragePolicy["sparse"]>, evidence: string) {
  if (evidence.length > 2 ** 20) throw new Error();
  const references = new Set(
    evidence
      .replace(/%([0-9a-f]{2})/giu, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      )
      .toLowerCase()
      .split(/[^a-z0-9_.-]+/u)
      .map(evidenceKey),
  );
  const rows = tree.split("\0");
  if (rows.pop() !== "" || rows.length > maxEntries) throw new Error();
  let size = 0,
    bytes = 0;
  const files: string[] = [];
  const includes: string[] = [];
  const patterns = ["/*"];
  const dirs = new Set<string>();
  for (const row of rows) {
    const match = /^100(?:644|755) blob [0-9a-f]+ +(\d+)\t(.+)$/u.exec(row);
    if (!match || !match[2] || match[2].length > 4096) throw new Error();
    const file = match[2];
    const length = Number(match[1]);
    size += length;
    if (!Number.isSafeInteger(size)) throw new Error();
    const drop = policy.drop.find((prefix) => file === prefix || file.startsWith(prefix + "/"));
    if (!drop) continue;
    if (!literalPath(file)) throw new Error();
    dirs.add("!/" + drop + (drop === file ? "" : "/**"));
    // Evidence may be a relative path, Markdown link or an absolute Windows path.
    // Keep every match on the basename, including duplicates in other directories.
    const name = NodePath.posix.basename(file).toLowerCase();
    if (references.has(evidenceKey(name.split(" ").at(-1)!))) includes.push("/" + file);
    else {
      files.push(file);
      bytes += Math.max(1, Math.ceil(length / 4096)) * 4096;
    }
  }
  if (includes.length > 512) throw new Error();
  return { files, bytes, size, patterns: [...patterns, ...dirs, ...includes].join("\n") + "\n" };
}

type Result = { kind: "blocked" | "low-disk" | "retained" | "full" | "small"; message: string };
const result = (kind: Result["kind"], message: string): Result => ({ kind, message });

export const manageSparse = Effect.fn("Vibe.manageSparse")(
  function* (
    git: VibeGitRunner,
    t: Target,
    policy: StoragePolicy | null,
    reserve: number,
    action: "retain" | "restore" | "probe",
    evidence: string,
    confirm: Effect.Effect<boolean>,
  ) {
    const file = journalPath(t.stateDir, t.itemId, t.path);
    const journal = yield* Effect.tryPromise(() => readJournal(file));
    if (!journal && (action !== "retain" || !policy?.sparse)) return result("full", "");
    if (!managedPath(t.worktreesDir, t.path) || pathKey(t.path) === pathKey(t.root))
      return result("blocked", "Outside managed worktrees.");
    if (
      !t.branch.startsWith("vibe/") ||
      !isValidVibeBranchName(t.branch) ||
      !isValidVibeBranchName(t.base)
    )
      return result("blocked", "Invalid branch.");
    if (journal) {
      if (journal.itemId !== t.itemId) return result("blocked", "Journal belongs to another item.");
      if (action === "retain" && journal.phase === "retained")
        return result("retained", "Already sparse.");
      const checkoutBytes = journal.bytes + 256 * 1024 ** 2;
      const needed = checkoutBytes + reserve;
      // Only a real restore is promised the room. The other files are there
      // already, so what is written cannot be told apart: all of it counts.
      const claim = action === "probe" ? undefined : yield* scopedSpaceClaim;
      const checkSpace = Effect.gen(function* () {
        const reading = yield* space.read(t.path, claim);
        const { fits, free } = yield* space.decide({
          directory: t.path,
          reading,
          required: needed,
          checkoutBytes,
          claim,
        });
        if (fits) return null;
        return (
          "Restore needs " +
          needed +
          " bytes including reserve. " +
          (free !== null && free >= needed
            ? "Another checkout that is still being created needs part of the free space. "
            : "") +
          "Free space and Retry."
        );
      });
      const noRoom = yield* checkSpace;
      if (noRoom !== null) return result("low-disk", noRoom + " Vibe will retry automatically.");
      if (action === "probe") return result("full", "");
      const recovery = journal.phase !== "retained";
      const verified = yield* verify(git, t, true, recovery ? new Set(journal.files) : undefined);
      // The journal can outlive a restart, which can renumber the disk.
      if (
        identityWithoutDevice(verified.identity) !== identityWithoutDevice(journal.identity) ||
        verified.head !== journal.head
      )
        return result("blocked", "Checkout changed since retention.");
      const flags = yield* skipped(git, t.path);
      const allowed = new Set(journal.files);
      if ([...flags].some((path) => !allowed.has(path)))
        return result("blocked", "Unexpected sparse entries.");
      yield* Effect.tryPromise(() => checkFiles(t, journal.files, recovery ? "recover" : "absent"));
      if (!(yield* confirm)) return result("blocked", "Worktree ownership changed.");
      const roomGone = yield* checkSpace;
      if (roomGone !== null) return result("low-disk", roomGone);
      yield* Effect.tryPromise(() => writeJournal(file, { ...journal, phase: "restoring" }));
      yield* run(git, t.path, ["sparse-checkout", "disable"]);
      if (
        (yield* skipped(git, t.path)).size ||
        (yield* run(git, t.path, [
          "config",
          "--bool",
          "--default=false",
          "core.sparseCheckout",
        ])).trim() !== "false"
      )
        return result("blocked", "Checkout remains sparse.");
      // Git may have unlinked files before committing the skip-worktree bits.
      if (recovery) {
        const missing = yield* Effect.tryPromise(() => checkFiles(t, journal.files, "recover"));
        if (missing.length)
          yield* run(
            git,
            t.path,
            [
              "--literal-pathspecs",
              "restore",
              "--worktree",
              "--pathspec-from-file=-",
              "--pathspec-file-nul",
            ],
            missing.join("\0") + "\0",
          );
      }
      yield* Effect.tryPromise(() => checkFiles(t, journal.files, "present"));
      const restored = yield* verify(git, t, true);
      const residue = yield* clearResidue(git, t.path, restored.admin).pipe(
        Effect.as(""),
        Effect.catch((error) => Effect.succeed(" " + error)),
      );
      yield* Effect.tryPromise(() => NodeFSP.unlink(file));
      return result("full", "Restored full checkout." + residue);
    }
    const sparse = policy?.sparse;
    if (!sparse || pathKey(t.root) !== pathKey(sparse.repository))
      return result("blocked", "Repository does not match owner policy.");
    const before = yield* verify(git, t, false);
    if (before.residue) return result("blocked", "Existing worktree config or sparse file.");
    if (
      (yield* skipped(git, t.path)).size ||
      (yield* run(git, t.path, [
        "config",
        "--bool",
        "--default=false",
        "core.sparseCheckout",
      ])).trim() !== "false"
    )
      return result("blocked", "Existing sparse checkout.");
    const tree = yield* run(git, t.path, ["ls-tree", "-rlz", before.head]);
    const selection = yield* Effect.try(() => plan(tree, sparse, evidence)).pipe(
      Effect.mapError(() => "Unsupported paths, evidence or tree size."),
    );
    if (selection.size < sparse.thresholdBytes) return result("small", "");
    if (!selection.files.length) return result("blocked", "No eligible tracked paths.");
    yield* Effect.tryPromise(() => checkFiles(t, selection.files, "present"));
    if (!(yield* confirm)) return result("blocked", "Worktree ownership changed.");
    const latest = yield* verify(git, t, false);
    if (
      before.identity !== latest.identity ||
      before.head !== latest.head ||
      (yield* skipped(git, t.path)).size ||
      !(yield* confirm)
    )
      return result("blocked", "Worktree ownership changed.");
    const record: Journal = {
      phase: "applying",
      itemId: t.itemId,
      identity: before.identity,
      head: before.head,
      files: selection.files,
      bytes: selection.bytes,
    };
    yield* Effect.tryPromise(() => writeJournal(file, record));
    yield* run(
      git,
      t.path,
      ["sparse-checkout", "set", "--no-cone", "--no-sparse-index", "--stdin"],
      selection.patterns,
    );
    const flags = yield* skipped(git, t.path);
    if (flags.size !== selection.files.length || selection.files.some((path) => !flags.has(path)))
      return result("blocked", "Sparse verification failed. Recovery pending.");
    yield* Effect.tryPromise(() => checkFiles(t, selection.files, "absent"));
    yield* Effect.tryPromise(() => writeJournal(file, { ...record, phase: "retained" }));
    return result(
      "retained",
      "Retained sparse checkout. Dropped " +
        selection.files.length +
        " tracked files (" +
        selection.bytes +
        " estimated bytes).",
    );
  },
  Effect.catch((error) =>
    Effect.succeed(
      result(
        "blocked",
        typeof error === "string" ? error : "Cannot verify sparse worktree or recovery record.",
      ),
    ),
  ),
  Effect.scoped,
);
