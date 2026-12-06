// @effect-diagnostics nodeBuiltinImport:off - LSP bridge spawns host language servers and serves synchronous ts.LanguageServiceHost callbacks.
// @effect-diagnostics globalDate:off globalTimers:off globalTimersInEffect:off - Idle TTL tracking and LSP JSON-RPC request timeouts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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

import { isHardDeniedSensitiveHostPath, isPathWithinCanonicalRoot } from "../fileView.ts";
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

export function resolveTrustedLspExecutable(
  bin: string,
  platform: string,
  pathEnv: string | undefined = process.env.PATH,
): string | null {
  const isWin = platform === "win32";
  const exts = isWin ? [".exe", ".cmd", ".bat", ""] : [""];
  const pathDirs = (pathEnv ?? "").split(NodePath.delimiter).filter(Boolean);

  for (const dir of pathDirs) {
    for (const ext of exts) {
      const fullPath = NodePath.join(dir, `${bin}${ext}`);
      try {
        NodeFS.accessSync(fullPath, NodeFS.constants.X_OK);
        return fullPath;
      } catch {
        // continue searching
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Built-in Zero-Install TypeScript/JavaScript Language Service
// Dynamically loads the workspace's (or server's) existing `typescript` module.
// ---------------------------------------------------------------------------

interface TsDiagnosticLike {
  readonly start?: number;
  readonly length?: number;
  readonly category: number;
  readonly messageText: unknown;
  readonly code: number;
}

interface TsLanguageServiceLike {
  dispose(): void;
  getSyntacticDiagnostics(fileName: string): ReadonlyArray<TsDiagnosticLike>;
  getSemanticDiagnostics(fileName: string): ReadonlyArray<TsDiagnosticLike>;
  getCompletionsAtPosition(
    fileName: string,
    position: number,
    options?: Record<string, unknown>,
  ):
    | {
        readonly entries: ReadonlyArray<{
          readonly name: string;
          readonly kind: string;
          readonly kindModifiers?: string;
          readonly insertText?: string;
        }>;
      }
    | undefined;
  getQuickInfoAtPosition(
    fileName: string,
    position: number,
  ): { readonly displayParts?: unknown; readonly documentation?: unknown } | undefined;
  getDefinitionAtPosition(
    fileName: string,
    position: number,
  ):
    | ReadonlyArray<{ readonly fileName: string; readonly textSpan: { readonly start: number } }>
    | undefined;
}

interface TsModule {
  readonly JsxEmit: { readonly ReactJSX: number };
  readonly ScriptTarget: { readonly ES2022: number };
  readonly ModuleKind: { readonly ESNext: number };
  readonly ModuleResolutionKind: { readonly Bundler: number };
  readonly DiagnosticCategory: { readonly Warning: number; readonly Error: number };
  readonly ScriptSnapshot: { fromString(text: string): unknown };
  readonly sys: {
    readonly fileExists: (path: string) => boolean;
    readonly readFile: (path: string) => string | undefined;
    readonly readDirectory: (...args: ReadonlyArray<unknown>) => ReadonlyArray<string>;
    readonly directoryExists: (path: string) => boolean;
    readonly getDirectories: (path: string) => ReadonlyArray<string>;
  };
  findConfigFile(
    searchPath: string,
    fileExists: (fileName: string) => boolean,
    configName?: string,
  ): string | undefined;
  readConfigFile(
    fileName: string,
    readFile: (path: string) => string | undefined,
  ): { readonly config?: unknown; readonly error?: unknown };
  parseJsonConfigFileContent(
    json: unknown,
    host: unknown,
    basePath: string,
  ): { readonly options: Record<string, unknown>; readonly fileNames: ReadonlyArray<string> };
  getDefaultLibFilePath(options: Record<string, unknown>): string;
  createDocumentRegistry(): unknown;
  createLanguageService(
    host: Record<string, unknown>,
    documentRegistry: unknown,
  ): TsLanguageServiceLike;
  flattenDiagnosticMessageText(diag: unknown, newLine: string): string;
  displayPartsToString(parts: unknown): string;
}

function loadTypeScriptModule(): TsModule | null {
  const candidates = [import.meta.url, NodePath.join(process.cwd(), "package.json")];
  for (const anchor of candidates) {
    try {
      const req = NodeModule.createRequire(anchor);
      return req("typescript") as TsModule;
    } catch {
      // try next anchor
    }
  }
  return null;
}

function safeRealpath(p: string): string {
  const resolved = NodePath.resolve(p);
  let probe = resolved;
  const tail: string[] = [];
  while (true) {
    try {
      const real = NodeFS.realpathSync(probe);
      return tail.length === 0 ? real : NodePath.join(real, ...tail.toReversed());
    } catch {
      const parent = NodePath.dirname(probe);
      if (parent === probe) return resolved;
      tail.push(NodePath.basename(probe));
      probe = parent;
    }
  }
}

function toRelativeWithinRoot(root: string, targetPath: string): string | null {
  const realRoot = safeRealpath(root);
  const realTarget = safeRealpath(targetPath);
  const rel = NodePath.relative(realRoot, realTarget);
  if (!rel || rel.startsWith("..") || NodePath.isAbsolute(rel)) return null;
  return rel.replaceAll("\\", "/");
}

function lineColumnToOffset(contents: string, line: number, column: number): number {
  const lines = contents.split("\n");
  const clampedLine = Math.max(1, Math.min(line, lines.length));
  let offset = 0;
  for (let i = 0; i < clampedLine - 1; i += 1) {
    offset += (lines[i]?.length ?? 0) + 1;
  }
  const lineText = lines[clampedLine - 1] ?? "";
  return offset + Math.max(0, Math.min(column - 1, lineText.length));
}

function offsetToLineColumn(contents: string, offset: number): { line: number; column: number } {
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

class WorkspaceTsHost {
  private readonly ts: TsModule;
  private readonly root: string;
  private readonly service: TsLanguageServiceLike;
  private readonly openBuffers = new Map<string, { contents: string; version: number }>();
  private readonly projectFileNames = new Set<string>();
  private lastUsedAt = Date.now();

  constructor(ts: TsModule, root: string) {
    this.ts = ts;
    this.root = root;
    const canonicalRoot = safeRealpath(root);
    const canonicalHomeDir = safeRealpath(NodeOS.homedir());

    let compilerOptions: Record<string, unknown> = {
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

    const canonicalTsLibDir = safeRealpath(
      NodePath.dirname(ts.getDefaultLibFilePath(compilerOptions)),
    );
    const isAllowedTsPath = (targetPath: string): boolean => {
      const canonical = safeRealpath(targetPath);
      if (isHardDeniedSensitiveHostPath(canonical, { homeDir: canonicalHomeDir })) {
        return false;
      }
      return (
        isPathWithinCanonicalRoot(canonical, canonicalRoot) ||
        isPathWithinCanonicalRoot(canonical, canonicalTsLibDir)
      );
    };

    const boundedFileExists = (filePath: string): boolean =>
      isAllowedTsPath(filePath) && ts.sys.fileExists(filePath);
    const boundedReadFile = (filePath: string): string | undefined =>
      isAllowedTsPath(filePath) ? ts.sys.readFile(filePath) : undefined;
    const boundedDirectoryExists = (dirPath: string): boolean =>
      isAllowedTsPath(dirPath) && ts.sys.directoryExists(dirPath);
    const boundedGetDirectories = (dirPath: string): ReadonlyArray<string> =>
      isAllowedTsPath(dirPath) ? ts.sys.getDirectories(dirPath) : [];
    const boundedReadDirectory = (...args: ReadonlyArray<unknown>): ReadonlyArray<string> => {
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
    if (configPath && toRelativeWithinRoot(root, configPath) !== null) {
      const read = ts.readConfigFile(configPath, boundedReadFile);
      if (!read.error && read.config) {
        const parsed = ts.parseJsonConfigFileContent(
          read.config,
          boundedSys,
          NodePath.dirname(configPath),
        );
        compilerOptions = { ...compilerOptions, ...parsed.options, noEmit: true };
        for (const f of parsed.fileNames) {
          if (this.projectFileNames.size >= 4_000) break;
          if (toRelativeWithinRoot(root, f) !== null && isAllowedTsPath(f)) {
            this.projectFileNames.add(NodePath.resolve(f));
          }
        }
      }
    }

    const host: Record<string, unknown> = {
      getScriptFileNames: () =>
        Array.from(new Set([...this.projectFileNames, ...this.openBuffers.keys()])),
      getScriptVersion: (fileName: string) => {
        const abs = NodePath.resolve(fileName);
        const buf = this.openBuffers.get(abs);
        if (buf) return String(buf.version);
        if (!isAllowedTsPath(abs)) return "0";
        try {
          return String(NodeFS.statSync(abs).mtimeMs);
        } catch {
          return "0";
        }
      },
      getScriptSnapshot: (fileName: string) => {
        const abs = NodePath.resolve(fileName);
        const buf = this.openBuffers.get(abs);
        if (buf) return ts.ScriptSnapshot.fromString(buf.contents);
        if (!isAllowedTsPath(abs) || !NodeFS.existsSync(abs)) return undefined;
        try {
          return ts.ScriptSnapshot.fromString(NodeFS.readFileSync(abs, "utf8"));
        } catch {
          return undefined;
        }
      },
      getCurrentDirectory: () => root,
      getCompilationSettings: () => compilerOptions,
      getDefaultLibFileName: (options: Record<string, unknown>) =>
        ts.getDefaultLibFilePath(options),
      fileExists: boundedFileExists,
      readFile: boundedReadFile,
      readDirectory: boundedReadDirectory,
      directoryExists: boundedDirectoryExists,
      getDirectories: boundedGetDirectories,
    };

    this.service = ts.createLanguageService(host, ts.createDocumentRegistry());
  }

  touch(): void {
    this.lastUsedAt = Date.now();
  }

  isIdle(now: number): boolean {
    return now - this.lastUsedAt > IDLE_TTL_MS;
  }

  dispose(): void {
    this.service.dispose();
    this.openBuffers.clear();
  }

  updateBuffer(absPath: string, contents: string, version?: number): void {
    this.touch();
    const resolved = NodePath.resolve(absPath);
    const existing = this.openBuffers.get(resolved);
    const nextVersion = version ?? (existing ? existing.version + 1 : 1);
    this.openBuffers.set(resolved, { contents, version: nextVersion });
    this.projectFileNames.add(resolved);
  }

  getDiagnostics(absPath: string, contents: string): ReadonlyArray<CodeDiagnostic> {
    this.touch();
    const resolved = NodePath.resolve(absPath);
    const syntactic = this.service.getSyntacticDiagnostics(resolved);
    const semantic = this.service.getSemanticDiagnostics(resolved);
    const all = [...syntactic, ...semantic].slice(0, MAX_DIAGNOSTICS);
    const results: CodeDiagnostic[] = [];

    for (const diag of all) {
      const start = diag.start ?? 0;
      const length = Math.max(1, diag.length ?? 1);
      const startPos = offsetToLineColumn(contents, start);
      const endPos = offsetToLineColumn(contents, start + length);
      const severity: CodeDiagnostic["severity"] =
        diag.category === this.ts.DiagnosticCategory.Error
          ? "error"
          : diag.category === this.ts.DiagnosticCategory.Warning
            ? "warning"
            : "info";
      results.push({
        line: startPos.line,
        column: startPos.column,
        endLine: Math.max(startPos.line, endPos.line),
        endColumn: Math.max(1, endPos.column),
        severity,
        message: this.ts.flattenDiagnosticMessageText(diag.messageText, "\n"),
        source: `ts(${diag.code})`,
      });
    }
    return results;
  }

  getCompletions(
    absPath: string,
    contents: string,
    line: number,
    column: number,
  ): ReadonlyArray<CodeLspCompletionItem> {
    this.touch();
    const resolved = NodePath.resolve(absPath);
    const offset = lineColumnToOffset(contents, line, column);
    const info = this.service.getCompletionsAtPosition(resolved, offset, {
      includeCompletionsForModuleExports: false,
      includeInsertTextCompletions: true,
    });
    if (!info) return [];
    return info.entries.slice(0, MAX_COMPLETIONS).map((entry) => ({
      label: entry.name,
      kind: entry.kind,
      ...(entry.kindModifiers ? { detail: entry.kindModifiers } : {}),
      ...(entry.insertText ? { insertText: entry.insertText } : {}),
    }));
  }

  getHover(absPath: string, contents: string, line: number, column: number): string | null {
    this.touch();
    const resolved = NodePath.resolve(absPath);
    const offset = lineColumnToOffset(contents, line, column);
    const info = this.service.getQuickInfoAtPosition(resolved, offset);
    if (!info) return null;
    const display = this.ts.displayPartsToString(info.displayParts);
    const docs = this.ts.displayPartsToString(info.documentation);
    return docs ? `${display}\n\n${docs}` : display || null;
  }

  getDefinitions(
    absPath: string,
    contents: string,
    line: number,
    column: number,
  ): ReadonlyArray<CodeLspLocation> {
    this.touch();
    const resolved = NodePath.resolve(absPath);
    const offset = lineColumnToOffset(contents, line, column);
    const defs = this.service.getDefinitionAtPosition(resolved, offset);
    if (!defs) return [];
    const results: CodeLspLocation[] = [];
    for (const def of defs.slice(0, 10)) {
      const targetAbs = NodePath.resolve(def.fileName);
      const rel = toRelativeWithinRoot(this.root, targetAbs);
      if (!rel) continue;
      let targetText: string | undefined = this.openBuffers.get(targetAbs)?.contents;
      if (targetText === undefined) {
        try {
          targetText = NodeFS.readFileSync(targetAbs, "utf8");
        } catch {
          continue;
        }
      }
      const pos = offsetToLineColumn(targetText, def.textSpan.start);
      results.push({
        relativePath: rel.replaceAll("\\", "/"),
        line: pos.line,
        column: pos.column,
      });
    }
    return results;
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

class StdioLspClient {
  readonly serverName: string;
  private readonly root: string;
  private readonly proc: NodeChildProcess.ChildProcessWithoutNullStreams;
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

  constructor(serverName: string, binPath: string, args: ReadonlyArray<string>, root: string) {
    this.serverName = serverName;
    this.root = root;
    this.proc = NodeChildProcess.spawn(binPath, [...args], {
      cwd: root,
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
      this.openDocVersions.set(uri, 1);
      this.notify("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text: contents },
      });
    } else {
      const nextVersion = prevVersion + 1;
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
        const rel = toRelativeWithinRoot(this.root, targetAbs);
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

export const make = Effect.gen(function* () {
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const platform = yield* HostProcessPlatform;
  const tsHosts = new Map<string, WorkspaceTsHost>();
  const lspClients = new Map<string, StdioLspClient>();

  const reapIdle = () => {
    const now = Date.now();
    for (const [key, host] of tsHosts.entries()) {
      if (host.isIdle(now)) {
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
      clearInterval(reapTimer);
      for (const host of tsHosts.values()) host.dispose();
      tsHosts.clear();
      for (const client of lspClients.values()) client.dispose();
      lspClients.clear();
    }),
  );

  const MAX_TS_HOSTS = 4;
  const MAX_LSP_CLIENTS = 6;

  const getOrCreateTsHost = (root: string): WorkspaceTsHost | null => {
    const existing = tsHosts.get(root);
    if (existing) {
      existing.touch();
      return existing;
    }
    const ts = loadTypeScriptModule();
    if (!ts) return null;
    if (tsHosts.size >= MAX_TS_HOSTS) {
      const oldestKey = tsHosts.keys().next().value;
      if (oldestKey) {
        tsHosts.get(oldestKey)?.dispose();
        tsHosts.delete(oldestKey);
      }
    }
    const host = new WorkspaceTsHost(ts, root);
    tsHosts.set(root, host);
    return host;
  };

  const getOrCreateStdioClient = (root: string, languageId: string): StdioLspClient | null => {
    const spec = HOST_LSP_SPECS.find((item) => item.languageIds.includes(languageId));
    if (!spec) return null;
    const key = `${root}::${spec.serverName}`;
    const existing = lspClients.get(key);
    if (existing && existing.isAlive()) return existing;
    if (existing) {
      existing.dispose();
      lspClients.delete(key);
    }
    for (const candidate of spec.commands) {
      const binPath = resolveTrustedLspExecutable(candidate.bin, platform);
      if (binPath) {
        if (lspClients.size >= MAX_LSP_CLIENTS) {
          const oldestKey = lspClients.keys().next().value;
          if (oldestKey) {
            lspClients.get(oldestKey)?.dispose();
            lspClients.delete(oldestKey);
          }
        }
        const client = new StdioLspClient(spec.serverName, binPath, candidate.args, root);
        lspClients.set(key, client);
        return client;
      }
    }
    return null;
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
    const tsAvailable = loadTypeScriptModule() !== null;
    const engines: CodeLspEngineInfo[] = HOST_LSP_SPECS.map((spec) => {
      const isTs = spec.languageIds.includes("typescript");
      const cmdAvailable = spec.commands.some(
        (cmd) => resolveTrustedLspExecutable(cmd.bin, platform) !== null,
      );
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
    });

    let activeEngine = "Basic";
    if (input.languageId) {
      if (TS_LANGUAGE_IDS.has(input.languageId) && tsAvailable) {
        activeEngine = "TypeScript";
      } else {
        const spec = HOST_LSP_SPECS.find((s) => s.languageIds.includes(input.languageId!));
        if (
          spec &&
          spec.commands.some((c) => resolveTrustedLspExecutable(c.bin, platform) !== null)
        ) {
          activeEngine = spec.serverName;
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
        tsHost.updateBuffer(absolutePath, input.contents, input.version);
        const diagnostics = tsHost.getDiagnostics(absolutePath, input.contents);
        return { engine: "TypeScript", diagnostics } satisfies CodeLspDiagnosticsResult;
      }
    }
    const client = getOrCreateStdioClient(root, input.languageId);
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
        tsHost.updateBuffer(absolutePath, input.contents);
        const items = tsHost.getCompletions(absolutePath, input.contents, input.line, input.column);
        return { engine: "TypeScript", items } satisfies CodeLspCompletionsResult;
      }
    }
    const client = getOrCreateStdioClient(root, input.languageId);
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
        tsHost.updateBuffer(absolutePath, input.contents);
        const contents = tsHost.getHover(absolutePath, input.contents, input.line, input.column);
        return { engine: "TypeScript", contents } satisfies CodeLspHoverResult;
      }
    }
    const client = getOrCreateStdioClient(root, input.languageId);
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
        tsHost.updateBuffer(absolutePath, input.contents);
        const locations = tsHost.getDefinitions(
          absolutePath,
          input.contents,
          input.line,
          input.column,
        );
        return { engine: "TypeScript", locations } satisfies CodeLspDefinitionResult;
      }
    }
    const client = getOrCreateStdioClient(root, input.languageId);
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
