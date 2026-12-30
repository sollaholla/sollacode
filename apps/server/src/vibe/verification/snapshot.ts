// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - Streams git objects straight to disk under a process deadline.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ensurePrivateDirectory,
  isWindows,
  readBoundedFile,
  readFileHash,
  systemRoot,
} from "./files.ts";
import { abortsWindowsPath } from "../../pathSecurity.ts";
import { type SpaceClaim, listSpacePromises } from "../spacePromises.ts";
import { PathCollisions, foldedPath, isUnderRoot, repoPathProblem } from "./repoPaths.ts";

/**
 * Materializes one commit's tracked files from git objects. Nothing comes from
 * a working tree, so uncommitted edits, ignored files, `.gitattributes`
 * filters, export rules and hooks never reach the snapshot, and every byte is
 * checked against the blob id it claims to be.
 */

const GIT_TIMEOUT_MS = 120_000;
const MAX_GIT_OUTPUT = 64 * 1024 * 1024;

export class SnapshotRefused extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Git gave no answer because this computer was too busy to run it, which says
 * nothing about the commit or its objects. Asking again later can succeed.
 */
export class GitUnanswered extends SnapshotRefused {}

/** Errors that mean the host had nothing left to give, not that a file or program is bad. */
const HOST_PRESSURE_CODES = new Set(["EAGAIN", "EBUSY", "EMFILE", "ENFILE", "ENOMEM"]);
export const isHostPressure = (error: unknown) =>
  HOST_PRESSURE_CODES.has(String((error as NodeJS.ErrnoException | undefined)?.code));

/** Whether something failed only because this computer was too busy for it. */
export const isUnanswered = (error: unknown) =>
  error instanceof GitUnanswered || isHostPressure(error);

/** Signals another program or the system uses to end git; a crash has its own. */
const OUTSIDE_SIGNALS = new Set<unknown>(["SIGHUP", "SIGINT", "SIGKILL", "SIGTERM"]);
/** Windows exits for no memory, no commit left, and a program that could not load for lack of either. */
const OUT_OF_MEMORY_EXITS = new Set<unknown>([0xc0000017, 0xc000012d, 0xc0000142]);

export type ObjectFormat = "sha1" | "sha256";

/** The object format an exact commit id implies. */
export const formatOf = (oid: string): ObjectFormat | undefined =>
  /^[0-9a-f]{40}$/u.test(oid) ? "sha1" : /^[0-9a-f]{64}$/u.test(oid) ? "sha256" : undefined;

/** Largest commit or tree object git may load for planning. */
const MAX_TREE_OBJECT_BYTES = 16 * 1024 * 1024;
/**
 * Largest single allocation any git call may make unless it sets its own.
 * Metadata lookups can loop on a malformed pack (a delta whose base is
 * itself), growing memory until this cap stops them.
 */
const DEFAULT_ALLOC_LIMIT = MAX_TREE_OBJECT_BYTES + 1024 * 1024;
/** Smallest single allocation git may make while extracting blobs. */
const BLOB_ALLOC_FLOOR = 256 * 1024 * 1024;

/**
 * Plumbing only: no replace refs, no system or global config, no prompts or
 * locks, and no transport of any kind. Git also never reads the repository's
 * own config, hooks or refs: `GIT_DIR` is a runner-owned directory and only
 * the object store is borrowed, so includes, partial-clone remotes and other
 * repository settings cannot reach the host. `allocLimit` caps any single
 * allocation, so a small compressed object cannot expand without bound.
 * `PATH` is only git's own folder and the system folders: Windows also looks
 * for DLLs on `PATH`, and the server's could name a checkout. Global config
 * is an empty file inside the private git directory, never a device path:
 * Git for Windows refuses `\\.\nul` and exits before doing anything.
 */
export function gitEnv(
  source: { readonly git: string; readonly gitDir: string; readonly objects: string },
  allocLimit: number,
  windows = isWindows,
): NodeJS.ProcessEnv {
  const system = systemRoot();
  return {
    PATH: windows
      ? [NodePath.win32.dirname(source.git), NodePath.win32.join(system, "System32"), system].join(
          ";",
        )
      : "/usr/bin:/bin",
    ...(windows ? { SystemRoot: system, SystemDrive: system.slice(0, 2) } : {}),
    GIT_DIR: source.gitDir,
    GIT_OBJECT_DIRECTORY: source.objects,
    GIT_ALLOC_LIMIT: String(allocLimit),
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NodePath.join(source.gitDir, EMPTY_CONFIG),
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
  };
}

/** An empty file and an empty folder inside the private git directory. */
const EMPTY_CONFIG = "empty-config";
const NO_HOOKS = "no-hooks";

export const gitArgs = (gitDir: string, args: ReadonlyArray<string>) => [
  "--literal-pathspecs",
  "--no-lazy-fetch",
  "-c",
  "protocol.allow=never",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=" + NodePath.join(gitDir, NO_HOOKS),
  ...args,
];

const realDirectory = (path: string) => {
  const stat = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  return stat?.isDirectory() === true && !stat.isSymbolicLink();
};

const realDirectoryAsync = (path: string) =>
  NodeFS.promises.lstat(path).then(
    (stat) => stat.isDirectory() && !stat.isSymbolicLink(),
    () => false,
  );

/** Entries an object store may hold; a larger one needs `git gc` first. */
export const MAX_STORE_ENTRIES = 500_000;

/**
 * A repository's object store that has been checked for this operation. Only
 * `openObjectStore` makes one, so git never reads an unchecked store.
 */
export class ObjectStore {
  readonly objects: string;
  /** The owner's git executable, whose hash matched for this operation. */
  readonly git: string;
  private constructor(objects: string, git: string) {
    this.objects = objects;
    this.git = git;
  }
  /** @internal */
  static checked(objects: string, git: string) {
    return new ObjectStore(objects, git);
  }
}

/** Where objects come from and which git reads them; an owner project fits. */
export interface GitSource {
  readonly repositoryRoot: string;
  readonly git: { readonly path: string; readonly sha256: string };
}

const MAX_GIT_BINARY_BYTES = 256 * 1024 * 1024;

/**
 * Checks `<repository>/.git/objects` before each operation reads it. Git opens
 * objects by path, so a link anywhere in the store could lead it to another
 * folder or a network share. Everything in the store must be a plain
 * directory or file, alternate stores are refused, and the walk is bounded,
 * asynchronous and stoppable. Git itself is the owner's pinned executable,
 * never one found on PATH, which could sit inside a repository.
 */
export async function openObjectStore(
  source: GitSource,
  signal?: AbortSignal,
  maxEntries = MAX_STORE_ENTRIES,
): Promise<ObjectStore> {
  const gitHash = await readFileHash(source.git.path, MAX_GIT_BINARY_BYTES, signal).catch(
    (error: unknown) => {
      if (isHostPressure(error)) throw new GitUnanswered("git could not be read");
      return undefined;
    },
  );
  if (gitHash !== source.git.sha256)
    throw new SnapshotRefused(
      signal?.aborted ? "stopped" : "git does not match the owner's pinned hash",
    );
  const dotGit = NodePath.join(source.repositoryRoot, ".git");
  const objects = NodePath.join(dotGit, "objects");
  if (!(await realDirectoryAsync(dotGit)) || !(await realDirectoryAsync(objects)))
    throw new SnapshotRefused("the repository has no plain .git object store");
  let entries = 0;
  const walk = async (directory: string, depth: number): Promise<void> => {
    for await (const entry of await NodeFS.promises.opendir(directory, { bufferSize: 256 })) {
      if (signal?.aborted) throw new SnapshotRefused("stopped");
      if (++entries > maxEntries)
        throw new SnapshotRefused("the object store holds too many files; run git gc");
      // Checked before the name reaches any filesystem call.
      if (abortsWindowsPath(entry.name))
        throw new SnapshotRefused("the object store contains an unusable file name");
      const path = NodePath.join(directory, entry.name);
      // Checked here, after `info` itself proved to be a real directory.
      // Windows matches names regardless of case and trailing dots or spaces.
      // Folded like snapshot paths: `alternateſ` is `ALTERNATES` on NTFS.
      const name = foldedPath(entry.name)
        .toLowerCase()
        .replace(/[. ]+$/u, "");
      if (depth === 1 && (name === "alternates" || name === "http-alternates"))
        throw new SnapshotRefused("repositories with alternate object stores are not supported");
      // Directory entries report links and reparse points as links; an
      // unknown type is resolved with lstat.
      const kind = entry.isFile()
        ? "file"
        : entry.isDirectory()
          ? "directory"
          : entry.isSymbolicLink()
            ? "link"
            : await NodeFS.promises.lstat(path).then(
                (stat) => (stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "link"),
                () => "link",
              );
      if (kind === "file") continue;
      if (kind === "directory" && depth < 3 && (await realDirectoryAsync(path))) {
        await walk(path, depth + 1);
        continue;
      }
      throw new SnapshotRefused("the object store contains a link or special file");
    }
  };
  try {
    await walk(objects, 0);
  } catch (error) {
    if (error instanceof SnapshotRefused) throw error;
    throw new (isHostPressure(error) ? GitUnanswered : SnapshotRefused)(
      "the object store cannot be read",
    );
  }
  return ObjectStore.checked(objects, source.git.path);
}

