// @effect-diagnostics nodeBuiltinImport:off - Inspect ignored entries without following links.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { cacheIdentity, cacheReason, reviewCache } from "../project/ProjectCache.ts";

// Git collapses ignored directories. Recognize known cache containers and
// reproducible dependency/build directories on shipped worktrees (never .env,
// credentials, or arbitrary user data). Keep the work bounded because storage
// inspection shares the worktree lock with release operations.
const container =
  /^(?:(?:apps|packages)\/[\w-]+\/)?(?:\.cache|node_modules\/\.cache|\.solla-cache\/[\w-]+\/cache)\/$/u;
const reproducibleDirectory =
  /^(?:(?:[\w.-]+\/)*)?(?:node_modules|\.turbo|\.vite|\.vite-temp|\.solla-cache|dist|build|coverage|\.next|\.nuxt|out|\.pytest_cache|__pycache__)\/$/u;
const limit = 64;

// lsof exits 1 without diagnostics when none of the named files are open.
// Any output, launch error, truncation or timeout leaves the checkout intact.
function allClosed(paths: string[]) {
  const lsof = NodeFS.existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "/usr/bin/lsof";
  return new Promise<boolean>((resolve) => {
    NodeChildProcess.execFile(
      lsof,
      ["-nP", "-Fp", "--", ...paths],
      {
        timeout: 4000,
        maxBuffer: 4096,
        env: { PATH: "/usr/bin:/bin:/usr/sbin" },
      },
      (error, stdout, stderr) => {
        resolve(error?.code === 1 && !error.killed && !stdout && !stderr);
      },
    );
  });
}

export async function reviewWorktreeCaches(worktree: string, lines: readonly string[]) {
  const unknown =
    "Automatic cleanup kept unverified ignored data. Only recognized caches and reproducible dependency/build folders qualify.";
  if (lines.length > limit) return "Too many ignored paths to verify automatically.";
  const root = await NodeFSP.realpath(worktree);
  const directories = new Map<string, string>();
  const files = new Map<string, string>();
  let matchedReproducibleDir = false;
  const remember = async (path: string) => {
    if (!cacheReason(path) || files.size >= limit || files.has(path)) return false;
    const info = await NodeFSP.lstat(NodePath.join(root, path));
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > 16777216) return false;
    files.set(path, cacheIdentity(info));
    return true;
  };
  for (const line of lines) {
    // Quoted names, whitespace, escapes and unexpected porcelain records fail closed.
    const path = line.slice(3);
    const isContainer = container.test(path);
    const isReproducible = !isContainer && reproducibleDirectory.test(path);
    if (!isContainer && !isReproducible && !cacheReason(path)) return unknown;
    let dir = root;
    for (const part of path.split("/").slice(0, -1)) {
      dir = NodePath.join(dir, part);
      if (directories.has(dir)) continue;
      const info = await NodeFSP.lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) return unknown;
      directories.set(dir, cacheIdentity(info));
    }
    if (isReproducible) {
      matchedReproducibleDir = true;
      continue;
    }
    if (!isContainer) {
      if (!(await remember(path))) return unknown;
      continue;
    }
    const before = files.size;
    for await (const entry of await NodeFSP.opendir(dir)) {
      if (!entry.isFile() || !(await remember(path + entry.name))) return unknown;
    }
    if (before === files.size) return unknown;
  }
  for (const [path, identity] of files) {
    const refusal = await reviewCache(root, path, identity);
    if (refusal) return refusal;
  }
  // The status listing alone cannot detect an overwritten cache or a new file
  // under an ignored directory. Check both after the final ownership lookup.
  const paths = [...files.keys()].map((path) => NodePath.join(root, path));
  return async () => {
    if (paths.length === 0 && !matchedReproducibleDir) return false;
    if (paths.length > 0 && !(await allClosed(paths))) return false;
    for (const [dir, identity] of directories) {
      if (cacheIdentity(await NodeFSP.lstat(dir)) !== identity) return false;
    }
    for (const [path, identity] of files) {
      if (cacheIdentity(await NodeFSP.lstat(NodePath.join(root, path))) !== identity) return false;
    }
    return true;
  };
}
