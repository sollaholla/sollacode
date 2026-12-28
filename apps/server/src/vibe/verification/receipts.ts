// @effect-diagnostics nodeBuiltinImport:off - Receipts are small files in the private Solla state directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

import { CommandCriteria } from "./config.ts";
import {
  ensurePrivateDirectory,
  readBoundedFileAsync,
  sha256Hex,
  writeFileAtomic,
} from "./files.ts";
import { removeRunFolder } from "./removal.ts";

/**
 * What the runner did for one command at one commit. Receipts live in the
 * Solla state directory, outside every checkout and every sandbox, and only
 * the runner writes them. Reviewers read them; they never supply them.
 */

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));

export const ReceiptStatus = Schema.Literals([
  "running",
  "passed",
  "failed",
  "unsupported",
  "interrupted",
]);
export type ReceiptStatus = typeof ReceiptStatus.Type;

export const ReceiptArtifact = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  bytes: Count,
});
export type ReceiptArtifact = typeof ReceiptArtifact.Type;

export const InputScope = Schema.Literals(["traced", "include-roots", "full-tree"]);
export type InputScope = typeof InputScope.Type;

const WorktreeState = Schema.Struct({
  head: Text(64),
  trackedClean: Schema.Boolean,
});

export const VerificationReceipt = Schema.Struct({
  version: Schema.Literal(1),
  receiptId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)),
  key: Text(64),
  status: ReceiptStatus,
  reason: Schema.optionalKey(Text(400)),
  repositoryRoot: Text(1024),
  commit: Text(64),
  tree: Schema.optionalKey(Text(64)),
  commandId: Text(64),
  commandHash: Text(64),
  inputHash: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))),
  inputScope: Schema.optionalKey(InputScope),
  required: Schema.Boolean,
  snapshot: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Literals(["full", "partial"]),
      roots: Schema.Array(Text(4096)),
      files: Count,
      bytes: Count,
    }),
  ),
  adapter: Schema.Struct({
    codexPath: Text(1024),
    codexSha256: Text(64),
    codexVersion: Schema.optionalKey(Text(200)),
    platform: Text(32),
    windowsMxc: Schema.Boolean,
    containment: Schema.optionalKey(
      Schema.Literals(["windows-mxc", "macos-seatbelt", "linux-codex", "host-worktree"]),
    ),
  }),
  adHoc: Schema.optionalKey(Schema.Boolean),
  /** Solla's own typecheck at hand-in. It proves no criterion until a Reviewer binds a copy to one. */
  handIn: Schema.optionalKey(Schema.Boolean),
  /**
   * Ad-hoc runs only: the criteria the run was requested for, fixed when it
   * starts. Owner commands take their binding from the current owner file.
   */
  criteria: Schema.optionalKey(CommandCriteria),
  tool: Schema.optionalKey(Schema.Struct({ path: Text(1024), sha256: Text(64) })),
  selfTest: Schema.optionalKey(
    Schema.Struct({
      passed: Schema.Boolean,
      checks: Schema.Array(Schema.Struct({ name: Text(200), passed: Schema.Boolean })),
    }),
  ),
  process: Schema.optionalKey(
    Schema.Struct({
      exitCode: Schema.NullOr(Schema.Int),
      signal: Schema.NullOr(Text(64)),
      timedOut: Schema.Boolean,
      outputLimit: Schema.Boolean,
      survivors: Schema.Boolean,
      durationMs: Count,
    }),
  ),
  unittest: Schema.optionalKey(
    Schema.Struct({
      ran: Count,
      failures: Count,
      errors: Count,
      skipped: Count,
      expectedFailures: Count,
      unexpectedSuccesses: Count,
      ok: Schema.Boolean,
    }),
  ),
  artifacts: Schema.Array(ReceiptArtifact),
  stdoutTail: Schema.optionalKey(Text(16 * 1024)),
  stderrTail: Schema.optionalKey(Text(16 * 1024)),
  worktreeBefore: Schema.optionalKey(WorktreeState),
  worktreeAfter: Schema.optionalKey(WorktreeState),
  startedAt: Text(40),
  finishedAt: Schema.optionalKey(Text(40)),
});
export type VerificationReceipt = typeof VerificationReceipt.Type;

/**
 * Room for both 16 KiB output tails even when JSON escapes every character
 * to six bytes, plus the rest of the receipt.
 */
