// @effect-diagnostics nodeBuiltinImport:off - Executable discovery and containment checks use Node fs/path/module APIs directly.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import {
  hasGitMetadataSegment,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  isUncPath,
  normalizeContainmentPath,
} from "@t3tools/shared/fileView";

import { scrubServerProcessEnv } from "../../process/scrubServerEnv.ts";
import { type CanonicalSensitiveHostOptions } from "../../sensitiveHostOptions.ts";

export interface HostLspSpec {
  readonly languageIds: ReadonlyArray<string>;
  readonly serverName: string;
  readonly commands: ReadonlyArray<{ readonly bin: string; readonly args: ReadonlyArray<string> }>;
  readonly installHint: string;
}

export const HOST_LSP_SPECS: ReadonlyArray<HostLspSpec> = [
  {
    languageIds: ["typescript", "typescriptreact", "javascript", "javascriptreact"],
    serverName: "TypeScript Service",
    commands: [{ bin: "typescript-language-server", args: ["--stdio"] }],
    installHint: "Uses workspace TypeScript automatically (or install typescript-language-server).",
  },
  {
    languageIds: ["python"],
    serverName: "Pyright / PyLSP",
    commands: [
      { bin: "basedpyright-langserver", args: ["--stdio"] },
      { bin: "pyright-langserver", args: ["--stdio"] },
      { bin: "pylsp", args: [] },
    ],
    installHint: "Install pyright (npm i -g pyright) or python-lsp-server on host.",
  },
  {
    languageIds: ["rust"],
    serverName: "rust-analyzer",
    commands: [{ bin: "rust-analyzer", args: [] }],
    installHint: "Install rust-analyzer via rustup component add rust-analyzer.",
  },
  {
    languageIds: ["go"],
    serverName: "gopls",
    commands: [{ bin: "gopls", args: ["serve"] }],
    installHint: "Install gopls via go install golang.org/x/tools/gopls@latest.",
  },
  {
    languageIds: ["c", "cpp", "objective-c"],
    serverName: "clangd",
    commands: [{ bin: "clangd", args: ["--background-index=false"] }],
    installHint: "Install clangd (macOS Xcode CLT or llvm package).",
  },
  {
    languageIds: ["swift"],
    serverName: "sourcekit-lsp",
    commands: [{ bin: "sourcekit-lsp", args: [] }],
    installHint: "Install Swift toolchain / Xcode Command Line Tools.",
  },
];

export const TS_LANGUAGE_IDS = new Set([
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
]);

const WINDOWS_DRIVE_ABSOLUTE_RE = /^[A-Za-z]:[\\/]/u;

function splitPathEnv(pathEnv: string, isWin: boolean): ReadonlyArray<string> {
  if (!isWin) {
    return pathEnv
      .split(":")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  const entries: string[] = [];
  let current = "";
  let inQuotes = false;
  for (const ch of pathEnv) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ";" && !inQuotes) {
      const trimmed = current.trim();
      if (trimmed.length > 0) entries.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail.length > 0) entries.push(tail);
  return entries;
}

export function resolveExecutableExtensions(
  bin: string,
  isWin: boolean,
  pathExtEnv: string | undefined,
): ReadonlyArray<string> {
  if (!isWin) return [""];
  const parsed = (pathExtEnv ?? ".EXE;.CMD;.BAT")
    .split(";")
    .map((ext) => ext.trim())
    .filter((ext) => ext.startsWith(".") && ext.length > 1 && !/[\\/]/u.test(ext));
  const seen = new Set<string>();
  const exts: string[] = [];
  for (const ext of parsed.length > 0 ? parsed : [".exe", ".cmd", ".bat"]) {
    const lower = ext.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      exts.push(lower);
    }
  }
  const lowerBin = bin.toLowerCase();
  // On Windows, only probe extensionless `""` when `bin` already carries a
  // recognized PATHEXT suffix so extensionless POSIX shims never shadow `.exe`/`.cmd`.
  if (exts.some((ext) => lowerBin.endsWith(ext))) {
    return [""];
  }
  return exts;
}

