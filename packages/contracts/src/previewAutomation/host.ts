import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import {
  PreviewAgentPointer,
  PreviewMediaDemand,
  PreviewRemoteFrameDemand,
  PreviewRemoteSavedLogins,
  PreviewTabAudioTarget,
  PreviewTabId,
} from "../preview.ts";
import { PreviewCredentialVaultRequest } from "./credentials.ts";
import {
  PreviewAutomationOperation,
  PreviewDownload,
  PreviewDownloadApproval,
  PreviewHumanVerification,
} from "./status.ts";

const PreviewDownloadList = Schema.Array(PreviewDownload);

export const PreviewAutomationElement = Schema.Struct({
  tag: Schema.String,
  role: Schema.NullOr(Schema.String),
  name: Schema.String,
  selector: Schema.String,
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  /**
   * What the control currently holds. Without it a snapshot says a field
   * exists but not what is in it, so an agent cannot tell a form it already
   * filled from an empty one.
   */
  value: Schema.optional(Schema.String),
  /** Present for checkboxes and radios. */
  checked: Schema.optional(Schema.Boolean),
  /**
   * Present for a `<select>`. Its options are otherwise unreachable: they
   * render in a native menu that no screenshot or DOM query can see, and
   * flattening them into `name` loses which one is selected and what each is
   * worth. Pair with the `selectOption` operation.
   */
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({
        label: Schema.String,
        value: Schema.String,
        selected: Schema.Boolean,
      }),
    ),
  ),
});
export type PreviewAutomationElement = typeof PreviewAutomationElement.Type;

export const PreviewAutomationConsoleEntry = Schema.Struct({
  level: Schema.String,
  text: Schema.String,
  timestamp: Schema.String,
  source: Schema.optional(Schema.String),
});
export type PreviewAutomationConsoleEntry = typeof PreviewAutomationConsoleEntry.Type;

export const PreviewAutomationNetworkEntry = Schema.Struct({
  url: Schema.String,
  method: Schema.String,
  status: Schema.NullOr(Schema.Number),
  failed: Schema.Boolean,
  errorText: Schema.optional(Schema.String),
  /** True when Cloudflare marked an HTML response as a Challenge Page. */
  cfMitigated: Schema.optional(Schema.Boolean),
  timestamp: Schema.String,
});
export type PreviewAutomationNetworkEntry = typeof PreviewAutomationNetworkEntry.Type;

export const PreviewAutomationActionEvent = Schema.Struct({
  id: Schema.String,
  action: Schema.String,
  status: Schema.Literals(["running", "succeeded", "failed", "interrupted"]),
  startedAt: Schema.String,
  completedAt: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});
export type PreviewAutomationActionEvent = typeof PreviewAutomationActionEvent.Type;

