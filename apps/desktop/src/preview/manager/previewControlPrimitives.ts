import {
  hasGitMetadataSegment,
  isPathWithinCanonicalRoot,
  isUncPath,
  normalizeContainmentPath,
} from "@t3tools/shared/fileView";
import { webContents } from "electron";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Metric from "effect/Metric";
import type * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { PreviewActivityConsumer, type PreviewActivityLeases } from "../ActivityLeases.ts";
import {
  PreviewArtifactPathOutsideDirectoryError,
  PreviewOperationError,
} from "../PreviewErrors.ts";
import { armUserInputHold, isUserInputStorm } from "../userInputHold.ts";
import {
  encodeUnknownJson,
  previewActivityLeasesCurrent,
  type FrameCaptureConsumer,
  type FrameCaptureSession,
  type PlaywrightExecutionContext,
  type PreviewMutableState,
  type PreviewOperationContext,
} from "./previewHelpers.ts";

/**
 * A guest can be torn down at any suspension point: the user closes a tab,
 * switches threads, the renderer crashes, or we remount the webview. Calling
 * into a destroyed WebContents is a use-after-free in the browser process,
 * not a catchable exception — it takes the whole app down with SIGSEGV at
 * 0x10 on CrBrowserMain (seen on 0.1.332 and again on 0.1.399, both moments
 * after an agent woke the guest fleet at once). Every native call in this
 * manager routes through the helpers below and names the WebContents it targets,
 * so the liveness check belongs here rather than at each of the call sites.
 */
export const isWebContentsGone = (errorContext: PreviewOperationContext): boolean => {
  const webContentsId = errorContext.webContentsId;
  if (webContentsId === undefined) return false;
  const target = webContents.fromId(webContentsId);
  return target === undefined || target === null || target.isDestroyed();
};

export const webContentsGoneError = (errorContext: PreviewOperationContext) =>
  new PreviewOperationError({
    ...errorContext,
    cause: new Error(
      `WebContents ${String(errorContext.webContentsId)} was destroyed before ${errorContext.operation}`,
    ),
  });

export const attempt = <A>(errorContext: PreviewOperationContext, evaluate: () => A) =>
  Effect.suspend(() =>
    isWebContentsGone(errorContext)
      ? Effect.fail(webContentsGoneError(errorContext))
      : Effect.try({
          try: evaluate,
          catch: (cause) => new PreviewOperationError({ ...errorContext, cause }),
        }),
  );

export const attemptPromise = <A>(
  errorContext: PreviewOperationContext,
  evaluate: () => PromiseLike<A>,
) =>
  Effect.suspend(() =>
    isWebContentsGone(errorContext)
      ? Effect.fail(webContentsGoneError(errorContext))
      : Effect.tryPromise({
          try: evaluate,
          catch: (cause) => new PreviewOperationError({ ...errorContext, cause }),
        }),
  );

export const attemptPromiseWithin = <A>(
  errorContext: PreviewOperationContext,
  evaluate: () => PromiseLike<A>,
  timeoutMs: number,
) =>
  attemptPromise(errorContext, () => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return new Promise<A>((resolve, reject) => {
      const onTimeout = () => reject(timeout.reason);
      timeout.addEventListener("abort", onTimeout, { once: true });
      try {
        Promise.resolve(evaluate()).then(
          (value) => {
            timeout.removeEventListener("abort", onTimeout);
            resolve(value);
          },
          (cause) => {
            timeout.removeEventListener("abort", onTimeout);
            reject(cause);
          },
        );
      } catch (cause) {
        timeout.removeEventListener("abort", onTimeout);
        reject(cause);
      }
    });
  });

export const encodeJson = (errorContext: PreviewOperationContext, value: unknown) =>
  encodeUnknownJson(value).pipe(
    Effect.mapError((cause) => new PreviewOperationError({ ...errorContext, cause })),
  );

export const nextCounter = (ref: Ref.Ref<number>) =>
  Ref.modify(ref, (value) => [value, value + 1] as const);

