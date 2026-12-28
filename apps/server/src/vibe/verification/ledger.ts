// @effect-diagnostics nodeBuiltinImport:off - Bounded durable verification ledger in the private Solla state directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

import { CriterionId } from "./config.ts";
import {
  ensurePrivateDirectory,
  isWindows,
  readBoundedFileAsync,
  sha256Hex,
  writeFileAtomic,
} from "./files.ts";
import {
  InputScope,
  type ReceiptStore,
  type VerificationReceipt,
  readReceipt,
  receiptProvesInputHash,
} from "./receipts.ts";

/**
 * Durable, content-hashed verification ledger stored privately alongside
 * `vibe-verification/receipts`. Entries map `(repositoryRoot, checkId, inputHash)`
 * to a passing receipt so unchanged checks carry forward across commits without
 * rerunning, while always re-verifying the backing receipt and its artifacts.
 */

export const MAX_LEDGER_ENTRIES = 1000;
export const MAX_LEDGER_ENTRY_BYTES = 512 * 1024;
export const MAX_LEDGER_INPUT_ENTRIES = 2000;
const MAX_LEDGER_STORE_FILES = MAX_LEDGER_ENTRIES * 4;

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const Hex64 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

export const LedgerStage = Schema.Literals(["review", "merge", "deploy", "adhoc"]);
export type LedgerStage = typeof LedgerStage.Type;

export const InputCategory = Schema.Literals(["test", "production", "harness", "config"]);
export type InputCategory = typeof InputCategory.Type;

export const LedgerInputBlob = Schema.Struct({
  path: Text(1024),
  oid: Text(80),
  category: InputCategory,
});
export type LedgerInputBlob = typeof LedgerInputBlob.Type;

export const LedgerAdHocSpec = Schema.Struct({
  argv: Schema.Array(Text(4096)).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  cwdRelative: Schema.optionalKey(Text(512)),
  includeRoots: Schema.optionalKey(Schema.Array(Text(512)).check(Schema.isMaxLength(64))),
  watchPaths: Schema.optionalKey(Schema.Array(Text(512)).check(Schema.isMaxLength(64))),
  env: Schema.optionalKey(Schema.Record(Text(64), Text(4096)).check(Schema.isMaxProperties(32))),
});
export type LedgerAdHocSpec = typeof LedgerAdHocSpec.Type;

export const VerificationLedgerEntry = Schema.Struct({
  version: Schema.Literal(1),
  repositoryRoot: Text(1024),
  checkId: Text(128),
  inputHash: Hex64,
  inputScope: InputScope,
  commandHash: Hex64,
  toolSha256: Schema.optionalKey(Hex64),
  receiptId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)),
  commit: Text(64),
  tree: Schema.optionalKey(Text(64)),
  criteria: Schema.Array(CriterionId),
  stage: LedgerStage,
  adHoc: Schema.optionalKey(Schema.Boolean),
  adHocSpec: Schema.optionalKey(LedgerAdHocSpec),
  verifiedAt: Text(40),
  inputManifestTruncated: Schema.optionalKey(Schema.Boolean),
  inputBlobs: Schema.Array(LedgerInputBlob).check(Schema.isMaxLength(MAX_LEDGER_INPUT_ENTRIES)),
});
export type VerificationLedgerEntry = typeof VerificationLedgerEntry.Type;

const decodeEntry = Schema.decodeUnknownExit(Schema.fromJsonString(VerificationLedgerEntry));
const encodeEntry = Schema.encodeSync(Schema.fromJsonString(VerificationLedgerEntry));

const realPathSafe = (target: string): string | undefined => {
  try {
    return NodeFS.realpathSync.native(target);
  } catch {
    return undefined;
  }
};

const normalizeRepoPath = (value: string, windows: boolean): string => {
  const slashed = windows ? value.replaceAll("\\", "/") : value;
  const trimmed = slashed.replace(/\/+$/u, "") || "/";
  return windows ? trimmed.toLowerCase() : trimmed;
};

/**
 * Compares two repository root paths across separator, symlink, and (on Windows)
 * drive/case differences.
 */
