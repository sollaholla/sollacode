import type {
  EnvironmentId,
  PreviewAutomationNavigateInput,
  PreviewAutomationRequest,
  PreviewAutomationSetColorSchemeInput,
  PreviewAutomationSetColorSchemeResult,
  PreviewAutomationSnapshot,
  PreviewAutomationStatus,
  PreviewAutomationWaitForDownloadResult,
  ScopedThreadRef,
} from "@t3tools/contracts";

import { useBrowserPointerStore } from "~/browser/browserPointerStore";
import {
  readActiveBrowserRecordingTargets,
  startBrowserRecording,
  stopBrowserRecording,
} from "~/browser/browserRecording";
import { resolveBrowserRecordingStopTarget } from "~/browser/browserRecordingScope";
import { useBrowserSurfaceStore } from "~/browser/browserSurfaceStore";
import { resolveBrowserNavigationTarget } from "~/browser/browserTargetResolver";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import {
  readActivePreviewSessions,
  readThreadPreviewState,
  reconcilePreviewServerSessions,
} from "~/previewStateStore";
import { previewEnvironment } from "~/state/preview";

import { agentPointerFraction } from "../agentBrowserCursorLogic";
import {
  PreviewAutomationForeignAgentTabHostError,
  PreviewAutomationHumanVerificationHostError,
  PreviewAutomationOperationError,
  PreviewAutomationRecordingNotActiveError,
  PreviewAutomationTargetUnavailableError,
  PreviewAutomationUserInControlHostError,
} from "../previewAutomationErrors";
import {
  needsPreviewAutomationSessionSync,
  refusesImplicitActionOnHeldTab,
} from "../previewAutomationTarget";
import {
  resolvePreviewAutomationThreadTarget,
  type PreviewAutomationThreadProfile,
} from "../previewAutomationThreadTarget";
import { previewBridge } from "../previewBridge";
import { readPreviewDiagnostic } from "../previewDiagnosticDeadline";
import {
  answerPreviewDownloadApproval,
  type PreviewDownloadApprovalDecision,
} from "../PreviewDownloadApprovalPrompt";
import {
  getPreviewHumanVerification,
  inspectPreviewHumanVerification,
  reinspectPreviewHumanVerificationForAutomation,
} from "../previewHumanVerification";
import {
  assertPreviewRuntimeCurrent,
  waitForNavigationReadiness,
} from "../previewNavigationReadiness";
import { remoteSavedLogins } from "../remoteFrames/remoteFramePageState";
import {
  executeCloseOperation,
  executeOpenOperation,
  executeResizeOperation,
  type PreviewAutomationCommandRunners,
  type ReadyPreviewAutomationTab,
} from "./lifecycleOperations";
import {
  currentStatus,
  isRemoteViewSnapshotInput,
  raiseAtomCommandFailure,
  raisePreviewAutomationHostError,
  waitForDesktopOverlay,
} from "./runtimeHelpers";

export interface ExecutePreviewAutomationRequestParams {
  readonly environmentId: EnvironmentId;
  readonly request: PreviewAutomationRequest;
  readonly browserProfiles: Readonly<Record<string, PreviewAutomationThreadProfile>>;
  readonly commands: PreviewAutomationCommandRunners;
}

