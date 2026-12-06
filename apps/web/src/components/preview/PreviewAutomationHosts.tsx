"use client";

import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  PREVIEW_AUTOMATION_OPERATIONS,
  type EnvironmentId,
  type PreviewAutomationHost as PreviewAutomationHostState,
  type PreviewAutomationRequest,
} from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";

import { isDesktopOwnedConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { useLatestRef } from "~/hooks/useLatestRef";
import { useThreadShells } from "~/state/entities";
import {
  useEnvironmentHttpBaseUrl,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { executePreviewAutomationRequest } from "./automationHosts/executePreviewAutomationRequest";
import {
  applyCredentialVaultCommand,
  renewPreviewAutomationForeground,
} from "./automationHosts/runtimeHelpers";
import { usePreviewMediaStreaming } from "./automationHosts/usePreviewMediaStreaming";
import { createPreviewAutomationClientId } from "./previewAutomationClientId";
import { createPreviewAutomationRequestConsumerAtom } from "./previewAutomationRequestConsumer";
import {
  isExclusiveAgentBrowserProfile,
  previewAutomationBrowserProfileRoot,
} from "./previewAutomationThreadTarget";
import { previewBridge } from "./previewBridge";
import { canEncodeRemoteFrames } from "./remoteFrames/remoteFrameEncoder";
import { canPublishPreviewMedia } from "./remoteMedia/previewMediaHost";
import { canCaptureTabAudio } from "./tabAudioStreamer";

export function PreviewAutomationHosts() {
  const { environments } = useEnvironments();
  if (!isElectron || !previewBridge?.automation) return null;
  return (
    <>
      {/*
       * Host lifetime follows the desktop runtime's environment connections,
       * not the routed thread. This keeps background threads automatable and
       * lets the subscription runtime own reconnects for every saved target.
       */}
      {environments
        .filter((environment) => isDesktopOwnedConnectionTarget(environment.entry.target))
        .map((environment) => (
          <PreviewAutomationHost
            key={environment.environmentId}
            environmentId={environment.environmentId}
          />
        ))}
    </>
  );
}

function PreviewAutomationHost(props: { readonly environmentId: EnvironmentId }) {
  // Navigation resolves localhost against the prepared connection. Own that
  // subscription for the host's lifetime: Settings and background threads may
  // have no chat/asset consumer keeping the lazy connection atom populated.
  const httpBaseUrl = useEnvironmentHttpBaseUrl(props.environmentId);
  return httpBaseUrl === null ? null : <ConnectedPreviewAutomationHost {...props} />;
}

function ConnectedPreviewAutomationHost(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const threadShells = useThreadShells();
  const browserProfiles = useMemo(
    () =>
      Object.fromEntries(
        threadShells
          .filter((shell) => shell.environmentId === environmentId)
          .map((shell) => [
            shell.id,
            {
              profileRootThreadId: previewAutomationBrowserProfileRoot(
                shell.id,
                shell.browserProfileThreadId,
              ),
              exclusiveAgentBrowser: isExclusiveAgentBrowserProfile(
                shell.projectId,
                shell.browserProfileThreadId,
              ),
            },
          ]),
      ),
    [environmentId, threadShells],
  );
  const registry = useContext(RegistryContext);
  const [automationClientId] = useState(createPreviewAutomationClientId);
  // The primary connection is this desktop's own backend, so an environment
  // reached that way lives on this machine — and a guest rendered here uses the
  // browser profile the person sitting at it signed in with. Every other target
  // is somebody else's machine over the network.
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentLocal = primaryEnvironmentId === environmentId;
  // Saved passwords live in this desktop's vault, so only the host for this
  // machine's own environment offers to change them for other devices.
  const manageCredentials = environmentLocal && previewBridge?.credentials !== undefined;
  // This window renders tabs, so it can capture their sound for listeners on
  // other devices.
  const streamsTabAudio = previewBridge?.getTabAudioSource !== undefined && canCaptureTabAudio();
  // It can also push pictures of the tabs remote viewers watch, instead of
  // being polled for snapshots.
  const streamsRemoteFrames = previewBridge?.remoteFrames !== undefined && canEncodeRemoteFrames();
  const streamsPreviewMedia =
    previewBridge?.getTabVideoSource !== undefined &&
    previewBridge?.onTabVideoSourceChanged !== undefined &&
    canPublishPreviewMedia();
  const initialAutomationHost = useMemo<PreviewAutomationHostState>(
    () => ({
      clientId: automationClientId,
      environmentId,
      supportedOperations: [...PREVIEW_AUTOMATION_OPERATIONS],
      environmentLocal,
      ...(manageCredentials ? { manageCredentials } : {}),
      ...(streamsTabAudio ? { streamsTabAudio } : {}),
      ...(streamsRemoteFrames ? { streamsRemoteFrames } : {}),
      ...(streamsPreviewMedia ? { streamsPreviewMedia } : {}),
    }),
    [
      automationClientId,
      environmentId,
      environmentLocal,
      manageCredentials,
      streamsTabAudio,
      streamsRemoteFrames,
      streamsPreviewMedia,
    ],
  );
  const automationRequestsAtom = previewEnvironment.automationRequests({
    environmentId,
    input: initialAutomationHost,
  });
  const listPreviews = useAtomQueryRunner(previewEnvironment.list, {
    reportFailure: false,
  });
  const open = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const closePreview = useAtomCommand(previewEnvironment.close, {
    reportFailure: false,
  });
  const resize = useAtomCommand(previewEnvironment.resize, {
    reportFailure: false,
  });
  const respondToAutomation = useAtomCommand(
    previewEnvironment.respondToAutomation,
    "preview automation response",
  );
  const respondToAutomationRef = useLatestRef(respondToAutomation);
  const focusAutomationHost = useAtomCommand(
    previewEnvironment.focusAutomationHost,
    "preview automation host focus",
  );
  const [automationConnectionAtom] = useState(() => Atom.make<string | null>(null));
  const automationConnectionId = useAtomValue(automationConnectionAtom);

  const { handleAudioDemand, handleFrameDemand, handleMediaDemand } = usePreviewMediaStreaming({
    environmentId,
    automationClientId,
    automationConnectionId,
    browserProfiles,
    streamsTabAudio,
    streamsRemoteFrames,
    streamsPreviewMedia,
    registry,
  });

  const handleRequest = useCallback(
    (request: PreviewAutomationRequest): Promise<unknown> =>
      executePreviewAutomationRequest({
        environmentId,
        request,
        browserProfiles,
        commands: {
          registry,
          listPreviews,
          open,
          closePreview,
          resize,
        },
      }),
    [browserProfiles, closePreview, environmentId, listPreviews, open, registry, resize],
  );
  const [requestHandlerAtom] = useState(() => Atom.make({ handle: handleRequest }));
  const setRequestHandler = useAtomSet(requestHandlerAtom);
  useEffect(() => {
    setRequestHandler({ handle: handleRequest });
  }, [handleRequest, setRequestHandler]);

  const automationRequestConsumerAtom = useMemo(
    () =>
      createPreviewAutomationRequestConsumerAtom({
        requestsAtom: automationRequestsAtom,
        clientId: automationClientId,
        connectionAtom: automationConnectionAtom,
        environmentId,
        requestHandlerAtom,
        ...(manageCredentials ? { handleCredentialVault: applyCredentialVaultCommand } : {}),
        handleAudioDemand,
        handleFrameDemand,
        handleMediaDemand,
        renewAutomationForeground: renewPreviewAutomationForeground,
        respond: (response) =>
          respondToAutomationRef.current({
            environmentId,
            input: response,
          }),
        label: `preview:automation-host:${environmentId}:${automationClientId}`,
      }),
    [
      automationClientId,
      automationConnectionAtom,
      automationRequestsAtom,
      requestHandlerAtom,
      environmentId,
      manageCredentials,
      handleAudioDemand,
      handleFrameDemand,
      handleMediaDemand,
    ],
  );
  useAtomValue(automationRequestConsumerAtom);

  useEffect(() => {
    const report = () => {
      if (!automationConnectionId) return;
      void focusAutomationHost({
        environmentId,
        input: {
          clientId: automationClientId,
          environmentId,
          connectionId: automationConnectionId,
          focused: document.hasFocus(),
        },
      });
    };
    report();
    window.addEventListener("focus", report);
    window.addEventListener("blur", report);
    return () => {
      window.removeEventListener("focus", report);
      window.removeEventListener("blur", report);
    };
  }, [automationClientId, automationConnectionId, environmentId, focusAutomationHost]);

  return null;
}