export function sameVerificationRepositoryRoot(
  left: string,
  right: string,
  windows: boolean = isWindows,
): boolean {
  if (left === right) return true;
  if (normalizeRepoPath(left, windows) === normalizeRepoPath(right, windows)) return true;
  const leftReal = realPathSafe(left);
  const rightReal = realPathSafe(right);
  return (
    leftReal !== undefined &&
    rightReal !== undefined &&
    normalizeRepoPath(leftReal, windows) === normalizeRepoPath(rightReal, windows)
  );
}

/** Stable canonical key for indexing a repository root in the ledger store. */
export function canonicalRepositoryRootKey(
  repositoryRoot: string,
  windows: boolean = isWindows,
): string {
  const resolved = realPathSafe(repositoryRoot) ?? NodePath.resolve(repositoryRoot);
  return normalizeRepoPath(resolved, windows);
}

export function ledgerEntryKey(
  repositoryRoot: string,
  checkId: string,
  inputHash: string,
  windows: boolean = isWindows,
): string {
  return sha256Hex(
    JSON.stringify([canonicalRepositoryRootKey(repositoryRoot, windows), checkId, inputHash]),
  );
}

export function ledgerCheckKey(
  repositoryRoot: string,
  checkId: string,
  windows: boolean = isWindows,
): string {
  return sha256Hex(JSON.stringify([canonicalRepositoryRootKey(repositoryRoot, windows), checkId]));
}

interface LedgerDirs {
  readonly entries: string;
  readonly latest: string;
  readonly latestDeploy: string;
}

function ensureLedgerDirs(store: ReceiptStore): LedgerDirs | undefined {
  const root = ensurePrivateDirectory(store.ledger);
  const entries = root && ensurePrivateDirectory(NodePath.join(root, "entries"));
  const latest = root && ensurePrivateDirectory(NodePath.join(root, "latest"));
  const latestDeploy = root && ensurePrivateDirectory(NodePath.join(root, "latest-deploy"));
  return entries && latest && latestDeploy ? { entries, latest, latestDeploy } : undefined;
}

function encodeBoundedEntry(entry: VerificationLedgerEntry): string {
  const initialBlobs =
    entry.inputBlobs.length > MAX_LEDGER_INPUT_ENTRIES
      ? entry.inputBlobs.slice(0, MAX_LEDGER_INPUT_ENTRIES)
      : entry.inputBlobs;
  const baseEntry: VerificationLedgerEntry =
    entry.inputBlobs.length > MAX_LEDGER_INPUT_ENTRIES
      ? { ...entry, inputBlobs: initialBlobs, inputManifestTruncated: true }
      : entry;
  let encoded = encodeEntry(baseEntry);
  if (Buffer.byteLength(encoded, "utf8") <= MAX_LEDGER_ENTRY_BYTES) return encoded;
  // Shrink the stored blob manifest until it fits cleanly inside the file cap
  // while marking it truncated so diff attribution knows to fall back.
  let limit = Math.floor(initialBlobs.length / 2);
  while (limit >= 0) {
    encoded = encodeEntry({
      ...baseEntry,
      inputBlobs: initialBlobs.slice(0, limit),
      inputManifestTruncated: true,
    });
    if (Buffer.byteLength(encoded, "utf8") <= MAX_LEDGER_ENTRY_BYTES) return encoded;
    if (limit === 0) break;
    limit = Math.floor(limit / 2);
  }
  return encoded;
}

async function readLedgerFile(path: string): Promise<VerificationLedgerEntry | undefined> {
  const data = await readBoundedFileAsync(path, MAX_LEDGER_ENTRY_BYTES, { singleLink: true });
  if (!data) return undefined;
  const decoded = decodeEntry(data.toString("utf8"));
  return decoded._tag === "Success" ? decoded.value : undefined;
}

/**
 * Persists a passing verification ledger entry under its exact
 * `(repositoryRoot, checkId, inputHash)` key, its `(repositoryRoot, checkId)`
 * latest pointer, and (when `stage === "deploy"`) its deploy-stage baseline pointer.
 */