export async function executePreviewAutomationRequest({
  environmentId,
  request,
  browserProfiles,
  commands,
}: ExecutePreviewAutomationRequestParams): Promise<unknown> {
  const requestThreadRef: ScopedThreadRef = {
    environmentId,
    threadId: request.threadId,
  };
  const target = resolvePreviewAutomationThreadTarget({
    environmentId,
    requestThreadRef,
    requestedTabId: request.tabId,
    tabIdExplicit: request.tabIdExplicit,
    previewByThreadKey: readActivePreviewSessions(),
    presentationsByRuntimeTabId: useBrowserSurfaceStore.getState().byTabId,
    profiles: browserProfiles,
  });
  const threadRef = target.threadRef;
  const tabState: { tabId: string | null } = {
    tabId: target.tabId ?? target.foreignAgentTabId ?? null,
  };
  try {
    if (target.foreignAgentTabId !== undefined) {
      throw new PreviewAutomationForeignAgentTabHostError({
        requestId: request.requestId,
        operation: request.operation,
        environmentId,
        threadId: requestThreadRef.threadId,
        tabId: target.foreignAgentTabId,
      });
    }
    let state = readThreadPreviewState(threadRef);
    const needsSessionSync = needsPreviewAutomationSessionSync(state, target.tabId);
    if (needsSessionSync) {
      const listTarget = {
        environmentId,
        input: { threadId: threadRef.threadId },
      } as const;
      commands.registry.refresh(previewEnvironment.list(listTarget));
      const result = await commands.listPreviews(listTarget);
      if (result._tag === "Failure") {
        return raiseAtomCommandFailure(result);
      }
      reconcilePreviewServerSessions(threadRef, result.value);
      state = readThreadPreviewState(threadRef);
    }
    // Simulator streams live in `hostedSessions` so Electron mounts their
    // viewer webview, but implicit browser automation must never target or
    // navigate a simulator tab — including when a broker reuse hint
    // (`tabIdExplicit === false`) points to a simulator session. Explicit
    // `request.tabId` requests (such as remote frames/input for a simulator
    // viewer) still resolve via `target.tabId`.
    const implicitSimulatorHint =
      request.tabId !== undefined &&
      request.tabIdExplicit === false &&
      (state.sessions[request.tabId] ?? state.hostedSessions[request.tabId])?.simulator !==
        undefined;
    const effectiveRequestedTabId = implicitSimulatorHint ? undefined : request.tabId;
    const effectiveTargetTabId =
      implicitSimulatorHint && target.tabId === request.tabId ? undefined : target.tabId;
    const browserHostedTabIds = Object.values(state.hostedSessions)
      .filter((session) => session.simulator === undefined)
      .map((session) => session.tabId);
    const presentedHostedTabId = browserHostedTabIds.findLast((hostedTabId) => {
      const runtimeTabId = previewRuntimeTabId(threadRef, state.serverEpoch, hostedTabId);
      return useBrowserSurfaceStore.getState().byTabId[runtimeTabId]?.visible;
    });
    const defaultSnapshotTabId =
      state.snapshot?.simulator === undefined ? state.snapshot?.tabId : undefined;
    // A caller that NAMED a tab gets that tab or nothing. The chain below
    // exists for requests that named none, but it used to run whenever the
    // named tab could not be resolved — quietly answering with the last
    // hosted tab instead. On a phone that surfaced as one tab's title over
    // a completely different page, which was not even in that thread's tab
    // strip (reported 2026-08-31). Resolving to null here raises
    // PreviewAutomationTargetUnavailableError, which is the honest answer.
    tabState.tabId =
      effectiveRequestedTabId === undefined
        ? (effectiveTargetTabId ??
          defaultSnapshotTabId ??
          presentedHostedTabId ??
          browserHostedTabIds.at(-1) ??
          null)
        : (effectiveTargetTabId ?? null);
    const unavailableTarget = {
      requestId: request.requestId,
      operation: request.operation,
      environmentId,
      threadId: threadRef.threadId,
      tabId: tabState.tabId,
      bridgeAvailable: Boolean(previewBridge),
    };
    // The server refuses page actions on a tab the person has taken over,
    // but a request that named no tab is only resolved to one here. Only
    // agents send those (a remote viewer always names its tab), so refuse
    // the same way. `open` instead skips a held tab and opens a new one.
    const heldTarget = tabState.tabId ? state.sessions[tabState.tabId] : undefined;
    if (
      heldTarget !== undefined &&
      refusesImplicitActionOnHeldTab({
        requestedTabId: effectiveRequestedTabId,
        operation: request.operation,
        target: heldTarget,
        nowMs: Date.now(),
      })
    ) {
      throw new PreviewAutomationUserInControlHostError({
        requestId: request.requestId,
        operation: request.operation,
        environmentId,
        threadId: threadRef.threadId,
        tabId: heldTarget.tabId,
        ...(heldTarget.userControlUntil === undefined
          ? {}
          : { userControlUntil: heldTarget.userControlUntil }),
      });
    }
    const requireReadyTab = async (): Promise<ReadyPreviewAutomationTab> => {
      const bridge = previewBridge;
      const readyTabId = tabState.tabId;
      if (!bridge || !readyTabId) {
        throw new PreviewAutomationTargetUnavailableError(unavailableTarget);
      }
      const readyState = readThreadPreviewState(threadRef);
      const runtimeTabId = previewRuntimeTabId(threadRef, readyState.serverEpoch, readyTabId);
      await waitForDesktopOverlay(
        threadRef,
        request.requestId,
        readyTabId,
        runtimeTabId,
        request.operation,
        request.timeoutMs,
      );
      return {
        bridge,
        tabId: readyTabId,
        runtimeTabId,
      };
    };
    const inspectReadyTab = async (
      ready: ReadyPreviewAutomationTab,
      options: {
        readonly snapshot?: PreviewAutomationSnapshot | null;
        readonly force?: boolean;
      } = {},
    ) =>
      await inspectPreviewHumanVerification({
        runtimeTabId: ready.runtimeTabId,
        evaluate: (expression) =>
          ready.bridge.automation.evaluate(ready.runtimeTabId, {
            expression,
            awaitPromise: true,
            returnByValue: true,
          }),
        ...options,
      });
    const requireAutomatableTab = async () => {
      const ready = await requireReadyTab();
      // A latched tab is looked at again before it is refused: the user
      // may have completed the challenge since, and nothing else clears
      // the latch on their behalf.
      const verification = await reinspectPreviewHumanVerificationForAutomation({
        runtimeTabId: ready.runtimeTabId,
        evaluate: (expression) =>
          ready.bridge.automation.evaluate(ready.runtimeTabId, {
            expression,
            awaitPromise: true,
            returnByValue: true,
          }),
      }).catch(() => getPreviewHumanVerification(ready.runtimeTabId));
      if (verification) {
        throw new PreviewAutomationHumanVerificationHostError({
          requestId: request.requestId,
          operation: request.operation,
          environmentId,
          threadId: threadRef.threadId,
          tabId: ready.tabId,
          verification,
        });
      }
      return ready;
    };
    const inspectAfterAction = async (ready: ReadyPreviewAutomationTab) => {
      try {
        await inspectReadyTab(ready);
      } catch {
        // Challenge inspection is diagnostic. The page action already
        // completed, so a transient guest replacement cannot rewrite its
        // result; the next status/snapshot will inspect again.
      }
    };
    switch (request.operation) {
      case "status": {
        const status = await currentStatus(threadRef, tabState.tabId);
        try {
          const ready = await requireReadyTab();
          const humanVerification = await inspectReadyTab(ready);
          return { ...status, humanVerification } satisfies PreviewAutomationStatus;
        } catch {
          return status;
        }
      }
      case "open": {
        return await executeOpenOperation({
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
        });
      }
      case "close": {
        return await executeCloseOperation({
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
        });
      }
      case "navigate": {
        const ready = await requireAutomatableTab();
        const input = request.input as PreviewAutomationNavigateInput;
        const resolution = resolveBrowserNavigationTarget(
          environmentId,
          input.target ?? {
            kind: "url",
            url: input.url!,
          },
        );
        await ready.bridge.navigate(ready.runtimeTabId, resolution.resolvedUrl);
        await waitForNavigationReadiness(
          threadRef,
          request.requestId,
          ready.tabId,
          ready.runtimeTabId,
          request.operation,
          input.readiness ?? "load",
          input.timeoutMs ?? request.timeoutMs,
        );
        const humanVerification = await readPreviewDiagnostic(
          () => inspectReadyTab(ready),
          getPreviewHumanVerification(ready.runtimeTabId),
        );
        return {
          ...(await currentStatus(threadRef, ready.tabId)),
          humanVerification,
        } satisfies PreviewAutomationStatus;
      }
      case "resize": {
        return await executeResizeOperation({
          environmentId,
          threadRef,
          request,
          commands,
          requireReadyTab,
        });
      }
      case "setColorScheme": {
        const ready = await requireReadyTab();
        const input = request.input as PreviewAutomationSetColorSchemeInput;
        await ready.bridge.setColorScheme(ready.runtimeTabId, input.colorScheme);
        return {
          tabId: ready.tabId,
          colorScheme: input.colorScheme,
        } satisfies PreviewAutomationSetColorSchemeResult;
      }
      case "snapshot": {
        const ready = await requireReadyTab();
        if (isRemoteViewSnapshotInput(request.input) && request.input.thumbnail === true) {
          const snapshot = await ready.bridge.automation.snapshot(ready.runtimeTabId, true);
          return { ...snapshot, tabId: ready.tabId } satisfies PreviewAutomationSnapshot;
        }
        const snapshot = await ready.bridge.automation.snapshot(ready.runtimeTabId);
        const humanVerification = await inspectReadyTab(ready, { snapshot }).catch(() =>
          getPreviewHumanVerification(ready.runtimeTabId),
        );
        // A remote viewer draws the agent's cursor over the frame; agents
        // never ask for it, so their snapshots stay unchanged.
        const agentPointer = isRemoteViewSnapshotInput(request.input)
          ? agentPointerFraction(useBrowserPointerStore.getState().byTabId[ready.runtimeTabId])
          : null;
        const savedLogins = isRemoteViewSnapshotInput(request.input)
          ? remoteSavedLogins(
              readThreadPreviewState(threadRef).desktopByTabId[ready.tabId]?.accountPrompts,
              snapshot.url,
            )
          : [];
        return {
          ...snapshot,
          tabId: ready.tabId,
          humanVerification,
          ...(agentPointer ? { agentPointer } : {}),
          ...(savedLogins.length ? { savedLogins } : {}),
        } satisfies PreviewAutomationSnapshot;
      }
      case "click": {
        const ready = await requireAutomatableTab();
        const result = await ready.bridge.automation.click(
          ready.runtimeTabId,
          request.input as Parameters<typeof ready.bridge.automation.click>[1],
          request.expiresAt,
          ...(request.remoteUserInput ? [true as const] : []),
        );
        await inspectAfterAction(ready);
        return result;
      }
      case "drag": {
        const ready = await requireAutomatableTab();
        const result = await ready.bridge.automation.drag(
          ready.runtimeTabId,
          request.input as Parameters<typeof ready.bridge.automation.drag>[1],
          request.expiresAt,
          ...(request.remoteUserInput ? [true as const] : []),
        );
        await inspectAfterAction(ready);
        return result;
      }
      case "contextMenu": {
        // Remote viewers only: the result is the menu the viewer draws.
        const ready = await requireAutomatableTab();
        const result = await ready.bridge.automation.contextMenu(
          ready.runtimeTabId,
          request.input as Parameters<typeof ready.bridge.automation.contextMenu>[1],
          request.expiresAt,
          ...(request.remoteUserInput ? [true as const] : []),
        );
        await inspectAfterAction(ready);
        return result;
      }
      case "type": {
        const ready = await requireAutomatableTab();
        const result = await ready.bridge.automation.type(
          ready.runtimeTabId,
          request.input as Parameters<typeof ready.bridge.automation.type>[1],
          request.expiresAt,
          ...(request.remoteUserInput ? [true as const] : []),
        );
        await inspectAfterAction(ready);
        return result;
      }
      case "credentialList": {
        const ready = await requireReadyTab();
        return {
          credentials: await ready.bridge.credentials.listForTab(ready.runtimeTabId),
        };
      }
      case "credentialFill": {
        const ready = await requireAutomatableTab();
        const result = await ready.bridge.credentials.fill(
          ready.runtimeTabId,
          request.input as Parameters<typeof ready.bridge.credentials.fill>[1],
          request.expiresAt,
        );
        await inspectAfterAction(ready);
        return result;
      }
      case "upload": {
        const ready = await requireAutomatableTab();
        const result = await ready.bridge.automation.upload(
          ready.runtimeTabId,
          request.input as Parameters<typeof ready.bridge.automation.upload>[1],
        );
        await inspectAfterAction(ready);
        return result;
      }
      case "selectOption": {
        const ready = await requireAutomatableTab();
        const result = await ready.bridge.automation.selectOption(
          ready.runtimeTabId,
          request.input as Parameters<typeof ready.bridge.automation.selectOption>[1],
        );
        await inspectAfterAction(ready);
        return result;
      }
      case "press": {
        const ready = await requireAutomatableTab();
        const result = await ready.bridge.automation.press(
          ready.runtimeTabId,
          request.input as Parameters<typeof ready.bridge.automation.press>[1],
          request.expiresAt,
          ...(request.remoteUserInput ? [true as const] : []),
        );
        await inspectAfterAction(ready);
        return result;
      }
      case "answerDownloadApproval": {
        // Answers a card the desktop is already holding, so it needs no
        // automatable tab, no viewport and no post-action snapshot — the
        // remote client is standing in for the person at the machine.
        const input = request.input as {
          readonly approvalId: string;
          readonly decision: PreviewDownloadApprovalDecision;
        };
        await answerPreviewDownloadApproval(input.approvalId, input.decision);
        return null;
      }
      case "fillSavedLogin": {
        const ready = await requireReadyTab();
        assertPreviewRuntimeCurrent(threadRef, ready.tabId, ready.runtimeTabId, request);
        if (Date.now() >= request.expiresAt) {
          throw new Error("The saved-login request expired. Try again.");
        }
        const { promptId } = request.input as { readonly promptId: string };
        await ready.bridge.accounts.answerPrompt(promptId, "accept", ready.runtimeTabId);
        return null;
      }
      case "scroll": {
        const ready = await requireAutomatableTab();
        const result = await ready.bridge.automation.scroll(
          ready.runtimeTabId,
          request.input as Parameters<typeof ready.bridge.automation.scroll>[1],
        );
        await inspectAfterAction(ready);
        return result;
      }
      case "evaluate": {
        const ready = await requireAutomatableTab();
        const result = await ready.bridge.automation.evaluate(
          ready.runtimeTabId,
          request.input as Parameters<typeof ready.bridge.automation.evaluate>[1],
        );
        await inspectAfterAction(ready);
        return result;
      }
      case "waitFor": {
        const ready = await requireAutomatableTab();
        const result = await ready.bridge.automation.waitFor(
          ready.runtimeTabId,
          request.input as Parameters<typeof ready.bridge.automation.waitFor>[1],
        );
        await inspectAfterAction(ready);
        return result;
      }
      case "waitForDownload": {
        const ready = await requireAutomatableTab();
        // No inspectAfterAction: this wait can sit for minutes on a person
        // answering the download card, and re-inspecting the page after it
        // tells the caller nothing it asked for.
        const result = await ready.bridge.automation.waitForDownload(
          ready.runtimeTabId,
          request.input as Parameters<typeof ready.bridge.automation.waitForDownload>[1],
        );
        return {
          ...result,
          tabId: ready.tabId,
        } satisfies PreviewAutomationWaitForDownloadResult;
      }
      case "recordingStart": {
        const ready = await requireReadyTab();
        const startedAt = await startBrowserRecording(ready.runtimeTabId, threadRef, ready.tabId);
        return {
          tabId: ready.tabId,
          recording: true,
          startedAt,
        };
      }
      case "recordingStop": {
        const activeRecordings = readActiveBrowserRecordingTargets(threadRef);
        const activeTabIds = new Set(activeRecordings.map((recording) => recording.serverTabId));
        const stopTabId = resolveBrowserRecordingStopTarget(
          activeTabIds,
          tabState.tabId,
          effectiveTargetTabId,
        );
        tabState.tabId = stopTabId ?? tabState.tabId;
        const stopRuntimeTabId =
          activeRecordings.find((recording) => recording.serverTabId === stopTabId)?.runtimeTabId ??
          null;
        const artifact = stopRuntimeTabId ? await stopBrowserRecording(stopRuntimeTabId) : null;
        if (!artifact || !stopTabId) {
          return raisePreviewAutomationHostError(
            new PreviewAutomationRecordingNotActiveError({
              requestId: request.requestId,
              environmentId,
              threadId: threadRef.threadId,
              tabId: tabState.tabId,
            }),
          );
        }
        return { ...artifact, tabId: stopTabId };
      }
    }
  } catch (cause) {
    throw PreviewAutomationOperationError.fromCause({
      requestId: request.requestId,
      operation: request.operation,
      environmentId,
      threadId: threadRef.threadId,
      tabId: tabState.tabId,
      cause,
    });
  }
}
