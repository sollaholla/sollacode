// @effect-diagnostics nodeBuiltinImport:off - Debugger resolves program paths and generates session IDs asynchronously.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  type CodeDebugBreakpointSpec,
  type CodeDebugControlInput,
  type CodeDebugDetectConfigsInput,
  type CodeDebugDetectConfigsResult,
  type CodeDebugEvaluateInput,
  type CodeDebugEvaluateResult,
  type CodeDebugGetStateInput,
  type CodeDebugSessionSnapshot,
  type CodeDebugSetBreakpointsInput,
  type CodeDebugStartInput,
  CodeIdeError,
} from "@t3tools/contracts";

import { hasGitMetadataSegment } from "@t3tools/shared/fileView";
import {
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  isUncPath,
} from "../fileView.ts";
import { resolveCanonicalSensitiveHostOptions } from "../sensitiveHostOptions.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  type ActiveDebugSession,
  buildNodeDebugSpawnEnv,
  discoverDebugLaunchConfigs,
  findExecutable,
  safeRealpathAsync,
  terminateDebugChildProcess,
  toWorkspaceRelativePath,
} from "./debug/launchConfigs.ts";
import { NodeCdpDebugSession } from "./debug/nodeCdpSession.ts";
import { PythonBdbDebugSession } from "./debug/pythonBdbSession.ts";
import { resolveCanonicalPathWithinRootAsync } from "./lsp/executableDiscovery.ts";

export { buildNodeDebugSpawnEnv, discoverDebugLaunchConfigs, terminateDebugChildProcess };

const MAX_ACTIVE_SESSIONS = 4;

export class CodeDebugService extends Context.Service<
  CodeDebugService,
  {
    readonly detectConfigs: (
      input: CodeDebugDetectConfigsInput,
    ) => Effect.Effect<CodeDebugDetectConfigsResult, CodeIdeError>;
    readonly start: (
      input: CodeDebugStartInput,
    ) => Effect.Effect<CodeDebugSessionSnapshot, CodeIdeError>;
    readonly control: (
      input: CodeDebugControlInput,
    ) => Effect.Effect<CodeDebugSessionSnapshot, CodeIdeError>;
    readonly setBreakpoints: (
      input: CodeDebugSetBreakpointsInput,
    ) => Effect.Effect<{ readonly ok: true }, CodeIdeError>;
    readonly evaluate: (
      input: CodeDebugEvaluateInput,
    ) => Effect.Effect<CodeDebugEvaluateResult, CodeIdeError>;
    readonly getState: (
      input: CodeDebugGetStateInput,
    ) => Effect.Effect<CodeDebugSessionSnapshot, CodeIdeError>;
    readonly waitForState: (input: {
      readonly sessionId: string;
      readonly predicate: (snapshot: CodeDebugSessionSnapshot) => boolean;
      readonly timeoutMs?: number;
    }) => Effect.Effect<CodeDebugSessionSnapshot, CodeIdeError>;
  }
>()("t3/code/CodeDebugService") {}

