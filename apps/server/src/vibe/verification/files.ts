// @effect-diagnostics nodeBuiltinImport:off - Descriptor-checked reads and private directories need synchronous Node fs.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export const isWindows = NodePath.sep === "\\";

export const sha256Hex = (data: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

function currentUid(): number {
  try {
    return NodeOS.userInfo().uid;
  } catch {
    return -1;
  }
}

/**
 * Reads at most `max` bytes of a regular file. The path is opened without
 * following a final link and without blocking on a FIFO, then checked on the
 * descriptor, so a swapped path can neither stall the server nor be read past
 * its bound. `nlink` rejects hard links to files outside the directory.
 */
export function readBoundedFile(
  path: string,
  max: number,
  options: { readonly singleLink?: boolean } = {},
): Buffer | undefined {
  const { O_RDONLY, O_NONBLOCK = 0, O_NOFOLLOW = 0 } = NodeFS.constants;
  let fd: number;
  try {
    if (isWindows && NodeFS.lstatSync(path).isSymbolicLink()) return undefined;
    fd = NodeFS.openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const stat = NodeFS.fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return undefined;
    if (options.singleLink && stat.nlink !== 1) return undefined;
    // One spare byte shows a file that grew while it was read.
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = NodeFS.readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    return length === stat.size ? buffer.subarray(0, length) : undefined;
  } catch {
    return undefined;
  } finally {
    NodeFS.closeSync(fd);
  }
}

/** `readBoundedFile` off the event loop, for receipts and artifacts. */
export async function readBoundedFileAsync(
  path: string,
  max: number,
  options: { readonly singleLink?: boolean } = {},
): Promise<Buffer | undefined> {
  const { O_RDONLY, O_NONBLOCK = 0, O_NOFOLLOW = 0 } = NodeFS.constants;
  let handle: NodeFS.promises.FileHandle;
  try {
    if (isWindows && (await NodeFS.promises.lstat(path)).isSymbolicLink()) return undefined;
    handle = await NodeFS.promises.open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > max) return undefined;
    if (options.singleLink && stat.nlink !== 1) return undefined;
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return length === stat.size ? buffer.subarray(0, length) : undefined;
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/**
 * Creates a directory only this user can reach, or proves an existing one is,
 * and returns its real path. Windows has no uid; per-user profile ACLs apply.
 */
export function ensurePrivateDirectory(directory: string): string | undefined {
  const uid = currentUid();
  if (!isWindows && uid < 0) return undefined;
  try {
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = NodeFS.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
    if (!isWindows) {
      if (stat.uid !== uid) return undefined;
      if ((stat.mode & 0o077) !== 0) NodeFS.chmodSync(directory, 0o700);
      if ((NodeFS.lstatSync(directory).mode & 0o077) !== 0) return undefined;
    }
    return NodeFS.realpathSync.native(directory);
  } catch {
    return undefined;
  }
}

/** Writes a file atomically next to its target; the temporary name is never reused. */
export function writeFileAtomic(path: string, data: string | Uint8Array) {
  const temporary = `${path}.${NodeCrypto.randomBytes(8).toString("hex")}.tmp`;
  NodeFS.writeFileSync(temporary, data, { flag: "wx", mode: 0o600 });
  NodeFS.renameSync(temporary, path);
}

/** A file's sha256, streamed; undefined for anything that is not a file or exceeds `max`. */
export async function readFileHash(
  path: string,
  max: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const stat = await NodeFS.promises.stat(path);
  if (!stat.isFile() || stat.size > max) return undefined;
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(path, signal ? { signal } : {}))
    hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** `readFileHash`, with any failure to read the file as undefined too. */
export const hashFile = (path: string, max: number, signal?: AbortSignal) =>
  readFileHash(path, max, signal).catch(() => undefined);

/**
 * The Windows system folder from the server's environment, used only when it
 * is a drive-qualified path; otherwise the standard location.
 */
export const systemRoot = () => {
  const value = process.env.SystemRoot ?? "";
  // eslint-disable-next-line no-control-regex -- control characters are what it refuses.
  return /^[A-Za-z]:[\\/](?![\\/])[^\u0000-\u001f;]*$/u.test(value) ? value : "C:\\Windows";
};
