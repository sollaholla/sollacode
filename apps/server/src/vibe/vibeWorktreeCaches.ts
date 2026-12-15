// @effect-diagnostics nodeBuiltinImport:off - Inspect ignored entries without following links.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { cacheIdentity, cacheReason, reviewCache } from "../project/ProjectCache.ts";

// Git collapses ignored directories. Recognize known cache containers and
// reproducible dependency/build/asset directories and files on shipped,
// deleted, or merged-orphan worktrees (never .env, credentials, keys, or
// arbitrary user data). Keep strict `.cache` file verification bounded.
const container =
  /^(?:(?:apps|packages)\/[\w-]+\/)?(?:\.cache|node_modules\/\.cache|\.solla-cache\/[\w-]+\/cache)\/$/u;
const reproducibleDirectory =
  /^(?:(?:[\w.@-]+\/)*)?(?:node_modules|\.turbo|\.vite|\.vite-temp|\.vitest-attachments|__screenshots__|\.solla-cache|\.t3|dist|build|coverage|\.next|\.nuxt|out|target|\.dart_tool|\.pub-cache|\.symlinks|ephemeral|Library|Temp|Logs|obj|UserSettings|MemoryCaptures|export|downloads|\.pytest_cache|__pycache__|\.mypy_cache|\.ruff_cache|\.venv|venv|\.gradle|\.build|DerivedData|cmake-build-[\w.-]+)\/$/u;
const reproducibleFile =
  /^(?:(?:[\w.@-]+\/)*)?(?:[^/]+\.(?:tsbuildinfo|glb|gltf|bin|pyc|pyo|o|obj|pdb|d)|(?:npm-debug|yarn-error|pnpm-debug)\.log|\.flutter-plugins(?:-dependencies)?|\.packages|\.DS_Store)$/u;
const sensitivePath =
  /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$)[\w.-]+)?|credentials\.json|secrets\.json|service-account[\w.-]*\.json|\.npmrc|\.netrc|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|[^/]+\.(?:pem|key|p12|pfx|jks|keystore))$/iu;
const sensitiveDirectory = /(?:^|\/)\.?(?:secrets|credentials)\/$/iu;
const cacheFileLimit = 64;
const totalPathLimit = 50_000;
const sensitiveScanMaxDepth = 2;
const sensitiveScanDirEntryLimit = 256;
const sensitiveScanTotalEntryLimit = 512;
const sensitiveMatchLimit = 8;

function unquotePorcelainPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\(["\\])/gu, "$1")
      .replace(/\\t/gu, "\t")
      .replace(/\\n/gu, "\n");
  }
  return trimmed;
}

/**
 * Checks untracked (`?? `) and ignored (`!! `) `git status --porcelain=v1` lines
 * for local sensitive files (such as `.env`, private keys, or credentials) that
 * automatic finished-worktree cleanup must preserve. Known reproducible build and
 * cache directories are skipped without crawling.
 */
export async function findSensitiveWorktreePaths(
  worktree: string,
  dirtyLines: readonly string[],
): Promise<ReadonlyArray<string>> {
  const matches: Array<string> = [];
  const root = await NodeFSP.realpath(worktree);
  let scannedEntries = 0;

  const scanDirectory = async (relDir: string, depth: number): Promise<void> => {
    if (
      depth > sensitiveScanMaxDepth ||
      scannedEntries >= sensitiveScanTotalEntryLimit ||
      matches.length >= sensitiveMatchLimit
    ) {
      return;
    }
    const absDir = NodePath.join(root, relDir);
    let dir: NodeFS.Dir;
    try {
      const info = await NodeFSP.lstat(absDir);
      if (!info.isDirectory() || info.isSymbolicLink()) return;
      dir = await NodeFSP.opendir(absDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    let dirEntries = 0;
    for await (const entry of dir) {
      dirEntries += 1;
      scannedEntries += 1;
      if (
        dirEntries > sensitiveScanDirEntryLimit ||
        scannedEntries > sensitiveScanTotalEntryLimit
      ) {
        break;
      }
      if (entry.isSymbolicLink()) continue;
      const relChild = `${relDir}${entry.name}${entry.isDirectory() ? "/" : ""}`;
      if (entry.isDirectory()) {
        if (sensitiveDirectory.test(relChild)) {
          matches.push(relChild);
          if (matches.length >= sensitiveMatchLimit) return;
          continue;
        }
        if (!reproducibleDirectory.test(relChild)) {
          await scanDirectory(relChild, depth + 1);
          if (matches.length >= sensitiveMatchLimit) return;
        }
        continue;
      }
      if (sensitivePath.test(relChild)) {
        matches.push(relChild);
        if (matches.length >= sensitiveMatchLimit) return;
      }
    }
  };

  for (const line of dirtyLines) {
    if (!line.startsWith("?? ") && !line.startsWith("!! ")) continue;
    const relPath = unquotePorcelainPath(line.slice(3));
    if (relPath.length === 0) continue;
    if (sensitivePath.test(relPath) || sensitiveDirectory.test(relPath)) {
      matches.push(relPath);
      if (matches.length >= sensitiveMatchLimit) break;
      continue;
    }
    if (relPath.endsWith("/") && !reproducibleDirectory.test(relPath)) {
      await scanDirectory(relPath, 1);
      if (matches.length >= sensitiveMatchLimit) break;
    }
  }

  return matches;
}

// lsof exits 1 without diagnostics when none of the named files are open.
// Only enforced on POSIX hosts where lsof exists; Windows has no lsof binary.
function allClosed(paths: string[]) {
  const lsof = NodeFS.existsSync("/usr/sbin/lsof")
    ? "/usr/sbin/lsof"
    : NodeFS.existsSync("/usr/bin/lsof")
      ? "/usr/bin/lsof"
      : null;
  if (lsof === null) return Promise.resolve(true);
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
  if (lines.length > totalPathLimit) return "Too many ignored paths to verify automatically.";
  const root = await NodeFSP.realpath(worktree);
  const directories = new Map<string, string>();
  const files = new Map<string, string>();
  let matchedReproducible = false;
  const remember = async (path: string) => {
    if (!cacheReason(path) || files.size >= cacheFileLimit || files.has(path)) return false;
    const info = await NodeFSP.lstat(NodePath.join(root, path));
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > 16777216) return false;
    files.set(path, cacheIdentity(info));
    return true;
  };
  for (const line of lines) {
    // Quoted names, whitespace, escapes and unexpected porcelain records fail closed.
    const path = line.slice(3);
    if (sensitivePath.test(path)) return unknown;
    const isContainer = container.test(path);
    const isReproducibleDir = !isContainer && reproducibleDirectory.test(path);
    const isReproducibleFile = !isContainer && !isReproducibleDir && reproducibleFile.test(path);
    const isCacheFile =
      !isContainer && !isReproducibleDir && !isReproducibleFile && Boolean(cacheReason(path));
    if (!isContainer && !isReproducibleDir && !isReproducibleFile && !isCacheFile) return unknown;
    let dir = root;
    for (const part of path.split("/").slice(0, -1)) {
      dir = NodePath.join(dir, part);
      if (directories.has(dir)) continue;
      const info = await NodeFSP.lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) return unknown;
      directories.set(dir, cacheIdentity(info));
    }
    if (isReproducibleDir || isReproducibleFile) {
      matchedReproducible = true;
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
    if (paths.length === 0 && !matchedReproducible) return false;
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