export async function recordLedgerEntry(
  store: ReceiptStore,
  entry: VerificationLedgerEntry,
): Promise<boolean> {
  const dirs = ensureLedgerDirs(store);
  if (!dirs) return false;
  const encoded = encodeBoundedEntry(entry);
  if (Buffer.byteLength(encoded, "utf8") > MAX_LEDGER_ENTRY_BYTES) return false;
  const entryPath = NodePath.join(
    dirs.entries,
    `${ledgerEntryKey(entry.repositoryRoot, entry.checkId, entry.inputHash)}.json`,
  );
  writeFileAtomic(entryPath, encoded);

  const checkFile = `${ledgerCheckKey(entry.repositoryRoot, entry.checkId)}.json`;
  const latestPath = NodePath.join(dirs.latest, checkFile);
  const previous = await readLedgerFile(latestPath);
  if (!previous || entry.verifiedAt >= previous.verifiedAt) {
    writeFileAtomic(latestPath, encoded);
  }
  if (entry.stage === "deploy") {
    const latestDeployPath = NodePath.join(dirs.latestDeploy, checkFile);
    const previousDeploy = await readLedgerFile(latestDeployPath);
    if (!previousDeploy || entry.verifiedAt >= previousDeploy.verifiedAt) {
      writeFileAtomic(latestDeployPath, encoded);
    }
  }
  return true;
}

/** Looks up the ledger entry for an exact `(repositoryRoot, checkId, inputHash)`. */
export async function lookupLedgerEntry(
  store: ReceiptStore,
  query: {
    readonly repositoryRoot: string;
    readonly checkId: string;
    readonly inputHash: string;
  },
): Promise<VerificationLedgerEntry | undefined> {
  const entryPath = NodePath.join(
    store.ledger,
    "entries",
    `${ledgerEntryKey(query.repositoryRoot, query.checkId, query.inputHash)}.json`,
  );
  const entry = await readLedgerFile(entryPath);
  if (!entry) return undefined;
  if (
    !sameVerificationRepositoryRoot(entry.repositoryRoot, query.repositoryRoot) ||
    entry.checkId !== query.checkId ||
    entry.inputHash !== query.inputHash
  ) {
    return undefined;
  }
  return entry;
}

export interface VerifiedLedgerMatch {
  readonly entry: VerificationLedgerEntry;
  readonly receipt: VerificationReceipt;
}

/**
 * Looks up a passing ledger entry for `(repositoryRoot, checkId, inputHash)` and
 * verifies that its backing receipt exists, matches `commandHash` and `inputHash`,
 * passed all pass criteria, and still has intact artifacts on disk.
 */
export async function lookupVerifiedLedgerMatch(
  store: ReceiptStore,
  query: {
    readonly repositoryRoot: string;
    readonly checkId: string;
    readonly commandHash: string;
    readonly inputHash: string;
  },
  signal?: AbortSignal,
): Promise<VerifiedLedgerMatch | undefined> {
  signal?.throwIfAborted();
  const entry = await lookupLedgerEntry(store, query);
  if (!entry || entry.commandHash !== query.commandHash) return undefined;
  const receipt = await readReceipt(store, entry.receiptId);
  if (!receipt) return undefined;
  if (
    !sameVerificationRepositoryRoot(receipt.repositoryRoot, query.repositoryRoot) ||
    receipt.commit !== entry.commit ||
    receipt.commandId !== entry.checkId
  ) {
    return undefined;
  }
  const intact = await receiptProvesInputHash(
    store,
    receipt,
    { commandHash: query.commandHash, inputHash: query.inputHash },
    signal,
  );
  return intact ? { entry, receipt } : undefined;
}

/**
 * Looks up the newest passing ledger entry recorded for `(repositoryRoot, checkId)`.
 * When `stage: "deploy"` is requested, prefers the newest deploy-stage entry so
 * intermediate branch runs do not overwrite Deploy's diff baseline, falling back
 * to `latest/` when no deploy-stage entry exists yet.
 */
