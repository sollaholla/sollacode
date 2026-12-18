// @effect-diagnostics nodeBuiltinImport:off - TypeScript worker host isolates compilation inside a Node worker thread.
// @effect-diagnostics globalDate:off globalTimers:off - Idle TTL tracking and worker RPC request timeouts.
import * as NodeOS from "node:os";
import * as NodeWorkerThreads from "node:worker_threads";

import {
  type CodeDiagnostic,
  type CodeLspCompletionItem,
  type CodeLspLocation,
} from "@t3tools/contracts";
import { SENSITIVE_HOST_POLICY } from "@t3tools/shared/fileView";

import { type CanonicalSensitiveHostOptions } from "../../sensitiveHostOptions.ts";
import {
  IDLE_TTL_MS,
  LSP_REQUEST_TIMEOUT_MS,
  MAX_COMPLETIONS,
  MAX_DIAGNOSTICS,
} from "./framing.ts";
import { TS_LSP_WORKER_SOURCE } from "./tsWorker.ts";

export class WorkerTsHost {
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