/**
 * Executable resolution strictly on trusted host PATH (never untrusted
 * repository-controlled `<cwd>/node_modules/.bin`).
 */
export async function resolveTrustedLspExecutable(
  bin: string,
  platform: string,
  pathEnv: string | undefined = process.env.PATH,
  pathExtEnv: string | undefined = process.env.PATHEXT,
): Promise<string | null> {
  const isWin = platform === "win32";
  const pathMod = isWin ? NodePath.win32 : NodePath.posix;
  const exts = resolveExecutableExtensions(bin, isWin, pathExtEnv);
  const pathDirs = splitPathEnv(pathEnv ?? "", isWin);

  for (const dir of pathDirs) {
    if (isUncPath(dir)) continue;
    if (isWin ? !WINDOWS_DRIVE_ABSOLUTE_RE.test(dir) : !pathMod.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const fullPath = pathMod.join(dir, `${bin}${ext}`);
      if (isUncPath(fullPath)) continue;
      try {
        const stat = await NodeFSP.stat(fullPath);
        if (!stat.isFile()) continue;
        await NodeFSP.access(fullPath, NodeFS.constants.X_OK);
        return fullPath;
      } catch {
        // continue searching
      }
    }
  }
  return null;
}

export async function findTrustedExecutable(
  names: ReadonlyArray<string>,
  platform: string,
  pathEnv: string | undefined = process.env.PATH,
  pathExtEnv: string | undefined = process.env.PATHEXT,
): Promise<string | null> {
  for (const name of names) {
    const resolved = await resolveTrustedLspExecutable(name, platform, pathEnv, pathExtEnv);
    if (resolved !== null) return resolved;
  }
  return null;
}

let cachedTypeScriptModulePath: string | null | undefined;

export function resolveTypeScriptModulePath(): string | null {
  if (cachedTypeScriptModulePath !== undefined) return cachedTypeScriptModulePath;
  const candidates = [import.meta.url, NodePath.join(process.cwd(), "package.json")];
  for (const anchor of candidates) {
    try {
      const req = NodeModule.createRequire(anchor);
      cachedTypeScriptModulePath = req.resolve("typescript");
      return cachedTypeScriptModulePath;
    } catch {
      // try next anchor
    }
  }
  cachedTypeScriptModulePath = null;
  return null;
}

export async function safeRealpathAsync(p: string): Promise<string> {
  if (isUncPath(p)) return p;
  const resolved = NodePath.resolve(p);
  let probe = resolved;
  const tail: string[] = [];
  while (true) {
    try {
      const real = await NodeFSP.realpath(probe);
      return tail.length === 0 ? real : NodePath.join(real, ...tail.toReversed());
    } catch {
      const parent = NodePath.dirname(probe);
      if (parent === probe) return resolved;
      tail.push(NodePath.basename(probe));
      probe = parent;
    }
  }
}

async function resolveCanonicalNoDanglingSymlinkAsync(targetPath: string): Promise<string | null> {
  if (isUncPath(targetPath)) return null;
  const resolved = NodePath.resolve(targetPath);
  let probe = resolved;
  const tail: string[] = [];
  while (true) {
    try {
      const real = await NodeFSP.realpath(probe);
      return tail.length === 0 ? real : NodePath.join(real, ...tail.toReversed());
    } catch {
      // Fail closed on any dangling leaf or intermediate directory symlink.
      const probeStat = await NodeFSP.lstat(probe).catch(() => null);
      if (probeStat?.isSymbolicLink()) {
        return null;
      }
      const parent = NodePath.dirname(probe);
      if (parent === probe) {
        return resolved;
      }
      tail.push(NodePath.basename(probe));
      probe = parent;
    }
  }
}

/**
 * Resolves `targetPath` to its canonical real path within `canonicalRoot`,
 * allowing non-existent leaves inside existing canonical parent directories
 * while rejecting dangling symlinks, UNC paths, `.git` metadata, sensitive
 * host paths, and escapes outside `canonicalRoot`.
 */
