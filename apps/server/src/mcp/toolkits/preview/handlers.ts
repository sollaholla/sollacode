// @effect-diagnostics nodeBuiltinImport:off
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import {
  getSharedRequestContext,
  getLiveSharedTurn,
} from "../../../provider/sharedConversationRegistry.ts";
import { noteVisualProgress, visualEvidence } from "../../../provider/sharedVisualProgress.ts";
import * as Option from "effect/Option";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { normalizePreviewPressKey } from "@t3tools/shared/preview";
import {
  PREVIEW_EVALUATE_SAVE_MAX_BYTES,
  PreviewAutomationSaveRefusedError,
  PreviewAutomationUploadRefusedError,
  type PreviewAutomationEvaluateInput,
  type PreviewAutomationUploadInput,
} from "@t3tools/contracts";
import type {
  PreviewAutomationCloseResult,
  PreviewAutomationCredentialFillResult,
  PreviewAutomationCredentialListResult,
  PreviewAutomationOperation,
  PreviewAutomationOpenInput,
  PreviewAutomationOpenResult,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationRecordingStatus,
  PreviewAutomationResizeResult,
  PreviewAutomationSetColorSchemeResult,
  PreviewAutomationSnapshot,
  PreviewAutomationWaitForDownloadResult,
  PreviewAutomationStatus,
  PreviewAutomationSelectOptionResult,
  PreviewAutomationUploadResult,
  PreviewTabId,
} from "@t3tools/contracts";

import * as ServerConfig from "../../../config.ts";
import { agentAttachmentRoots } from "../../../messages/messagesAttachments.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { resolveCanonicalSensitiveHostOptions } from "../../../sensitiveHostOptions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { resolveOwningThreadId } from "../../owningThread.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import {
  evaluationFileContents,
  realRoots,
  resolveSaveTarget,
  resolveUploadSource,
  SaveTargetRefused,
  UploadSourceRefused,
  writeEvaluatedFile,
} from "./savedEvaluation.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit, PreviewToolkit } from "./tools.ts";

export function normalizePreviewOpenInput(
  input: PreviewAutomationOpenInput,
): PreviewAutomationOpenInput {
  const open = input.open ?? input.show ?? true;
  return {
    ...input,
    open,
    show: open,
    reuseExistingTab: input.reuseExistingTab ?? true,
  };
}

const invoke = Effect.fn("PreviewToolkit.invoke")(function* <A>(
  operation: PreviewAutomationOperation,
  input: unknown,
  timeoutMs?: number,
  tabId?: PreviewTabId,
): Effect.fn.Return<
  A,
  import("@t3tools/contracts").PreviewAutomationError,
  McpInvocationContext.McpInvocationContext | PreviewAutomationBroker.PreviewAutomationBroker
> {
  const scope = yield* McpInvocationContext.requireMcpCapability("preview");
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  return yield* broker.invoke<A>({
    scope,
    operation,
    input,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(tabId === undefined ? {} : { tabId }),
  });
});

export const invokeTargeted = <A>(
  operation: PreviewAutomationOperation,
  input: {
    readonly tabId?: PreviewTabId | undefined;
    readonly [key: string]: unknown;
  },
  timeoutMs?: number,
) => {
  const { tabId, ...operationInput } = input;
  return invoke<A>(operation, operationInput, timeoutMs, tabId);
};

/**
 * The most one tool call may wait before answering.
 *
 * The MCP client gives a tool call 60s (the SDK default; the bridge client
 * uses the same), then reports "Request timed out" to the model and discards
 * the result the desktop goes on to produce. `preview_wait_for_download`
 * defaulted to 120s and `preview_wait_for` allowed 60s, so a long wait could
 * only ever end as that error -- live 2026-09-03 a download wait ran the full
 * minute on the desktop and the model received "MCP error -32001". A long
 * wait is served in slices instead: each call returns inside the budget, and
 * a result that ran out with nothing to report says to call again.
 */
export const PREVIEW_WAIT_SLICE_MS = 50_000;

export function boundedPreviewWaitMs(requested: number | undefined, fallback: number): number {
  const wanted = requested ?? fallback;
  return Math.min(Math.max(1, Math.floor(wanted)), PREVIEW_WAIT_SLICE_MS);
}