export const replaceMap = <K, V>(
  source: ReadonlyMap<K, V>,
  update: (copy: Map<K, V>) => void,
): ReadonlyMap<K, V> => {
  const copy = new Map(source);
  update(copy);
  return copy;
};

export const deliverEvent = (
  eventKind:
    | "state-change"
    | "recording-frame"
    | "remote-frame"
    | "pointer-event"
    | "new-tab-request"
    | "video-source-change",
  tabId: string,
  delivery: () => Effect.Effect<void>,
) =>
  Effect.suspend(delivery).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.failCause(cause)
        : Effect.logWarning("Desktop preview event listener failed.", {
            eventKind,
            tabId,
            cause,
          }),
    ),
  );

export interface PreviewControlPrimitivesDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Effect.Success<typeof Path.Path>;
  readonly resolvedArtifactDirectory: string;
  readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, E>;
  readonly mutable: PreviewMutableState;
  readonly activityLeases: PreviewActivityLeases;
  readonly frameCaptureSessionsRef: SynchronizedRef.SynchronizedRef<
    ReadonlyMap<string, FrameCaptureSession>
  >;
  readonly playwrightExecutionContexts: Map<string, PlaywrightExecutionContext>;
  readonly playwrightExecutionContextGenerations: Map<string, number>;
  readonly tabLifecycleLocks: Map<
    string,
    { readonly semaphore: Semaphore.Semaphore; users: number }
  >;
}

