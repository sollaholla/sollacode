// @effect-diagnostics globalDate:off globalTimers:off globalTimersInEffect:off - Idle TTL tracking and background reaper timer.
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  CodeIdeError,
  type CodeLspCompletionsResult,
  type CodeLspDefinitionResult,
  type CodeLspDiagnosticsResult,
  type CodeLspEngineInfo,
  type CodeLspHoverResult,
  type CodeLspPositionInput,
  type CodeLspStatusInput,
  type CodeLspStatusResult,
  type CodeLspSyncDocumentInput,
} from "@t3tools/contracts";

import { hasGitMetadataSegment, isHardDeniedSensitiveHostPath, isUncPath } from "../fileView.ts";
import { resolveCanonicalSensitiveHostOptions } from "../sensitiveHostOptions.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  buildLspSpawnEnv,
  coalesceClientStartup,
  HOST_LSP_SPECS,
  resolveCanonicalPathWithinRootAsync,
  resolveTrustedLspExecutable,
  resolveTypeScriptModulePath,
  safeRealpathAsync,
  TS_LANGUAGE_IDS,
} from "./lsp/executableDiscovery.ts";
import { extractLspFrames } from "./lsp/framing.ts";
import { StdioLspClient } from "./lsp/stdioClient.ts";
import { WorkerTsHost } from "./lsp/tsWorkerClient.ts";

export { buildLspSpawnEnv, coalesceClientStartup, extractLspFrames, resolveTrustedLspExecutable };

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

  const resolveValidatedRoot = Effect.fn("CodeLspService.resolveValidatedRoot")(function* (
    cwd: string,
    operation: string,
  ) {
    if (isUncPath(cwd) || hasGitMetadataSegment(cwd)) {
      return yield* new CodeIdeError({
        operation,
        detail: "Workspace root is not an allowed local directory.",
      });
    }
    const root = yield* workspacePaths
      .normalizeWorkspaceRoot(cwd)
      .pipe(
        Effect.mapError((cause) => new CodeIdeError({ operation, detail: cause.message, cause })),
      );
    const canonicalRoot = yield* Effect.promise(() => safeRealpathAsync(root));
    if (
      isUncPath(root) ||
      isUncPath(canonicalRoot) ||
      hasGitMetadataSegment(root) ||
      hasGitMetadataSegment(canonicalRoot) ||
      isHardDeniedSensitiveHostPath(canonicalRoot, sensitiveHostOptions)
    ) {
      return yield* new CodeIdeError({
        operation,
        detail: "Workspace root is not an allowed local directory.",
      });
    }
    return canonicalRoot;
  });

  const resolveFile = Effect.fn("CodeLspService.resolveFile")(function* (
    cwd: string,
    relativePath: string,
  ) {
    const canonicalRoot = yield* resolveValidatedRoot(cwd, "lsp");
    if (hasGitMetadataSegment(relativePath)) {
      return yield* new CodeIdeError({
        operation: "lsp",
        detail: `File path is not allowed in LSP workspace: ${relativePath}`,
      });
    }
    const resolved = yield* workspacePaths
      .resolveRelativePathWithinRoot({
        workspaceRoot: canonicalRoot,
        relativePath,
      })
      .pipe(
        Effect.mapError(
          (cause) => new CodeIdeError({ operation: "lsp", detail: cause.message, cause }),
        ),
      );
    const canonicalTarget = yield* Effect.promise(() =>
      resolveCanonicalPathWithinRootAsync(
        canonicalRoot,
        resolved.absolutePath,
        sensitiveHostOptions,
      ),
    );
    if (canonicalTarget === null) {
      return yield* new CodeIdeError({
        operation: "lsp",
        detail: `File path resolves outside the allowed workspace: ${resolved.relativePath}`,
      });
    }
    return { root: canonicalRoot, absolutePath: canonicalTarget };
  });

  const status = Effect.fn("CodeLspService.status")(function* (input: CodeLspStatusInput) {
    const root = yield* resolveValidatedRoot(input.cwd, "lspStatus");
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