export async function resolveCanonicalPathWithinRootAsync(
  canonicalRoot: string,
  targetPath: string,
  sensitiveHostOptions: CanonicalSensitiveHostOptions,
): Promise<string | null> {
  if (
    isUncPath(canonicalRoot) ||
    isUncPath(targetPath) ||
    hasGitMetadataSegment(canonicalRoot) ||
    hasGitMetadataSegment(targetPath)
  ) {
    return null;
  }
  const canonicalTarget = await resolveCanonicalNoDanglingSymlinkAsync(targetPath);
  if (
    canonicalTarget === null ||
    isUncPath(canonicalTarget) ||
    hasGitMetadataSegment(canonicalTarget) ||
    isHardDeniedSensitiveHostPath(canonicalTarget, sensitiveHostOptions) ||
    !isPathWithinCanonicalRoot(canonicalTarget, canonicalRoot)
  ) {
    return null;
  }
  return canonicalTarget;
}

export async function toRelativeWithinRootAsync(
  root: string,
  targetPath: string,
  sensitiveHostOptions: CanonicalSensitiveHostOptions,
): Promise<string | null> {
  if (
    isUncPath(root) ||
    isUncPath(targetPath) ||
    hasGitMetadataSegment(root) ||
    hasGitMetadataSegment(targetPath)
  ) {
    return null;
  }
  const realRoot = await resolveCanonicalNoDanglingSymlinkAsync(root);
  if (
    realRoot === null ||
    isUncPath(realRoot) ||
    hasGitMetadataSegment(realRoot) ||
    isHardDeniedSensitiveHostPath(realRoot, sensitiveHostOptions)
  ) {
    return null;
  }
  const realTarget = await resolveCanonicalPathWithinRootAsync(
    realRoot,
    targetPath,
    sensitiveHostOptions,
  );
  if (realTarget === null) return null;
  if (normalizeContainmentPath(realTarget) === normalizeContainmentPath(realRoot)) return null;
  const normRoot = normalizeContainmentPath(realRoot, { caseInsensitive: false });
  const normTarget = normalizeContainmentPath(realTarget, { caseInsensitive: false });
  const prefixLen = normRoot.endsWith("/") ? normRoot.length : normRoot.length + 1;
  const rel = normTarget.slice(prefixLen);
  if (!rel || rel.startsWith("..") || NodePath.isAbsolute(rel)) return null;
  return rel;
}

export function buildLspSpawnEnv(
  baseEnv: Readonly<NodeJS.ProcessEnv> = process.env,
): NodeJS.ProcessEnv {
  return scrubServerProcessEnv(baseEnv);
}

/**
 * Coalesces concurrent async client startups per key so parallel LSP calls
 * (e.g. `syncDocument` + `hover` + `complete`) never spawn orphaned duplicate
 * language-server subprocesses.
 */
export function coalesceClientStartup<T>(
  cache: Map<string, T>,
  inFlight: Map<string, Promise<T | null>>,
  key: string,
  options: {
    readonly isAlive: (client: T) => boolean;
    readonly dispose: (client: T) => void;
    readonly create: () => Promise<T | null>;
    readonly maxEntries: number;
    readonly isDisposed?: () => boolean;
  },
): Promise<T | null> {
  const existing = cache.get(key);
  if (existing && options.isAlive(existing)) {
    return Promise.resolve(existing);
  }
  const pending = inFlight.get(key);
  if (pending) return pending;

  const startup = (async (): Promise<T | null> => {
    const stale = cache.get(key);
    if (stale && !options.isAlive(stale)) {
      options.dispose(stale);
      cache.delete(key);
    }
    const created = await options.create();
    if (!created) return null;
    if (options.isDisposed?.()) {
      options.dispose(created);
      return null;
    }
    const raced = cache.get(key);
    if (raced && options.isAlive(raced)) {
      options.dispose(created);
      return raced;
    }
    if (raced) {
      options.dispose(raced);
      cache.delete(key);
    }
    while (cache.size >= options.maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      if (oldest) options.dispose(oldest);
      cache.delete(oldestKey);
    }
    cache.set(key, created);
    return created;
  })().finally(() => {
    if (inFlight.get(key) === startup) {
      inFlight.delete(key);
    }
  });

  inFlight.set(key, startup);
  return startup;
}
