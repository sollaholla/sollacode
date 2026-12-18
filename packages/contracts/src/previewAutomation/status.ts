import * as Schema from "effect/Schema";

import { EnvironmentId } from "../baseSchemas.ts";
import {
  PreviewRenderedViewportSize,
  PreviewTabController,
  PreviewTabId,
  PreviewViewportSetting,
} from "../preview.ts";
import { PreviewAutomationTabTargetFields } from "./shared.ts";

/** Operations understood by desktop hosts predating viewport resizing. */
export const PREVIEW_AUTOMATION_V1_OPERATIONS = [
  "status",
  "open",
  "navigate",
  "snapshot",
  "click",
  "type",
  "press",
  "scroll",
  "evaluate",
  "waitFor",
  "recordingStart",
  "recordingStop",
] as const;

/** Advertised by current desktop hosts for mixed-version routing. */
export const PREVIEW_AUTOMATION_OPERATIONS = [
  ...PREVIEW_AUTOMATION_V1_OPERATIONS,
  "resize",
  "setColorScheme",
  "upload",
  "close",
  "waitForDownload",
  "selectOption",
  "drag",
  "answerDownloadApproval",
  "fillSavedLogin",
  "credentialList",
  "credentialFill",
  "contextMenu",
] as const;

/**
 * Operations that act on a page and so need the tab's control: an agent's
 * call takes control of the tab, and is refused while the person holds it.
 * Everything else only observes (status, snapshot, waits, recording, the
 * saved-login list) and works whoever holds the tab. `evaluate` is here
 * because a script can click and type as well as read.
 */
export const PREVIEW_AGENT_CONTROL_OPERATIONS: ReadonlySet<string> = new Set([
  "open",
  "navigate",
  "click",
  "drag",
  "type",
  "press",
  "scroll",
  "evaluate",
  "upload",
  "selectOption",
  "credentialFill",
  "resize",
  "setColorScheme",
  "close",
  "contextMenu",
]);

export const PreviewAutomationOperation = Schema.Literals(PREVIEW_AUTOMATION_OPERATIONS);
export type PreviewAutomationOperation = typeof PreviewAutomationOperation.Type;

export const PreviewAutomationTabTargetInput = Schema.Struct(PreviewAutomationTabTargetFields);
export type PreviewAutomationTabTargetInput = typeof PreviewAutomationTabTargetInput.Type;

export const PREVIEW_HUMAN_VERIFICATION_COMPATIBILITY_URL =
  "https://debug.challenges.cloudflare.com/" as const;
export const PREVIEW_HUMAN_VERIFICATION_FEEDBACK_URL =
  "https://developers.cloudflare.com/turnstile/troubleshooting/feedback-reports/" as const;

/**
 * A challenge page that must remain in the user's hands. The nullable
 * diagnostics are deliberately explicit: hosts report only facts they can
 * observe and never guess at VPN, extension, reachability, or challenge
 * internals.
 */
export const PreviewHumanVerification = Schema.Struct({
  state: Schema.Literal("human_verification_required"),
  kind: Schema.Literals(["embedded-turnstile", "full-page-challenge", "bot-detection"]),
  code: Schema.NullOr(Schema.String.check(Schema.isMaxLength(32))),
  detectedAt: Schema.String,
  url: Schema.String.check(Schema.isMaxLength(2_048)),
  retryCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).check(
    Schema.isLessThanOrEqualTo(1),
  ),
  retryAvailable: Schema.Boolean,
  message: Schema.String.check(Schema.isMaxLength(1_000)),
  compatibilityCheckUrl: Schema.Literal(PREVIEW_HUMAN_VERIFICATION_COMPATIBILITY_URL),
  feedbackUrl: Schema.Literal(PREVIEW_HUMAN_VERIFICATION_FEEDBACK_URL),
  diagnostic: Schema.Struct({
    browserProduct: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
    browserVersion: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
    browserUserAgent: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1_024))),
    embeddedBrowser: Schema.Boolean,
    headedBrowser: Schema.Boolean,
    automationAvailable: Schema.Boolean,
    cdpAttached: Schema.NullOr(Schema.Boolean),
    viewportMode: Schema.NullOr(Schema.Literals(["fill", "freeform", "preset"])),
    colorSchemeOverride: Schema.NullOr(Schema.Literals(["system", "light", "dark"])),
    userAgentOverride: Schema.NullOr(Schema.Boolean),
    canvasOverride: Schema.NullOr(Schema.Boolean),
    webglOverride: Schema.NullOr(Schema.Boolean),
    extensionsEnabled: Schema.NullOr(Schema.Boolean),
    proxyOrVpn: Schema.NullOr(Schema.Boolean),
    cfMitigated: Schema.NullOr(Schema.Boolean),
    responseStatusCode: Schema.NullOr(Schema.Int),
    challengesCloudflareReachable: Schema.NullOr(Schema.Boolean),
    rayId: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
    qrIdentifier: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
    systemClockIso: Schema.String,
    systemClockCorrect: Schema.NullOr(Schema.Boolean),
  }),
});
export type PreviewHumanVerification = typeof PreviewHumanVerification.Type;