const MAX_RECEIPT_BYTES = 1024 * 1024;
const decodeReceipt = Schema.decodeUnknownExit(Schema.fromJsonString(VerificationReceipt));
const encodeReceipt = Schema.encodeSync(Schema.fromJsonString(VerificationReceipt));

export const newReceiptId = () => NodeCrypto.randomBytes(16).toString("hex");

export interface ReceiptStore {
  readonly receipts: string;
  readonly artifacts: string;
  readonly ledger: string;
}

/** The store under the Solla state directory, created private on first use. */
export function openReceiptStore(stateDir: string): ReceiptStore | undefined {
  const root = ensurePrivateDirectory(NodePath.join(stateDir, "vibe-verification"));
  const receipts = root && ensurePrivateDirectory(NodePath.join(root, "receipts"));
  const artifacts = root && ensurePrivateDirectory(NodePath.join(root, "artifacts"));
  const ledger = root && ensurePrivateDirectory(NodePath.join(root, "ledger"));
  return receipts && artifacts && ledger ? { receipts, artifacts, ledger } : undefined;
}

export function saveReceipt(store: ReceiptStore, receipt: VerificationReceipt) {
  writeFileAtomic(
    NodePath.join(store.receipts, receipt.receiptId + ".json"),
    encodeReceipt(receipt),
  );
}

/** A receipt and the size of its file. */
async function readReceiptFile(
  store: ReceiptStore,
  receiptId: string,
): Promise<{ readonly receipt: VerificationReceipt; readonly bytes: number } | undefined> {
  if (!/^[0-9a-f]{32}$/u.test(receiptId)) return undefined;
  const data = await readBoundedFileAsync(
    NodePath.join(store.receipts, receiptId + ".json"),
    MAX_RECEIPT_BYTES,
  );
  if (!data) return undefined;
  const decoded = decodeReceipt(data.toString("utf8"));
  return decoded._tag === "Success" && decoded.value.receiptId === receiptId
    ? { receipt: decoded.value, bytes: data.length }
    : undefined;
}

export async function readReceipt(
  store: ReceiptStore,
  receiptId: string,
): Promise<VerificationReceipt | undefined> {
  return (await readReceiptFile(store, receiptId))?.receipt;
}

/** Receipts kept, newest first; older ones and their artifacts are removed. */
export const MAX_RECEIPTS = 500;
/** Artifact bytes kept across all receipts. */
export const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024;

/** Files the receipts folder may hold; more means it is not Solla's store. */
export const MAX_STORE_FILES = MAX_RECEIPTS * 4;
/** Receipt bytes one listing reads, newest first. */
const MAX_LISTED_BYTES = 32 * 1024 * 1024;

/** What a receipt file looked like when it was listed; a replaced file differs. */
interface ReceiptFileStamp {
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
}

const sameStamp = (left: ReceiptFileStamp, right: ReceiptFileStamp) =>
  left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs && left.size === right.size;

interface ReceiptFileEntry {
  readonly id: string;
  /** Undefined when the file could not be examined. */
  readonly stamp: ReceiptFileStamp | undefined;
}

/**
 * Receipt files, newest first. The folder is streamed and refused past
 * `MAX_STORE_FILES` entries, and timestamps are read a few at a time, so a
 * flooded folder cannot exhaust memory.
 */
async function receiptFilesByAge(
  store: ReceiptStore,
  signal?: AbortSignal,
): Promise<ReceiptFileEntry[]> {
  const names: string[] = [];
  let entries = 0;
  for await (const entry of await NodeFS.promises.opendir(store.receipts, { bufferSize: 64 })) {
    signal?.throwIfAborted();
    if (++entries > MAX_STORE_FILES) throw new Error("the receipt store holds too many files");
    if (entry.isFile() && /^[0-9a-f]{32}\.json$/u.test(entry.name)) names.push(entry.name);
  }
  const files: ReceiptFileEntry[] = [];
  for (let start = 0; start < names.length; start += 32) {
    signal?.throwIfAborted();
    files.push(
      ...(await Promise.all(
        names.slice(start, start + 32).map(async (name) => {
          const stat = await NodeFS.promises
            .lstat(NodePath.join(store.receipts, name))
            .catch(() => undefined);
          return {
            id: name.slice(0, 32),
            stamp: stat && { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size },
          };
        }),
      )),
    );
  }
  return files.toSorted((a, b) => (b.stamp?.mtimeMs ?? 0) - (a.stamp?.mtimeMs ?? 0));
}

