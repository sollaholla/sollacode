// @effect-diagnostics nodeBuiltinImport:off - LSP bridge spawns host language servers and isolates TypeScript compilation inside a worker thread.
// @effect-diagnostics globalDate:off globalTimers:off globalTimersInEffect:off - Idle TTL tracking and LSP JSON-RPC request timeouts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeWorkerThreads from "node:worker_threads";

import {
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  normalizeContainmentPath,
  SENSITIVE_HOST_POLICY,
} from "@t3tools/shared/fileView";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { scrubServerProcessEnv } from "../process/scrubServerEnv.ts";

import {
  type CodeDiagnostic,
  CodeIdeError,
  type CodeLspCompletionItem,
  type CodeLspCompletionsResult,
  type CodeLspDefinitionResult,
  type CodeLspDiagnosticsResult,
  type CodeLspEngineInfo,
  type CodeLspHoverResult,
  type CodeLspLocation,
  type CodeLspPositionInput,
  type CodeLspStatusInput,
  type CodeLspStatusResult,
  type CodeLspSyncDocumentInput,
} from "@t3tools/contracts";

import {
  type CanonicalSensitiveHostOptions,
  resolveCanonicalSensitiveHostOptions,
} from "../sensitiveHostOptions.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const IDLE_TTL_MS = 5 * 60 * 1000;
const LSP_REQUEST_TIMEOUT_MS = 6_000;
const MAX_DIAGNOSTICS = 200;
const MAX_COMPLETIONS = 80;

interface HostLspSpec {
  readonly languageIds: ReadonlyArray<string>;
  readonly serverName: string;
  readonly commands: ReadonlyArray<{ readonly bin: string; readonly args: ReadonlyArray<string> }>;
  readonly installHint: string;
}