export function makePreviewControlPrimitives(deps: PreviewControlPrimitivesDeps) {
  const {
    fileSystem,
    path,
    resolvedArtifactDirectory,
    runFork,
    mutable,
    activityLeases,
    frameCaptureSessionsRef,
    playwrightExecutionContexts,
    playwrightExecutionContextGenerations,
    tabLifecycleLocks,
  } = deps;

  /**
   * The hold's memory of the user's input: the timestamp the deferral reads,
   * which observer armed it, and the repeat/storm rules that decide whether an
   * event counts (see userInputHold.ts).
   *
   * Records the input; true when it counted (moved the hold's timestamp).
   */
  const noteUserInput = (source: string, atMs: number, repeat = false): boolean => {
    const next = armUserInputHold(mutable.userInputHold, { source, atMs, repeat });
    const counted = next.armCount !== mutable.userInputHold.armCount;
    const previousObservedAt = mutable.userInputHold.sources.get(source)?.recentAtMs.at(-1) ?? atMs;
    if (
      isUserInputStorm(next, source, atMs) &&
      !isUserInputStorm(mutable.userInputHold, source, previousObservedAt)
    ) {
      // One record on crossing the sustained-rate threshold, never per input.
      // The observer family and repeat flag contain no typed text or key code.
      runFork(
        Effect.logWarning(
          "Preview input observer has sustained activity; protection remains active.",
          {
            observer: source.split(":")[0],
            repeat,
            observedInputs: next.armCount,
            origin: "unresolved",
          },
        ),
      );
    }
    mutable.userInputHold = next;
    return counted;
  };

  const recordActivityLeaseMetrics = Effect.fn("PreviewManager.recordActivityLeaseMetrics")(
    function* () {
      const snapshot = activityLeases.snapshot();
      for (const consumer of Object.values(PreviewActivityConsumer)) {
        yield* Metric.update(
          Metric.withAttributes(previewActivityLeasesCurrent, [["consumer", consumer]]),
          snapshot.byConsumer.get(consumer) ?? 0,
        );
      }
    },
  );

  const invalidatePlaywrightExecutionContext = (tabId: string, webContentsId?: number): void => {
    const current = playwrightExecutionContexts.get(tabId);
    if (webContentsId !== undefined && current && current.webContentsId !== webContentsId) return;
    playwrightExecutionContexts.delete(tabId);
    playwrightExecutionContextGenerations.set(
      tabId,
      (playwrightExecutionContextGenerations.get(tabId) ?? 0) + 1,
    );
  };

  const invalidateDestroyedPlaywrightExecutionContext = (
    tabId: string,
    webContentsId: number,
    executionContextId: unknown,
  ): void => {
    const current = playwrightExecutionContexts.get(tabId);
    if (
      !current ||
      current.webContentsId !== webContentsId ||
      current.executionContextId !== executionContextId
    ) {
      return;
    }
    invalidatePlaywrightExecutionContext(tabId, webContentsId);
  };

  const withTabLifecycleLock = <A, E, R>(
    tabId: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const lifecycle = tabLifecycleLocks.get(tabId) ?? {
        semaphore: Semaphore.makeUnsafe(1),
        users: 0,
      };
      lifecycle.users += 1;
      tabLifecycleLocks.set(tabId, lifecycle);
      return lifecycle.semaphore.withPermit(effect).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lifecycle.users -= 1;
            if (lifecycle.users === 0 && tabLifecycleLocks.get(tabId) === lifecycle) {
              tabLifecycleLocks.delete(tabId);
            }
          }),
        ),
      );
    });

  const stopFrameCapture = Effect.fn("PreviewManager.stopFrameCapture")(function* (
    tabId: string,
    consumer: FrameCaptureConsumer,
  ) {
    const captureScope = yield* SynchronizedRef.modify(frameCaptureSessionsRef, (sessions) => {
      const current = sessions.get(tabId);
      if (!current || !current.consumers.has(consumer)) {
        return [undefined, sessions] as const;
      }
      const consumers = new Set(current.consumers);
      consumers.delete(consumer);
      if (consumers.size > 0) {
        return [
          undefined,
          replaceMap(sessions, (copy) => {
            copy.set(tabId, { ...current, consumers });
          }),
        ] as const;
      }
      return [
        current.scope,
        replaceMap(sessions, (copy) => {
          copy.delete(tabId);
        }),
      ] as const;
    });
    if (captureScope) {
      yield* Scope.close(captureScope, Exit.void).pipe(Effect.ignore);
    }
    activityLeases.release(tabId, `frame-capture:${consumer}`);
    yield* recordActivityLeaseMetrics();
  });

  const resolveArtifactPath = (
    artifactPath: string,
    options?: { readonly requireRegularFile?: boolean },
  ) =>
    Effect.gen(function* () {
      const outsideError = () =>
        new PreviewArtifactPathOutsideDirectoryError({
          artifactPath,
          artifactDirectory: resolvedArtifactDirectory,
        });
      if (
        artifactPath.includes("\0") ||
        isUncPath(artifactPath) ||
        hasGitMetadataSegment(artifactPath) ||
        !path.isAbsolute(artifactPath)
      ) {
        return yield* outsideError();
      }
      const resolvedPath = path.resolve(artifactPath);
      const canonicalArtifactDir = yield* fileSystem
        .realPath(resolvedArtifactDirectory)
        .pipe(Effect.orElseSucceed(() => resolvedArtifactDirectory));
      const canonicalPath = yield* fileSystem
        .realPath(resolvedPath)
        .pipe(Effect.mapError(() => outsideError()));
      if (
        isUncPath(canonicalArtifactDir) ||
        isUncPath(canonicalPath) ||
        hasGitMetadataSegment(canonicalPath) ||
        normalizeContainmentPath(canonicalPath) ===
          normalizeContainmentPath(canonicalArtifactDir) ||
        !isPathWithinCanonicalRoot(canonicalPath, canonicalArtifactDir)
      ) {
        return yield* outsideError();
      }
      if (options?.requireRegularFile) {
        const info = yield* fileSystem
          .stat(canonicalPath)
          .pipe(Effect.mapError(() => outsideError()));
        if (info.type !== "File") {
          return yield* outsideError();
        }
      }
      return canonicalPath;
    });

  return {
    isWebContentsGone,
    webContentsGoneError,
    attempt,
    attemptPromise,
    attemptPromiseWithin,
    encodeJson,
    nextCounter,
    replaceMap,
    deliverEvent,
    noteUserInput,
    recordActivityLeaseMetrics,
    invalidatePlaywrightExecutionContext,
    invalidateDestroyedPlaywrightExecutionContext,
    withTabLifecycleLock,
    stopFrameCapture,
    resolveArtifactPath,
  };
}
