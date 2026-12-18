import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  FILL_PREVIEW_VIEWPORT,
  type EnvironmentId,
  type PreviewAutomationCloseResult,
  type PreviewAutomationOpenInput,
  type PreviewAutomationOpenResult,
  type PreviewAutomationRequest,
  type PreviewAutomationResizeInput,
  type PreviewAutomationResizeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationStatus,
  type PreviewCloseInput,
  type PreviewCloseResult,
  type PreviewHumanVerification,
  type PreviewListInput,
  type PreviewListResult,
  type PreviewOpenInput,
  type PreviewRenderedViewportSize,
  type PreviewResizeInput,
  type PreviewSessionSnapshot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolvePreviewViewport } from "@t3tools/shared/previewViewport";
import type { AtomRegistry } from "effect/unstable/reactivity";

import { resolveBrowserNavigationTarget } from "~/browser/browserTargetResolver";
import { runBrowserViewportMutation } from "~/browser/browserViewportActions";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { selectThreadPreviewMiniPlayer, usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import {
  applyPreviewServerSnapshot,
  beginPreviewSessionClose,
  readThreadPreviewState,
  reconcilePreviewServerSessions,
  updatePreviewServerSnapshot,
} from "~/previewStateStore";
import { previewEnvironment } from "~/state/preview";

import { closePreviewSession, reconcileLegacyPreviewClose } from "../closePreviewSession";
import { presentPreviewAutomationTab } from "../presentPreviewAutomationTab";
import {
  PreviewAutomationHumanVerificationHostError,
  PreviewAutomationTargetUnavailableError,
} from "../previewAutomationErrors";
import {
  runPreviewAutomationLifecycleMutation,
  runPreviewAutomationPostCloseRefresh,
} from "../previewAutomationLifecycleQueue";
import {
  previewAutomationOpenNeedsOverlay,
  previewPresentationNotice,
  shouldOpenPreviewMiniPlayer,
} from "../previewAutomationOpenReadiness";
import {
  findPreviewAutomationDomainTabs,
  previewAutomationDomainKey,
  resolvePreviewAutomationClosePlan,
  resolvePreviewAutomationOpenTab,
  skipHeldPreviewOpenTab,
} from "../previewAutomationTarget";
import { previewBridge } from "../previewBridge";
import { readPreviewDiagnostic } from "../previewDiagnosticDeadline";
import { getPreviewHumanVerification } from "../previewHumanVerification";
import {
  assertPreviewRuntimeCurrent,
  waitForNavigationReadiness,
} from "../previewNavigationReadiness";
import { shouldRollbackPreviewViewport } from "../previewViewportRollback";
import {
  currentStatus,
  raiseAtomCommandFailure,
  waitForDesktopOverlay,
  waitForPreviewPresentation,
  waitForRenderedViewport,
  type DesktopPreviewBridge,
} from "./runtimeHelpers";

export interface ReadyPreviewAutomationTab {
  readonly bridge: DesktopPreviewBridge;
  readonly tabId: string;
  readonly runtimeTabId: string;
}

export interface PreviewAutomationCommandRunners {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly listPreviews: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: PreviewListInput;
  }) => Promise<AtomCommandResult<PreviewListResult, unknown>>;
  readonly open: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: PreviewOpenInput;
  }) => Promise<AtomCommandResult<PreviewSessionSnapshot, unknown>>;
  readonly closePreview: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: PreviewCloseInput;
  }) => Promise<AtomCommandResult<PreviewCloseResult | undefined, unknown>>;
  readonly resize: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: PreviewResizeInput;
  }) => Promise<AtomCommandResult<PreviewSessionSnapshot, unknown>>;
}

export interface PreviewAutomationUnavailableTarget {
  readonly requestId: PreviewAutomationRequest["requestId"];
  readonly operation: PreviewAutomationRequest["operation"];
  readonly environmentId: EnvironmentId;
  readonly threadId: PreviewAutomationRequest["threadId"];
  readonly tabId: string | null;
  readonly bridgeAvailable: boolean;
}

export interface PreviewAutomationLifecycleContext {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly request: PreviewAutomationRequest;
  readonly effectiveRequestedTabId: string | undefined;
  readonly effectiveTargetTabId: string | undefined;
  readonly presentedHostedTabId: string | undefined;
  readonly unavailableTarget: PreviewAutomationUnavailableTarget;
  readonly tabState: { tabId: string | null };
  readonly commands: PreviewAutomationCommandRunners;
  readonly requireReadyTab: () => Promise<ReadyPreviewAutomationTab>;
  readonly inspectReadyTab: (
    ready: ReadyPreviewAutomationTab,
    options?: {
      readonly snapshot?: PreviewAutomationSnapshot | null;
      readonly force?: boolean;
    },
  ) => Promise<PreviewHumanVerification | null>;
}

