// @effect-diagnostics nodeBuiltinImport:off - Use descriptor identity and no-follow flags for untrusted worktree files.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { identityWithoutDevice } from "./fileIdentity.ts";

export async function checkoutIdentity(root: string) {
  if (
    !NodePath.isAbsolute(root) ||
    NodePath.normalize(root) !== root ||
    NodePath.parse(root).root === root
  )
    return null;
  try {
    const info = await NodeFSP.lstat(root, { bigint: true });
    if (!info.isDirectory() || !info.ino || (await NodeFSP.realpath(root)) !== root) return null;
    return String(info.dev) + ":" + String(info.ino);
  } catch {
    return null;
  }
}

// Preserve only small opaque tails. Leave originals in place, including
// unfamiliar paths and output formats. Never put file contents in a prompt.
// The saved identity can predate a restart, which can renumber the disk.
export async function partialEvidence(root: string, saved: string | null, since: number) {
  const files: { path: string; size: number; tail: string }[] = [];
  const identity = await checkoutIdentity(root);
  if (!saved || !identity || identityWithoutDevice(identity) !== identityWithoutDevice(saved))
    return files;
  for (const folder of ["logs", "reports", ""]) {
    const dir = NodePath.join(root, folder);
    try {
      if ((await NodeFSP.realpath(dir)) !== dir) continue;
      let count = 0;
      for await (const entry of await NodeFSP.opendir(dir)) {
        if (++count > 128) break;
        if (!entry.isFile() || !/^[\w.-]{1,128}\.(?:log|xml|trx|jsonl|report)$/iu.test(entry.name))
          continue;
        const path = NodePath.join(dir, entry.name);
        try {
          const before = await NodeFSP.lstat(path, { bigint: true });
          if (
            !before.isFile() ||
            !before.ino ||
            before.nlink !== 1n ||
            before.mtimeMs < BigInt(since) ||
            before.size > BigInt(Number.MAX_SAFE_INTEGER) ||
            (await NodeFSP.realpath(path)) !== path
          )
            continue;
          const handle = await NodeFSP.open(
            path,
            NodeFS.constants.O_RDONLY |
              (NodeFS.constants.O_NOFOLLOW ?? 0) |
              (NodeFS.constants.O_NONBLOCK ?? 0),
          );
          try {
            const info = await handle.stat({ bigint: true });
            if (
              !info.isFile() ||
              info.dev !== before.dev ||
              info.ino !== before.ino ||
              info.nlink !== 1n ||
              (await NodeFSP.realpath(path)) !== path ||
              (await checkoutIdentity(root)) !== identity
            )
              continue;
            const size = Number(before.size);
            const data = Buffer.alloc(Math.min(size, 8192));
            const { bytesRead } = await handle.read(data, 0, data.length, size - data.length);
            files.push({
              path: NodePath.join(folder, entry.name),
              size,
              tail: data.toString("base64", 0, bytesRead),
            });
            if (files.length === 4) return files;
          } finally {
            await handle.close();
          }
        } catch {
          continue;
        }
      }
    } catch {
      continue;
    }
  }
  return files;
}