const gitDirectories = new Map<ObjectFormat, string>();

/** A private, empty bare git directory with a fixed config, made once per process. */
export function runnerGitDirectory(format: ObjectFormat) {
  const existing = gitDirectories.get(format);
  if (existing && realDirectory(existing)) return existing;
  const directory = ensurePrivateDirectory(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-verify-git-")),
  );
  if (!directory) throw new SnapshotRefused("a private git directory could not be made");
  NodeFS.mkdirSync(NodePath.join(directory, "refs"), { mode: 0o700 });
  NodeFS.mkdirSync(NodePath.join(directory, NO_HOOKS), { mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(directory, EMPTY_CONFIG), "", { flag: "wx", mode: 0o600 });
  NodeFS.writeFileSync(NodePath.join(directory, "HEAD"), "ref: refs/heads/main\n", { flag: "wx" });
  NodeFS.writeFileSync(
    NodePath.join(directory, "config"),
    [
      "[core]",
      "\trepositoryformatversion = 1",
      "\tbare = true",
      "\tcommitGraph = false",
      "[extensions]",
      `\tobjectformat = ${format}`,
      "",
    ].join("\n"),
    { flag: "wx", mode: 0o600 },
  );
  gitDirectories.set(format, directory);
  return directory;
}

interface GitOptions {
  /** The checked object store, and with it the git that may read it. */
  readonly store: ObjectStore;
  readonly format?: ObjectFormat;
  readonly input?: string;
  readonly signal?: AbortSignal;
  /** Overrides the default cap, which every git call gets. */
  readonly allocLimit?: number;
  /** Overrides `MAX_GIT_OUTPUT` when a caller wants a tighter stdout bound. */
  readonly maxOutputBytes?: number;
}

const MAX_GIT_STDERR = 2048;
const MAX_GIT_REASON = 300;
const CONTROL_CHARACTERS =
  // eslint-disable-next-line no-control-regex -- control characters are what it removes.
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]+/gu;
const REGEXP_SPECIALS = /[.*+?^${}()|[\]\\]/gu;

/**
 * Replaces host paths in git's words with labels, so a receipt never shows the
 * owner's account, home or temp folders. A hostile repository can make git
 * name them on purpose, for example with a corrupt loose object. When any
 * spelling of a path holds a line break, a cut at that break could leave part
 * of it behind, so nothing is returned.
 */
export function redactPaths(
  text: string,
  paths: ReadonlyArray<readonly [path: string, label: string]>,
): string {
  const spellings: Array<readonly [string, string]> = [];
  for (const [path, label] of paths) {
    let real: string | undefined;
    try {
      real = NodeFS.realpathSync.native(path);
    } catch {
      real = undefined;
    }
    for (const spelling of [path, real]) {
      // A root alone would turn every slash into a label.
      if (!spelling || NodePath.parse(spelling).root === spelling) continue;
      for (const slashes of [
        spelling,
        spelling.replaceAll("\\", "/"),
        spelling.replaceAll("/", "\\"),
      ])
        spellings.push([slashes, label]);
    }
  }
  if (spellings.some(([spelling]) => /[\r\n]/u.test(spelling))) return "";
  // Longest first, so a folder inside another gets its own label.
  spellings.sort((a, b) => b[0].length - a[0].length);
  let result = text;
  for (const [spelling, label] of spellings)
    result = result.replace(
      new RegExp(spelling.replace(REGEXP_SPECIALS, "\\$&"), isWindows ? "giu" : "gu"),
      label,
    );
  return result;
}

/** Windows reports crashes as NTSTATUS codes, which read best in hex. */
const exitStatus = (code: number | null) =>
  code === null ? "none" : code > 0xffff ? `0x${code.toString(16)}` : String(code);

/**
 * Starts git with the runner's fixed environment. Its stderr is always
 * drained, keeping only the first bytes, so a failure can say why without git
 * ever blocking on a full pipe.
 */
function spawnGit(args: ReadonlyArray<string>, options: GitOptions) {
  const gitDir = runnerGitDirectory(options.format ?? "sha1");
  /** A git that cannot start is a host problem: unsupported, never a failed run. */
  const cannotStart = (error: NodeJS.ErrnoException | undefined) =>
    new (isHostPressure(error) ? GitUnanswered : SnapshotRefused)(
      `git ${args[0]} could not start (${(error?.code ?? "error").slice(0, 40)})`,
    );
  let child: NodeChildProcess.ChildProcessWithoutNullStreams;
  try {
    child = NodeChildProcess.spawn(options.store.git, gitArgs(gitDir, args), {
      cwd: gitDir,
      env: gitEnv(
        { git: options.store.git, gitDir, objects: options.store.objects },
        options.allocLimit ?? DEFAULT_ALLOC_LIMIT,
      ),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    // Node throws, rather than emitting, for most start failures (EPERM, UNKNOWN).
    throw cannotStart(error as NodeJS.ErrnoException);
  }
  // Out of handles, Node starts nothing, makes no pipes and emits the error later.
  if (!child.stdin || !child.stdout || !child.stderr) {
    child.on("error", () => undefined);
    throw new GitUnanswered(`git ${args[0]} could not start (no pipes)`);
  }
  let stderr = Buffer.alloc(0);
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < MAX_GIT_STDERR)
      stderr = Buffer.concat([stderr, chunk]).subarray(0, MAX_GIT_STDERR);
  });
  const repository = NodePath.dirname(NodePath.dirname(options.store.objects));
  /** Why git failed, for a receipt: its exit status and the start of its stderr. */
  const failure = (code: number | null, timedOut: boolean) => {
    if (timedOut) return `git ${args[0]} timed out`;
    // A path cut by the cap would escape redaction, so a full buffer keeps whole lines only.
    const complete =
      stderr.length < MAX_GIT_STDERR ? stderr : stderr.subarray(0, stderr.lastIndexOf(0x0a) + 1);
    const paths = [
      [gitDir, "<git-dir>"],
      [options.store.objects, "<objects>"],
      [repository, "<repository>"],
      [NodePath.dirname(options.store.git), "<git>"],
      [NodeOS.tmpdir(), "<temp>"],
      [NodeOS.homedir(), "~"],
    ] as const;
    const said = Array.from(
      redactPaths(complete.toString("utf8"), paths).replace(CONTROL_CHARACTERS, " ").trim(),
    );
    // Cut by code point, so no half of a surrogate pair is kept.
    const reason = said.slice(0, MAX_GIT_REASON).join("");
    return `git ${args[0]} failed (exit ${exitStatus(code)})${reason ? `: ${reason}` : ""}`;
  };
  /** `failure` as an error: unanswered when git ran out of time or was ended from outside. */
  const stopped = (code: number | null, signal: NodeJS.Signals | null, timedOut: boolean) =>
    new (timedOut || OUTSIDE_SIGNALS.has(signal) || OUT_OF_MEMORY_EXITS.has(code)
      ? GitUnanswered
      : SnapshotRefused)(failure(code, timedOut));
  return { child, failure, cannotStart, stopped };
}

/**
 * Runs a git plumbing command and returns its bounded stdout. Aborting kills
 * git and settles only once it has exited.
 */