export async function executeOpenOperation(
  ctx: PreviewAutomationLifecycleContext,
): Promise<PreviewAutomationOpenResult> {
  const {
    environmentId,
    threadRef,
    request,
    effectiveRequestedTabId,
    effectiveTargetTabId,
    presentedHostedTabId,
    unavailableTarget,
    tabState,
    commands,
    requireReadyTab,
    inspectReadyTab,
  } = ctx;

  return await runPreviewAutomationLifecycleMutation(threadRef, async () => {
    const input = request.input as PreviewAutomationOpenInput;
    const resolvedInputUrl = input.url
      ? resolveBrowserNavigationTarget(environmentId, {
          kind: "url",
          url: input.url,
        }).resolvedUrl
      : undefined;
    let state = readThreadPreviewState(threadRef);
    if (
      resolvedInputUrl &&
      effectiveRequestedTabId === undefined &&
      (input.reuseExistingTab ?? true)
    ) {
      const listTarget = {
        environmentId,
        input: { threadId: threadRef.threadId },
      } as const;
      commands.registry.refresh(previewEnvironment.list(listTarget));
      const listed = await commands.listPreviews(listTarget);
      if (listed._tag === "Failure") return raiseAtomCommandFailure(listed);
      reconcilePreviewServerSessions(threadRef, listed.value);
      state = readThreadPreviewState(threadRef);
      const matchingTabs = findPreviewAutomationDomainTabs(state, resolvedInputUrl);
      const domain = previewAutomationDomainKey(resolvedInputUrl);
      if (matchingTabs.length > 0 && domain) {
        const shouldOpen = input.open ?? input.show ?? true;
        return {
          outcome: "selection-required",
          requestedUrl: resolvedInputUrl,
          domain,
          matchingTabs: matchingTabs.map((match) => ({
            ...match,
            activeForUser: state.activeTabId === match.tabId,
            currentForAgent: effectiveTargetTabId === match.tabId,
            reuseCall: {
              tool: "preview_open",
              arguments: {
                tabId: match.tabId,
                url: resolvedInputUrl,
                open: shouldOpen,
              },
            },
          })),
          newTabCall: {
            tool: "preview_open",
            arguments: {
              url: resolvedInputUrl,
              reuseExistingTab: false,
              open: shouldOpen,
            },
          },
          message: `A tab for ${domain} is already open. Choose a tabId to reuse, or explicitly create a new tab only when separate state is necessary.`,
        } satisfies PreviewAutomationOpenResult;
      }
    } else {
      state = readThreadPreviewState(threadRef);
    }

    if (
      effectiveTargetTabId !== undefined &&
      !state.sessions[effectiveTargetTabId] &&
      !state.hostedSessions[effectiveTargetTabId]
    ) {
      tabState.tabId = effectiveTargetTabId;
      throw new PreviewAutomationTargetUnavailableError({
        ...unavailableTarget,
        tabId: tabState.tabId,
      });
    }

    let activeTabId = resolvePreviewAutomationOpenTab(
      state,
      effectiveTargetTabId,
      input.reuseExistingTab ?? true,
      tabState.tabId ?? undefined,
      presentedHostedTabId,
    );
    // Never reuse, by default, a tab the person has taken over:
    // navigating it would pull the page out from under them. A
    // named tab was already checked by the server.
    activeTabId = skipHeldPreviewOpenTab({
      tabNamedByCaller: request.tabIdExplicit === true,
      reuseTabId: activeTabId,
      sessions: state.sessions,
      nowMs: Date.now(),
    });
    let activeSnapshot = activeTabId
      ? (state.sessions[activeTabId] ??
        state.hostedSessions[activeTabId] ??
        state.snapshot ??
        undefined)
      : undefined;
    const reusedExistingTab = activeTabId !== null;
    tabState.tabId = activeTabId;
    if (!activeTabId) {
      const result = await commands.open({
        environmentId,
        input: {
          threadId: threadRef.threadId,
          ...(resolvedInputUrl ? { url: resolvedInputUrl } : {}),
        },
      });
      if (result._tag === "Failure") return raiseAtomCommandFailure(result);
      const snapshot = result.value;
      applyPreviewServerSnapshot(threadRef, snapshot);
      activeTabId = snapshot.tabId;
      activeSnapshot = snapshot;
      tabState.tabId = activeTabId;
    }
    const activeRuntimeTabId = previewRuntimeTabId(
      threadRef,
      readThreadPreviewState(threadRef).serverEpoch,
      activeTabId,
    );
    const shouldPresentPreview = shouldOpenPreviewMiniPlayer(input);
    if (shouldPresentPreview) {
      presentPreviewAutomationTab(threadRef, activeTabId);
    }
    if (activeSnapshot && previewAutomationOpenNeedsOverlay(input, activeSnapshot)) {
      await waitForDesktopOverlay(
        threadRef,
        request.requestId,
        activeTabId,
        activeRuntimeTabId,
        request.operation,
        request.timeoutMs,
      );
    }
    if (shouldPresentPreview) {
      // React commits the thread-bound surface asynchronously. Settle
      // briefly so active-thread opens report visible=true, without
      // turning a background thread's offscreen mini player into an
      // operation failure.
      await waitForPreviewPresentation(activeRuntimeTabId);
    }
    if (reusedExistingTab && resolvedInputUrl && previewBridge) {
      const verification = getPreviewHumanVerification(activeRuntimeTabId);
      if (verification) {
        throw new PreviewAutomationHumanVerificationHostError({
          requestId: request.requestId,
          operation: request.operation,
          environmentId,
          threadId: threadRef.threadId,
          tabId: activeTabId,
          verification,
        });
      }
      assertPreviewRuntimeCurrent(threadRef, activeTabId, activeRuntimeTabId, request);
      await previewBridge.navigate(activeRuntimeTabId, resolvedInputUrl);
      await waitForNavigationReadiness(
        threadRef,
        request.requestId,
        activeTabId,
        activeRuntimeTabId,
        request.operation,
        "load",
        request.timeoutMs,
      );
    }
    const ready = await requireReadyTab();
    const humanVerification = await readPreviewDiagnostic(
      () => inspectReadyTab(ready),
      getPreviewHumanVerification(ready.runtimeTabId),
    );
    const status = {
      ...(await currentStatus(threadRef, activeTabId)),
      humanVerification,
    } satisfies PreviewAutomationStatus;
    const presentationNotice = previewPresentationNotice({
      requestedPresentation: shouldPresentPreview,
      visible: status.visible,
    });
    return reusedExistingTab
      ? ({
          outcome: "reused",
          tabId: activeTabId,
          status,
          message: `Reused tab ${activeTabId}. This tab is owned by the thread; close it with preview_close when it becomes stale or no longer serves the current thread context.${presentationNotice}`,
        } satisfies PreviewAutomationOpenResult)
      : ({
          outcome: "created",
          tabId: activeTabId,
          status,
          message: `Created tab ${activeTabId}. Reuse it for this browsing concern and close it with preview_close when it is no longer needed.${presentationNotice}`,
          cleanup: {
            tool: "preview_close",
            arguments: { tabId: activeTabId },
          },
        } satisfies PreviewAutomationOpenResult);
  });
}