const receiptIdsByAge = async (store: ReceiptStore) =>
  (await receiptFilesByAge(store)).map((file) => file.id);

/**
 * Which commit each receipt file of one store is for. It only says which files
 * need no reading: anything it does not know, or whose file changed since, is
 * read, and what is read decides. Create one per store with `new Map()`.
 */
export type ReceiptCommits = Map<string, ReceiptFileStamp & { readonly commit: string }>;

interface ReceiptListing {
  readonly limit?: number;
  /** Filled as files are read, so a listing stopped early still helps the next one. */
  readonly known?: ReceiptCommits;
  /** Only receipts for this commit; files `known` shows to be for another stay closed. */
  readonly commit?: string;
  readonly signal?: AbortSignal;
}

/** The newest readable receipts, newest first. */
export async function listReceipts(
  store: ReceiptStore,
  { limit = MAX_RECEIPTS, known, commit, signal }: ReceiptListing = {},
): Promise<VerificationReceipt[]> {
  const files = await receiptFilesByAge(store, signal);
  if (known) {
    const present = new Set(files.map((file) => file.id));
    for (const id of known.keys()) if (!present.has(id)) known.delete(id);
  }
  const receipts: VerificationReceipt[] = [];
  let bytes = 0;
  for (const { id, stamp } of files.slice(0, limit)) {
    if (commit !== undefined && stamp) {
      const entry = known?.get(id);
      if (entry && entry.commit !== commit && sameStamp(entry, stamp)) continue;
    }
    signal?.throwIfAborted();
    const read = await readReceiptFile(store, id);
    // An unreadable file is never remembered: it may only be busy right now.
    if (!read) {
      known?.delete(id);
      continue;
    }
    if (stamp) known?.set(id, { ...stamp, commit: read.receipt.commit });
    if (commit !== undefined && read.receipt.commit !== commit) continue;
    bytes += read.bytes;
    if (bytes > MAX_LISTED_BYTES) break;
    receipts.push(read.receipt);
  }
  return receipts;
}

/**
 * Keeps the newest receipts within the count and artifact-byte limits and
 * removes the rest with their artifacts. Running receipts are never removed.
 */
export async function pruneReceipts(
  store: ReceiptStore,
  keep = MAX_RECEIPTS,
  maxBytes = MAX_ARTIFACT_BYTES,
) {
  let kept = 0;
  let bytes = 0;
  for (const id of await receiptIdsByAge(store)) {
    const receipt = await readReceipt(store, id);
    if (receipt?.status === "running") continue;
    const size = receipt?.artifacts.reduce((total, artifact) => total + artifact.bytes, 0) ?? 0;
    if (receipt && kept < keep && bytes + size <= maxBytes) {
      kept += 1;
      bytes += size;
      continue;
    }
    await removeArtifacts(NodePath.join(store.artifacts, id));
    await NodeFS.promises.rm(NodePath.join(store.receipts, id + ".json"), { force: true });
  }
}

const ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
/** Captured output plus the most result files a command may declare. */
const MAX_ARTIFACT_FILES = 32;

/**
 * Removes one receipt's artifact folder. Solla only writes plain files with
 * short ASCII names there, which are removed in place. Anything else, such
 * as a name that could abort libuv on Windows, goes through the same
 * out-of-process removal as run folders.
 */
async function removeArtifacts(directory: string) {
  const stat = await NodeFS.promises.lstat(directory).catch(() => undefined);
  if (!stat) return;
  // A link or junction is renamed aside, never entered: what it points at is not Solla's.
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    await NodeFS.promises
      .rename(
        directory,
        NodePath.join(
          NodePath.dirname(directory),
          `.discarded-${NodeCrypto.randomBytes(8).toString("hex")}`,
        ),
      )
      .catch(() => undefined);
    return;
  }
  try {
    // Streamed and capped: a receipt has at most 18 artifacts.
    const names: string[] = [];
    for await (const entry of await NodeFS.promises.opendir(directory, { bufferSize: 32 })) {
      if (names.length >= MAX_ARTIFACT_FILES || !entry.isFile() || !ARTIFACT_NAME.test(entry.name))
        throw new Error("unexpected entry");
      names.push(entry.name);
    }
    for (const name of names) await NodeFS.promises.unlink(NodePath.join(directory, name));
    await NodeFS.promises.rmdir(directory);
  } catch {
    await removeRunFolder(directory);
  }
}