export function git(args: ReadonlyArray<string>, options: GitOptions): Promise<Buffer> {
  const { signal } = options;
  const maxOutput = options.maxOutputBytes ?? MAX_GIT_OUTPUT;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new SnapshotRefused("stopped"));
    const { child, cannotStart, stopped } = spawnGit(args, options);
    const chunks: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, GIT_TIMEOUT_MS);
    const onAbort = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxOutput) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(cannotStart(error));
    });
    child.on("close", (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) reject(new SnapshotRefused("stopped"));
      else if (code === 0 && size <= maxOutput) resolve(Buffer.concat(chunks));
      else if (size > maxOutput) reject(new SnapshotRefused(`git ${args[0]} output too large`));
      else reject(stopped(code, exitSignal, timedOut));
    });
  });
}

export interface CommitIdentity {
  readonly commit: string;
  readonly tree: string;
  readonly objectFormat: ObjectFormat;
}

/**
 * The pinned git's reported version, after the same store and hash checks a
 * run makes. Throws `SnapshotRefused` when git cannot run or says nothing.
 */
export async function gitVersion(
  store: ObjectStore,
  signal?: AbortSignal,
): Promise<{ readonly version: string; readonly supported: boolean }> {
  // A git that cannot run says so; only a git that runs is judged by its version.
  const output = (await git(["--version"], { store, ...(signal ? { signal } : {}) })).toString(
    "utf8",
  );
  const version = /git version (\d+)\.(\d+)[0-9A-Za-z.]*/u.exec(output);
  if (!version) throw new SnapshotRefused("git did not report a version");
  const [major, minor] = [Number(version[1]), Number(version[2])];
  return { version: version[0], supported: major > 2 || (major === 2 && minor >= 44) };
}

/** Git older than 2.44 lacks `--no-lazy-fetch`; such hosts are unsupported. */
async function requireGit(store: ObjectStore, signal?: AbortSignal) {
  if (!(await gitVersion(store, signal)).supported)
    throw new SnapshotRefused("git 2.44 or newer is required");
}

const MAX_OBJECT_BATCH_BYTES = 48 * 1024 * 1024;

export type ObjectType = "commit" | "tree" | "blob";

const parseObjectHeader = (line: string) => {
  const header = /^([0-9a-f]+) (\w+) (\d{1,12})$/u.exec(line);
  return header ? { oid: header[1]!, type: header[2]!, size: Number(header[3]) } : undefined;
};

/** An object over the size limits: it stays too large however often it is asked for. */
class ObjectTooLarge extends SnapshotRefused {}

/** Sizes from git's headers, refusing a missing, wrongly typed or oversized object. */
function checkedSizes(
  oids: ReadonlyArray<string>,
  headers: ReadonlyArray<string>,
  type: ObjectType,
  maxSingleBytes: number,
): ReadonlyArray<number> {
  let total = 0;
  return oids.map((oid, index) => {
    const header = parseObjectHeader(headers[index] ?? "");
    if (header?.oid !== oid) throw new SnapshotRefused(`${type} not found`);
    if (header.type !== type) throw new SnapshotRefused(`unreadable ${type} object`);
    total += header.size;
    if (header.size > maxSingleBytes || total > MAX_OBJECT_BATCH_BYTES)
      throw new ObjectTooLarge(`${type} objects too large`);
    return header.size;
  });
}

/** Refuses content that does not hash to the id it was asked for by. */
function checkContent(format: ObjectFormat, type: ObjectType, oid: string, body: Buffer) {
  const hash = NodeCrypto.createHash(format)
    .update(`${type} ${body.length}\0`)
    .update(body)
    .digest("hex");
  if (hash !== oid) throw new SnapshotRefused(`${type} object does not match its id`);
}

/**
 * Reads commit or tree objects and checks every one against its id and
 * expected type. Sizes are checked from object headers first, and git runs
 * under an allocation cap, so an object that inflates past the limit is
 * refused before git materializes it. Git does not hash loose objects when it
 * reads them, so a rewritten commit or tree file would otherwise go unnoticed.
 * Each call starts git twice; `openObjectBatch` serves many reads from one.
 */
export async function readVerifiedObjects(
  store: ObjectStore,
  format: ObjectFormat,
  oids: ReadonlyArray<string>,
  type: ObjectType,
  signal?: AbortSignal,
  maxSingleBytes = MAX_TREE_OBJECT_BYTES,
): Promise<Map<string, Buffer>> {
  if (oids.length === 0) return new Map();
  const request = {
    store,
    format,
    input: oids.map((oid) => oid + "\n").join(""),
    allocLimit: DEFAULT_ALLOC_LIMIT,
    ...(signal ? { signal } : {}),
  };
  const headers = (await git(["cat-file", "--batch-check"], request)).toString("utf8").split("\n");
  checkedSizes(oids, headers, type, maxSingleBytes);
  const output = await git(["cat-file", "--batch"], request);
  const objects = new Map<string, Buffer>();
  let offset = 0;
  for (const oid of oids) {
    const newline = output.indexOf(0x0a, offset);
    const header = parseObjectHeader(output.toString("utf8", offset, newline));
    if (newline < 0 || header?.oid !== oid || header.type !== type)
      throw new SnapshotRefused(`unreadable ${type} object`);
    const { size } = header;
    const body = output.subarray(newline + 1, newline + 1 + size);
    if (body.length !== size || output[newline + 1 + size] !== 0x0a)
      throw new SnapshotRefused(`truncated ${type} object`);
    checkContent(format, type, oid, body);
    objects.set(oid, body);
    offset = newline + 2 + size;
  }
  return objects;
}

/** Longest this module works through ready data before other work gets a turn. */
const WORK_SLICE_MS = 20;

/**
 * Keeps a long run of checks from holding the server's only thread: call
 * `rest` whenever `due`, and everything else waiting gets its turn.
 */
export function createPacer() {
  let since = performance.now();
  return {
    due: () => performance.now() - since >= WORK_SLICE_MS,
    rest: async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      since = performance.now();
    },
  };
}

/** Where a reader gets its verified objects. `close` leaves nothing running. */
export interface ObjectSource {
  read(
    oids: ReadonlyArray<string>,
    type: ObjectType,
    maxSingleBytes?: number,
  ): Promise<Map<string, Buffer>>;
  close(): Promise<void>;
}

/** One running `git cat-file`, and what it has said that nobody has read yet. */
function startObjectProcess(store: ObjectStore, format: ObjectFormat) {
  const { child, cannotStart, stopped } = spawnGit(["cat-file", "--batch-command", "--buffer"], {
    store,
    format,
    allocLimit: DEFAULT_ALLOC_LIMIT,
  });
  let chunks: Buffer[] = [];
  let buffered = 0;
  let timedOut = false;
  let ended: SnapshotRefused | undefined;
  let wake: (() => void) | undefined;
  const exited = new Promise<void>((resolve) => {
    const end = (reason: SnapshotRefused) => {
      ended ??= reason;
      wake?.();
      resolve();
    };
    child.on("error", (error: NodeJS.ErrnoException) => {
      // With a pid it did start; only its exit ends it then.
      if (child.pid === undefined) end(cannotStart(error));
    });
    child.on("close", (code, signal) => {
      end(
        buffered > MAX_GIT_OUTPUT
          ? new SnapshotRefused("git cat-file output too large")
          : stopped(code, signal, timedOut),
      );
    });
  });
  child.stdin.on("error", () => undefined);
  child.stdout.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    buffered += chunk.length;
    if (buffered > MAX_GIT_OUTPUT) child.kill("SIGKILL");
    wake?.();
  });
  /** Waits for more output, or throws why there will be none. */
  const more = async () => {
    if (ended) throw ended;
    await new Promise<void>((resolve) => (wake = resolve));
    wake = undefined;
  };
  /** The next `length` buffered bytes, joining chunks only when they span several. */
  const consume = (length: number) => {
    if (chunks.length > 1 && chunks[0]!.length < length) chunks = [Buffer.concat(chunks)];
    const head = chunks[0] ?? Buffer.alloc(0);
    if (head.length > length) chunks[0] = head.subarray(length);
    else chunks.shift();
    buffered -= length;
    return head.subarray(0, length);
  };
  const findNewline = () => {
    const newline = chunks[0]?.indexOf(0x0a) ?? -1;
    if (newline >= 0 || chunks.length < 2) return newline;
    chunks = [Buffer.concat(chunks)];
    return chunks[0]!.indexOf(0x0a);
  };
  return {
    hasEnded: () => ended !== undefined || child.exitCode !== null || child.signalCode !== null,
    ask: (commands: string) => void child.stdin.write(commands),
    line: async () => {
      for (;;) {
        const newline = findNewline();
        if (newline >= 0) return consume(newline + 1).toString("utf8", 0, newline);
        if (buffered > 256) throw new SnapshotRefused("unreadable object header");
        await more();
      }
    },
    bytes: async (length: number) => {
      for (;;) {
        if (buffered >= length) return consume(length);
        await more();
      }
    },
    expire: () => {
      timedOut = true;
      child.kill("SIGKILL");
    },
    /** Ends git, which only ever reads, and settles once it has exited. */
    stop: () => {
      if (!ended) child.kill("SIGKILL");
      return exited;
    },
  };
}