export const make = Effect.gen(function* () {
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const platform = yield* HostProcessPlatform;
  const sensitiveOptions = yield* resolveCanonicalSensitiveHostOptions();
  const sessions = new Map<string, ActiveDebugSession>();

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const session of sessions.values()) {
        session.dispose();
      }
      sessions.clear();
    }),
  );

  const resolveValidatedRoot = Effect.fn("CodeDebugService.resolveValidatedRoot")(function* (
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
      isHardDeniedSensitiveHostPath(canonicalRoot, sensitiveOptions)
    ) {
      return yield* new CodeIdeError({
        operation,
        detail: "Workspace root is not an allowed local directory.",
      });
    }
    return { root, canonicalRoot };
  });

  const detectConfigs = Effect.fn("CodeDebugService.detectConfigs")(function* (
    input: CodeDebugDetectConfigsInput,
  ) {
    const { canonicalRoot } = yield* resolveValidatedRoot(input.cwd, "debugDetect");
    const [configs, nodeBin, pythonBin] = yield* Effect.promise(() =>
      Promise.all([
        discoverDebugLaunchConfigs(canonicalRoot, input.activeFilePath),
        findExecutable(["node"], platform),
        findExecutable(["python3", "python"], platform),
      ]),
    );
    return {
      configs,
      runtimes: {
        node: nodeBin !== null || Boolean(process.execPath),
        python: pythonBin !== null,
      },
    } satisfies CodeDebugDetectConfigsResult;
  });

  const sanitizeBreakpoints = Effect.fn("CodeDebugService.sanitizeBreakpoints")(function* (
    canonicalRoot: string,
    breakpoints: ReadonlyArray<CodeDebugBreakpointSpec>,
  ) {
    const safe: CodeDebugBreakpointSpec[] = [];
    for (const bp of breakpoints) {
      if (isUncPath(bp.relativePath) || hasGitMetadataSegment(bp.relativePath)) {
        continue;
      }
      const resolved = yield* workspacePaths
        .resolveRelativePathWithinRoot({
          workspaceRoot: canonicalRoot,
          relativePath: bp.relativePath,
        })
        .pipe(Effect.option);
      if (resolved._tag === "Some") {
        const canonicalBp = yield* Effect.promise(() =>
          resolveCanonicalPathWithinRootAsync(
            canonicalRoot,
            resolved.value.absolutePath,
            sensitiveOptions,
          ),
        );
        if (canonicalBp !== null) {
          safe.push({
            relativePath: resolved.value.relativePath,
            line: bp.line,
            ...(bp.condition !== undefined ? { condition: bp.condition } : {}),
          });
        }
      }
    }
    return safe;
  });

  const start = Effect.fn("CodeDebugService.start")(function* (input: CodeDebugStartInput) {
    const { root, canonicalRoot } = yield* resolveValidatedRoot(input.cwd, "debugStart");

    if (input.attachPort !== undefined) {
      if (input.runtime === "python") {
        return yield* new CodeIdeError({
          operation: "debugStart",
          detail: "Attaching to a V8 inspector port is only supported for the Node runtime.",
        });
      }
      if (input.attachPort < 1 || input.attachPort > 65535) {
        return yield* new CodeIdeError({
          operation: "debugStart",
          detail: "Attach port must be between 1 and 65535.",
        });
      }
    }

    let program = input.program ?? "";
    let absProgram = "";
    if (input.attachPort === undefined) {
      if (!program) {
        return yield* new CodeIdeError({
          operation: "debugStart",
          detail: "Specify a workspace program path or an attach port.",
        });
      }
      const resolved = yield* workspacePaths
        .resolveRelativePathWithinRoot({ workspaceRoot: root, relativePath: program })
        .pipe(
          Effect.mapError(
            (cause) => new CodeIdeError({ operation: "debugStart", detail: cause.message, cause }),
          ),
        );
      if (
        isUncPath(resolved.absolutePath) ||
        hasGitMetadataSegment(program) ||
        hasGitMetadataSegment(resolved.absolutePath)
      ) {
        return yield* new CodeIdeError({
          operation: "debugStart",
          detail: `Program path resolves outside workspace root: ${resolved.relativePath}`,
        });
      }
      const canonicalProgram = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(resolved.absolutePath),
        catch: () =>
          new CodeIdeError({
            operation: "debugStart",
            detail: `Program file not found: ${resolved.relativePath}`,
          }),
      });
      if (
        isUncPath(canonicalProgram) ||
        hasGitMetadataSegment(canonicalProgram) ||
        isHardDeniedSensitiveHostPath(canonicalProgram, sensitiveOptions) ||
        !isPathWithinCanonicalRoot(canonicalProgram, canonicalRoot) ||
        toWorkspaceRelativePath(canonicalRoot, canonicalProgram) === null
      ) {
        return yield* new CodeIdeError({
          operation: "debugStart",
          detail: `Program path resolves outside workspace root: ${resolved.relativePath}`,
        });
      }
      const stat = yield* Effect.tryPromise({
        try: () => NodeFSP.stat(canonicalProgram),
        catch: () =>
          new CodeIdeError({
            operation: "debugStart",
            detail: `Program file not found: ${resolved.relativePath}`,
          }),
      });
      if (!stat.isFile()) {
        return yield* new CodeIdeError({
          operation: "debugStart",
          detail: `Program path is not a regular file: ${resolved.relativePath}`,
        });
      }
      program = resolved.relativePath;
      absProgram = canonicalProgram;
    }

    const safeBreakpoints = yield* sanitizeBreakpoints(canonicalRoot, input.breakpoints);

    // Evict oldest stopped session or enforce active session cap
    for (const [id, existing] of sessions.entries()) {
      if (existing.snapshot().status === "stopped") {
        existing.dispose();
        sessions.delete(id);
      }
    }
    if (sessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey) {
        sessions.get(oldestKey)?.dispose();
        sessions.delete(oldestKey);
      }
    }

    const sessionId = `dbg-${NodeCrypto.randomUUID().slice(0, 8)}`;
    let session: ActiveDebugSession;
    if (input.runtime === "python") {
      const pyBin = yield* Effect.promise(() => findExecutable(["python3", "python"], platform));
      session = new PythonBdbDebugSession(
        sessionId,
        canonicalRoot,
        program,
        input.args ?? [],
        safeBreakpoints,
        pyBin,
      );
    } else {
      const nodeBin =
        (yield* Effect.promise(() => findExecutable(["node"], platform))) ?? process.execPath;
      session = new NodeCdpDebugSession(
        sessionId,
        canonicalRoot,
        program,
        absProgram,
        input.args ?? [],
        safeBreakpoints,
        nodeBin,
        input.attachPort,
      );
    }
    sessions.set(sessionId, session);
    return session.snapshot();
  });

  const requireSession = (sessionId: string) => {
    const session = sessions.get(sessionId);
    if (!session) {
      return Effect.fail(
        new CodeIdeError({
          operation: "debugSession",
          detail: `Debug session ${sessionId} not found.`,
        }),
      );
    }
    return Effect.succeed(session);
  };

  const control = Effect.fn("CodeDebugService.control")(function* (input: CodeDebugControlInput) {
    const session = yield* requireSession(input.sessionId);
    const snap = yield* Effect.promise(() => session.control(input.action));
    if (input.action === "stop") {
      sessions.delete(input.sessionId);
    }
    return snap;
  });

  const setBreakpoints = Effect.fn("CodeDebugService.setBreakpoints")(function* (
    input: CodeDebugSetBreakpointsInput,
  ) {
    const session = yield* requireSession(input.sessionId);
    const safeBreakpoints = yield* sanitizeBreakpoints(session.root, input.breakpoints);
    yield* Effect.promise(() => session.setBreakpoints(safeBreakpoints));
    return { ok: true as const };
  });

  const evaluate = Effect.fn("CodeDebugService.evaluate")(function* (
    input: CodeDebugEvaluateInput,
  ) {
    const session = yield* requireSession(input.sessionId);
    return yield* Effect.promise(() => session.evaluate(input.expression, input.callFrameId));
  });

  const getState = Effect.fn("CodeDebugService.getState")(function* (
    input: CodeDebugGetStateInput,
  ) {
    const session = yield* requireSession(input.sessionId);
    return session.snapshot();
  });

  const waitForState = Effect.fn("CodeDebugService.waitForState")(function* (input: {
    readonly sessionId: string;
    readonly predicate: (snapshot: CodeDebugSessionSnapshot) => boolean;
    readonly timeoutMs?: number;
  }) {
    const session = yield* requireSession(input.sessionId);
    return yield* Effect.promise(() => session.waitForState(input.predicate, input.timeoutMs));
  });

  return CodeDebugService.of({
    detectConfigs,
    start,
    control,
    setBreakpoints,
    evaluate,
    getState,
    waitForState,
  });
});

export const layer = Layer.effect(CodeDebugService, make);