export async function executeCloseOperation(
  ctx: PreviewAutomationLifecycleContext,
): Promise<PreviewAutomationCloseResult> {
  const {
    environmentId,
    threadRef,
    request,
    effectiveTargetTabId,
    unavailableTarget,
    tabState,
    commands,
  } = ctx;

  return await runPreviewAutomationLifecycleMutation(threadRef, async () => {
    const closeTabId = effectiveTargetTabId;
    if (!closeTabId) {
      tabState.tabId = closeTabId ?? null;
      throw new PreviewAutomationTargetUnavailableError({
        ...unavailableTarget,
        tabId: tabState.tabId,
      });
    }

    const listTarget = {
      environmentId,
      input: { threadId: threadRef.threadId },
    } as const;
    // The local index for a background agent thread can lag behind
    // another client. Re-read the server under the lifecycle lock
    // before deciding what exists or whether a blank replacement is
    // newly created by this close.
    commands.registry.refresh(previewEnvironment.list(listTarget));
    const listed = await commands.listPreviews(listTarget);
    if (listed._tag === "Failure") return raiseAtomCommandFailure(listed);
    reconcilePreviewServerSessions(threadRef, listed.value);
    const state = readThreadPreviewState(threadRef);
    tabState.tabId = closeTabId;
    const closePlan = resolvePreviewAutomationClosePlan(state, closeTabId);
    if (closePlan.outcome === "already-closed") {
      if (state.hostedSessions[closeTabId]) {
        beginPreviewSessionClose(threadRef, closeTabId);
      }
      const activeTabId = closePlan.activeTabId;
      tabState.tabId = activeTabId;
      return {
        closedTabId: closeTabId,
        tabId: activeTabId,
        replacementCreated: false,
        message: activeTabId
          ? `${closeTabId} was already closed. Active tab is ${activeTabId}.`
          : `${closeTabId} was already closed.`,
      } satisfies PreviewAutomationCloseResult;
    }
    const closeRuntimeTabId = previewRuntimeTabId(threadRef, state.serverEpoch, closeTabId);
    const verification = getPreviewHumanVerification(closeRuntimeTabId);
    if (verification) {
      throw new PreviewAutomationHumanVerificationHostError({
        requestId: request.requestId,
        operation: request.operation,
        environmentId,
        threadId: threadRef.threadId,
        tabId: closeTabId,
        verification,
      });
    }
    const closingSnapshot = closePlan.snapshot;
    const previousSessionCount = closePlan.previousSessionCount;
    const miniPlayer = selectThreadPreviewMiniPlayer(
      usePreviewMiniPlayerStore.getState().byThreadKey,
      threadRef,
    );
    if (miniPlayer?.tabId === closeTabId) {
      usePreviewMiniPlayerStore.getState().close(threadRef);
    }
    const closed = await closePreviewSession({
      closePreview: commands.closePreview,
      snapshot: closingSnapshot,
      tabId: closeTabId,
      threadRef,
    });
    if (closed._tag === "Failure") return raiseAtomCommandFailure(closed);

    if (closed.value === undefined) {
      // An older server has committed the void-returning close. A
      // best-effort list supplies its survivor set. A failed refresh
      // cannot turn the committed close into a destructive retry.
      await runPreviewAutomationPostCloseRefresh(async () => {
        await reconcileLegacyPreviewClose({
          closeResult: closed.value,
          threadRef,
          listPreviews: async () => {
            commands.registry.refresh(previewEnvironment.list(listTarget));
            return await commands.listPreviews(listTarget);
          },
        });
      });
    }
    const nextState = readThreadPreviewState(threadRef);
    const nextTabId = nextState.snapshot?.tabId ?? null;
    const replacementCreated =
      previousSessionCount === 1 &&
      nextTabId !== null &&
      nextTabId !== closeTabId &&
      nextState.sessions[nextTabId]?.navStatus._tag === "Idle";
    tabState.tabId = nextTabId;
    return {
      closedTabId: closeTabId,
      tabId: nextTabId,
      replacementCreated,
      message: nextTabId
        ? `Closed ${closeTabId}. Active tab is ${nextTabId}.`
        : `Closed ${closeTabId}.`,
    } satisfies PreviewAutomationCloseResult;
  });
}