export async function latestLedgerEntry(
  store: ReceiptStore,
  query: {
    readonly repositoryRoot: string;
    readonly checkId: string;
    readonly stage?: "deploy";
  },
): Promise<VerificationLedgerEntry | undefined> {
  const checkFile = `${ledgerCheckKey(query.repositoryRoot, query.checkId)}.json`;
  const readChecked = async (subDir: string) => {
    const entry = await readLedgerFile(NodePath.join(store.ledger, subDir, checkFile));
    if (
      !entry ||
      !sameVerificationRepositoryRoot(entry.repositoryRoot, query.repositoryRoot) ||
      entry.checkId !== query.checkId
    ) {
      return undefined;
    }
    return entry;
  };
  if (query.stage === "deploy") {
    const deployEntry = await readChecked("latest-deploy");
    if (deployEntry) return deployEntry;
  }
  return readChecked("latest");
}

/**
 * Lists the newest passing ledger entry per check for `repositoryRoot`, newest
 * `verifiedAt` first. Bounded to prevent unbounded directory walks.
 */
export async function listLatestLedgerEntries(
  store: ReceiptStore,
  repositoryRoot: string,
  signal?: AbortSignal,
): Promise<VerificationLedgerEntry[]> {
  const latestDir = NodePath.join(store.ledger, "latest");
  let dir: NodeFS.Dir;
  try {
    dir = await NodeFS.promises.opendir(latestDir, { bufferSize: 64 });
  } catch {
    return [];
  }
  const names: string[] = [];
  let count = 0;
  for await (const entry of dir) {
    signal?.throwIfAborted();
    if (++count > MAX_LEDGER_STORE_FILES) break;
    if (entry.isFile() && /^[0-9a-f]{64}\.json$/u.test(entry.name)) {
      names.push(entry.name);
    }
  }
  const results: VerificationLedgerEntry[] = [];
  for (let start = 0; start < names.length; start += 32) {
    signal?.throwIfAborted();
    const batch = await Promise.all(
      names.slice(start, start + 32).map((name) => readLedgerFile(NodePath.join(latestDir, name))),
    );
    for (const entry of batch) {
      if (entry && sameVerificationRepositoryRoot(entry.repositoryRoot, repositoryRoot)) {
        results.push(entry);
      }
    }
  }
  return results.toSorted((left, right) =>
    right.verifiedAt < left.verifiedAt ? -1 : right.verifiedAt > left.verifiedAt ? 1 : 0,
  );
}

/**
 * Enforces bounded retention on the ledger store and removes any entries whose
 * backing receipt file no longer exists or fails validation.
 */
export async function pruneLedger(
  store: ReceiptStore,
  maxEntries = MAX_LEDGER_ENTRIES,
): Promise<void> {
  const entriesDir = NodePath.join(store.ledger, "entries");
  const latestDir = NodePath.join(store.ledger, "latest");
  const latestDeployDir = NodePath.join(store.ledger, "latest-deploy");

  const listJsonFiles = async (directory: string) => {
    let dir: NodeFS.Dir;
    try {
      dir = await NodeFS.promises.opendir(directory, { bufferSize: 64 });
    } catch {
      return [];
    }
    const files: Array<{ readonly name: string; readonly mtimeMs: number }> = [];
    let count = 0;
    for await (const item of dir) {
      if (++count > MAX_LEDGER_STORE_FILES) break;
      if (!item.isFile() || !/^[0-9a-f]{64}\.json$/u.test(item.name)) continue;
      const stat = await NodeFS.promises
        .lstat(NodePath.join(directory, item.name))
        .catch(() => undefined);
      files.push({ name: item.name, mtimeMs: stat?.mtimeMs ?? 0 });
    }
    return files.toSorted((left, right) => right.mtimeMs - left.mtimeMs);
  };

  const pruneDirectory = async (directory: string) => {
    const files = await listJsonFiles(directory);
    let kept = 0;
    for (const file of files) {
      const filePath = NodePath.join(directory, file.name);
      const entry = await readLedgerFile(filePath);
      const backing = entry ? await readReceipt(store, entry.receiptId) : undefined;
      if (entry && backing && kept < maxEntries) {
        kept += 1;
        continue;
      }
      await NodeFS.promises.rm(filePath, { force: true }).catch(() => undefined);
    }
  };

  await pruneDirectory(entriesDir);
  await pruneDirectory(latestDir);
  await pruneDirectory(latestDeployDir);
}