export const PreviewAutomationSnapshot = Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  loading: Schema.Boolean,
  visibleText: Schema.String,
  /**
   * `pdf` when Chromium is showing a PDF viewer (empty DOM text). Optional for
   * hosts that only report HTML pages.
   */
  documentKind: Schema.optional(Schema.Literals(["page", "pdf"])),
  interactiveElements: Schema.Array(PreviewAutomationElement),
  accessibilityTree: Schema.Unknown,
  consoleEntries: Schema.Array(PreviewAutomationConsoleEntry),
  networkEntries: Schema.Array(PreviewAutomationNetworkEntry),
  actionTimeline: Schema.Array(PreviewAutomationActionEvent),
  /**
   * Files this browser finished downloading, newest first. Optional for
   * compatibility with hosts predating automatic downloads.
   */
  downloads: Schema.optional(PreviewDownloadList),
  /**
   * Downloads this browser is holding for the user's approval.
   *
   * Without this a held download is indistinguishable from a failed one, and
   * an agent that cannot tell the difference just fetches again — the same
   * mistake the `downloads` field above exists to prevent.
   */
  pendingDownloadApprovals: Schema.optional(Schema.Array(PreviewDownloadApproval)),
  savedLogins: Schema.optional(PreviewRemoteSavedLogins),
  /**
   * Which tab this snapshot was actually taken of.
   *
   * The host resolves a target through a fallback chain, so a request naming
   * one tab could be answered with another and nothing downstream could tell:
   * the snapshot carried only url/title, and the remote capture echoed the
   * REQUESTED id back. A phone then showed one tab's title over another tab's
   * picture (observed 2026-08-31: a Suno tab rendering an unrelated page that
   * was not even in that thread's tab strip). Optional for hosts predating it.
   */
  tabId: Schema.optional(PreviewTabId),
  /**
   * Absent when every capture strategy failed.
   *
   * A picture is one field of a snapshot, and losing it must not cost the
   * caller the URL, text, accessibility tree and everything else that was
   * gathered fine — an agent handed a bare failure cannot tell a broken page
   * from a broken tool, so it retries forever.
   */
  screenshot: Schema.optional(
    Schema.Struct({
      mimeType: Schema.Literal("image/jpeg"),
      data: Schema.String,
      width: Schema.Int,
      height: Schema.Int,
    }),
  ),
  /** Why there is no screenshot, when there is none. */
  screenshotError: Schema.optional(Schema.String),
  /** Only when a remote viewer asks (`includeAgentPointer`); agents never receive it. */
  agentPointer: Schema.optional(PreviewAgentPointer),
  /** Optional for compatibility with hosts predating challenge handoff. */
  humanVerification: Schema.optional(Schema.NullOr(PreviewHumanVerification)),
});
export type PreviewAutomationSnapshot = typeof PreviewAutomationSnapshot.Type;

export const PreviewAutomationRecordingStatus = Schema.Struct({
  tabId: PreviewTabId,
  recording: Schema.Boolean,
  startedAt: Schema.NullOr(Schema.String),
});
export type PreviewAutomationRecordingStatus = typeof PreviewAutomationRecordingStatus.Type;

export const PreviewAutomationRecordingArtifact = Schema.Struct({
  id: Schema.String,
  tabId: PreviewTabId,
  path: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Int,
  createdAt: Schema.String,
});
export type PreviewAutomationRecordingArtifact = typeof PreviewAutomationRecordingArtifact.Type;

export const PreviewAutomationClientId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type PreviewAutomationClientId = typeof PreviewAutomationClientId.Type;
export const PreviewAutomationConnectionId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type PreviewAutomationConnectionId = typeof PreviewAutomationConnectionId.Type;

export const PreviewAutomationHostIdentity = Schema.Struct({
  clientId: PreviewAutomationClientId,
  environmentId: EnvironmentId,
});
export type PreviewAutomationHostIdentity = typeof PreviewAutomationHostIdentity.Type;

export const PreviewAutomationHost = Schema.Struct({
  ...PreviewAutomationHostIdentity.fields,
  /**
   * Missing means the pre-capability-negotiation V1 operation set. This lets
   * a newer server safely coexist with an older desktop during rollout.
   */
  supportedOperations: Schema.optional(Schema.Array(PreviewAutomationOperation)),
  /**
   * Whether this host runs on the environment's own machine — it reaches the
   * environment through its own local backend rather than over the network.
   *
   * A guest is rendered by whichever host executes the request, so this decides
   * which machine's browser profile an agent gets. Without it the broker picks
   * the most recently focused host, which is simply whichever screen the user
   * last touched: driving a thread on a laptop from a desktop in another room
   * put every agent in the desktop's browser, signed out of everything the
   * laptop was signed in to. Missing means an older client that cannot say, and
   * is treated as not local.
   */
  environmentLocal: Schema.optional(Schema.Boolean),
  /**
   * Whether this host can capture a tab's sound for remote listeners. Only
   * such hosts are sent `audioDemand`, so older desktops never see an event
   * type they cannot decode.
   */
  streamsTabAudio: Schema.optional(Schema.Boolean),
  /**
   * Whether this host pushes frames of the tabs remote viewers watch
   * (`previewRemoteFramePublish`). Only such hosts are sent `frameDemand`;
   * viewers of a desktop without it keep polling for snapshots.
   */
  streamsRemoteFrames: Schema.optional(Schema.Boolean),
  /** Opts into video demand; older hosts continue using JPEG frames. */
  streamsPreviewMedia: Schema.optional(Schema.Boolean),
  /**
   * Whether this host answers `credentialVault` requests, so a settings screen
   * on another device can manage the passwords this desktop keeps. A flag
   * rather than an operation name because older servers reject an unknown
   * operation and would drop the whole registration.
   */
  manageCredentials: Schema.optional(Schema.Boolean),
});
export type PreviewAutomationHost = typeof PreviewAutomationHost.Type;