/**
 * Serves many verified reads from one `git cat-file`, which starts with the
 * first read. The checks are those of `readVerifiedObjects`: headers before
 * content, both size limits, the allocation cap, and every object against its
 * id. A git that fails or falls out of step is ended, and the next read starts
 * another. The store was checked for one operation, so a batch belongs to that
 * operation and must be closed with it.
 */
export function openObjectBatch(
  store: ObjectStore,
  format: ObjectFormat,
  signal?: AbortSignal,
  /** Longest one exchange with git may take; lowered only by tests. */
  timeoutMs = GIT_TIMEOUT_MS,
): ObjectSource {
  let running: ReturnType<typeof startObjectProcess> | undefined;
  let closed = false;
  let turn: Promise<unknown> = Promise.resolve();
  const pacer = createPacer();
  const onAbort = () => void running?.stop();
  signal?.addEventListener("abort", onAbort, { once: true });

  const exchange = async <T>(
    command: "info" | "contents",
    oids: ReadonlyArray<string>,
    receive: (from: ReturnType<typeof startObjectProcess>) => Promise<T>,
  ): Promise<T> => {
    if (closed || signal?.aborted) throw new SnapshotRefused("stopped");
    if (running?.hasEnded()) running = undefined;
    const from = (running ??= startObjectProcess(store, format));
    const timer = setTimeout(from.expire, timeoutMs);
    try {
      from.ask(oids.map((oid) => `${command} ${oid}\n`).join("") + "flush\n");
      return await receive(from);
    } catch (error) {
      // Replies left unread would answer the next request.
      if (running === from) running = undefined;
      await from.stop();
      throw closed || signal?.aborted ? new SnapshotRefused("stopped") : error;
    } finally {
      clearTimeout(timer);
    }
  };

  const read = async (oids: ReadonlyArray<string>, type: ObjectType, maxSingleBytes: number) => {
    const objects = new Map<string, Buffer>();
    if (oids.length === 0) return objects;
    // Ids are written into a command stream, so nothing but an id may reach it.
    if (!oids.every((oid) => formatOf(oid) === format))
      throw new SnapshotRefused(`${type} not found`);
    const headers = await exchange("info", oids, async (from) => {
      const lines: string[] = [];
      for (const _ of oids) lines.push(await from.line());
      return lines;
    });
    const sizes = checkedSizes(oids, headers, type, maxSingleBytes);
    return exchange("contents", oids, async (from) => {
      for (const [index, oid] of oids.entries()) {
        const header = parseObjectHeader(await from.line());
        const size = sizes[index]!;
        if (header?.oid !== oid || header.type !== type || header.size !== size)
          throw new SnapshotRefused(`unreadable ${type} object`);
        const reply = await from.bytes(size + 1);
        if (reply[size] !== 0x0a) throw new SnapshotRefused(`truncated ${type} object`);
        const body = reply.subarray(0, size);
        checkContent(format, type, oid, body);
        objects.set(oid, body);
        if (pacer.due()) await pacer.rest();
      }
      return objects;
    });
  };

  return {
    read: (oids, type, maxSingleBytes = MAX_TREE_OBJECT_BYTES) => {
      const result = turn.then(() => read(oids, type, maxSingleBytes));
      turn = result.catch(() => undefined);
      return result;
    },
    close: async () => {
      closed = true;
      signal?.removeEventListener("abort", onAbort);
      await running?.stop();
      await turn;
    },
  };
}

/** Resolves an exact commit id and its verified root tree. Abbreviations and refs are refused. */
export async function resolveCommit(
  source: GitSource,
  commit: string,
  signal?: AbortSignal,
): Promise<CommitIdentity> {
  if (!formatOf(commit)) throw new SnapshotRefused("not a full commit id");
  return resolveCommitIn(await openObjectStore(source, signal), commit, signal);
}

/** `resolveCommit` against a store already checked for this operation. */
export async function resolveCommitIn(
  store: ObjectStore,
  commit: string,
  signal?: AbortSignal,
): Promise<CommitIdentity> {
  const format = formatOf(commit);
  if (!format) throw new SnapshotRefused("not a full commit id");
  await requireGit(store, signal);
  const body = (await readVerifiedObjects(store, format, [commit], "commit", signal)).get(commit);
  const tree = /^tree ([0-9a-f]+)\n/u.exec(body?.toString("utf8", 0, 200) ?? "")?.[1];
  if (!tree || tree.length !== commit.length) throw new SnapshotRefused("unreadable commit");
  return { commit, tree, objectFormat: format };
}

/**
 * The include roots that name nothing in a commit, found by walking only the
 * trees on each root's path. Every tree is verified against its id.
 */
export async function missingRoots(
  store: ObjectStore,
  identity: CommitIdentity,
  roots: ReadonlyArray<string>,
  signal?: AbortSignal,
): Promise<ReadonlyArray<string>> {
  const oidBytes = identity.objectFormat === "sha1" ? 20 : 32;
  const missing: string[] = [];
  for (const root of roots) {
    let tree: string = identity.tree;
    const segments = root.split("/");
    for (const [index, segment] of segments.entries()) {
      const objects = await readVerifiedObjects(
        store,
        identity.objectFormat,
        [tree],
        "tree",
        signal,
      );
      const body: Buffer | undefined = objects.get(tree);
      const entry = body
        ? [...parseTree(body, oidBytes)].find((candidate) => candidate.name === segment)
        : undefined;
      const last = index === segments.length - 1;
      if (!entry || (!last && entry.mode !== "40000")) {
        missing.push(root);
        break;
      }
      if (last) break;
      tree = entry.oid;
    }
  }
  return missing;
}

/** Longest ref name and largest packed-refs file the owner check reads. */
const MAX_HEAD_BYTES = 4096;
const MAX_PACKED_REFS_BYTES = 8 * 1024 * 1024;
const SAFE_REF = /^refs\/[A-Za-z0-9._/-]{1,240}$/u;

/**
 * The commit the repository's HEAD names, read from `.git/HEAD` and its ref
 * without running git or reading any repository config. Each file is a
 * bounded read that never follows a link. Undefined when HEAD cannot be read
 * this way (a worktree link, an unborn branch, an unusual ref).
 */
export function headCommit(repositoryRoot: string): string | undefined {
  const dotGit = NodePath.join(repositoryRoot, ".git");
  if (!realDirectory(dotGit)) return undefined;
  const head = readBoundedFile(NodePath.join(dotGit, "HEAD"), MAX_HEAD_BYTES)
    ?.toString("utf8")
    .trim();
  if (!head) return undefined;
  if (formatOf(head)) return head;
  const ref = /^ref: (.+)$/u.exec(head)?.[1];
  if (!ref || !SAFE_REF.test(ref) || ref.split("/").some((part) => part === ".." || part === ""))
    return undefined;
  const loose = readBoundedFile(NodePath.join(dotGit, ...ref.split("/")), MAX_HEAD_BYTES)
    ?.toString("utf8")
    .trim();
  if (loose !== undefined) return formatOf(loose) ? loose : undefined;
  const packed = readBoundedFile(NodePath.join(dotGit, "packed-refs"), MAX_PACKED_REFS_BYTES);
  for (const line of packed?.toString("utf8").split("\n") ?? []) {
    const [oid, name] = line.trim().split(" ");
    if (name === ref && oid && formatOf(oid)) return oid;
  }
  return undefined;
}

export interface SnapshotEntry {
  readonly path: string;
  readonly oid: string;
  readonly size: number;
  readonly executable: boolean;
}

