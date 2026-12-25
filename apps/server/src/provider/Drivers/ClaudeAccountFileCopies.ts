/**
 * Keeps an account folder's copies of the shared Claude files current on
 * Windows, where a file link needs a privilege most people lack.
 *
 * Claude names the account's copy as its own, so people and agents edit it.
 * A copy is therefore only replaced while it still holds exactly what Solla
 * last put there; anything else is kept and reported.
 *
 * @module provider/Drivers/ClaudeAccountFileCopies
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

import type { ServerProviderSeparateAccountFile } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Lives in the account folder, not in this server's state: two Solla servers
 * can prepare the same account, and must agree on what was copied there.
 */
export const ACCOUNT_FILE_RECORD_NAME = ".solla-shared-files.json";
const MAX_RECORD_BYTES = 64 * 1024;

const AccountFileState = Schema.Struct({
  /** SHA-256 of the shared content Solla last put in the account folder. */
  copied: Schema.optionalKey(Schema.String),
  /** Set while the account's file differs; stable, so one difference is announced once. */
  keptSince: Schema.optionalKey(Schema.String),
});
type AccountFileState = typeof AccountFileState.Type;

const AccountFileRecord = Schema.Struct({
  version: Schema.Literal(1),
  files: Schema.Record(Schema.String, AccountFileState),
});
const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(AccountFileRecord));

export interface AccountFileCopyFailure {
  readonly file: string;
  /** The system's error code. Its message would carry the full path. */
  readonly code: string;
}

export interface AccountFileCopyResult {
  readonly separate: ReadonlyArray<ServerProviderSeparateAccountFile>;
  readonly failures: ReadonlyArray<AccountFileCopyFailure>;
}

interface Folders {
  readonly sharedConfigPath: string;
  readonly shadowConfigPath: string;
}