const HOST_LSP_SPECS: ReadonlyArray<HostLspSpec> = [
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

export class CodeLspService extends Context.Service<
  CodeLspService,
  {
    readonly status: (
      input: CodeLspStatusInput,
    ) => Effect.Effect<CodeLspStatusResult, CodeIdeError>;
    readonly syncDocument: (
      input: CodeLspSyncDocumentInput,
    ) => Effect.Effect<CodeLspDiagnosticsResult, CodeIdeError>;
    readonly complete: (
      input: CodeLspPositionInput,
    ) => Effect.Effect<CodeLspCompletionsResult, CodeIdeError>;
    readonly hover: (
      input: CodeLspPositionInput,
    ) => Effect.Effect<CodeLspHoverResult, CodeIdeError>;
    readonly definition: (
      input: CodeLspPositionInput,
    ) => Effect.Effect<CodeLspDefinitionResult, CodeIdeError>;
  }
>()("t3/code/CodeLspService") {}

// ---------------------------------------------------------------------------
// Utility: Executable resolution strictly on trusted host PATH (never untrusted
// repository-controlled `<cwd>/node_modules/.bin`).
// ---------------------------------------------------------------------------

export async function resolveTrustedLspExecutable(
  bin: string,
  platform: string,
  pathEnv: string | undefined = process.env.PATH,
): Promise<string | null> {
  const isWin = platform === "win32";
  const exts = isWin ? [".exe", ".cmd", ".bat", ""] : [""];
  const pathDirs = (pathEnv ?? "").split(NodePath.delimiter).filter(Boolean);

  for (const dir of pathDirs) {
    for (const ext of exts) {
      const fullPath = NodePath.join(dir, `${bin}${ext}`);
      try {
        await NodeFSP.access(fullPath, NodeFS.constants.X_OK);
        return fullPath;
      } catch {
        // continue searching
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Built-in Zero-Install TypeScript/JavaScript Language Service (Worker Thread)
// Runs ts.createLanguageService and all workspace file reads off the main event loop.
// ---------------------------------------------------------------------------

let cachedTypeScriptModulePath: string | null | undefined;

function resolveTypeScriptModulePath(): string | null {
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

async function safeRealpathAsync(p: string): Promise<string> {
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

async function toRelativeWithinRootAsync(
  root: string,
  targetPath: string,
  sensitiveHostOptions: CanonicalSensitiveHostOptions,
): Promise<string | null> {
  const [realRoot, realTarget] = await Promise.all([
    safeRealpathAsync(root),
    safeRealpathAsync(targetPath),
  ]);
  if (!isPathWithinCanonicalRoot(realTarget, realRoot)) return null;
  if (isHardDeniedSensitiveHostPath(realTarget, sensitiveHostOptions)) return null;
  if (normalizeContainmentPath(realTarget) === normalizeContainmentPath(realRoot)) return null;
  const normRoot = normalizeContainmentPath(realRoot, { caseInsensitive: false });
  const normTarget = normalizeContainmentPath(realTarget, { caseInsensitive: false });
  const prefixLen = normRoot.endsWith("/") ? normRoot.length : normRoot.length + 1;
  const rel = normTarget.slice(prefixLen);
  if (!rel || rel.startsWith("..") || NodePath.isAbsolute(rel)) return null;
  return rel;
}

const TS_LSP_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");

const {
  root,
  tsModulePath,
  homeDir,
  stateDir,
  baseDir,
  policy,
  maxDiagnostics,
  maxCompletions,
} = workerData;
const SENSITIVE_HOME_SEGMENTS = policy.homeRelativeSegments;
const ALLOWED_STATE_WORKSPACES = policy.allowedStateDirWorkspaceEntries;
const SENSITIVE_SYSTEM_PATHS = policy.sensitiveSystemPaths;
const SENSITIVE_NESTED_STATE_DIR_RE = new RegExp(policy.nestedStateDirPattern, "iu");
const IS_CASE_INSENSITIVE_PLATFORM = process.platform === "darwin" || process.platform === "win32";

function normalizeContainment(value, caseInsensitive) {
  const replaced = value.replaceAll("\\", "/").replace(/\/+/g, "/");
  const isWindowsRoot = /^[A-Za-z]:\/$/u.test(replaced);
  const trimmed = replaced.length > 1 && !isWindowsRoot ? replaced.replace(/\/+$/u, "") : replaced;
  const foldCase = caseInsensitive ?? (IS_CASE_INSENSITIVE_PLATFORM || /^[A-Za-z]:/u.test(trimmed));
  return foldCase ? trimmed.toLowerCase() : trimmed;
}

function isWithinCanonical(target, rootPath, caseInsensitive) {
  const normTarget = normalizeContainment(target, caseInsensitive);
  const normRoot = normalizeContainment(rootPath, caseInsensitive);
  if (normTarget === normRoot) return true;
  const prefix = normRoot.endsWith("/") ? normRoot : normRoot + "/";
  return normTarget.startsWith(prefix);
}

const nativeRealpathSync = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;

function safeRealpath(p) {
  const resolved = path.resolve(p);
  let probe = resolved;
  const tail = [];
  while (true) {
    try {
      const real = nativeRealpathSync(probe);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return resolved;
      tail.push(path.basename(probe));
      probe = parent;
    }
  }
}

function matchesSensitiveStateDirEntry(normalizedTarget, stateRoot) {
  const normRoot = normalizeContainment(stateRoot, true);
  if (!isWithinCanonical(normalizedTarget, normRoot, true)) return false;
  for (const allowedEntry of ALLOWED_STATE_WORKSPACES) {
    if (isWithinCanonical(normalizedTarget, normRoot + "/" + allowedEntry, true)) {
      return false;
    }
  }
  return true;
}

function isSensitiveHostPath(canonicalPath) {
  const norm = normalizeContainment(canonicalPath, true);
  if (canonicalStateDir && matchesSensitiveStateDirEntry(norm, canonicalStateDir)) {
    return true;
  }
  if (canonicalBaseDir) {
    const base = normalizeContainment(canonicalBaseDir, true);
    if (
      matchesSensitiveStateDirEntry(norm, base + "/userdata") ||
      matchesSensitiveStateDirEntry(norm, base + "/dev")
    ) {
      return true;
    }
  }
  for (const sysPath of SENSITIVE_SYSTEM_PATHS) {
    if (isWithinCanonical(norm, sysPath, true)) return true;
  }
  const nestedStateMatch = SENSITIVE_NESTED_STATE_DIR_RE.exec(norm);
  if (nestedStateMatch !== null) {
    const stateRootEnd = nestedStateMatch.index + nestedStateMatch[0].replace(/\/$/u, "").length;
    if (matchesSensitiveStateDirEntry(norm, norm.slice(0, stateRootEnd))) {
      return true;
    }
  }
  if (canonicalHomeDir) {
    const home = normalizeContainment(canonicalHomeDir, true);
    if (
      matchesSensitiveStateDirEntry(norm, home + "/.solla-code/userdata") ||
      matchesSensitiveStateDirEntry(norm, home + "/.solla-code/dev") ||
      matchesSensitiveStateDirEntry(norm, home + "/.t3/userdata") ||
      matchesSensitiveStateDirEntry(norm, home + "/.t3/dev")
    ) {
      return true;
    }
    for (const rel of SENSITIVE_HOME_SEGMENTS) {
      if (isWithinCanonical(norm, home + "/" + rel, true)) return true;
    }
  }
  return false;
}

function lineColumnToOffset(contents, line, column) {
  const lines = contents.split("\n");
  const clampedLine = Math.max(1, Math.min(line, lines.length));
  let offset = 0;
  for (let i = 0; i < clampedLine - 1; i += 1) {
    offset += (lines[i] ? lines[i].length : 0) + 1;
  }
  const lineText = lines[clampedLine - 1] || "";
  return offset + Math.max(0, Math.min(column - 1, lineText.length));
}

function offsetToLineColumn(contents, offset) {
  const clamped = Math.max(0, Math.min(offset, contents.length));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < clamped; i += 1) {
    if (contents.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: clamped - lastNewline };
}

const ts = require(tsModulePath);
const canonicalRoot = safeRealpath(root);
const canonicalHomeDir = homeDir ? safeRealpath(homeDir) : "";
const canonicalStateDir = stateDir ? safeRealpath(stateDir) : "";
const canonicalBaseDir = baseDir ? safeRealpath(baseDir) : "";
const MAX_OPEN_BUFFERS = 128;
const MAX_PROJECT_FILES = 4000;
const MAX_WORKER_READ_BYTES = 2 * 1024 * 1024;
const openBuffers = new Map();
const projectFileNames = new Set();

function readBoundedFileText(absPath) {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > MAX_WORKER_READ_BYTES) return undefined;
    return fs.readFileSync(absPath, "utf8");
  } catch {
    return undefined;
  }
}

function toRelativeWithinRoot(targetPath) {
  const realTarget = safeRealpath(targetPath);
  if (!isWithinCanonical(realTarget, canonicalRoot)) return null;
  if (isSensitiveHostPath(realTarget)) return null;
  if (normalizeContainment(realTarget) === normalizeContainment(canonicalRoot)) return null;
  const normRoot = normalizeContainment(canonicalRoot, false);
  const normTarget = normalizeContainment(realTarget, false);
  const prefixLen = normRoot.endsWith("/") ? normRoot.length : normRoot.length + 1;
  const rel = normTarget.slice(prefixLen);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel;
}

let compilerOptions = {
  allowJs: true,
  checkJs: false,
  jsx: ts.JsxEmit.ReactJSX,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  skipLibCheck: true,
  noEmit: true,
};

const canonicalTsLibDir = safeRealpath(path.dirname(ts.getDefaultLibFilePath(compilerOptions)));
function isAllowedTsPath(targetPath) {
  const canonical = safeRealpath(targetPath);
  if (isSensitiveHostPath(canonical)) return false;
  return isWithinCanonical(canonical, canonicalRoot) || isWithinCanonical(canonical, canonicalTsLibDir);
}

const boundedFileExists = (filePath) => isAllowedTsPath(filePath) && ts.sys.fileExists(filePath);
const boundedReadFile = (filePath) => (isAllowedTsPath(filePath) ? readBoundedFileText(filePath) : undefined);
const boundedDirectoryExists = (dirPath) => isAllowedTsPath(dirPath) && ts.sys.directoryExists(dirPath);
const boundedGetDirectories = (dirPath) => (isAllowedTsPath(dirPath) ? ts.sys.getDirectories(dirPath) : []);
const boundedReadDirectory = (...args) => {
  const dirPath = typeof args[0] === "string" ? args[0] : "";
  if (!dirPath || !isAllowedTsPath(dirPath)) return [];
  return ts.sys.readDirectory(...args).filter((entry) => isAllowedTsPath(entry));
};
const boundedSys = {
  ...ts.sys,
  fileExists: boundedFileExists,
  readFile: boundedReadFile,
  readDirectory: boundedReadDirectory,
  directoryExists: boundedDirectoryExists,
  getDirectories: boundedGetDirectories,
};

const configPath = ts.findConfigFile(root, boundedFileExists, "tsconfig.json");
if (configPath && toRelativeWithinRoot(configPath) !== null) {
  const read = ts.readConfigFile(configPath, boundedReadFile);
  if (!read.error && read.config) {
    const parsed = ts.parseJsonConfigFileContent(read.config, boundedSys, path.dirname(configPath));
    compilerOptions = { ...compilerOptions, ...parsed.options, noEmit: true };
    for (const f of parsed.fileNames) {
      if (projectFileNames.size >= 4000) break;
      if (toRelativeWithinRoot(f) !== null && isAllowedTsPath(f)) {
        projectFileNames.add(path.resolve(f));
      }
    }
  }
}

const host = {
  getScriptFileNames: () => Array.from(new Set([...projectFileNames, ...openBuffers.keys()])),
  getScriptVersion: (fileName) => {
    const abs = path.resolve(fileName);
    const buf = openBuffers.get(abs);
    if (buf) return String(buf.version);
    if (!isAllowedTsPath(abs)) return "0";
    try {
      return String(fs.statSync(abs).mtimeMs);
    } catch {
      return "0";
    }
  },
  getScriptSnapshot: (fileName) => {
    const abs = path.resolve(fileName);
    const buf = openBuffers.get(abs);
    if (buf) return ts.ScriptSnapshot.fromString(buf.contents);
    if (!isAllowedTsPath(abs)) return undefined;
    const text = readBoundedFileText(abs);
    return text !== undefined ? ts.ScriptSnapshot.fromString(text) : undefined;
  },
  getCurrentDirectory: () => root,
  getCompilationSettings: () => compilerOptions,
  getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
  fileExists: boundedFileExists,
  readFile: boundedReadFile,
  readDirectory: boundedReadDirectory,
  directoryExists: boundedDirectoryExists,
  getDirectories: boundedGetDirectories,
};

const service = ts.createLanguageService(host, ts.createDocumentRegistry());

function updateBuffer(absPath, contents, version) {
  const resolved = path.resolve(absPath);
  const existing = openBuffers.get(resolved);
  const nextVersion = version !== undefined ? version : existing ? existing.version + 1 : 1;
  if (openBuffers.has(resolved)) {
    openBuffers.delete(resolved);
  }
  while (openBuffers.size >= MAX_OPEN_BUFFERS) {
    const oldestKey = openBuffers.keys().next().value;
    if (oldestKey === undefined) break;
    openBuffers.delete(oldestKey);
  }
  openBuffers.set(resolved, { contents, version: nextVersion });
  if (projectFileNames.has(resolved)) {
    projectFileNames.delete(resolved);
  } else if (projectFileNames.size >= MAX_PROJECT_FILES) {
    const oldestProjectFile = projectFileNames.values().next().value;
    if (oldestProjectFile !== undefined) projectFileNames.delete(oldestProjectFile);
  }
  projectFileNames.add(resolved);
  return resolved;
}

parentPort.on("message", (msg) => {
  try {
    if (msg.op === "sync") {
      const resolved = updateBuffer(msg.absPath, msg.contents, msg.version);
      const syntactic = service.getSyntacticDiagnostics(resolved);
      const semantic = service.getSemanticDiagnostics(resolved);
      const all = [...syntactic, ...semantic].slice(0, maxDiagnostics);
      const results = [];
      for (const diag of all) {
        const start = diag.start ?? 0;
        const length = Math.max(1, diag.length ?? 1);
        const startPos = offsetToLineColumn(msg.contents, start);
        const endPos = offsetToLineColumn(msg.contents, start + length);
        const severity =
          diag.category === ts.DiagnosticCategory.Error
            ? "error"
            : diag.category === ts.DiagnosticCategory.Warning
              ? "warning"
              : "info";
        results.push({
          line: startPos.line,
          column: startPos.column,
          endLine: Math.max(startPos.line, endPos.line),
          endColumn: Math.max(1, endPos.column),
          severity,
          message: ts.flattenDiagnosticMessageText(diag.messageText, "\n"),
          source: "ts(" + diag.code + ")",
        });
      }
      parentPort.postMessage({ id: msg.id, ok: true, result: results });
      return;
    }
    if (msg.op === "complete") {
      const resolved = updateBuffer(msg.absPath, msg.contents);
      const offset = lineColumnToOffset(msg.contents, msg.line, msg.column);
      const info = service.getCompletionsAtPosition(resolved, offset, {
        includeCompletionsForModuleExports: false,
        includeInsertTextCompletions: true,
      });
      const items = !info
        ? []
        : info.entries.slice(0, maxCompletions).map((entry) => ({
            label: entry.name,
            kind: entry.kind,
            ...(entry.kindModifiers ? { detail: entry.kindModifiers } : {}),
            ...(entry.insertText ? { insertText: entry.insertText } : {}),
          }));
      parentPort.postMessage({ id: msg.id, ok: true, result: items });
      return;
    }
    if (msg.op === "hover") {
      const resolved = updateBuffer(msg.absPath, msg.contents);
      const offset = lineColumnToOffset(msg.contents, msg.line, msg.column);
      const info = service.getQuickInfoAtPosition(resolved, offset);
      if (!info) {
        parentPort.postMessage({ id: msg.id, ok: true, result: null });
        return;
      }
      const display = ts.displayPartsToString(info.displayParts);
      const docs = ts.displayPartsToString(info.documentation);
      parentPort.postMessage({
        id: msg.id,
        ok: true,
        result: docs ? display + "\n\n" + docs : display || null,
      });
      return;
    }
    if (msg.op === "definition") {
      const resolved = updateBuffer(msg.absPath, msg.contents);
      const offset = lineColumnToOffset(msg.contents, msg.line, msg.column);
      const defs = service.getDefinitionAtPosition(resolved, offset);
      const results = [];
      if (defs) {
        for (const def of defs.slice(0, 10)) {
          const targetAbs = path.resolve(def.fileName);
          const rel = toRelativeWithinRoot(targetAbs);
          if (!rel) continue;
          let targetText = openBuffers.get(targetAbs)?.contents;
          if (targetText === undefined) {
            if (!isAllowedTsPath(targetAbs)) continue;
            targetText = readBoundedFileText(targetAbs);
            if (targetText === undefined) continue;
          }
          const pos = offsetToLineColumn(targetText, def.textSpan.start);
          results.push({
            relativePath: rel,
            line: pos.line,
            column: pos.column,
          });
        }
      }
      parentPort.postMessage({ id: msg.id, ok: true, result: results });
      return;
    }
    parentPort.postMessage({ id: msg.id, ok: false, error: "Unknown op" });
  } catch (error) {
    parentPort.postMessage({
      id: msg.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
`;

class WorkerTsHost {
  private readonly worker: NodeWorkerThreads.Worker;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private nextId = 1;
  private lastUsedAt = Date.now();
  private alive = true;

  constructor(
    tsModulePath: string,
    root: string,
    sensitiveHostOptions: CanonicalSensitiveHostOptions,
  ) {
    this.worker = new NodeWorkerThreads.Worker(TS_LSP_WORKER_SOURCE, {
      eval: true,
      workerData: {
        root,
        tsModulePath,
        homeDir: sensitiveHostOptions.homeDir ?? NodeOS.homedir(),
        stateDir: sensitiveHostOptions.stateDir,
        baseDir: sensitiveHostOptions.baseDir,
        policy: SENSITIVE_HOST_POLICY,
        maxDiagnostics: MAX_DIAGNOSTICS,
        maxCompletions: MAX_COMPLETIONS,
      },
    });
    this.worker.unref();
    this.worker.on(
      "message",
      (msg: { id: number; ok: boolean; result?: unknown; error?: string }) => {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          entry.reject(new Error(msg.error ?? "TypeScript LSP worker failed"));
        }
      },
    );
    this.worker.on("exit", () => {
      this.alive = false;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error("TypeScript LSP worker exited"));
      }
      this.pending.clear();
    });
    this.worker.on("error", (err) => {
      this.alive = false;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      }
      this.pending.clear();
    });
  }

  touch(): void {
    this.lastUsedAt = Date.now();
  }

  isAlive(): boolean {
    return this.alive;
  }

  isIdle(now: number): boolean {
    return now - this.lastUsedAt > IDLE_TTL_MS;
  }

  dispose(): void {
    this.alive = false;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("TypeScript LSP worker disposed"));
    }
    this.pending.clear();
    void this.worker.terminate();
  }

  private request<T>(payload: Record<string, unknown>, fallback: T): Promise<T> {
    this.touch();
    if (!this.alive) return Promise.resolve(fallback);
    const id = this.nextId++;
    return new Promise<T>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(fallback);
      }, LSP_REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject: () => resolve(fallback),
        timer,
      });
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node Worker.postMessage has no targetOrigin argument.
      this.worker.postMessage({ id, ...payload });
    });
  }

  syncDocument(
    absPath: string,
    contents: string,
    version?: number,
  ): Promise<ReadonlyArray<CodeDiagnostic>> {
    return this.request<ReadonlyArray<CodeDiagnostic>>(
      { op: "sync", absPath, contents, version },
      [],
    );
  }

  getCompletions(
    absPath: string,
    contents: string,
    line: number,
    column: number,
  ): Promise<ReadonlyArray<CodeLspCompletionItem>> {
    return this.request<ReadonlyArray<CodeLspCompletionItem>>(
      { op: "complete", absPath, contents, line, column },
      [],
    );
  }

  getHover(
    absPath: string,
    contents: string,
    line: number,
    column: number,
  ): Promise<string | null> {
    return this.request<string | null>({ op: "hover", absPath, contents, line, column }, null);
  }

  getDefinitions(
    absPath: string,
    contents: string,
    line: number,
    column: number,
  ): Promise<ReadonlyArray<CodeLspLocation>> {
    return this.request<ReadonlyArray<CodeLspLocation>>(
      { op: "definition", absPath, contents, line, column },
      [],
    );
  }
}

// ---------------------------------------------------------------------------
// Generic Stdio JSON-RPC 2.0 LSP Process Client (rust-analyzer, clangd, pyright, gopls, ...)
// ---------------------------------------------------------------------------

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * Pure parser for LSP `Content-Length: N\r\n\r\n<json>` framed chunks.
 * Exported for unit testing.
 */
export function extractLspFrames(buffer: Buffer): {
  readonly messages: ReadonlyArray<JsonRpcMessage>;
  readonly remainder: Buffer;
} {
  const messages: JsonRpcMessage[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const headerEnd = buffer.indexOf("\r\n\r\n", offset, "utf8");
    if (headerEnd < 0) break;
    const headerText = buffer.subarray(offset, headerEnd).toString("utf8");
    const lengthMatch = /Content-Length:\s*(\d+)/i.exec(headerText);
    if (!lengthMatch) {
      offset = headerEnd + 4;
      continue;
    }
    const contentLength = Number.parseInt(lengthMatch[1]!, 10);
    const bodyStart = headerEnd + 4;
    if (buffer.length - bodyStart < contentLength) break;
    const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
    offset = bodyStart + contentLength;
    try {
      const parsed = JSON.parse(bodyText) as JsonRpcMessage;
      if (parsed && typeof parsed === "object") {
        messages.push(parsed);
      }
    } catch {
      // ignore malformed frame
    }
  }

  return {
    messages,
    remainder: offset > 0 ? buffer.subarray(offset) : buffer,
  };
}

function encodeLspFrame(payload: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8");
  return Buffer.concat([header, body]);
}

function mapLspCompletionKind(kind: number | undefined): string {
  switch (kind) {
    case 2:
    case 3:
    case 4:
      return "function";
    case 5:
    case 10:
      return "property";
    case 6:
      return "variable";
    case 7:
    case 22:
      return "class";
    case 8:
    case 13:
    case 25:
      return "type";
    case 9:
      return "namespace";
    case 14:
      return "keyword";
    case 21:
      return "constant";
    default:
      return "text";
  }
}

export function buildLspSpawnEnv(
  baseEnv: Readonly<NodeJS.ProcessEnv> = process.env,
): NodeJS.ProcessEnv {
  return scrubServerProcessEnv(baseEnv);
}

class StdioLspClient {
  readonly serverName: string;
  private readonly root: string;
  private readonly sensitiveHostOptions: CanonicalSensitiveHostOptions;
  private readonly proc: NodeChildProcess.ChildProcessWithoutNullStreams;
  private static readonly MAX_OPEN_DOCS = 128;
  private static readonly MAX_DIAGNOSTICS_URIS = 256;

  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly openDocVersions = new Map<string, number>();
  private readonly diagnosticsByUri = new Map<string, ReadonlyArray<CodeDiagnostic>>();
  private readonly diagnosticsWaiters = new Map<string, Array<() => void>>();
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private initializedPromise: Promise<void>;
  private lastUsedAt = Date.now();
  private alive = true;

  constructor(
    serverName: string,
    binPath: string,
    args: ReadonlyArray<string>,
    root: string,
    sensitiveHostOptions: CanonicalSensitiveHostOptions,
  ) {
    this.serverName = serverName;
    this.root = root;
    this.sensitiveHostOptions = sensitiveHostOptions;
    this.proc = NodeChildProcess.spawn(binPath, [...args], {
      cwd: root,
      env: buildLspSpawnEnv(process.env),
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stderr.resume();
    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      if (this.buffer.length > 8_000_000) {
        this.buffer = Buffer.alloc(0);
        this.dispose();
        return;
      }
      const { messages, remainder } = extractLspFrames(this.buffer);
      this.buffer = Buffer.from(remainder);
      for (const msg of messages) {
        this.handleMessage(msg);
      }
    });

    this.proc.on("exit", () => {
      this.alive = false;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`${serverName} exited`));
      }
      this.pending.clear();
      this.resolveAllDiagnosticsWaiters();
    });

    this.proc.on("error", (err) => {
      this.alive = false;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err instanceof Error ? err : new Error(`${serverName} error`));
      }
      this.pending.clear();
      this.resolveAllDiagnosticsWaiters();
    });

    const rootUri = NodeURL.pathToFileURL(root).href;
    this.initializedPromise = this.request("initialize", {
      processId: process.pid,
      rootUri,
      capabilities: {
        textDocument: {
          completion: { completionItem: { snippetSupport: false } },
          hover: { contentFormat: ["plaintext", "markdown"] },
          definition: {},
          publishDiagnostics: {},
        },
      },
    })
      .then(() => {
        this.notify("initialized", {});
      })
      .catch(() => {
        this.alive = false;
      });
  }

  isAlive(): boolean {
    return this.alive;
  }

  isIdle(now: number): boolean {
    return now - this.lastUsedAt > IDLE_TTL_MS;
  }

  private resolveAllDiagnosticsWaiters(): void {
    for (const waiters of this.diagnosticsWaiters.values()) {
      for (const resolve of waiters) resolve();
    }
    this.diagnosticsWaiters.clear();
  }

  dispose(): void {
    this.alive = false;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${this.serverName} disposed`));
    }
    this.pending.clear();
    this.openDocVersions.clear();
    this.diagnosticsByUri.clear();
    this.resolveAllDiagnosticsWaiters();
    try {
      this.proc.kill();
    } catch {
      // ignore already exited
    }
  }

  private handleMessage(msg: JsonRpcMessage): void {
    if (typeof msg.id === "number" && !msg.method) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new Error(msg.error.message));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (msg.method === "textDocument/publishDiagnostics" && msg.params) {
      const uri = typeof msg.params.uri === "string" ? msg.params.uri : "";
      const rawDiags = Array.isArray(msg.params.diagnostics) ? msg.params.diagnostics : [];
      const mapped: CodeDiagnostic[] = [];
      for (const item of rawDiags.slice(0, MAX_DIAGNOSTICS)) {
        if (!item || typeof item !== "object") continue;
        const d = item as {
          range?: {
            start?: { line?: number; character?: number };
            end?: { line?: number; character?: number };
          };
          severity?: number;
          message?: unknown;
          source?: unknown;
        };
        const startLine = Math.max(1, (d.range?.start?.line ?? 0) + 1);
        const startCol = Math.max(1, (d.range?.start?.character ?? 0) + 1);
        const endLine = Math.max(startLine, (d.range?.end?.line ?? 0) + 1);
        const endCol = Math.max(1, (d.range?.end?.character ?? 0) + 1);
        const severity: CodeDiagnostic["severity"] =
          d.severity === 1 ? "error" : d.severity === 2 ? "warning" : "info";
        mapped.push({
          line: startLine,
          column: startCol,
          endLine,
          endColumn: endCol,
          severity,
          message: typeof d.message === "string" ? d.message : "",
          ...(typeof d.source === "string" ? { source: d.source } : {}),
        });
      }
      if (uri) {
        if (this.diagnosticsByUri.has(uri)) {
          this.diagnosticsByUri.delete(uri);
        }
        while (this.diagnosticsByUri.size >= StdioLspClient.MAX_DIAGNOSTICS_URIS) {
          const oldestUri = this.diagnosticsByUri.keys().next().value;
          if (oldestUri === undefined) break;
          this.diagnosticsByUri.delete(oldestUri);
        }
        this.diagnosticsByUri.set(uri, mapped);
        const waiters = this.diagnosticsWaiters.get(uri);
        if (waiters) {
          this.diagnosticsWaiters.delete(uri);
          for (const resolve of waiters) resolve();
        }
      }
    }
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.alive) return;
    this.lastUsedAt = Date.now();
    try {
      this.proc.stdin.write(encodeLspFrame({ jsonrpc: "2.0", method, params }));
    } catch {
      this.alive = false;
    }
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.alive) return Promise.reject(new Error(`${this.serverName} is not running`));
    this.lastUsedAt = Date.now();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP ${method} timed out`));
      }, LSP_REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(encodeLspFrame({ jsonrpc: "2.0", id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async syncDocument(
    absPath: string,
    languageId: string,
    contents: string,
    waitForPublish = true,
  ): Promise<ReadonlyArray<CodeDiagnostic>> {
    await this.initializedPromise;
    if (!this.alive) return [];
    const uri = NodeURL.pathToFileURL(absPath).href;
    const waitPromise = waitForPublish
      ? new Promise<void>((resolve) => {
          const removeWaiter = (fn: () => void) => {
            const current = this.diagnosticsWaiters.get(uri);
            if (!current) return;
            const filtered = current.filter((item) => item !== fn);
            if (filtered.length === 0) this.diagnosticsWaiters.delete(uri);
            else this.diagnosticsWaiters.set(uri, filtered);
          };
          const wrapped = () => {
            clearTimeout(timer);
            removeWaiter(wrapped);
            resolve();
          };
          const timer = setTimeout(() => {
            removeWaiter(wrapped);
            resolve();
          }, 250);
          const list = this.diagnosticsWaiters.get(uri) ?? [];
          list.push(wrapped);
          this.diagnosticsWaiters.set(uri, list);
        })
      : null;
    const prevVersion = this.openDocVersions.get(uri);
    if (prevVersion === undefined) {
      while (this.openDocVersions.size >= StdioLspClient.MAX_OPEN_DOCS) {
        const oldestUri = this.openDocVersions.keys().next().value;
        if (oldestUri === undefined) break;
        this.openDocVersions.delete(oldestUri);
        this.diagnosticsByUri.delete(oldestUri);
        this.notify("textDocument/didClose", { textDocument: { uri: oldestUri } });
      }
      this.openDocVersions.set(uri, 1);
      this.notify("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text: contents },
      });
    } else {
      const nextVersion = prevVersion + 1;
      this.openDocVersions.delete(uri);
      this.openDocVersions.set(uri, nextVersion);
      this.notify("textDocument/didChange", {
        textDocument: { uri, version: nextVersion },
        contentChanges: [{ text: contents }],
      });
    }
    if (waitPromise) {
      await waitPromise;
    }
    return this.diagnosticsByUri.get(uri) ?? [];
  }

  async complete(
    absPath: string,
    languageId: string,
    contents: string,
    line: number,
    column: number,
  ): Promise<ReadonlyArray<CodeLspCompletionItem>> {
    await this.syncDocument(absPath, languageId, contents, false);
    if (!this.alive) return [];
    const uri = NodeURL.pathToFileURL(absPath).href;
    const raw = await this.request("textDocument/completion", {
      textDocument: { uri },
      position: { line: Math.max(0, line - 1), character: Math.max(0, column - 1) },
    }).catch(() => null);

    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === "object" && Array.isArray((raw as { items?: unknown }).items)
        ? (raw as { items: unknown[] }).items
        : [];

    const items: CodeLspCompletionItem[] = [];
    for (const entry of list.slice(0, MAX_COMPLETIONS)) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as {
        label?: unknown;
        kind?: number;
        detail?: unknown;
        documentation?: unknown;
        insertText?: unknown;
      };
      if (typeof item.label !== "string" || item.label.length === 0) continue;
      const docStr =
        typeof item.documentation === "string"
          ? item.documentation
          : item.documentation &&
              typeof item.documentation === "object" &&
              typeof (item.documentation as { value?: unknown }).value === "string"
            ? (item.documentation as { value: string }).value
            : undefined;
      items.push({
        label: item.label,
        kind: mapLspCompletionKind(item.kind),
        ...(typeof item.detail === "string" ? { detail: item.detail } : {}),
        ...(docStr ? { documentation: docStr } : {}),
        ...(typeof item.insertText === "string" ? { insertText: item.insertText } : {}),
      });
    }
    return items;
  }

  async hover(
    absPath: string,
    languageId: string,
    contents: string,
    line: number,
    column: number,
  ): Promise<string | null> {
    await this.syncDocument(absPath, languageId, contents, false);
    if (!this.alive) return null;
    const uri = NodeURL.pathToFileURL(absPath).href;
    const raw = (await this.request("textDocument/hover", {
      textDocument: { uri },
      position: { line: Math.max(0, line - 1), character: Math.max(0, column - 1) },
    }).catch(() => null)) as { contents?: unknown } | null;
    if (!raw?.contents) return null;
    if (typeof raw.contents === "string") return raw.contents;
    if (typeof raw.contents === "object" && "value" in raw.contents) {
      const value = (raw.contents as { value?: unknown }).value;
      return typeof value === "string" ? value : null;
    }
    if (Array.isArray(raw.contents)) {
      return raw.contents
        .map((part) =>
          typeof part === "string"
            ? part
            : part &&
                typeof part === "object" &&
                typeof (part as { value?: unknown }).value === "string"
              ? (part as { value: string }).value
              : "",
        )
        .filter(Boolean)
        .join("\n\n");
    }
    return null;
  }

  async definition(
    absPath: string,
    languageId: string,
    contents: string,
    line: number,
    column: number,
  ): Promise<ReadonlyArray<CodeLspLocation>> {
    await this.syncDocument(absPath, languageId, contents, false);
    if (!this.alive) return [];
    const uri = NodeURL.pathToFileURL(absPath).href;
    const raw = await this.request("textDocument/definition", {
      textDocument: { uri },
      position: { line: Math.max(0, line - 1), character: Math.max(0, column - 1) },
    }).catch(() => null);
    if (!raw) return [];
    const entries = Array.isArray(raw) ? raw : [raw];
    const locations: CodeLspLocation[] = [];
    for (const entry of entries.slice(0, 10)) {
      if (!entry || typeof entry !== "object") continue;
      const loc = entry as {
        uri?: unknown;
        targetUri?: unknown;
        range?: { start?: { line?: number; character?: number } };
        targetSelectionRange?: { start?: { line?: number; character?: number } };
      };
      const targetUri =
        typeof loc.uri === "string"
          ? loc.uri
          : typeof loc.targetUri === "string"
            ? loc.targetUri
            : null;
      const range = loc.range ?? loc.targetSelectionRange;
      if (!targetUri || !targetUri.startsWith("file://")) continue;
      try {
        const targetAbs = NodeURL.fileURLToPath(targetUri);
        const rel = await toRelativeWithinRootAsync(
          this.root,
          targetAbs,
          this.sensitiveHostOptions,
        );
        if (!rel) continue;
        locations.push({
          relativePath: rel,
          line: (range?.start?.line ?? 0) + 1,
          column: (range?.start?.character ?? 0) + 1,
        });
      } catch {
        // skip invalid file URI
      }
    }
    return locations;
  }
}

const TS_LANGUAGE_IDS = new Set(["typescript", "typescriptreact", "javascript", "javascriptreact"]);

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

export const make = Effect.gen(function* () {
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const platform = yield* HostProcessPlatform;
  const sensitiveHostOptions = yield* resolveCanonicalSensitiveHostOptions();
  const tsHosts = new Map<string, WorkerTsHost>();
  const lspClients = new Map<string, StdioLspClient>();
  const inFlightLspClients = new Map<string, Promise<StdioLspClient | null>>();
  let disposed = false;

  const reapIdle = () => {
    const now = Date.now();
    for (const [key, host] of tsHosts.entries()) {
      if (!host.isAlive() || host.isIdle(now)) {
        host.dispose();
        tsHosts.delete(key);
      }
    }
    for (const [key, client] of lspClients.entries()) {
      if (!client.isAlive() || client.isIdle(now)) {
        client.dispose();
        lspClients.delete(key);
      }
    }
  };

  const reapTimer = setInterval(reapIdle, 60_000);
  reapTimer.unref();

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      disposed = true;
      clearInterval(reapTimer);
      for (const host of tsHosts.values()) host.dispose();
      tsHosts.clear();
      for (const client of lspClients.values()) client.dispose();
      lspClients.clear();
      inFlightLspClients.clear();
    }),
  );

  const MAX_TS_HOSTS = 4;
  const MAX_LSP_CLIENTS = 6;

  const getOrCreateTsHost = (root: string): WorkerTsHost | null => {
    if (disposed) return null;
    const existing = tsHosts.get(root);
    if (existing && existing.isAlive()) {
      existing.touch();
      return existing;
    }
    if (existing) {
      existing.dispose();
      tsHosts.delete(root);
    }
    const tsModulePath = resolveTypeScriptModulePath();
    if (!tsModulePath) return null;
    if (tsHosts.size >= MAX_TS_HOSTS) {
      const oldestKey = tsHosts.keys().next().value;
      if (oldestKey) {
        tsHosts.get(oldestKey)?.dispose();
        tsHosts.delete(oldestKey);
      }
    }
    const host = new WorkerTsHost(tsModulePath, root, sensitiveHostOptions);
    tsHosts.set(root, host);
    return host;
  };

  const getOrCreateStdioClient = (
    root: string,
    languageId: string,
  ): Promise<StdioLspClient | null> => {
    const spec = HOST_LSP_SPECS.find((item) => item.languageIds.includes(languageId));
    if (!spec) return Promise.resolve(null);
    const key = `${root}::${spec.serverName}`;
    return coalesceClientStartup(lspClients, inFlightLspClients, key, {
      isAlive: (client) => client.isAlive(),
      dispose: (client) => client.dispose(),
      maxEntries: MAX_LSP_CLIENTS,
      isDisposed: () => disposed,
      create: async () => {
        for (const candidate of spec.commands) {
          const binPath = await resolveTrustedLspExecutable(candidate.bin, platform);
          if (binPath) {
            return new StdioLspClient(
              spec.serverName,
              binPath,
              candidate.args,
              root,
              sensitiveHostOptions,
            );
          }
        }
        return null;
      },
    });
  };

  const resolveFile = Effect.fn("CodeLspService.resolveFile")(
    function* (cwd: string, relativePath: string) {
      const root = yield* workspacePaths.normalizeWorkspaceRoot(cwd);
      const resolved = yield* workspacePaths.resolveRelativePathWithinRoot({
        workspaceRoot: root,
        relativePath,
      });
      return { root, absolutePath: resolved.absolutePath };
    },
    Effect.mapError(
      (cause) => new CodeIdeError({ operation: "lsp", detail: cause.message, cause }),
    ),
  );

  const status = Effect.fn("CodeLspService.status")(function* (input: CodeLspStatusInput) {
    const root = yield* workspacePaths
      .normalizeWorkspaceRoot(input.cwd)
      .pipe(
        Effect.mapError(
          (cause) => new CodeIdeError({ operation: "lspStatus", detail: cause.message, cause }),
        ),
      );
    const tsAvailable = resolveTypeScriptModulePath() !== null;
    const engines: CodeLspEngineInfo[] = yield* Effect.promise(() =>
      Promise.all(
        HOST_LSP_SPECS.map(async (spec) => {
          const isTs = spec.languageIds.includes("typescript");
          let cmdAvailable = false;
          for (const cmd of spec.commands) {
            if ((await resolveTrustedLspExecutable(cmd.bin, platform)) !== null) {
              cmdAvailable = true;
              break;
            }
          }
          const available = isTs ? tsAvailable || cmdAvailable : cmdAvailable;
          const running = isTs
            ? tsHosts.has(root) || lspClients.has(`${root}::${spec.serverName}`)
            : lspClients.has(`${root}::${spec.serverName}`);
          return {
            languageId: spec.languageIds[0]!,
            serverName: spec.serverName,
            available,
            running,
            installHint: spec.installHint,
          };
        }),
      ),
    );

    let activeEngine = "Basic";
    if (input.languageId) {
      if (TS_LANGUAGE_IDS.has(input.languageId) && tsAvailable) {
        activeEngine = "TypeScript";
      } else {
        const spec = HOST_LSP_SPECS.find((s) => s.languageIds.includes(input.languageId!));
        if (spec) {
          const found = yield* Effect.promise(async () => {
            for (const c of spec.commands) {
              if ((await resolveTrustedLspExecutable(c.bin, platform)) !== null) return true;
            }
            return false;
          });
          if (found) {
            activeEngine = spec.serverName;
          }
        }
      }
    }

    return { activeEngine, engines } satisfies CodeLspStatusResult;
  });

  const syncDocument = Effect.fn("CodeLspService.syncDocument")(function* (
    input: CodeLspSyncDocumentInput,
  ) {
    const { root, absolutePath } = yield* resolveFile(input.cwd, input.relativePath);
    if (TS_LANGUAGE_IDS.has(input.languageId)) {
      const tsHost = getOrCreateTsHost(root);
      if (tsHost) {
        const diagnostics = yield* Effect.promise(() =>
          tsHost.syncDocument(absolutePath, input.contents, input.version),
        );
        return { engine: "TypeScript", diagnostics } satisfies CodeLspDiagnosticsResult;
      }
    }
    const client = yield* Effect.promise(() => getOrCreateStdioClient(root, input.languageId));
    if (!client) {
      return { engine: "Basic", diagnostics: [] } satisfies CodeLspDiagnosticsResult;
    }
    const diagnostics = yield* Effect.promise(() =>
      client.syncDocument(absolutePath, input.languageId, input.contents),
    );
    return { engine: client.serverName, diagnostics } satisfies CodeLspDiagnosticsResult;
  });

  const complete = Effect.fn("CodeLspService.complete")(function* (input: CodeLspPositionInput) {
    const { root, absolutePath } = yield* resolveFile(input.cwd, input.relativePath);
    if (TS_LANGUAGE_IDS.has(input.languageId)) {
      const tsHost = getOrCreateTsHost(root);
      if (tsHost) {
        const items = yield* Effect.promise(() =>
          tsHost.getCompletions(absolutePath, input.contents, input.line, input.column),
        );
        return { engine: "TypeScript", items } satisfies CodeLspCompletionsResult;
      }
    }
    const client = yield* Effect.promise(() => getOrCreateStdioClient(root, input.languageId));
    if (!client) {
      return { engine: "Basic", items: [] } satisfies CodeLspCompletionsResult;
    }
    const items = yield* Effect.promise(() =>
      client.complete(absolutePath, input.languageId, input.contents, input.line, input.column),
    );
    return { engine: client.serverName, items } satisfies CodeLspCompletionsResult;
  });

  const hover = Effect.fn("CodeLspService.hover")(function* (input: CodeLspPositionInput) {
    const { root, absolutePath } = yield* resolveFile(input.cwd, input.relativePath);
    if (TS_LANGUAGE_IDS.has(input.languageId)) {
      const tsHost = getOrCreateTsHost(root);
      if (tsHost) {
        const contents = yield* Effect.promise(() =>
          tsHost.getHover(absolutePath, input.contents, input.line, input.column),
        );
        return { engine: "TypeScript", contents } satisfies CodeLspHoverResult;
      }
    }
    const client = yield* Effect.promise(() => getOrCreateStdioClient(root, input.languageId));
    if (!client) {
      return { engine: "Basic", contents: null } satisfies CodeLspHoverResult;
    }
    const contents = yield* Effect.promise(() =>
      client.hover(absolutePath, input.languageId, input.contents, input.line, input.column),
    );
    return { engine: client.serverName, contents } satisfies CodeLspHoverResult;
  });

  const definition = Effect.fn("CodeLspService.definition")(function* (
    input: CodeLspPositionInput,
  ) {
    const { root, absolutePath } = yield* resolveFile(input.cwd, input.relativePath);
    if (TS_LANGUAGE_IDS.has(input.languageId)) {
      const tsHost = getOrCreateTsHost(root);
      if (tsHost) {
        const locations = yield* Effect.promise(() =>
          tsHost.getDefinitions(absolutePath, input.contents, input.line, input.column),
        );
        return { engine: "TypeScript", locations } satisfies CodeLspDefinitionResult;
      }
    }
    const client = yield* Effect.promise(() => getOrCreateStdioClient(root, input.languageId));
    if (!client) {
      return { engine: "Basic", locations: [] } satisfies CodeLspDefinitionResult;
    }
    const locations = yield* Effect.promise(() =>
      client.definition(absolutePath, input.languageId, input.contents, input.line, input.column),
    );
    return { engine: client.serverName, locations } satisfies CodeLspDefinitionResult;
  });

  return CodeLspService.of({
    status,
    syncDocument,
    complete,
    hover,
    definition,
  });
});

export const layer = Layer.effect(CodeLspService, make);
