// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Removes run folders through a separate process on Windows.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { isWindows, systemRoot } from "./files.ts";

const REMOVE_TIMEOUT_MS = 10 * 60_000;
// `rmSync` is a separate native implementation. Only the asynchronous `rm` is
// known to unlink a Windows junction instead of emptying the folder behind it.
const REMOVE_SCRIPT = isWindows
  ? `require("node:fs").promises.rm(process.argv[1], { recursive: true, force: true })`
  : `require("node:fs").rmSync(process.argv[1], { recursive: true, force: true })`;

/**
 * Removes a folder whose contents Solla does not control (a run folder, or
 * anything unexpected in the receipt store). The removal runs in a separate
 * Node process on every platform: a name that aborts libuv on Windows, or a
 * folder holding millions of entries, costs that process, not Solla. A folder that cannot be removed is renamed aside
 * (`.discarded-*` beside it) so its name is free; it still uses disk, which
 * the disk reserve accounts for. Returns whether the folder is gone.
 */
export async function removeRunFolder(
  path: string,
  options: { readonly execPath?: string } = {},
): Promise<boolean> {
  // Nothing to remove, nothing to spawn: a server with the runner unused starts no process.
  if (!(await NodeFS.promises.lstat(path).catch(() => undefined))) return true;
  const removed = await new Promise<boolean>((resolve) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn(
        options.execPath ?? process.execPath,
        ["-e", REMOVE_SCRIPT, "--", path],
        {
          cwd: NodePath.dirname(path),
          env: { ELECTRON_RUN_AS_NODE: "1", SystemRoot: systemRoot() },
          stdio: "ignore",
          windowsHide: true,
        },
      );
    } catch {
      return resolve(false);
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), REMOVE_TIMEOUT_MS);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
  if (removed && !NodeFS.existsSync(path)) return true;
  const aside = NodePath.join(
    NodePath.dirname(path),
    `.discarded-${NodeCrypto.randomBytes(8).toString("hex")}`,
  );
  await NodeFS.promises.rename(path, aside).catch(() => undefined);
  return false;
}