const errorCode = (cause: unknown): string => {
  const code = (cause as { readonly code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "UNKNOWN";
};

const undefinedWhenMissing = (cause: unknown): undefined => {
  if (errorCode(cause) === "ENOENT") return undefined;
  throw cause;
};

class NotAFileError extends Error {
  readonly code = "NOT_A_FILE";
}

/** The content, or undefined when nothing is there. Anything else unreadable throws. */
async function readContent(file: string): Promise<Buffer | undefined> {
  const stats = await NodeFSP.stat(file).catch(undefinedWhenMissing);
  if (stats === undefined) return undefined;
  // Reading a pipe would wait forever.
  if (!stats.isFile()) throw new NotAFileError();
  return NodeFSP.readFile(file).catch(undefinedWhenMissing);
}

const sameContent = (left: Buffer | undefined, right: Buffer | undefined) =>
  left === undefined || right === undefined ? left === right : left.equals(right);

const contentHash = (content: Buffer) =>
  NodeCrypto.createHash("sha256").update(content).digest("hex");

const RENAME_ATTEMPTS = 4;
const RENAME_RETRY_MS = 100;
// Virus scanners, indexers and a running Claude hold a file open for a moment.
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * Put `content` at `target` whole or not at all, and only while `target`
 * still holds `expected`. Returns false when someone changed it meanwhile.
 */
async function replaceContent(
  target: string,
  content: Buffer,
  expected: Buffer | undefined,
): Promise<boolean> {
  const temporary = `${target}.${NodeCrypto.randomUUID()}.solla-tmp`;
  try {
    // Flushed first: a power cut after the rename must not leave an empty file.
    await NodeFSP.writeFile(temporary, content, { mode: 0o600, flag: "wx", flush: true });
    for (let attempt = 1; ; attempt += 1) {
      if (!sameContent(await readContent(target), expected)) return false;
      try {
        await NodeFSP.rename(temporary, target);
        return true;
      } catch (cause) {
        if (attempt >= RENAME_ATTEMPTS || !RENAME_RETRY_CODES.has(errorCode(cause))) throw cause;
        await NodeTimersPromises.setTimeout(RENAME_RETRY_MS);
      }
    }
  } finally {
    await NodeFSP.rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Bring one file up to date, or decide to keep it. Returns what to remember. */
async function syncFile(
  name: string,
  folders: Folders,
  remembered: AccountFileState,
): Promise<{ readonly state: AccountFileState; readonly separate: boolean }> {
  const shared = NodePath.join(folders.sharedConfigPath, name);
  const own = NodePath.join(folders.shadowConfigPath, name);
  // Another program can write the account's file while this runs. Each pass
  // decides again from what is there now.
  for (let pass = 0; pass < 3; pass += 1) {
    const sharedContent = await readContent(shared);
    if (sharedContent === undefined) return { state: remembered, separate: false };
    const ownStats = await NodeFSP.lstat(own).catch(undefinedWhenMissing);
    // A link is the person's own arrangement; writing would go through it.
    if (ownStats?.isSymbolicLink()) return { state: remembered, separate: false };
    const ownContent = ownStats === undefined ? undefined : await readContent(own);
    const sharedHash = contentHash(sharedContent);
    if (sameContent(ownContent, sharedContent)) {
      return { state: { copied: sharedHash }, separate: false };
    }
    if (ownContent !== undefined && contentHash(ownContent) !== remembered.copied) {
      return {
        state: {
          ...remembered,
          // From the file, not the clock: if the record can't be saved, the
          // next start still gives this difference the same date.
          keptSince:
            remembered.keptSince ??
            Option.match(DateTime.make(ownStats?.mtimeMs ?? 0), {
              onNone: () => "1970-01-01T00:00:00.000Z",
              onSome: DateTime.formatIso,
            }),
        },
        separate: true,
      };
    }
    if (await replaceContent(own, sharedContent, ownContent)) {
      return { state: { copied: sharedHash }, separate: false };
    }
  }
  throw Object.assign(new Error("The file kept changing."), { code: "EBUSY" });
}

interface RememberedFiles {
  readonly files: Readonly<Record<string, AccountFileState>>;
  readonly raw: string | undefined;
  /** False when a record exists but can't be read now; saving would erase it. */
  readonly canSave: boolean;
}

async function readRecord(file: string): Promise<RememberedFiles> {
  try {
    const stats = await NodeFSP.stat(file).catch(undefinedWhenMissing);
    if (stats === undefined || (stats.isFile() && stats.size > MAX_RECORD_BYTES)) {
      return { files: {}, raw: undefined, canSave: true };
    }
    const raw = (await readContent(file))?.toString("utf8");
    const files = Option.match(decodeRecord(raw), {
      onNone: () => ({}),
      onSome: (record) => record.files,
    });
    return { files, raw, canSave: true };
  } catch {
    return { files: {}, raw: undefined, canSave: false };
  }
}

/**
 * Sync `names` from the shared folder into the account folder and list the
 * ones the account keeps for itself. Never rejects: a file that can't be read
 * or written is left as it was and reported in `failures`.
 */
export async function syncAccountFileCopies(
  names: ReadonlyArray<string>,
  folders: Folders,
): Promise<AccountFileCopyResult> {
  const recordPath = NodePath.join(folders.shadowConfigPath, ACCOUNT_FILE_RECORD_NAME);
  const remembered = await readRecord(recordPath);
  const files: Record<string, AccountFileState> = {};
  const separate: Array<ServerProviderSeparateAccountFile> = [];
  const failures: Array<AccountFileCopyFailure> = [];
  for (const name of names) {
    const before = remembered.files[name] ?? {};
    let state = before;
    // A known difference stays listed while its file can't be read.
    let isSeparate = before.keptSince !== undefined;
    try {
      ({ state, separate: isSeparate } = await syncFile(name, folders, before));
    } catch (cause) {
      failures.push({ file: name, code: errorCode(cause) });
    }
    if (state.copied !== undefined || state.keptSince !== undefined) files[name] = state;
    if (isSeparate && state.keptSince !== undefined) {
      separate.push({ file: name, since: state.keptSince });
    }
  }
  const raw = `${JSON.stringify({ version: 1, files }, null, 2)}\n`;
  if (raw !== remembered.raw && (Object.keys(files).length > 0 || remembered.raw !== undefined)) {
    try {
      if (!remembered.canSave) throw Object.assign(new Error(), { code: "RECORD_UNREADABLE" });
      const expected = await readContent(recordPath);
      await replaceContent(recordPath, Buffer.from(raw), expected);
    } catch (cause) {
      failures.push({ file: ACCOUNT_FILE_RECORD_NAME, code: errorCode(cause) });
    }
  }
  return { separate, failures };
}
