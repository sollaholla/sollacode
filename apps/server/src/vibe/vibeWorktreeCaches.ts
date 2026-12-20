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

const baselineCredentials =
  /^\.?(?:credentials?|secrets?|tokens?|passwords?|api[-_]?keys?|client[-_]?secrets?|private[-_]?keys?|service[-_]?account(?:key)?)(?:[._-].*)?$/iu;
const baselinePrivateFiles =
  /^(?:\.dev\.vars(?:\..*)?|id_(?:ed25519|ecdsa)_sk(?:\.pub)?|.*\.tfstate(?:\..*)?|(?:.*-)?firebase-adminsdk(?:-.*)?\.json)$/iu;

/** Initial commits must also exclude sensitive names below arbitrary directory names. */
export function excludeVibeBaselinePath(path: string): boolean {
  if (path.endsWith("/") || sensitivePath.test(path)) return true;
  const parts = path.split("/");
  const file = parts.pop()!;
  return (
    parts.some(
      (part) =>
        reproducibleDirectory.test(part + "/") ||
        sensitiveDirectory.test(part + "/") ||
        /^(?:\.git|\.svn|\.hg|\.ssh|\.aws|\.docker|\.kube|\.azure|\.gnupg|\.config|\.cache|\.idea|tmp|temp|logs|intermediate|saved|binaries|deriveddatacache)$/iu.test(
          part,
        ),
    ) ||
    baselineCredentials.test(file) ||
    baselinePrivateFiles.test(file) ||
    /^(?:\.env.*|\.DS_Store|\.git-credentials|\.pypirc|\.dockerconfigjson|\.htpasswd|\.authinfo|.*\.(?:tsbuildinfo|pyc|log|tmp|bak|swp|sqlite3?|db|zip|tgz|tar|gz|mobileprovision))$/iu.test(
      file,
    )
  );
}

const cacheFileLimit = 64;
const totalPathLimit = 50_000;
const sensitiveScanMaxDepth = 2;
const sensitiveScanDirEntryLimit = 256;
const sensitiveScanTotalEntryLimit = 512;
const sensitiveMatchLimit = 8;

function unquotePorcelainPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: Array<number> = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== "\\" || i + 1 >= inner.length) {
      for (const byte of Buffer.from(ch, "utf8")) bytes.push(byte);
      continue;
    }
    const next = inner[i + 1]!;
    if (next >= "0" && next <= "7" && i + 3 < inner.length) {
      const oct = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/u.test(oct)) {
        bytes.push(Number.parseInt(oct, 8) & 0xff);
        i += 3;
        continue;
      }
    }
    i += 1;
    switch (next) {
      case "a":
        bytes.push(0x07);
        break;
      case "b":
        bytes.push(0x08);
        break;
      case "f":
        bytes.push(0x0c);
        break;
      case "n":
        bytes.push(0x0a);
        break;
      case "r":
        bytes.push(0x0d);
        break;
      case "t":
        bytes.push(0x09);
        break;
      case "v":
        bytes.push(0x0b);
        break;
      case '"':
      case "\\":
        bytes.push(next.charCodeAt(0));
        break;
      default:
        for (const byte of Buffer.from(next, "utf8")) bytes.push(byte);
        break;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function extractPorcelainTargetPath(line: string): string | null {
  if (line.length < 4) return null;
  const x = line[0]!;
  const y = line[1]!;
  const isUntrackedOrIgnored = (x === "?" && y === "?") || (x === "!" && y === "!");
  const isStagedNewOrMoved = x === "A" || x === "C" || x === "R";
  if (!isUntrackedOrIgnored && !isStagedNewOrMoved) return null;
  let payload = line.slice(3);
  if (x === "R" || x === "C") {
    const arrow = payload.lastIndexOf(" -> ");
    if (arrow >= 0) payload = payload.slice(arrow + 4);
  }
  const relPath = unquotePorcelainPath(payload);
  return relPath.length > 0 ? relPath : null;
}

async function scanDirectoryForSensitiveFiles(input: {
  readonly root: string;
  readonly startRelDir: string;
  readonly maxDepth: number;
  readonly maxDirEntries: number;
  readonly maxTotalEntries: number;
  readonly skipRootDotGit?: boolean;
}): Promise<ReadonlyArray<string>> {
  const matches: Array<string> = [];
  let scannedEntries = 0;

  const scan = async (relDir: string, depth: number): Promise<void> => {
    if (
      depth > input.maxDepth ||
      scannedEntries >= input.maxTotalEntries ||
      matches.length >= sensitiveMatchLimit
    ) {
      return;
    }
    const absDir = relDir.length > 0 ? NodePath.join(input.root, relDir) : input.root;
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
      if (dirEntries > input.maxDirEntries || scannedEntries > input.maxTotalEntries) {
        break;
      }
      if (input.skipRootDotGit && relDir === "" && entry.name === ".git") continue;
      if (entry.isSymbolicLink()) continue;
      const relChild = `${relDir}${entry.name}${entry.isDirectory() ? "/" : ""}`;
      if (entry.isDirectory()) {
        if (sensitiveDirectory.test(relChild)) {
          matches.push(relChild);
          if (matches.length >= sensitiveMatchLimit) return;
          continue;
        }
        if (!reproducibleDirectory.test(relChild)) {
          await scan(relChild, depth + 1);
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

  await scan(input.startRelDir, 1);
  return matches;
}

/**
 * Checks untracked (`?? `), ignored (`!! `), and staged-new/renamed (`A`, `C`, `R`)
 * `git status --porcelain=v1` lines for local sensitive files (such as `.env`,
 * private keys, or credentials) that automatic finished-worktree cleanup must
 * preserve. Known reproducible build and cache directories are skipped without crawling.
 */
export async function findSensitiveWorktreePaths(
  worktree: string,
  dirtyLines: readonly string[],
): Promise<ReadonlyArray<string>> {
  const matches: Array<string> = [];
  const root = await NodeFSP.realpath(worktree);

  for (const line of dirtyLines) {
    const relPath = extractPorcelainTargetPath(line);
    if (relPath === null) continue;
    if (sensitivePath.test(relPath) || sensitiveDirectory.test(relPath)) {
      matches.push(relPath);
      if (matches.length >= sensitiveMatchLimit) break;
      continue;
    }
    if (relPath.endsWith("/") && !reproducibleDirectory.test(relPath)) {
      const nested = await scanDirectoryForSensitiveFiles({
        root,
        startRelDir: relPath,
        maxDepth: sensitiveScanMaxDepth,
        maxDirEntries: sensitiveScanDirEntryLimit,
        maxTotalEntries: sensitiveScanTotalEntryLimit,
      });
      for (const hit of nested) {
        matches.push(hit);
        if (matches.length >= sensitiveMatchLimit) break;
      }
      if (matches.length >= sensitiveMatchLimit) break;
    }
  }

  return matches;
}

/**
 * Scans an unregistered partial-removal worktree directory on disk for sensitive
 * local files (skipping `.git` and known reproducible build directories, never
 * following symlinks). Throws on unreadable directories so callers fail closed.
 */
export async function findSensitiveFilesInDirectory(
  worktree: string,
): Promise<ReadonlyArray<string>> {
  const root = await NodeFSP.realpath(worktree);
  return scanDirectoryForSensitiveFiles({
    root,
    startRelDir: "",
    maxDepth: 4,
    maxDirEntries: sensitiveScanDirEntryLimit,
    maxTotalEntries: 1024,
    skipRootDotGit: true,
  });
}

/**
 * Walks a whole leftover checkout for sensitive names (`.env`, keys,
 * credentials) at any depth, skipping `.git` at the root and known
 * reproducible directories and never following links. Unlike the bounded
 * scans above, an unfinished walk is reported instead of silently passing, so
 * a caller deciding a folder is disposable can fail closed. Returns null when
 * the folder has more than `maxEntries` entries or more than `maxMatches`
 * matches. Throws on unreadable directories.
 */
export async function findAllSensitiveFilesInFolder(
  folder: string,
  limits: { readonly maxEntries: number; readonly maxMatches: number },
): Promise<ReadonlyArray<string> | null> {
  const root = await NodeFSP.realpath(folder);
  const matches: Array<string> = [];
  const pending: Array<string> = [""];
  let entries = 0;
  while (pending.length > 0) {
    const relDir = pending.pop()!;
    const dir = await NodeFSP.opendir(relDir ? NodePath.join(root, relDir) : root);
    for await (const entry of dir) {
      entries += 1;
      // Leaving the loop closes the directory handle.
      if (entries > limits.maxEntries) return null;
      if (relDir === "" && entry.name === ".git") continue;
      if (entry.isSymbolicLink()) continue;
      const relChild = `${relDir}${entry.name}${entry.isDirectory() ? "/" : ""}`;
      const sensitive = entry.isDirectory()
        ? sensitiveDirectory.test(relChild)
        : sensitivePath.test(relChild);
      if (sensitive) {
        matches.push(relChild);
        if (matches.length > limits.maxMatches) return null;
      } else if (entry.isDirectory() && !reproducibleDirectory.test(relChild)) {
        pending.push(relChild);
      }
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