/**
 * The folders `preview_evaluate` may save into for the calling chat.
 *
 * Full-access non-plan chats may write into their project folder (not the
 * shared folder every agent lives under), worktree or agent folder, and temp
 * folder. Read-only `plan` chats and approval-gated chats may only write into
 * the temp folder so `saveTo` never bypasses workspace edit approvals.
 */
export const saveRootsForThisChat = Effect.fn("PreviewToolkit.saveRootsForThisChat")(function* () {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const projection = yield* ProjectionSnapshotQuery;
  const config = yield* ServerConfig.ServerConfig;
  const workspaceFolders: Array<string> = [];
  const thread = yield* projection
    .getThreadShellById(invocation.threadId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  const workspaceWriteAllowed =
    Option.isSome(thread) &&
    thread.value.runtimeMode === "full-access" &&
    thread.value.interactionMode !== "plan";
  if (Option.isSome(thread)) {
    if (thread.value.worktreePath !== null) workspaceFolders.push(thread.value.worktreePath);
    const project = yield* projection
      .getProjectShellById(thread.value.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(project) && !isAgentsProjectId(project.value.id)) {
      workspaceFolders.push(project.value.workspaceRoot);
    }
  }
  const [resolvedWorkspaceFolders, attachmentRoots] = yield* Effect.promise(() =>
    Promise.all([
      realRoots(workspaceFolders),
      agentAttachmentRoots({
        agentsWorkspaceDir: config.agentsWorkspaceDir,
        agentThreadId: workspaceWriteAllowed ? invocation.threadId : null,
      }),
    ]),
  );
  return {
    roots: workspaceWriteAllowed
      ? [...new Set([...resolvedWorkspaceFolders, ...attachmentRoots])]
      : [...new Set(attachmentRoots)],
    deniedRoots: workspaceWriteAllowed ? [] : resolvedWorkspaceFolders,
    workspaceWriteAllowed,
  };
});

/**
 * The folders `preview_upload` may read from for the calling chat: its
 * project folder, worktree, agent folder, browser downloads folder, and temp
 * folder (plus its connected parent thread's roots when called from a side chat).
 */
const uploadRootsForThisChat = Effect.fn("PreviewToolkit.uploadRootsForThisChat")(function* () {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const projection = yield* ProjectionSnapshotQuery;
  const config = yield* ServerConfig.ServerConfig;
  const owningThreadId = yield* resolveOwningThreadId(invocation.threadId);
  const threadIds =
    owningThreadId === invocation.threadId
      ? [invocation.threadId]
      : [invocation.threadId, owningThreadId];
  const folders: Array<string> = [];
  for (const threadId of threadIds) {
    const thread = yield* projection
      .getThreadShellById(threadId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(thread)) {
      if (thread.value.worktreePath !== null) folders.push(thread.value.worktreePath);
      if (typeof thread.value.projectId === "string" && thread.value.projectId.length > 0) {
        const project = yield* projection
          .getProjectShellById(thread.value.projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(project) && !isAgentsProjectId(project.value.id)) {
          folders.push(project.value.workspaceRoot);
        }
      }
    }
  }
  const rawBrowserDownloadsDir = NodePath.join(config.stateDir, "browser-artifacts", "downloads");
  const [resolvedFolders, browserDownloadsRoots, ...attachmentRootLists] = yield* Effect.promise(
    () =>
      Promise.all([
        realRoots(folders),
        realRoots([rawBrowserDownloadsDir]),
        ...threadIds.map((agentThreadId) =>
          agentAttachmentRoots({
            agentsWorkspaceDir: config.agentsWorkspaceDir,
            agentThreadId,
          }),
        ),
      ]),
  );
  const roots = [
    ...new Set([...resolvedFolders, ...browserDownloadsRoots, ...attachmentRootLists.flat()]),
  ];
  return {
    roots,
    browserDownloadsDir: browserDownloadsRoots[0],
  };
});

/** Validates every upload path against authorized roots and sensitive host paths before invoking desktop CDP. */
const uploadAuthorizedFiles = Effect.fn("PreviewToolkit.uploadAuthorizedFiles")(function* (
  input: PreviewAutomationUploadInput,
) {
  const [{ roots, browserDownloadsDir }, sensitiveHostOptions] = yield* Effect.all([
    uploadRootsForThisChat(),
    resolveCanonicalSensitiveHostOptions(),
  ]);
  const platform = yield* HostProcessPlatform;
  const caseInsensitive = platform === "win32" || platform === "darwin";
  const resolvedPaths = yield* Effect.forEach(input.paths, (requestedPath) =>
    Effect.tryPromise({
      try: () =>
        resolveUploadSource(requestedPath, roots, {
          sensitiveHostOptions,
          browserDownloadsDir,
          caseInsensitive,
        }),
      catch: (cause) =>
        new PreviewAutomationUploadRefusedError({
          path: requestedPath,
          reason: cause instanceof UploadSourceRefused ? cause.message : describeFailure(cause),
        }),
    }),
  );
  return yield* invokeTargeted<PreviewAutomationUploadResult>(
    "upload",
    { ...input, paths: resolvedPaths },
    input.timeoutMs,
  );
});

const describeFailure = (cause: unknown): string =>
  cause instanceof Error && cause.message.length > 0 ? cause.message : String(cause);

/** `preview_evaluate` with `saveTo`: checks the path, evaluates, re-checks, writes the file. */
export const evaluateToFile = Effect.fn("PreviewToolkit.evaluateToFile")(function* (
  input: PreviewAutomationEvaluateInput,
  saveTo: string,
) {
  const refused = (reason: string) =>
    new PreviewAutomationSaveRefusedError({ path: saveTo, reason });
  const [{ roots, deniedRoots, workspaceWriteAllowed }, sensitiveHostOptions] = yield* Effect.all([
    saveRootsForThisChat(),
    resolveCanonicalSensitiveHostOptions(),
  ]);
  const platform = yield* HostProcessPlatform;
  const caseInsensitive = platform === "win32" || platform === "darwin";
  const saveOptions = {
    sensitiveHostOptions,
    caseInsensitive,
    ...(deniedRoots.length > 0 ? { deniedRoots } : {}),
    ...(workspaceWriteAllowed
      ? {}
      : {
          outsideRootsReason:
            "this chat is in plan mode or not in full-access mode, so preview_evaluate(saveTo) can only write inside the temp folder.",
        }),
  };
  // Before evaluating, so a refused path never runs the page's code.
  yield* Effect.tryPromise({
    try: () => resolveSaveTarget(saveTo, roots, saveOptions),
    catch: (cause) =>
      refused(cause instanceof SaveTargetRefused ? cause.message : describeFailure(cause)),
  });
  const result = yield* invokeTargeted<unknown>("evaluate", input);
  const file = evaluationFileContents(result);
  if (file.bytes.length === 0) {
    return yield* refused("the expression returned nothing to save.");
  }
  if (file.bytes.length > PREVIEW_EVALUATE_SAVE_MAX_BYTES) {
    return yield* refused(
      `the result is ${Math.ceil(file.bytes.length / (1024 * 1024))} MB; the limit is ${PREVIEW_EVALUATE_SAVE_MAX_BYTES / (1024 * 1024)} MB.`,
    );
  }
  // Re-validate canonical containment after async CDP evaluation and write without following a leaf symlink.
  const target = yield* Effect.tryPromise({
    try: () => writeEvaluatedFile(saveTo, roots, file.bytes, saveOptions),
    catch: (cause) =>
      refused(cause instanceof SaveTargetRefused ? cause.message : describeFailure(cause)),
  });
  return { savedTo: target, bytes: file.bytes.length, contentType: file.contentType };
});

const DOWNLOAD_WAIT_DEFAULT_MS = 120_000;
const PAGE_WAIT_DEFAULT_MS = 15_000;

const handlers = {
  preview_status: (input) => invokeTargeted<PreviewAutomationStatus>("status", input ?? {}),
  preview_open: (input) =>
    invokeTargeted<PreviewAutomationOpenResult>("open", normalizePreviewOpenInput(input)),
  preview_navigate: (input) =>
    invokeTargeted<PreviewAutomationStatus>("navigate", input, input.timeoutMs),
  preview_resize: (input) =>
    invokeTargeted<PreviewAutomationResizeResult>("resize", input, input.timeoutMs),
  preview_set_appearance: (input) =>
    invokeTargeted<PreviewAutomationSetColorSchemeResult>("setColorScheme", input),
  preview_snapshot: (input) =>
    Effect.gen(function* () {
      const { threadId } = yield* McpInvocationContext.McpInvocationContext;
      const turn = getLiveSharedTurn(threadId)?.turnId;
      const snapshot = yield* invokeTargeted<PreviewAutomationSnapshot>("snapshot", input ?? {});
      if (
        turn &&
        snapshot.screenshot?.data &&
        !snapshot.humanVerification &&
        /^(?:file:|https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])[:/])/i.test(snapshot.url)
      ) {
        const record = getSharedRequestContext(threadId, turn);
        if (record && visualEvidence(record))
          noteVisualProgress(threadId, turn, "observed", yield* Clock.currentTimeMillis);
      }
      return snapshot;
    }),
  preview_click: (input) =>
    invokeTargeted<void>("click", input, input.timeoutMs).pipe(Effect.as({})),
  preview_drag: (input) => invokeTargeted<void>("drag", input, input.timeoutMs).pipe(Effect.as({})),
  preview_type: (input) => invokeTargeted<void>("type", input, input.timeoutMs).pipe(Effect.as({})),
  preview_credentials: (input) =>
    invokeTargeted<PreviewAutomationCredentialListResult>("credentialList", input ?? {}),
  preview_fill_credential: (input) =>
    invokeTargeted<PreviewAutomationCredentialFillResult>("credentialFill", input, input.timeoutMs),
  preview_upload: (input) => uploadAuthorizedFiles(input),
  preview_select_option: (input) =>
    invokeTargeted<PreviewAutomationSelectOptionResult>("selectOption", input, input.timeoutMs),
  preview_press: (input) => {
    const key = normalizePreviewPressKey(input.key);
    return invokeTargeted<void>("press", key === input.key ? input : { ...input, key }).pipe(
      Effect.as({}),
    );
  },
  preview_scroll: (input) => invokeTargeted<void>("scroll", input).pipe(Effect.as({})),
  preview_evaluate: (input) =>
    input.saveTo === undefined
      ? invokeTargeted<unknown>("evaluate", input).pipe(Effect.map((result) => result ?? null))
      : evaluateToFile(input, input.saveTo),
  preview_wait_for: (input) => {
    const timeoutMs = boundedPreviewWaitMs(input.timeoutMs, PAGE_WAIT_DEFAULT_MS);
    return invokeTargeted<void>("waitFor", { ...input, timeoutMs }, timeoutMs).pipe(Effect.as({}));
  },
  preview_wait_for_download: (input) => {
    const wanted = input.timeoutMs ?? DOWNLOAD_WAIT_DEFAULT_MS;
    const timeoutMs = boundedPreviewWaitMs(input.timeoutMs, DOWNLOAD_WAIT_DEFAULT_MS);
    return invokeTargeted<PreviewAutomationWaitForDownloadResult>(
      "waitForDownload",
      { ...input, timeoutMs },
      timeoutMs,
    ).pipe(
      Effect.map((result) =>
        wanted > timeoutMs && result.outcome === "none" && result.message === undefined
          ? {
              ...result,
              message: `Waited ${Math.round(timeoutMs / 1000)}s of the ${Math.round(wanted / 1000)}s requested with no download and no approval prompt yet. Call preview_wait_for_download again to keep waiting.`,
            }
          : result,
      ),
    );
  },
  preview_close: (input) => invokeTargeted<PreviewAutomationCloseResult>("close", input),
  preview_recording_start: (input) =>
    invokeTargeted<PreviewAutomationRecordingStatus>("recordingStart", input ?? {}),
  preview_recording_stop: (input) =>
    invokeTargeted<PreviewAutomationRecordingArtifact>("recordingStop", input ?? {}),
} satisfies Parameters<typeof PreviewToolkit.toLayer>[0];

const { preview_snapshot, ...standardHandlers } = handlers;

export const PreviewStandardToolkitHandlersLive = PreviewStandardToolkit.toLayer(standardHandlers);

export const PreviewSnapshotToolkitHandlersLive = PreviewSnapshotToolkit.toLayer({
  preview_snapshot,
});
