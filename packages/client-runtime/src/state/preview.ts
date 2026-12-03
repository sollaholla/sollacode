import { WS_METHODS } from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import { Atom } from "effect/unstable/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export const previewAutomationHostFocusConcurrencyKey = (value: {
  readonly environmentId: string;
  readonly input: {
    readonly clientId: string;
    readonly connectionId: string;
  };
}): string => JSON.stringify([value.environmentId, value.input.clientId, value.input.connectionId]);

export function createPreviewEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const lifecycleScheduler = createAtomCommandScheduler();
  const statusScheduler = createAtomCommandScheduler();
  const automationScheduler = createAtomCommandScheduler();
  const credentialScheduler = createAtomCommandScheduler();
  // Saved-password changes relay to one desktop's vault; applying them in
  // order keeps a delete from overtaking the save it follows.
  const credentialChangeConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId }: { environmentId: string }) => environmentId,
  };
  const lifecycleConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: string; input: { threadId: string } }) =>
      JSON.stringify([environmentId, input.threadId]),
  };
  return {
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:preview:list",
      tag: WS_METHODS.previewList,
      staleTimeMs: 5_000,
    }),
    events: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:preview:events",
      tag: WS_METHODS.subscribePreviewEvents,
    }),
    discoveredServers: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:preview:discovered-servers",
      tag: WS_METHODS.subscribeDiscoveredLocalServers,
    }),
    stopLocalServer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:stop-local-server",
      tag: WS_METHODS.previewStopLocalServer,
    }),
    automationRequests: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:preview:automation-requests",
      tag: WS_METHODS.previewAutomationConnect,
      // Automation requests are commands, not cached query data. Dispose the
      // stream immediately with its owner so stale requests cannot replay when
      // a thread remounts and the server can clear disconnected hosts promptly.
      idleTtlMs: 0,
    }),
    open: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:open",
      tag: WS_METHODS.previewOpen,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    navigate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:navigate",
      tag: WS_METHODS.previewNavigate,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    resize: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:resize",
      tag: WS_METHODS.previewResize,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    refresh: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:refresh",
      tag: WS_METHODS.previewRefresh,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    close: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:close",
      tag: WS_METHODS.previewClose,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    remoteSnapshot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:remote-snapshot",
      tag: WS_METHODS.previewRemoteSnapshot,
      scheduler: statusScheduler,
      concurrency: {
        mode: "latest",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.tabId]),
      },
    }),
    mediaWatch: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:preview:media-watch",
      tag: WS_METHODS.previewMediaWatch,
      idleTtlMs: 0,
    }),
    mediaTicket: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:media-ticket",
      tag: WS_METHODS.previewMediaTicket,
    }),
    hostMediaTicket: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:host-media-ticket",
      tag: WS_METHODS.previewHostMediaTicket,
    }),
    // One element per arrival batch: a keyframe and the patches drawn over it
    // must all be applied, in order, and a stream atom keeps only its newest
    // value. The server sends the next batch only after this one arrived, so
    // a slow link gets fewer, newer pictures instead of a backlog.
    remoteFrames: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:preview:remote-frames",
      tag: WS_METHODS.previewRemoteFrames,
      idleTtlMs: 0,
      transform: (stream) => Stream.chunks(stream),
    }),
    // In capture order: a patch drawn before the picture it changes is garbage.
    remoteFramePublish: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:remote-frame-publish",
      tag: WS_METHODS.previewRemoteFramePublish,
      scheduler: automationScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.tabId]),
      },
    }),
    // One element per arrival batch, never just the batch's last: a stream
    // atom keeps only the newest value, and audio needs every packet.
    tabAudio: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:preview:tab-audio",
      tag: WS_METHODS.previewTabAudioWatch,
      idleTtlMs: 0,
      transform: (stream) => Stream.chunks(stream),
    }),
    tabAudioReport: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:tab-audio-report",
      tag: WS_METHODS.previewTabAudioReport,
      scheduler: statusScheduler,
      concurrency: {
        mode: "latest",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.tabId]),
      },
    }),
    // In capture order: a later batch overtaking an earlier one would play
    // the sound out of order.
    tabAudioPublish: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:tab-audio-publish",
      tag: WS_METHODS.previewTabAudioPublish,
      scheduler: automationScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.tabId]),
      },
    }),
    remoteInput: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:remote-input",
      tag: WS_METHODS.previewRemoteInput,
      scheduler: automationScheduler,
      // Input must arrive in gesture order and never be coalesced: "latest"
      // would silently drop the first of two quick taps.
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.tabId]),
      },
    }),
    reportActivity: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:report-activity",
      tag: WS_METHODS.previewReportActivity,
      scheduler: statusScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.tabId]),
      },
    }),
    reportStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:report-status",
      tag: WS_METHODS.previewReportStatus,
      scheduler: statusScheduler,
      concurrency: {
        mode: "latest",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.tabId]),
      },
    }),
    respondToAutomation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:automation-respond",
      tag: WS_METHODS.previewAutomationRespond,
      scheduler: automationScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.connectionId, input.requestId]),
      },
    }),
    focusAutomationHost: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:automation-focus-host",
      tag: WS_METHODS.previewAutomationFocusHost,
      scheduler: automationScheduler,
      concurrency: {
        mode: "latest",
        key: previewAutomationHostFocusConcurrencyKey,
      },
    }),
    listCredentials: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:credentials-list",
      tag: WS_METHODS.previewCredentialsList,
      scheduler: credentialScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
    }),
    saveCredential: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:credentials-save",
      tag: WS_METHODS.previewCredentialsSave,
      scheduler: credentialScheduler,
      concurrency: credentialChangeConcurrency,
    }),
    removeCredential: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:credentials-remove",
      tag: WS_METHODS.previewCredentialsRemove,
      scheduler: credentialScheduler,
      concurrency: credentialChangeConcurrency,
    }),
    accountsSnapshot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:accounts-snapshot",
      tag: WS_METHODS.previewAccountsSnapshot,
      scheduler: credentialScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
    }),
    accountsSignOut: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:accounts-sign-out",
      tag: WS_METHODS.previewAccountsSignOut,
      scheduler: credentialScheduler,
      concurrency: credentialChangeConcurrency,
    }),
    accountsLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:accounts-link",
      tag: WS_METHODS.previewAccountsLink,
      scheduler: credentialScheduler,
      concurrency: credentialChangeConcurrency,
    }),
    passkeysSnapshot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:passkeys-snapshot",
      tag: WS_METHODS.previewPasskeysSnapshot,
      scheduler: credentialScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
    }),
    passkeysSetSite: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:passkeys-set-site",
      tag: WS_METHODS.previewPasskeysSetSite,
      scheduler: credentialScheduler,
      concurrency: credentialChangeConcurrency,
    }),
    passkeysRemove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:passkeys-remove",
      tag: WS_METHODS.previewPasskeysRemove,
      scheduler: credentialScheduler,
      concurrency: credentialChangeConcurrency,
    }),
  };
}