export interface SnapshotPlan {
  readonly entries: ReadonlyArray<SnapshotEntry>;
  readonly bytes: number;
  /** Undefined for the whole tree; otherwise the owner's include roots. */
  readonly roots: ReadonlyArray<string> | undefined;
}

export interface SnapshotLimits {
  readonly maxFiles: number;
  readonly maxSnapshotBytes: number;
}

// `ignoreBOM` keeps a leading U+FEFF: names must stay exactly as committed.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const MAX_TREE_DEPTH = 64;

/** Entries of a verified tree object: `<mode> <name>\0<raw id>` repeated. */
export function* parseTree(body: Buffer, oidBytes: number) {
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    const nul = space < 0 ? -1 : body.indexOf(0x00, space);
    if (space < 0 || nul < 0 || nul + 1 + oidBytes > body.length)
      throw new SnapshotRefused("unreadable tree object");
    let name: string;
    try {
      name = utf8.decode(body.subarray(space + 1, nul));
    } catch {
      throw new SnapshotRefused("a path is not valid UTF-8");
    }
    yield {
      mode: body.toString("ascii", offset, space),
      name,
      oid: body.toString("hex", nul + 1, nul + 1 + oidBytes),
    };
    offset = nul + 1 + oidBytes;
  }
}

const MAX_SYMLINK_TARGET_BYTES = 4096;

/**
 * Resolves a tracked git symlink (`120000`) target relative to its repository
 * path. Returns `{ resolved, exact }` when the target stays strictly inside
 * the repository, or `undefined` if it is absolute, malformed, or escapes.
 */
export function resolveIntraRepoSymlinkTarget(
  linkPath: string,
  rawTargetBytes: Buffer,
): { readonly resolved: string; readonly exact: boolean } | undefined {
  let rawTarget: string;
  try {
    rawTarget = utf8.decode(rawTargetBytes);
  } catch {
    return undefined;
  }
  const stripped = rawTarget.replace(/\r?\n$/u, "");
  const exact = stripped === rawTarget;
  if (
    stripped.length === 0 ||
    stripped.includes("\0") ||
    stripped.startsWith("/") ||
    stripped.startsWith("\\") ||
    /^[A-Za-z]:/u.test(stripped) ||
    stripped.includes("\\")
  ) {
    return undefined;
  }
  const parent = NodePath.posix.dirname(linkPath);
  const joined = parent === "." ? stripped : `${parent}/${stripped}`;
  const resolved = NodePath.posix.normalize(joined).replace(/\/+$/u, "");
  if (
    resolved.length === 0 ||
    resolved === "." ||
    resolved === ".." ||
    resolved.startsWith("../") ||
    resolved.startsWith("/")
  ) {
    return undefined;
  }
  if (repoPathProblem(resolved)) return undefined;
  return { resolved, exact };
}

export async function lookupVerifiedTreeEntry(
  store: ObjectStore,
  identity: CommitIdentity,
  repoPath: string,
  signal?: AbortSignal,
): Promise<{ readonly mode: string; readonly oid: string } | undefined> {
  const oidBytes = identity.objectFormat === "sha1" ? 20 : 32;
  const parts = repoPath.split("/");
  let treeOid = identity.tree;
  for (let i = 0; i < parts.length; i += 1) {
    const trees = await readVerifiedObjects(
      store,
      identity.objectFormat,
      [treeOid],
      "tree",
      signal,
    );
    const body = trees.get(treeOid);
    if (!body) return undefined;
    let matched: { readonly mode: string; readonly oid: string } | undefined;
    for (const entry of parseTree(body, oidBytes)) {
      if (entry.name === parts[i]) {
        matched = { mode: entry.mode, oid: entry.oid };
        break;
      }
    }
    if (!matched) return undefined;
    if (i === parts.length - 1) return matched;
    if (matched.mode !== "40000") return undefined;
    treeOid = matched.oid;
  }
  return undefined;
}

export interface PlanSnapshotOptions {
  /**
   * Skip gitlink submodule entries (`160000`) instead of refusing the snapshot.
   * Used by ad-hoc verification runs on repositories that contain vendored
   * submodules outside the code under test.
   */
  readonly skipSubmodules?: boolean;
}

/**
 * Lists what a snapshot would write, from the verified commit and trees, and
 * refuses it before anything is written: escaping links, unsupported
 * submodules, unsafe or colliding paths, and anything over the limits.
 * Intra-repo symlinks to tracked regular files are materialized as regular
 * files verified against their target blob id; intra-repo directory or
 * dangling symlinks are skipped rather than creating symlinks in the snapshot.
 */
export async function planSnapshot(
  source: GitSource,
  identity: CommitIdentity,
  roots: ReadonlyArray<string> | undefined,
  limits: SnapshotLimits,
  signal?: AbortSignal,
  options?: PlanSnapshotOptions,
): Promise<SnapshotPlan> {
  const store = await openObjectStore(source, signal);
  const oidBytes = identity.objectFormat === "sha1" ? 20 : 32;
  const wanted = (path: string) => !roots || roots.some((root) => isUnderRoot(path, root));
  const onTheWay = (directory: string) =>
    !roots ||
    roots.some((root) => isUnderRoot(directory, root) || root.startsWith(directory + "/"));
  const blobs: { path: string; oid: string; executable: boolean }[] = [];
  const regularFiles = new Map<string, { readonly oid: string; readonly executable: boolean }>();
  const symlinks: { path: string; oid: string }[] = [];
  const collisions = new PathCollisions();
  let level: { path: string; oid: string }[] = [{ path: "", oid: identity.tree }];
  let treeBytes = 0;
  // Every entry of every tree reference counts, directories included: a small
  // tree can name the same subtree thousands of times.
  const maxEntries = limits.maxFiles * 2;
  let expanded = 0;
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_TREE_DEPTH) throw new SnapshotRefused("tree nested too deeply");
    const trees = await readVerifiedObjects(
      store,
      identity.objectFormat,
      [...new Set(level.map((tree) => tree.oid))],
      "tree",
      signal,
    );
    const next: { path: string; oid: string }[] = [];
    for (const tree of level) {
      const body = trees.get(tree.oid)!;
      treeBytes += body.length;
      if (treeBytes > MAX_OBJECT_BATCH_BYTES * 4) throw new SnapshotRefused("trees too large");
      for (const entry of parseTree(body, oidBytes)) {
        if (++expanded > maxEntries) throw new SnapshotRefused("too many entries");
        const path = tree.path ? `${tree.path}/${entry.name}` : entry.name;
        if (entry.mode === "40000") {
          if (onTheWay(path)) {
            const problem = repoPathProblem(path);
            if (problem)
              throw new SnapshotRefused(`unsafe path (${problem}): ${path.slice(0, 200)}`);
            next.push({ path, oid: entry.oid });
          }
          continue;
        }
        if (!wanted(path)) continue;
        if (entry.mode === "120000") {
          const problem = repoPathProblem(path);
          if (problem) throw new SnapshotRefused(`unsafe path (${problem}): ${path.slice(0, 200)}`);
          symlinks.push({ path, oid: entry.oid });
          continue;
        }
        if (entry.mode === "160000") {
          if (options?.skipSubmodules) continue;
          throw new SnapshotRefused(`submodule: ${path.slice(0, 200)}`);
        }
        if (entry.mode !== "100644" && entry.mode !== "100755")
          throw new SnapshotRefused(`unsupported entry: ${path.slice(0, 200)}`);
        const problem = repoPathProblem(path);
        if (problem) throw new SnapshotRefused(`unsafe path (${problem}): ${path.slice(0, 200)}`);
        if (!collisions.add(path))
          throw new SnapshotRefused(`colliding path: ${path.slice(0, 200)}`);
        const blob = { path, oid: entry.oid, executable: entry.mode === "100755" };
        blobs.push(blob);
        regularFiles.set(path, { oid: blob.oid, executable: blob.executable });
        if (blobs.length > limits.maxFiles) throw new SnapshotRefused("too many files");
      }
    }
    level = next;
  }
  if (symlinks.length > 0) {
    const linkTargets = await readVerifiedObjects(
      store,
      identity.objectFormat,
      [...new Set(symlinks.map((link) => link.oid))],
      "blob",
      signal,
      MAX_SYMLINK_TARGET_BYTES,
    );
    for (const link of symlinks) {
      const targetBytes = linkTargets.get(link.oid);
      const parsedTarget = targetBytes
        ? resolveIntraRepoSymlinkTarget(link.path, targetBytes)
        : undefined;
      if (!parsedTarget) {
        throw new SnapshotRefused(`symbolic link: ${link.path.slice(0, 200)}`);
      }
      if (!parsedTarget.exact) {
        // Malformed trailing-newline intra-repo symlink (dangling on disk): skip safely.
        continue;
      }
      let targetFile = regularFiles.get(parsedTarget.resolved);
      if (!targetFile && roots) {
        const lookedUp = await lookupVerifiedTreeEntry(
          store,
          identity,
          parsedTarget.resolved,
          signal,
        );
        if (lookedUp && (lookedUp.mode === "100644" || lookedUp.mode === "100755")) {
          targetFile = { oid: lookedUp.oid, executable: lookedUp.mode === "100755" };
        }
      }
      if (!targetFile) {
        // Intra-repo symlink to a directory or dangling repo path: skip without creating a symlink.
        continue;
      }
      if (!collisions.add(link.path)) {
        throw new SnapshotRefused(`colliding path: ${link.path.slice(0, 200)}`);
      }
      blobs.push({
        path: link.path,
        oid: targetFile.oid,
        executable: targetFile.executable,
      });
      if (blobs.length > limits.maxFiles) throw new SnapshotRefused("too many files");
    }
  }
  for (const root of roots ?? [])
    if (!blobs.some((blob) => isUnderRoot(blob.path, root)))
      throw new SnapshotRefused(`include root not in the commit: ${root}`);
  if (blobs.length === 0) throw new SnapshotRefused("empty snapshot");
  // Sizes come from object headers; each blob's content and size are
  // verified against its id when it is written.
  const checks = await git(["cat-file", "--batch-check"], {
    store,
    format: identity.objectFormat,
    input: blobs.map((blob) => blob.oid + "\n").join(""),
    ...(signal ? { signal } : {}),
  });
  const lines = checks.toString("utf8").split("\n");
  const entries: SnapshotEntry[] = [];
  let bytes = 0;
  for (const [index, blob] of blobs.entries()) {
    const match = /^([0-9a-f]+) blob (\d+)$/u.exec(lines[index] ?? "");
    if (!match || match[1] !== blob.oid) throw new SnapshotRefused("missing blob");
    const size = Number(match[2]);
    bytes += size;
    if (bytes > limits.maxSnapshotBytes)
      throw new SnapshotRefused("snapshot larger than its limit");
    entries.push({ ...blob, size });
  }
  return { entries, bytes, roots };
}