/**
 * A file this browser finished downloading.
 *
 * Downloads complete without a save panel, so nothing on screen said they had
 * happened. An agent with no confirmation re-tried instead: observed as the
 * same 28 MB video fetched eight times over, byte-identical, because every
 * attempt looked like a failure. Reporting the path is what closes that loop.
 *
 * Carried on the snapshot rather than on `PreviewAutomationStatus`: adding an
 * array field to that struct tips its inference past a limit and collapses the
 * open-result union's decoder services to `any`.
 */
export const PreviewDownload = Schema.Struct({
  fileName: Schema.String,
  path: Schema.String,
  completedAt: Schema.String,
  succeeded: Schema.Boolean,
});
export type PreviewDownload = typeof PreviewDownload.Type;

/**
 * A download held until the user says whether that site may write a file.
 *
 * Downloads no longer raise the system save panel, so without this a page — or
 * an agent driving one — writes into the user's workspace with no prompt and
 * no click at all.
 */
export const PreviewDownloadApproval = Schema.Struct({
  id: Schema.String,
  domain: Schema.String,
  fileName: Schema.String,
});
export type PreviewDownloadApproval = typeof PreviewDownloadApproval.Type;

/**
 * Waiting on a person, not a server, so this gets its own bound rather than
 * the 60s cap the page-condition waits use. Someone has to notice the card and
 * decide.
 */
export const PreviewAutomationWaitForDownloadInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThan(0)).check(Schema.isLessThanOrEqualTo(600_000)).annotate({
      description:
        "Maximum wait in milliseconds. Defaults to 120000; maximum 600000. Served 50000 at a time: a call returns after at most 50 seconds, and outcome none with a message means call again to keep waiting.",
    }),
  ).annotate({
    description:
      "Maximum wait in milliseconds. Defaults to 120000; maximum 600000. Served 50000 at a time: a call returns after at most 50 seconds, and outcome none with a message means call again to keep waiting.",
  }),
});
export type PreviewAutomationWaitForDownloadInput =
  typeof PreviewAutomationWaitForDownloadInput.Type;

export const PreviewAutomationWaitForDownloadResult = Schema.Struct({
  tabId: PreviewTabId,
  /** False when the wait ran out with the question still on screen. */
  settled: Schema.Boolean,
  /**
   * Why the wait ended. Optional for hosts predating this field.
   * `none` means no hold and no file appeared before the timeout.
   */
  outcome: Schema.optional(Schema.Literals(["downloaded", "denied", "waiting", "none"])),
  /**
   * When outcome is waiting, tells the caller to stop rather than retry.
   * Optional for hosts predating this field.
   */
  message: Schema.optional(Schema.String),
  /** Files that finished on this tab while waiting, newest first. */
  downloads: Schema.Array(PreviewDownload),
  /** Still held, so the user has not answered yet. */
  pendingDownloadApprovals: Schema.Array(PreviewDownloadApproval),
});
export type PreviewAutomationWaitForDownloadResult =
  typeof PreviewAutomationWaitForDownloadResult.Type;

export const PreviewAutomationLoadFailure = Schema.Struct({
  code: Schema.Number,
  description: Schema.String,
});
export type PreviewAutomationLoadFailure = typeof PreviewAutomationLoadFailure.Type;