export async function executeResizeOperation(
  ctx: Pick<
    PreviewAutomationLifecycleContext,
    "environmentId" | "threadRef" | "request" | "commands" | "requireReadyTab"
  >,
): Promise<PreviewAutomationResizeResult> {
  const { environmentId, threadRef, request, commands, requireReadyTab } = ctx;
  const ready = await requireReadyTab();
  const input = request.input as PreviewAutomationResizeInput;
  const setting = resolvePreviewViewport(input);
  const applied = await runBrowserViewportMutation(ready.runtimeTabId, async () => {
    const operationState = assertPreviewRuntimeCurrent(
      threadRef,
      ready.tabId,
      ready.runtimeTabId,
      request,
    );
    const previousSetting = operationState.sessions[ready.tabId]?.viewport ?? FILL_PREVIEW_VIEWPORT;
    const result = await commands.resize({
      environmentId,
      input: {
        threadId: threadRef.threadId,
        tabId: ready.tabId,
        viewport: setting,
      },
    });
    if (result._tag === "Failure") {
      return raiseAtomCommandFailure(result);
    }
    updatePreviewServerSnapshot(threadRef, result.value);
    return {
      previousSetting,
      serverEpoch: operationState.serverEpoch,
    };
  });
  let viewport: PreviewRenderedViewportSize;
  try {
    viewport = await waitForRenderedViewport(
      threadRef,
      ready.tabId,
      ready.runtimeTabId,
      setting,
      input.timeoutMs ?? request.timeoutMs,
      {
        requestId: request.requestId,
        operation: request.operation,
        environmentId,
        threadId: threadRef.threadId,
      },
    );
  } catch (cause) {
    await runBrowserViewportMutation(ready.runtimeTabId, async () => {
      const latestState = readThreadPreviewState(threadRef);
      const latestSetting = latestState.sessions[ready.tabId]?.viewport ?? FILL_PREVIEW_VIEWPORT;
      if (
        shouldRollbackPreviewViewport(
          applied.previousSetting,
          setting,
          latestSetting,
          applied.serverEpoch,
          latestState.serverEpoch,
        )
      ) {
        const rollback = await commands.resize({
          environmentId,
          input: {
            threadId: threadRef.threadId,
            tabId: ready.tabId,
            viewport: applied.previousSetting,
          },
        });
        if (rollback._tag !== "Failure") {
          updatePreviewServerSnapshot(threadRef, rollback.value);
        }
      }
    });
    throw cause;
  }
  return {
    tabId: ready.tabId,
    setting,
    viewport,
  } satisfies PreviewAutomationResizeResult;
}