const formatGiB = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;

/**
 * Refuses a snapshot that would leave less than `reserve` bytes free beside what
 * other checkouts on `drive` still have to write. One that fits is promised to
 * `claim`.
 */
export function checkDiskBudget(
  directory: string,
  plan: SnapshotPlan,
  reserve: number,
  { drive, claim }: { readonly drive: string; readonly claim: SpaceClaim },
) {
  const promised = listSpacePromises(drive, claim)();
  const stats = NodeFS.statfsSync(directory);
  const free = stats.bavail * stats.bsize;
  // Allocation slack: a block per file is charged on top of the content.
  const needed = plan.bytes + plan.entries.length * stats.bsize;
  const required = needed + reserve;
  if (free - promised < required) {
    const others =
      free < required
        ? ""
        : `, but another checkout that is still being created needs ${formatGiB(promised)} of it`;
    throw new SnapshotRefused(
      `not enough free disk space (need ${formatGiB(required)}, have ${formatGiB(free)}${others})`,
    );
  }
  claim.take(drive, needed);
}

/**
 * Streams every planned blob from `git cat-file --batch` into `root`, which
 * must be a new empty directory the runner created. Files are created
 * exclusively, so nothing can be written through an existing name.
 */
export async function writeSnapshot(
  source: GitSource,
  identity: CommitIdentity,
  plan: SnapshotPlan,
  root: string,
  signal?: AbortSignal,
  /** Smallest blob allocation cap; lowered only by tests. */
  allocFloor = BLOB_ALLOC_FLOOR,
): Promise<void> {
  if (signal?.aborted) throw new SnapshotRefused("stopped");
  const store = await openObjectStore(source, signal);
  // A packed blob can be a delta against a far larger base that git must
  // inflate first, so blob reads are capped too, at twice the largest blob.
  const largest = plan.entries.reduce((max, entry) => Math.max(max, entry.size), 0);
  const { child, failure } = spawnGit(["cat-file", "--batch"], {
    store,
    format: identity.objectFormat,
    allocLimit: Math.max(allocFloor, 2 * largest + 1024 * 1024),
  });
  // A stalled object stream must not hold the runner forever: one minute,
  // plus a minute per GiB copied.
  let timedOut = false;
  const deadline = setTimeout(
    () => {
      timedOut = true;
      child.kill("SIGKILL");
    },
    60_000 * (1 + Math.ceil(plan.bytes / 1024 ** 3)),
  );
  const onAbort = () => child.kill("SIGKILL");
  signal?.addEventListener("abort", onAbort, { once: true });
  // Settles exactly once, never rejects: a start failure is a status like an exit.
  const exited = new Promise<{ readonly code: number | null; readonly startError?: string }>(
    (resolve) => {
      child.on("error", (error: NodeJS.ErrnoException) => {
        const startError = error.code ?? "error";
        // A git that never started never ends its stdout; end the read with the reason.
        child.stdout.destroy(new SnapshotRefused(`git cat-file could not start (${startError})`));
        resolve({ code: null, startError });
      });
      child.on("close", (code) => resolve({ code }));
    },
  );
  /** Why git stopped early, once it has: its start error or exit status and stderr. */
  const stoppedEarly = async () => {
    const { code, startError } = await exited;
    if (startError) return new SnapshotRefused(`git cat-file could not start (${startError})`);
    return code !== 0 ? new SnapshotRefused(failure(code, timedOut)) : undefined;
  };
  child.stdin.on("error", () => undefined);
  child.stdin.end(plan.entries.map((entry) => entry.oid + "\n").join(""));
  const directories = new Set<string>();
  let current:
    | { entry: SnapshotEntry; fd: number; hash: NodeCrypto.Hash; remaining: number }
    | undefined;
  try {
    let pending: Buffer = Buffer.alloc(0);
    let index = 0;
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length) {
        if (!current) {
          const newline = pending.indexOf(0x0a);
          if (newline < 0) {
            if (pending.length > 256) throw new SnapshotRefused("unreadable object header");
            break;
          }
          const header = pending.subarray(0, newline).toString("utf8");
          pending = pending.subarray(newline + 1);
          const entry = plan.entries[index++];
          const parsed = /^([0-9a-f]+) blob (\d+)$/u.exec(header);
          if (!entry || !parsed || parsed[1] !== entry.oid || Number(parsed[2]) !== entry.size)
            throw new SnapshotRefused("object does not match the tree");
          const path = NodePath.join(root, ...entry.path.split("/"));
          const parent = NodePath.dirname(path);
          if (!directories.has(parent)) {
            NodeFS.mkdirSync(parent, { recursive: true, mode: 0o755 });
            directories.add(parent);
          }
          const hash = NodeCrypto.createHash(identity.objectFormat);
          hash.update(`blob ${entry.size}\0`);
          const fd = NodeFS.openSync(path, "wx", entry.executable ? 0o755 : 0o644);
          current = { entry, fd, hash, remaining: entry.size };
        }
        if (current.remaining > 0) {
          const take = Math.min(current.remaining, pending.length);
          const part = pending.subarray(0, take);
          current.hash.update(part);
          for (let written = 0; written < part.length; )
            written += NodeFS.writeSync(current.fd, part, written, part.length - written);
          current.remaining -= take;
          pending = pending.subarray(take);
          if (current.remaining > 0) break;
        }
        // Each object is followed by one newline.
        if (pending.length === 0) break;
        if (pending[0] !== 0x0a) throw new SnapshotRefused("unreadable object stream");
        pending = pending.subarray(1);
        const done = current;
        current = undefined;
        NodeFS.closeSync(done.fd);
        if (done.hash.digest("hex") !== done.entry.oid)
          throw new SnapshotRefused(
            `content does not match its id: ${done.entry.path.slice(0, 200)}`,
          );
      }
    }
    if (current || index !== plan.entries.length || pending.length)
      throw (await stoppedEarly()) ?? new SnapshotRefused("incomplete object stream");
    const stopped = await stoppedEarly();
    if (stopped) throw stopped;
  } catch (error) {
    if (current) NodeFS.closeSync(current.fd);
    child.kill("SIGKILL");
    throw error instanceof SnapshotRefused ? error : new SnapshotRefused("snapshot write failed");
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", onAbort);
  }
}

