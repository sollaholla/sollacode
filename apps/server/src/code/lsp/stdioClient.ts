// @effect-diagnostics nodeBuiltinImport:off - Stdio LSP client spawns host language server subprocesses.
// @effect-diagnostics globalDate:off globalTimers:off - Idle TTL tracking and LSP JSON-RPC request timeouts.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import {
  type CodeDiagnostic,
  type CodeLspCompletionItem,
  type CodeLspLocation,
} from "@t3tools/contracts";

import { processTreeSpawnOptions, terminateChildProcessTree } from "../../processTree.ts";
import { type CanonicalSensitiveHostOptions } from "../../sensitiveHostOptions.ts";
import { buildLspSpawnEnv, toRelativeWithinRootAsync } from "./executableDiscovery.ts";
import {
  encodeLspFrame,
  extractLspFrames,
  IDLE_TTL_MS,
  type JsonRpcMessage,
  LSP_REQUEST_TIMEOUT_MS,
  mapLspCompletionKind,
  MAX_COMPLETIONS,
  MAX_DIAGNOSTICS,
} from "./framing.ts";

/**
 * Generic Stdio JSON-RPC 2.0 LSP Process Client (rust-analyzer, clangd, pyright, gopls, ...).
 */
export class StdioLspClient {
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
      ...processTreeSpawnOptions(),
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

    // A write to a server that already closed its input fails later, as an event
    // on the pipe. Unhandled, that event ends the whole process.
    this.proc.stdin.on("error", () => this.dispose());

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
    terminateChildProcessTree(this.proc);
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