const artifactDirectory = (store: ReceiptStore, receiptId: string) =>
  NodePath.join(store.artifacts, receiptId);

/** Stores one artifact copy for a receipt and returns its record. */
export function storeArtifact(
  store: ReceiptStore,
  receiptId: string,
  name: string,
  data: Uint8Array,
): ReceiptArtifact {
  const directory = ensurePrivateDirectory(artifactDirectory(store, receiptId));
  if (!directory) throw new Error("artifact directory is not private");
  const path = NodePath.join(directory, name);
  try {
    NodeFS.writeFileSync(path, data, { flag: "wx", mode: 0o600 });
  } catch (error) {
    // A partial copy would hold disk space no receipt accounts for.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") NodeFS.rmSync(path, { force: true });
    throw error;
  }
  return { name, sha256: sha256Hex(data), bytes: data.length };
}

/** An artifact's bytes, only if they still hash to what the receipt recorded. */
export async function readArtifact(
  store: ReceiptStore,
  receipt: VerificationReceipt,
  name: string,
  max: number,
): Promise<Buffer | undefined> {
  const record = receipt.artifacts.find((artifact) => artifact.name === name);
  if (!record || record.bytes > max) return undefined;
  const data = await readBoundedFileAsync(
    NodePath.join(artifactDirectory(store, receipt.receiptId), name),
    max,
    { singleLink: true },
  );
  return data && sha256Hex(data) === record.sha256 ? data : undefined;
}

/** True when every recorded artifact is still present and unchanged. */
export async function artifactsIntact(
  store: ReceiptStore,
  receipt: VerificationReceipt,
  signal?: AbortSignal,
) {
  for (const artifact of receipt.artifacts) {
    signal?.throwIfAborted();
    if ((await readArtifact(store, receipt, artifact.name, artifact.bytes)) === undefined)
      return false;
  }
  return true;
}

const receiptPassesChecks = (receipt: VerificationReceipt): boolean => {
  const tests = receipt.unittest;
  return (
    receipt.status === "passed" &&
    receipt.process?.exitCode === 0 &&
    receipt.selfTest?.passed === true &&
    (tests === undefined ||
      (tests.ok &&
        tests.ran > 0 &&
        tests.failures === 0 &&
        tests.errors === 0 &&
        tests.skipped === 0 &&
        tests.unexpectedSuccesses === 0))
  );
};

/**
 * Whether a receipt proves its command passed at `commit` under the current
 * command definition. Skipped, errored or unparsed unit tests do not count.
 */
export async function receiptProves(
  store: ReceiptStore,
  receipt: VerificationReceipt,
  expected: { readonly commit: string; readonly commandHash: string },
  signal?: AbortSignal,
): Promise<boolean> {
  return (
    receipt.commit === expected.commit &&
    receipt.commandHash === expected.commandHash &&
    receiptPassesChecks(receipt) &&
    (await artifactsIntact(store, receipt, signal))
  );
}

/**
 * Whether a passing receipt proves the exact same command and content-hashed
 * inputs across commits, with every recorded artifact still intact.
 */
export async function receiptProvesInputHash(
  store: ReceiptStore,
  receipt: VerificationReceipt,
  expected: { readonly commandHash: string; readonly inputHash: string },
  signal?: AbortSignal,
): Promise<boolean> {
  return (
    receipt.inputHash !== undefined &&
    receipt.inputHash === expected.inputHash &&
    receipt.commandHash === expected.commandHash &&
    receiptPassesChecks(receipt) &&
    (await artifactsIntact(store, receipt, signal))
  );
}

/** Marks runs that were in progress when the server stopped. */
export async function interruptStaleRuns(store: ReceiptStore, now: string) {
  // One receipt at a time: nothing accumulates however many there are.
  for (const id of await receiptIdsByAge(store)) {
    const receipt = await readReceipt(store, id);
    if (receipt?.status === "running")
      saveReceipt(store, {
        ...receipt,
        status: "interrupted",
        reason: "Solla stopped while the command was running",
        finishedAt: now,
      });
  }
}