/**
 * Which caller in this thread group last drove a tab.
 *
 * A parent chat and its connected side chats share one browser, one partition
 * and one tab strip by design, so "this thread's tabs" is a set several
 * sessions can act on at once. The desktop already names a HUMAN who is
 * driving (see PreviewAutomationDeferredToUserInputError), but a peer agent
 * produced no signal at all, so two agents would repeatedly take the same tab
 * from each other with nothing in either one's tool result to notice.
 */
export const PreviewAutomationTabHolder = Schema.Literals(["you", "peer"]);
export type PreviewAutomationTabHolder = typeof PreviewAutomationTabHolder.Type;

export const PreviewAutomationTabSummary = Schema.Struct({
  tabId: PreviewTabId,
  url: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  loading: Schema.Boolean,
  visible: Schema.Boolean,
  active: Schema.Boolean,
  updatedAt: Schema.String,
  /**
   * Filled by the server, not the renderer: only the broker sees the calling
   * session behind each request. Absent when nobody in the group has driven
   * this tab through automation.
   */
  heldBy: Schema.optional(PreviewAutomationTabHolder),
  /**
   * Filled by the server. "user": the person has taken this tab over and
   * actions on it are refused until `userControlUntil`. "agent": agents drive
   * it. Absent: no agent has driven it yet.
   */
  controller: Schema.optional(PreviewTabController),
  /** While `controller` is "user": when control returns if the person stops touching the page. */
  userControlUntil: Schema.optional(Schema.String),
});
export type PreviewAutomationTabSummary = typeof PreviewAutomationTabSummary.Type;

export const PreviewAutomationStatus = Schema.Struct({
  /**
   * The only readiness gate on this struct. True means the tab is attached and
   * every automation call works right now.
   */
  available: Schema.Boolean,
  /**
   * Whether the tab's guest is currently painted into an on-screen slot (the
   * Browser panel or the mini player). Presentation only: a background tab
   * reports `visible: false` while remaining fully driveable, so this must
   * never be read as a permission or readiness check. Use it to decide whether
   * to surface a page to the user, never whether automation may proceed.
   */
  visible: Schema.Boolean,
  tabId: Schema.NullOr(PreviewTabId),
  url: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  loading: Schema.Boolean,
  /** Every tab owned by this thread. Optional for compatibility with older hosts. */
  tabs: Schema.optional(Schema.Array(PreviewAutomationTabSummary)),
  /** Optional for compatibility with desktop hosts predating viewport sizing. */
  viewportSetting: Schema.optional(PreviewViewportSetting),
  /** Measured guest-page viewport in CSS pixels when a webview is ready. */
  viewport: Schema.optional(PreviewRenderedViewportSize),
  /** Optional for compatibility with hosts predating challenge handoff. */
  humanVerification: Schema.optional(Schema.NullOr(PreviewHumanVerification)),
  /** Optional for compatibility with hosts predating navigation failure details. */
  loadFailure: Schema.optional(PreviewAutomationLoadFailure),
  /**
   * True when this tab is holding a download for the user to allow or deny.
   * Arrays stay off Status so older hosts keep decoding; use snapshot for the
   * actual requests.
   */
  downloadApprovalRequired: Schema.optional(Schema.Boolean),
  /**
   * True when this tab's browser profile already holds an authenticated Google
   * session (live account or active Google session cookies). Boolean only: raw
   * cookie values and account identities are never exposed. Optional for
   * compatibility with older hosts.
   */
  googleSessionPresent: Schema.optional(Schema.Boolean),
  /**
   * Filled by the server for the selected tab. "user" means the person has
   * taken it over: page actions on it are refused until `userControlUntil`
   * (status and snapshot still work). See the tab summary fields.
   */
  controller: Schema.optional(PreviewTabController),
  userControlUntil: Schema.optional(Schema.String),
});
export type PreviewAutomationStatus = typeof PreviewAutomationStatus.Type;

export const PreviewUrlResolution = Schema.Struct({
  requestedUrl: Schema.String,
  resolvedUrl: Schema.String,
  resolutionKind: Schema.Literals(["direct", "direct-private-network"]),
  environmentId: EnvironmentId,
});
export type PreviewUrlResolution = typeof PreviewUrlResolution.Type;