export interface CommitTreeEntry {
  readonly mode: string;
  readonly name: string;
  readonly oid: string;
}

export interface CommitFileEntry {
  readonly path: string;
  readonly oid: string;
  readonly mode: string;
}

export interface CommitTreeReader {
  readonly identity: CommitIdentity;
  /**
   * Whether an object could not be read for a reason that may pass, such as one
   * missing from the store. What was worked out around it is not worth keeping.
   */
  readonly sawUnreadable: () => boolean;
  /** Ends the reader's git. Every reader must be closed with its operation. */
  close(): Promise<void>;
  lookup(repoPath: string): Promise<CommitTreeEntry | undefined>;
  listDirectory(dirPath: string): Promise<ReadonlyArray<CommitTreeEntry> | undefined>;
  walkSubtree(
    rootPath: string,
    limits: { readonly maxFiles: number; readonly maxDepth?: number },
  ): Promise<
    | { readonly ok: true; readonly files: ReadonlyArray<CommitFileEntry> }
    | { readonly ok: false; readonly reason: string }
  >;
  readBlob(oid: string, maxBytes: number): Promise<Buffer | undefined>;
  readBlobs(
    oids: ReadonlyArray<string>,
    maxSingleBytes: number,
  ): Promise<Map<string, Buffer> | undefined>;
}

const MAX_READER_CACHED_BLOB_BYTES = 16 * 1024 * 1024;

/**
 * Cached, verified reader over one commit's trees and blobs, served by one git
 * for its whole life. Every tree and blob is checked against its object id.
 * Methods throw `GitUnanswered` when the computer was too busy to read, never
 * treating that as a missing or oversized object.
 */
export function createCommitTreeReader(
  store: ObjectStore,
  identity: CommitIdentity,
  signal?: AbortSignal,
  objects: ObjectSource = openObjectBatch(store, identity.objectFormat, signal),
): CommitTreeReader {
  const oidBytes = identity.objectFormat === "sha1" ? 20 : 32;
  const treeEntriesCache = new Map<string, ReadonlyArray<CommitTreeEntry>>();
  const treeMapCache = new Map<string, ReadonlyMap<string, CommitTreeEntry>>();
  const blobCache = new Map<string, Buffer>();
  let cachedBlobBytes = 0;
  let unreadable = false;
  const pacer = createPacer();
  const load = async (oids: ReadonlyArray<string>, type: ObjectType, maxSingleBytes?: number) => {
    try {
      return await objects.read(oids, type, maxSingleBytes);
    } catch (error) {
      if (!(error instanceof ObjectTooLarge)) unreadable = true;
      throw error;
    }
  };
  /** Being stopped or unanswered says nothing about the object, so it never counts as unreadable. */
  const rethrowUnanswered = (error: unknown) => {
    if (signal?.aborted || isUnanswered(error)) throw error;
  };

  const ensureTrees = async (oids: ReadonlyArray<string>): Promise<void> => {
    const missing = [...new Set(oids)].filter((oid) => !treeEntriesCache.has(oid));
    if (missing.length === 0) return;
    const loaded = await load(missing, "tree");
    for (const oid of missing) {
      const body = loaded.get(oid);
      if (!body) throw new SnapshotRefused("tree not found");
      const entries = [...parseTree(body, oidBytes)];
      treeEntriesCache.set(oid, entries);
      const byName = new Map<string, CommitTreeEntry>();
      for (const entry of entries) byName.set(entry.name, entry);
      treeMapCache.set(oid, byName);
      if (pacer.due()) await pacer.rest();
    }
  };

  const lookup = async (repoPath: string): Promise<CommitTreeEntry | undefined> => {
    if (!repoPath) return { mode: "40000", name: "", oid: identity.tree };
    if (pacer.due()) await pacer.rest();
    const segments = repoPath.split("/");
    let treeOid = identity.tree;
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]!;
      if (!segment || segment === "." || segment === "..") return undefined;
      await ensureTrees([treeOid]);
      const match = treeMapCache.get(treeOid)?.get(segment);
      if (!match) return undefined;
      if (index === segments.length - 1) return match;
      if (match.mode !== "40000") return undefined;
      treeOid = match.oid;
    }
    return undefined;
  };

  const listDirectory = async (
    dirPath: string,
  ): Promise<ReadonlyArray<CommitTreeEntry> | undefined> => {
    const entry = await lookup(dirPath);
    if (!entry || entry.mode !== "40000") return undefined;
    await ensureTrees([entry.oid]);
    return treeEntriesCache.get(entry.oid);
  };

  const walkSubtree: CommitTreeReader["walkSubtree"] = async (rootPath, limits) => {
    const maxDepth = limits.maxDepth ?? MAX_TREE_DEPTH;
    const maxEntries = limits.maxFiles * 2;
    let startOid = identity.tree;
    let startPrefix = "";
    if (rootPath) {
      let rootEntry: CommitTreeEntry | undefined;
      try {
        rootEntry = await lookup(rootPath);
      } catch (error) {
        rethrowUnanswered(error);
        return {
          ok: false,
          reason: error instanceof SnapshotRefused ? error.reason : "tree could not be read",
        };
      }
      if (!rootEntry) return { ok: true, files: [] };
      if (rootEntry.mode !== "40000") {
        return {
          ok: true,
          files: [{ path: rootPath, oid: rootEntry.oid, mode: rootEntry.mode }],
        };
      }
      startOid = rootEntry.oid;
      startPrefix = rootPath;
    }

    const files: CommitFileEntry[] = [];
    let level: Array<{ readonly path: string; readonly oid: string }> = [
      { path: startPrefix, oid: startOid },
    ];
    let expanded = 0;
    try {
      for (let depth = 0; level.length > 0; depth += 1) {
        if (depth > maxDepth) return { ok: false, reason: "tree nested too deeply" };
        await ensureTrees(level.map((node) => node.oid));
        const next: Array<{ readonly path: string; readonly oid: string }> = [];
        for (const node of level) {
          const entries = treeEntriesCache.get(node.oid);
          if (!entries) return { ok: false, reason: "tree not found" };
          for (const entry of entries) {
            if (++expanded > maxEntries) return { ok: false, reason: "too many tree entries" };
            const path = node.path ? `${node.path}/${entry.name}` : entry.name;
            if (entry.mode === "40000") {
              next.push({ path, oid: entry.oid });
              continue;
            }
            files.push({ path, oid: entry.oid, mode: entry.mode });
            if (files.length > limits.maxFiles) return { ok: false, reason: "too many files" };
          }
          if (pacer.due()) await pacer.rest();
        }
        level = next;
      }
    } catch (error) {
      rethrowUnanswered(error);
      return {
        ok: false,
        reason: error instanceof SnapshotRefused ? error.reason : "tree could not be read",
      };
    }
    files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    return { ok: true, files };
  };

  const readBlobs: CommitTreeReader["readBlobs"] = async (oids, maxSingleBytes) => {
    if (pacer.due()) await pacer.rest();
    const result = new Map<string, Buffer>();
    const uncached: string[] = [];
    for (const oid of new Set(oids)) {
      const cached = blobCache.get(oid);
      if (cached !== undefined) {
        if (cached.length > maxSingleBytes) return undefined;
        result.set(oid, cached);
      } else {
        uncached.push(oid);
      }
    }
    if (uncached.length > 0) {
      let loaded: Map<string, Buffer>;
      try {
        loaded = await load(uncached, "blob", maxSingleBytes);
      } catch (error) {
        rethrowUnanswered(error);
        return undefined;
      }
      for (const [oid, body] of loaded) {
        result.set(oid, body);
        if (!blobCache.has(oid) && cachedBlobBytes + body.length <= MAX_READER_CACHED_BLOB_BYTES) {
          blobCache.set(oid, body);
          cachedBlobBytes += body.length;
        }
      }
    }
    return result;
  };

  const readBlob: CommitTreeReader["readBlob"] = async (oid, maxBytes) => {
    const loaded = await readBlobs([oid], maxBytes);
    return loaded?.get(oid);
  };

  return {
    identity,
    sawUnreadable: () => unreadable,
    close: () => objects.close(),
    lookup,
    listDirectory,
    walkSubtree,
    readBlob,
    readBlobs,
  };
}