export const PreviewAutomationHostFocus = Schema.Struct({
  ...PreviewAutomationHostIdentity.fields,
  connectionId: PreviewAutomationConnectionId,
  focused: Schema.Boolean,
});
export type PreviewAutomationHostFocus = typeof PreviewAutomationHostFocus.Type;

export const PreviewAutomationRequest = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  threadId: ThreadId,
  tabId: Schema.optional(PreviewTabId),
  tabIdExplicit: Schema.optional(Schema.Boolean),
  /** Stamped by the server for input from an authenticated remote viewer. */
  remoteUserInput: Schema.optionalKey(Schema.Literal(true)),
  operation: PreviewAutomationOperation,
  input: Schema.Unknown,
  timeoutMs: Schema.Int.check(Schema.isGreaterThan(0)),
  /** Absolute server deadline; hosts must discard work after this time. */
  expiresAt: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type PreviewAutomationRequest = typeof PreviewAutomationRequest.Type;

export const PreviewAutomationStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("connected"),
    connectionId: PreviewAutomationConnectionId,
  }),
  Schema.Struct({
    type: Schema.Literal("request"),
    connectionId: PreviewAutomationConnectionId,
    request: PreviewAutomationRequest,
  }),
  /** Sent only to hosts that registered with `manageCredentials`. */
  Schema.Struct({
    type: Schema.Literal("credentialVault"),
    connectionId: PreviewAutomationConnectionId,
    request: PreviewCredentialVaultRequest,
  }),
  /**
   * Every tab some remote viewer is listening to right now; the whole set
   * each time. Sent only to hosts that registered with `streamsTabAudio`.
   */
  Schema.Struct({
    type: Schema.Literal("audioDemand"),
    connectionId: PreviewAutomationConnectionId,
    tabs: Schema.Array(PreviewTabAudioTarget),
  }),
  /**
   * Every tab some remote viewer is watching right now, with the picture size
   * to send; the whole set each time. Sent only to hosts that registered with
   * `streamsRemoteFrames`.
   */
  Schema.Struct({
    type: Schema.Literal("frameDemand"),
    connectionId: PreviewAutomationConnectionId,
    tabs: Schema.Array(PreviewRemoteFrameDemand),
  }),
  /** Sent only to hosts registered with streamsPreviewMedia. */
  Schema.Struct({
    type: Schema.Literal("mediaDemand"),
    connectionId: PreviewAutomationConnectionId,
    tabs: Schema.Array(PreviewMediaDemand),
  }),
]);
export type PreviewAutomationStreamEvent = typeof PreviewAutomationStreamEvent.Type;

export const PreviewHostMediaTicketInput = Schema.Struct({
  threadId: ThreadId,
  tabId: PreviewTabId,
  clientId: PreviewAutomationClientId,
  connectionId: PreviewAutomationConnectionId,
});
export type PreviewHostMediaTicketInput = typeof PreviewHostMediaTicketInput.Type;

export const PreviewAutomationResponse = Schema.Struct({
  clientId: PreviewAutomationClientId,
  connectionId: PreviewAutomationConnectionId,
  requestId: TrimmedNonEmptyString,
  ok: Schema.Boolean,
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(
    Schema.Struct({
      _tag: TrimmedNonEmptyString,
      message: Schema.String,
      detail: Schema.optional(Schema.Unknown),
    }),
  ),
});
export type PreviewAutomationResponse = typeof PreviewAutomationResponse.Type;