/** Paths that differ between two commits against a store already verified for this operation. */
export async function changedPathsIn(
  store: ObjectStore,
  from: string,
  to: string,
  limit: number,
  signal?: AbortSignal,
): Promise<{ readonly paths: ReadonlyArray<string>; readonly truncated: boolean } | undefined> {
  const format = formatOf(from);
  if (!format || formatOf(to) !== format) return undefined;
  try {
    const output = await git(["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, to], {
      store,
      format,
      allocLimit: DEFAULT_ALLOC_LIMIT,
      ...(signal ? { signal } : {}),
    });
    const paths = output.toString("utf8").split("\0").filter(Boolean);
    return { paths: paths.slice(0, limit), truncated: paths.length > limit };
  } catch {
    return undefined;
  }
}

/** Paths that differ between two commits, tree to tree, at most `limit`. */
export async function changedPaths(
  source: GitSource,
  from: string,
  to: string,
  limit: number,
): Promise<{ readonly paths: ReadonlyArray<string>; readonly truncated: boolean } | undefined> {
  const format = formatOf(from);
  if (!format || formatOf(to) !== format) return undefined;
  try {
    const store = await openObjectStore(source);
    return await changedPathsIn(store, from, to, limit);
  } catch {
    return undefined;
  }
}

export interface ChangedHunkHeadersOptions {
  readonly maxFiles?: number;
  readonly maxHunksPerFile?: number;
  readonly maxHeaderChars?: number;
  readonly maxOutputBytes?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface FileHunkHeaders {
  readonly headers: ReadonlyArray<string>;
  readonly truncated: boolean;
}

const DEFAULT_HUNK_MAX_FILES = 8;
const DEFAULT_HUNK_MAX_PER_FILE = 4;
const DEFAULT_HUNK_MAX_CHARS = 120;
const DEFAULT_HUNK_MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_HUNK_TIMEOUT_MS = 2_000;

const sanitizeHunkText = (text: string): string =>
  text.replace(CONTROL_CHARACTERS, " ").replaceAll("`", " ").replace(/\s+/gu, " ").trim();

const truncateCodePoints = (text: string, maxChars: number): string => {
  if (maxChars <= 0) return "";
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return maxChars === 1 ? "…" : chars.slice(0, maxChars - 1).join("") + "…";
};

const isCommentOnlyLine = (text: string): boolean => /^(?:\/\/|\/\*|\*\/|\*|#|<!--)/u.test(text);

function parseDiffHunkHeaders(
  diffText: string,
  allowedPaths: ReadonlySet<string>,
  maxHunksPerFile: number,
  maxHeaderChars: number,
): ReadonlyMap<string, FileHunkHeaders> {
  const result = new Map<string, { headers: string[]; truncated: boolean }>();
  let inFileHeader = false;
  let currentPath: string | undefined;
  let pending:
    | {
        readonly path: string;
        readonly index: number;
        fallbackMinus?: string;
        fallbackComment?: string;
      }
    | undefined;

  const flushPending = () => {
    if (!pending) return;
    const hint = pending.fallbackMinus ?? pending.fallbackComment;
    if (hint) {
      const entry = result.get(pending.path);
      const existing = entry?.headers[pending.index];
      if (entry && existing) {
        entry.headers[pending.index] = truncateCodePoints(`${existing} ${hint}`, maxHeaderChars);
      }
    }
    pending = undefined;
  };

  for (const rawLine of diffText.split(/\r?\n/u)) {
    if (rawLine.startsWith("diff --git ")) {
      flushPending();
      inFileHeader = true;
      currentPath = undefined;
      continue;
    }
    if (inFileHeader) {
      if (rawLine.startsWith("+++ b/")) {
        const candidate = rawLine.slice("+++ b/".length).replace(/\t$/u, "");
        currentPath = allowedPaths.has(candidate) ? candidate : undefined;
        inFileHeader = false;
      }
      continue;
    }
    if (currentPath === undefined) continue;
    const hunkMatch = /^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)(.*)$/u.exec(rawLine);
    if (hunkMatch) {
      flushPending();
      let entry = result.get(currentPath);
      if (!entry) {
        entry = { headers: [], truncated: false };
        result.set(currentPath, entry);
      }
      if (entry.headers.length >= maxHunksPerFile) {
        entry.truncated = true;
        continue;
      }
      const range = hunkMatch[1]!;
      const context = sanitizeHunkText(hunkMatch[2] ?? "");
      if (context.length > 0) {
        entry.headers.push(truncateCodePoints(`${range} ${context}`, maxHeaderChars));
      } else {
        entry.headers.push(truncateCodePoints(range, maxHeaderChars));
        pending = { path: currentPath, index: entry.headers.length - 1 };
      }
      continue;
    }
    if (pending && (rawLine.startsWith("+") || rawLine.startsWith("-"))) {
      const hint = sanitizeHunkText(rawLine.slice(1));
      if (hint.length === 0 || !/[A-Za-z0-9_]/u.test(hint)) continue;
      if (isCommentOnlyLine(hint)) {
        pending.fallbackComment ??= hint;
        continue;
      }
      if (rawLine.startsWith("+")) {
        const entry = result.get(pending.path);
        const existing = entry?.headers[pending.index];
        if (entry && existing) {
          entry.headers[pending.index] = truncateCodePoints(`${existing} ${hint}`, maxHeaderChars);
        }
        pending = undefined;
      } else {
        pending.fallbackMinus ??= hint;
      }
    }
  }
  flushPending();
  return result;
}

/**
 * Extracts bounded, sanitized unified-diff hunk headers (`@@ ... @@ <context>`)
 * for modified tracked files between two commits strictly from the verified
 * `ObjectStore` (never a working tree). Degrades cleanly to an empty map on
 * binary diffs, oversized output, timeouts, or unreadable commits.
 */
export async function changedHunkHeaders(
  store: ObjectStore,
  from: string,
  to: string,
  paths: ReadonlyArray<string>,
  options: ChangedHunkHeadersOptions = {},
): Promise<ReadonlyMap<string, FileHunkHeaders>> {
  const format = formatOf(from);
  if (!format || formatOf(to) !== format || from === to) return new Map();
  if (options.signal?.aborted) return new Map();
  const maxFiles = Math.max(0, options.maxFiles ?? DEFAULT_HUNK_MAX_FILES);
  const maxHunksPerFile = Math.max(1, options.maxHunksPerFile ?? DEFAULT_HUNK_MAX_PER_FILE);
  const maxHeaderChars = Math.max(16, options.maxHeaderChars ?? DEFAULT_HUNK_MAX_CHARS);
  const maxOutputBytes = Math.max(1, options.maxOutputBytes ?? DEFAULT_HUNK_MAX_OUTPUT_BYTES);
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_HUNK_TIMEOUT_MS);

  const boundedPaths: string[] = [];
  const allowedPaths = new Set<string>();
  for (const path of paths) {
    if (boundedPaths.length >= maxFiles) break;
    if (repoPathProblem(path) !== undefined || allowedPaths.has(path)) continue;
    allowedPaths.add(path);
    boundedPaths.push(path);
  }
  if (boundedPaths.length === 0) return new Map();

  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;

  try {
    const output = await git(
      [
        "-c",
        "core.quotepath=false",
        "diff-tree",
        "-p",
        "-r",
        "-U0",
        "--diff-filter=M",
        "--no-commit-id",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        from,
        to,
        "--",
        ...boundedPaths,
      ],
      {
        store,
        format,
        allocLimit: DEFAULT_ALLOC_LIMIT,
        maxOutputBytes,
        signal,
      },
    );
    return parseDiffHunkHeaders(
      output.toString("utf8"),
      allowedPaths,
      maxHunksPerFile,
      maxHeaderChars,
    );
  } catch {
    return new Map();
  }
}
