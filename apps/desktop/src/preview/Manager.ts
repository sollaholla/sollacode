/**
 * Desktop side of the in-app browser preview.
 *
 * Hosts per-tab Chromium WebContents references (the actual <webview>
 * elements live in the renderer; we only attach listeners and forward state
 * here). Single layer-scoped browser session partition.
 */
import type {
  DesktopPreviewAnnotationTheme,
  DesktopPreviewColorScheme,
  DesktopPreviewVideoSource,
  DesktopPreviewPointerEvent,
  DesktopPreviewNewTabRequest,
  PreviewAnnotationPayload,
  PreviewAnnotationRect,
  DesktopPreviewRecordingArtifact,
  DesktopPreviewRecordingFrame,
  DesktopPreviewRemoteFrame,
  DesktopPreviewScreenshotArtifact,
  DesktopPreviewAutomationStatus,
  PreviewDownload,
  PreviewAccountEvent,
  PreviewAccountPrompt,
  PreviewDownloadApproval,
  PreviewAutomationWaitForDownloadResult,
  PreviewAutomationClickInput,
  PreviewAutomationContextMenuInput,
  PreviewAutomationContextMenuResult,
  PreviewAutomationDragInput,
  PreviewAutomationActionEvent,
  PreviewAutomationConsoleEntry,
  PreviewAutomationEvaluateInput,
  PreviewAutomationPressInput,
  PreviewAutomationNetworkEntry,
  PreviewAutomationScrollInput,
  PreviewAutomationSnapshot,
  PreviewAutomationTypeInput,
  PreviewAutomationSelectOptionInput,
  PreviewAutomationSelectOptionResult,
  PreviewAutomationUploadInput,
  PreviewAutomationUploadResult,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts";
import {
  PreviewCredentialKind,
  DesktopPreviewVideoSourceSchema,
  PREVIEW_EVALUATE_SAVE_MAX_BYTES,
} from "@t3tools/contracts";
import { isPersonOnlySignInOrigin } from "@t3tools/shared/credentialRequest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import {
  buildPreviewContextMenuTemplate,
  REMOTE_CONTEXT_MENU_WAIT_MS,
  remoteContextMenuTarget,
  webSearchUrl,
} from "./contextMenu.ts";
import {
  boundAccessibilityTree,
  collectFrameIdsFromTree,
  isPdfPreviewDocument,
  mergeAccessibilityTrees,
  visibleTextFromAccessibilityTree,
} from "./previewSnapshotText.ts";
import {
  BrowserWindow,
  Menu,
  type Session,
  clipboard,
  nativeImage,
  shell,
  webContents,
  webFrameMain,
} from "electron";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { recordWindowsDesktopShutdown } from "../app/DesktopShutdownDiagnostics.ts";
import {
  PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL,
  PREVIEW_USER_INPUT_CHANNEL,
} from "../ipc/channels.ts";
import { PreviewActivityConsumer, PreviewActivityLeases } from "./ActivityLeases.ts";
import {
  createScreencastPacer,
  REMOTE_FRAME_MIN_INTERVAL_MS,
  REMOTE_FRAME_SCREENCAST_QUALITY,
  REMOTE_FRAME_SETTLE_MS,
  type ScreencastPacer,
} from "./remoteFrameScreencast.ts";
import {
  armUserInputHold,
  isUserInputStorm,
  initialUserInputHoldState,
  type UserInputHoldState,
} from "./userInputHold.ts";
import type { BrowserAccountTracker } from "./browserAccounts.ts";
import type { BrowserProfileInventory } from "./browserProfiles.ts";
import * as BrowserPasskeyVault from "./BrowserPasskeyVault.ts";
import { desktopPasskeyApprovalGate } from "../app/PasskeyApprovalGate.ts";
import * as BrowserSession from "./BrowserSession.ts";
import {
  installPasskeyAuthenticator,
  passkeyCredentialFromEvent,
  pickPasskeyAccount,
} from "./passkeyAuthenticator.ts";
import { classifyPreviewNetworkResponse } from "./CloudflareChallenge.ts";
import {
  ANNOTATION_CAPTURED_CHANNEL,
  ANNOTATION_THEME_CHANNEL,
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  HUMAN_INPUT_CHANNEL,
  SIGN_IN_ATTEMPT_CHANNEL,
  SIGN_IN_PAGE_CHANNEL,
  SIGN_IN_RECHECK_CHANNEL,
  SIGN_IN_USERNAME_CHANNEL,
  START_PICK_CHANNEL,
  VIDEO_SOURCE_CHANGED_CHANNEL,
} from "./GuestProtocol.ts";
import {
  composeFrameTransform,
  FOCUSED_CROSS_ORIGIN_FRAME_EXPRESSION,
  frameAtPointExpression,
  type FramePoint,
  type FrameTransform,
  IDENTITY_FRAME_TRANSFORM,
  isFrameHitGeometry,
  MAX_FRAME_ROUTING_DEPTH,
  toFramePoint,
  trackFrameTarget,
} from "./frameInputRouting.ts";
import { GUEST_SELECT_MENU_SOURCE } from "./GuestSelectMenu.ts";
import { isPreviewAnnotationPayload } from "./PickedElementPayload.ts";
import { playwrightInjectedRuntimeInstallExpression } from "./PlaywrightInjectedRuntime.ts";
import { makePreviewAutomationKeySequence, makePreviewDirectKeyEvents } from "./PreviewKeyboard.ts";
import { previewPopupWebPreferences } from "./WebviewPreferences.ts";

import {
  PreviewAutomationSelectorKind,
  previewAutomationEvaluationDetail,
  PreviewTabNotFoundError,
  PreviewWebContentsNotFoundError,
  PreviewWebviewNotInitializedError,
  PreviewOperationError,
  isPreviewOperationError,
  PreviewArtifactPathOutsideDirectoryError,
  PreviewArtifactImageLoadError,
  PreviewAutomationDevToolsOpenError,
  PreviewAutomationDebuggerAttachedError,
  PreviewAutomationEvaluationError,
  PreviewAutomationTargetNotFoundError,
  PreviewAutomationTargetNotEditableError,
  PreviewCredentialTargetRejectedError,
  PreviewAutomationTargetInCrossOriginFrameError,
  PreviewAutomationCoordinatesOutsideViewportError,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationResultTooLargeError,
  PreviewAutomationTimeoutError,
  PreviewAutomationDeferredToUserInputError,
  PreviewAutomationControlInterruptedError,
  PreviewManagerError,
  isPreviewAutomationControlInterruptedError,
  isPreviewAutomationEvaluationError,
  isPreviewAutomationInvalidSelectorError,
} from "./PreviewErrors.ts";
export * from "./PreviewErrors.ts";
import { PREVIEW_EDIT_TARGET_JS, PREVIEW_INSERT_TEXT_JS } from "./PreviewInjectedScripts.ts";
import {
  describeRendererUserInput,
  isDeliberateUserInputEvent,
  resolveUserInputDeferral,
  shouldReclaimGuestKeyForApp,
  type UserFocusIntent,
} from "./userInputDeferral.ts";
export {
  PREVIEW_EDIT_TARGET_JS,
  PREVIEW_INSERT_TEXT_JS,
  PREVIEW_TYPED_TEXT_LANDED_JS,
} from "./PreviewInjectedScripts.ts";
export {
  describeRendererUserInput,
  isDeliberateUserInputEvent,
  resolveUserInputDeferral,
  shouldReclaimGuestKeyForApp,
  USER_INPUT_DEFERRAL_MS,
} from "./userInputDeferral.ts";

const isDesktopPreviewVideoSource = Schema.is(DesktopPreviewVideoSourceSchema);

export type PreviewNavStatus =
  | { kind: "Idle" }
  | { kind: "Loading"; url: string; title: string }
  | { kind: "Success"; url: string; title: string }
  | {
      kind: "LoadFailed";
      url: string;
      title: string;
      code: number;
      description: string;
    };

export interface PreviewTabState {
  tabId: string;
  lastInteractionAt?: string;
  webContentsId: number | null;
  snapshotStageId: string | null;
  navStatus: PreviewNavStatus;
  canGoBack: boolean;
  canGoForward: boolean;
  zoomFactor: number;
  pictureInPicture: boolean;
  colorScheme: DesktopPreviewColorScheme;
  controller: "human" | "agent" | "none" | "waiting-for-user";
  /** Sticky between an agent's actions — see `markAgentWorkingTab`. */
  agentActive: boolean;
  /** Finished downloads this tab started, newest first. */
  downloads: ReadonlyArray<PreviewDownload>;
  /** Downloads held on this tab until the user allows or denies the site. */
  pendingDownloadApprovals: ReadonlyArray<PreviewDownloadApproval>;
  accountPrompts: ReadonlyArray<PreviewAccountPrompt>;
  /** Whether the page is making sound right now (Chromium's audible state). */
  audible?: boolean;
  /** Whether detached DevTools is currently open for this tab. */
  devToolsOpen?: boolean;
  /** Bounded live console entries captured for this tab (newest last). */
  consoleEntries?: ReadonlyArray<PreviewAutomationConsoleEntry>;
  /** Bounded live network entries captured for this tab (newest last). */
  networkEntries?: ReadonlyArray<PreviewAutomationNetworkEntry>;
  updatedAt: string;
}

/** Discrete zoom levels mirroring Chrome's preset list. */
const ZOOM_LEVELS: ReadonlyArray<number> = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0, 5.0,
];

/**
 * A short, actionable reason a screenshot could not be produced.
 *
 * The caller is usually an agent deciding whether to retry. "The page did not
 * load" tells it to fix the page; a stack trace tells it nothing and invites
 * another attempt.
 */
export function describeScreenshotFailure(cause: unknown): string {
  void cause;
  return "The screenshot could not be captured; the rest of this snapshot is complete.";
}

interface AutomationSnapshotPage {
  /** Main-frame generation owned by this live guest, not page-provided data. */
  readonly navigationGeneration: number;
  /** Same generation sampled after the page evaluation completes. */
  readonly navigationGenerationAfterRead: number;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly visibleText: string;
  readonly documentKind?: "page" | "pdf";
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly interactiveElements: PreviewAutomationSnapshot["interactiveElements"];
  /** Stable page-shell landmarks used only to bracket image/DOM consistency. */
  readonly structuralElements?: ReadonlyArray<{
    readonly tag: string;
    readonly role: string | null;
    readonly selector: string;
  }>;
}

interface NavigationAttempt {
  readonly sequence: number;
  readonly url: string;
  readonly webContentsId: number | null;
  readonly mainFrameStarted: boolean;
  readonly mainFrameCommitted: boolean;
}

type StageSnapshotSurface = <A, E, R>(
  capture: Effect.Effect<A, E, R>,
) => Effect.Effect<
  A,
  E | PreviewOperationError | PreviewTabNotFoundError | PreviewWebContentsNotFoundError,
  R
>;

function describeNavigationLoadFailure(cause: unknown): {
  readonly code: number;
  readonly description: string;
} {
  const parts: string[] = [];
  let current: unknown = cause;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    parts.push(current instanceof Error ? current.message : String(current));
    current =
      typeof current === "object" && current !== null && "cause" in current
        ? (current as { readonly cause: unknown }).cause
        : null;
  }
  const detail = parts.join(" ");
  const parsedCode = Number(detail.match(/\((-?\d+)\)/)?.[1]);
  return {
    code: Number.isFinite(parsedCode) ? parsedCode : -2,
    description: detail.match(/\bERR_[A-Z0-9_]+\b/)?.[0] ?? "ERR_FAILED",
  };
}

/**
 * OAuth authorization codes are one-time values. When an auth child crosses
 * back from the provider to its callback, prepare a fresh compiled-script
 * cache before that first callback request instead of trying to repair a
 * blank page by reloading an already-consumed code.
 */
export function isPopupOauthCallbackNavigation(currentUrl: string, nextUrl: string): boolean {
  try {
    const current = new URL(currentUrl);
    const next = new URL(nextUrl);
    return (
      current.protocol === "https:" &&
      next.protocol === "https:" &&
      current.origin !== next.origin &&
      next.searchParams.has("code") &&
      next.searchParams.has("state")
    );
  } catch {
    return false;
  }
}

/** A path segment that starts a sign-in, such as `/auth/google` or `/login`. */
const SIGN_IN_PATH_SEGMENT =
  /^(oauth2?|openid(-connect)?|authorize|authenticate|auth|login|signin|sign-in|sso|saml2?)([._-].*)?$/i;

/** HTML's boolean window feature: bare or "yes"/"true"/non-zero means on. */
const windowFeatureIsOn = (value: string | undefined): boolean => {
  if (value === undefined || value === "" || value === "yes" || value === "true") return true;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed !== 0;
};

/**
 * Decides whether a guest's window-open request becomes a real child window or
 * a sibling preview tab. A child keeps the WindowProxy that sign-in SDKs
 * message and close, but it floats outside the preview panel, so the user
 * watches a stale page while the agent works somewhere else. Everything a
 * browser would show as a tab therefore becomes a tab:
 *
 * - `noopener`/`noreferrer` hand the page `null`; there is no handle to keep.
 * - A click on a `target="_blank"` link (the preload reports its URL).
 * - A featureless scripted open of a same-origin page, the way single-page
 *   apps open a record "in a new tab", unless its path starts a sign-in.
 *
 * Sized or named windows, POST bodies, `new-window` dispositions, and
 * featureless opens of another origin (an OAuth provider) stay real children.
 *
 * A featureless open of a blank page is a `blank-handoff`: the page keeps the
 * handle to fill in later, usually `window.open()` and then setting its
 * location once a signed link arrives. It gets a real but hidden window, and
 * the address it is sent to decides the rest (see `blankPopupDestination`).
 */
export function guestWindowOpenTarget(request: {
  readonly url: string;
  readonly openerUrl: string;
  readonly disposition: string;
  readonly features: string;
  readonly frameName: string;
  readonly hasPostBody: boolean;
  readonly requestedDirectTab: boolean;
}): "child-window" | "preview-tab" | "blank-handoff" {
  // The renderer's asynchronous tab path cannot replay a POST body.
  if (request.hasPostBody) return "child-window";
  const features = request.features
    .split(",")
    .map((entry) => {
      const [name = "", value] = entry.split("=", 2);
      return { name: name.trim().toLowerCase(), value: value?.trim().toLowerCase() };
    })
    .filter((feature) => feature.name.length > 0);
  const dropsOpener = features.some(
    (feature) =>
      (feature.name === "noopener" || feature.name === "noreferrer") &&
      windowFeatureIsOn(feature.value),
  );
  if (dropsOpener || request.requestedDirectTab) return "preview-tab";
  const frameName = request.frameName.trim().toLowerCase();
  const popupFeatures = features.filter(
    (feature) => feature.name !== "noopener" && feature.name !== "noreferrer",
  );
  if (
    popupFeatures.length > 0 ||
    (frameName.length > 0 && frameName !== "_blank") ||
    request.disposition === "new-window"
  ) {
    return "child-window";
  }
  const url = request.url.trim();
  if (url === "" || url === "about:blank") return "blank-handoff";
  if (request.disposition !== "foreground-tab") return "preview-tab";
  try {
    const opener = new URL(request.openerUrl);
    const next = new URL(request.url);
    const samePageOrigin =
      (next.protocol === "https:" || next.protocol === "http:") && next.origin === opener.origin;
    const startsSignIn = next.pathname
      .split("/")
      .some((segment) => SIGN_IN_PATH_SEGMENT.test(segment));
    return samePageOrigin && !startsSignIn ? "preview-tab" : "child-window";
  } catch {
    return "child-window";
  }
}

/** How long a hidden blank window may wait for an address before it is shown as it is. */
export const BLANK_POPUP_REVEAL_MS = 8_000;

/**
 * Where a hidden blank window goes once its page sends it somewhere. A web
 * page becomes a preview tab, so it stays in the panel instead of floating
 * over the app. A sign-in page, or anything that is not a web address, is
 * revealed as a real window: sign-in SDKs message and close it through the
 * handle the page kept.
 */
export function blankPopupDestination(url: string): "preview-tab" | "window" {
  try {
    const next = new URL(url);
    if (next.protocol !== "https:" && next.protocol !== "http:") return "window";
    const startsSignIn = next.pathname
      .split("/")
      .some((segment) => SIGN_IN_PATH_SEGMENT.test(segment));
    const oauthRequest =
      next.searchParams.has("redirect_uri") ||
      next.searchParams.has("response_type") ||
      next.searchParams.has("client_id");
    return startsSignIn || oauthRequest ? "window" : "preview-tab";
  } catch {
    return "window";
  }
}

/**
 * A screenshot and its semantic metadata are one observation. If the live
 * guest changes while Chromium is producing the image, pairing the old pixels
 * with the new DOM is worse than returning no image at all: authentication
 * shells can otherwise look authoritative after the signed-in page has won.
 */
function isSameAutomationSnapshotPage(
  before: AutomationSnapshotPage,
  after: AutomationSnapshotPage,
): boolean {
  if (before.loading || after.loading) return false;
  if (
    before.navigationGeneration !== before.navigationGenerationAfterRead ||
    after.navigationGeneration !== after.navigationGenerationAfterRead ||
    before.navigationGeneration !== after.navigationGeneration ||
    before.url !== after.url ||
    before.title !== after.title ||
    before.visibleText !== after.visibleText ||
    before.documentKind !== after.documentKind ||
    before.viewportWidth !== after.viewportWidth ||
    before.viewportHeight !== after.viewportHeight
  ) {
    return false;
  }
  const normalizeSelector = (selector: string) =>
    // Feed rows are frequently inserted while a frame is captured. The shell
    // is still the same when only an nth-of-type index shifts.
    selector.replace(/:nth-of-type\(\d+\)/g, ":nth-of-type(*)");
  const semanticSignature = (page: AutomationSnapshotPage) => ({
    interactive: page.interactiveElements
      .map(({ tag, role, name, selector, x, y, width, height }) =>
        JSON.stringify({
          tag,
          role,
          name,
          selector: normalizeSelector(selector),
          x,
          y,
          width,
          height,
        }),
      )
      .sort(),
    structural: (page.structuralElements ?? [])
      .map(({ tag, role, selector }) =>
        JSON.stringify({ tag, role, selector: normalizeSelector(selector) }),
      )
      .sort(),
  });
  return JSON.stringify(semanticSignature(before)) === JSON.stringify(semanticSignature(after));
}

const FILLED_SECRET_MASK = "••••••••";

/**
 * Masks every saved password filled into a tab wherever it appears in a value
 * read back from that tab: raw, JSON-escaped, or percent/form-encoded (a GET
 * login URL). Strings, array items, and object keys and values are rewritten;
 * everything else is returned as is.
 */
export function redactFilledSecrets<A>(value: A, secrets: ReadonlySet<string> | undefined): A {
  if (secrets === undefined || secrets.size === 0) return value;
  const forms = new Set<string>();
  for (const secret of secrets) {
    const encoded = encodeURIComponent(secret);
    for (const form of [
      secret,
      JSON.stringify(secret).slice(1, -1),
      encoded,
      encoded.replaceAll("%20", "+"),
    ]) {
      if (form.length > 0) forms.add(form);
    }
  }
  const ordered = [...forms].toSorted((left, right) => right.length - left.length);
  const redactString = (text: string) =>
    ordered.reduce((current, form) => current.replaceAll(form, FILLED_SECRET_MASK), text);
  const redact = (current: unknown): unknown => {
    if (typeof current === "string") return redactString(current);
    if (Array.isArray(current)) return current.map(redact);
    if (current !== null && typeof current === "object") {
      return Object.fromEntries(
        Object.entries(current).map(([key, entry]) => [redactString(key), redact(entry)]),
      );
    }
    return current;
  };
  return redact(value) as A;
}

const DEFAULT_ZOOM_FACTOR = 1.0;
const ZOOM_EPSILON = 0.001;
const MAX_EVALUATION_BYTES = 64_000;
const MAX_VISIBLE_TEXT_LENGTH = 20_000;
const MAX_INTERACTIVE_ELEMENTS = 200;
/** Bounds a country or timezone list, which run to hundreds of options. */
const MAX_SELECT_OPTIONS = 200;
const MAX_AUTOMATION_SCREENSHOT_WIDTH = 1024;
const AUTOMATION_SNAPSHOT_JPEG_QUALITY = 78;
const RECORDING_FRAME_INTERVAL_MS = Math.ceil(1_000 / 12);
const RECORDING_JPEG_QUALITY = 80;
const PICTURE_IN_PICTURE_INITIAL_WIDTH = 480;
const PICTURE_IN_PICTURE_INITIAL_HEIGHT = 320;
const PICTURE_IN_PICTURE_MIN_WIDTH = 240;
const PICTURE_IN_PICTURE_MIN_HEIGHT = 160;
const PICTURE_IN_PICTURE_ASPECT_RATIO_EPSILON = 0.002;
const DIAGNOSTIC_BUFFER_LIMIT = 200;
const MAX_ARTIFACT_SITE_SLUG_LENGTH = 80;
/** Caller-side deadline for focus-taking input; the wait for the user must end before it. */
export interface AutomationInputOptions {
  readonly expiresAt?: number | undefined;
  readonly remoteUserInput?: true | undefined;
}
/** Re-check cadence while deferring. */
const USER_INPUT_DEFERRAL_POLL_MS = 200;
const APP_FOCUS_MARKER_ATTRIBUTE = "data-t3-last-user-focus";

/**
 * How long after a dispatched agent action its guest input still counts as the
 * agent's. Covers the whole event burst of one action — a click's three mouse
 * events, a drag's interpolated moves — plus the guest's dispatch latency.
 */
const AGENT_INPUT_WINDOW_MS = 1_500;
/** How long a picker a page opened for the agent stays fillable without a locator. */
const HELD_FILE_CHOOSER_TTL_MS = 5 * 60_000;

/**
 * How long after the user clicks into a guest a `visible-surface` release is
 * treated as the click's own echo. Focusing the `<webview>` blurs the host
 * document, and the renderer briefly reports the panel as not presented
 * (release, release, re-acquire within a few ms). Taking the keyboard back on
 * that release sent the first typed character to the composer.
 */
export const GUEST_CLICK_SURFACE_SETTLE_MS = 1_000;

/**
 * Keep the whole browser fleet foreground-equivalent while preview MCP is in
 * use. The lease is renewed by every request and expires only after a full
 * minute without another preview request.
 */
const AUTOMATION_FOREGROUND_IDLE_MS = 60_000;
const AUTOMATION_FOREGROUND_LEASE_ID = "automation:foreground";
const passkeyLeaseId = (webContentsId: number) => `passkeys:${webContentsId}`;

/** Playwright's frameLocator form, `iframe#pay >> internal:control=enter-frame >> #pin`, split per frame. */
export const splitFrameLocator = (locator: string): string[] =>
  locator.split(/\s*>>\s*(?:internal:)?control=enter-frame\s*>>\s*/);

/** Input types a PIN or code may fill: sites show those in plain view too. */
export const CODE_CREDENTIAL_INPUT_TYPES = ["password", "text", "tel", "number", "search"] as const;
/** Where a protected username may go: the boxes sites ask for an account name in. */
export const USERNAME_CREDENTIAL_INPUT_TYPES = ["text", "email"] as const;

/** What a typing target must be: anything editable, or a field a credential kind may fill. */
type EditTargetRule = "any" | PreviewCredentialKind;

/**
 * Between announcing a click point and clicking it. Clients glide the cursor
 * there over at most `AGENT_CURSOR_GLIDE_MAX_MS` (180 ms, client-runtime
 * `preview/agentCursorMotion`), so this plus the click lead has to outlast
 * that or the page reacts before the cursor arrives.
 */
const AGENT_CURSOR_MOVE_MS = 160;
const AGENT_CURSOR_CLICK_LEAD_MS = 40;
/** Per-step pause during a drag stroke so per-frame sampling captures the path. */
const AGENT_DRAG_STEP_MS = 16;
/** Interpolated moves inserted between consecutive drag path vertices by default. */
const AGENT_DRAG_DEFAULT_STEPS = 8;

/** CDP `button` change code carried on expectAgentInput pointer signals. */
const DRAG_BUTTON_CODE: Record<"left" | "middle" | "right", number> = {
  left: 0,
  middle: 1,
  right: 2,
};

/** CDP `buttons` bitmask so held moves read as a drag rather than a hover. */
const DRAG_BUTTON_MASK: Record<"left" | "middle" | "right", number> = {
  left: 1,
  right: 2,
  middle: 4,
};

/**
 * Expand ordered path vertices into the sequence of move targets that follow
 * the initial press point. Between each pair of consecutive vertices it inserts
 * `steps` evenly spaced points, the last of which lands exactly on the next
 * vertex, so a canvas that samples pointermove per frame receives a continuous
 * stroke rather than a single jump.
 */
export const interpolateDragMoves = (
  points: ReadonlyArray<{ readonly x: number; readonly y: number }>,
  steps: number,
): Array<{ x: number; y: number }> => {
  const stepCount = Math.max(1, Math.trunc(steps));
  const moves: Array<{ x: number; y: number }> = [];
  for (let index = 1; index < points.length; index += 1) {
    const start = points[index - 1]!;
    const end = points[index]!;
    for (let step = 1; step <= stepCount; step += 1) {
      const t = step / stepCount;
      moves.push({
        x: start.x + (end.x - start.x) * t,
        y: start.y + (end.y - start.y) * t,
      });
    }
  }
  return moves;
};
const AUTOMATION_SNAPSHOT_RETRY_MS = 50;
const AUTOMATION_SNAPSHOT_RETRIES = 2;
const AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS = 1_000;
const AUTOMATION_SNAPSHOT_STAGE_TIMEOUT = "1 second";
const AUTOMATION_SNAPSHOT_PRESENTATION_TIMEOUT = "1 second";
const AUTOMATION_SNAPSHOT_SCREENCAST_TIMEOUT = "2 seconds";
const previewActivityLeasesCurrent = Metric.gauge("t3_preview_activity_leases_current", {
  description: "Current desktop preview activity leases grouped by consumer type.",
});

const isRetryableAutomationSnapshotFailure = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return false;
  return [
    "PreviewOperationError",
    "PreviewAutomationEvaluationError",
    "PreviewWebContentsNotFoundError",
    "PreviewWebviewNotInitializedError",
  ].includes(String(error._tag));
};

const isReplacedGuestSnapshotFailure = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return false;
  return String(error._tag) === "PreviewWebContentsNotFoundError";
};
const encodeUnknownJson = Schema.encodeUnknownEffect(Schema.UnknownFromJsonString);
const DEFAULT_ANNOTATION_THEME: DesktopPreviewAnnotationTheme = {
  colorScheme: "light",
  radius: "0.625rem",
  background: "white",
  foreground: "oklch(0.269 0 0)",
  popover: "white",
  popoverForeground: "oklch(0.269 0 0)",
  primary: "oklch(0.488 0.217 264)",
  primaryForeground: "white",
  muted: "rgb(0 0 0 / 4%)",
  mutedForeground: "oklch(0.556 0 0)",
  accent: "rgb(0 0 0 / 4%)",
  accentForeground: "oklch(0.269 0 0)",
  border: "rgb(0 0 0 / 8%)",
  input: "rgb(0 0 0 / 10%)",
  ring: "oklch(0.488 0.217 264)",
  fontSans: "system-ui, sans-serif",
  fontMono: "ui-monospace, monospace",
};

export const buildPreviewPictureInPictureDataUrl = (): string => {
  const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    >
    <meta name="color-scheme" content="dark">
    <style>
      html, body { width: 100%; height: 100%; margin: 0; overflow: hidden; background: #111; }
      body { display: grid; place-items: center; }
      img { width: 100%; height: 100%; object-fit: contain; user-select: none; -webkit-user-drag: none; }
    </style>
  </head>
  <body>
    <img id="preview-frame" alt="Live browser preview">
    <script>
      const frame = document.getElementById("preview-frame");
      window.previewPictureInPicture.onFrame((next) => {
        frame.src = "data:image/jpeg;base64," + next.data;
      });
    </script>
  </body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
};

export const fitPictureInPictureContentSize = (
  current: ReadonlyArray<number>,
  aspectRatio: number,
): readonly [width: number, height: number] => {
  const currentWidth = Math.max(1, current[0] ?? PICTURE_IN_PICTURE_INITIAL_WIDTH);
  const currentHeight = Math.max(1, current[1] ?? PICTURE_IN_PICTURE_INITIAL_HEIGHT);
  const currentArea = currentWidth * currentHeight;
  let width = Math.sqrt(currentArea * aspectRatio);
  let height = width / aspectRatio;
  const minimumScale = Math.max(
    1,
    PICTURE_IN_PICTURE_MIN_WIDTH / width,
    PICTURE_IN_PICTURE_MIN_HEIGHT / height,
  );
  width *= minimumScale;
  height *= minimumScale;
  return [Math.round(width), Math.round(height)];
};

const artifactSiteSlug = (rawUrl: string): string => {
  try {
    const url = new URL(rawUrl);
    const slug = url.hostname
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_ARTIFACT_SITE_SLUG_LENGTH)
      .replace(/-+$/g, "");
    return slug || "site";
  } catch {
    return "site";
  }
};

interface CdpEvaluationResult {
  readonly result?: {
    readonly value?: unknown;
    readonly description?: string;
    readonly objectId?: string;
  };
  readonly exceptionDetails?: {
    readonly text?: string;
    readonly exception?: { readonly description?: string };
  };
}

interface PreviewOperationContext {
  readonly operation: string;
  readonly tabId?: string;
  readonly webContentsId?: number;
  readonly artifactPath?: string;
}

const normalizeCaptureRect = (value: unknown): PreviewAnnotationRect | null => {
  if (typeof value !== "object" || value === null) return null;
  const rect = value as Record<string, unknown>;
  const x = rect["x"];
  const y = rect["y"];
  const width = rect["width"];
  const height = rect["height"];
  if (
    typeof x !== "number" ||
    !Number.isFinite(x) ||
    typeof y !== "number" ||
    !Number.isFinite(y) ||
    typeof width !== "number" ||
    !Number.isFinite(width) ||
    typeof height !== "number" ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return {
    x: Math.max(0, Math.floor(x)),
    y: Math.max(0, Math.floor(y)),
    width: Math.max(1, Math.ceil(width)),
    height: Math.max(1, Math.ceil(height)),
  };
};

const captureAnnotationScreenshot = (
  tabId: string,
  wc: Electron.WebContents,
  cropRect: PreviewAnnotationRect | null,
): Effect.Effect<PreviewAnnotationPayload["screenshot"], PreviewManagerError> =>
  Effect.tryPromise({
    try: () =>
      wc.capturePage(
        cropRect
          ? {
              x: cropRect.x,
              y: cropRect.y,
              width: cropRect.width,
              height: cropRect.height,
            }
          : undefined,
      ),
    catch: (cause) =>
      new PreviewOperationError({
        operation: "captureAnnotationScreenshot",
        tabId,
        webContentsId: wc.id,
        cause,
      }),
  }).pipe(
    Effect.map((image) => {
      const size = image.getSize();
      return {
        dataUrl: image.toDataURL(),
        width: size.width,
        height: size.height,
        cropRect: cropRect ?? { x: 0, y: 0, width: size.width, height: size.height },
      };
    }),
  );

const findZoomStep = (current: number): number => {
  const index = ZOOM_LEVELS.findIndex(
    (level) => Math.abs(level - current) < ZOOM_EPSILON || level > current,
  );
  if (index < 0) return ZOOM_LEVELS.length - 1;
  return Math.abs(ZOOM_LEVELS[index]! - current) < ZOOM_EPSILON ? index : index - 1;
};

const nextZoomLevel = (current: number, direction: "in" | "out"): number => {
  const step = findZoomStep(current);
  if (direction === "in") {
    return ZOOM_LEVELS[Math.min(step + 1, ZOOM_LEVELS.length - 1)] ?? current;
  }
  return ZOOM_LEVELS[Math.max(step - 1, 0)] ?? current;
};

type Listener = (tabId: string, state: PreviewTabState) => Effect.Effect<void>;
type VideoSourceListener = (tabId: string) => Effect.Effect<void>;
type RecordingFrameListener = (frame: DesktopPreviewRecordingFrame) => Effect.Effect<void>;
type RemoteFrameListener = (frame: DesktopPreviewRemoteFrame) => Effect.Effect<void>;
type NewTabRequestListener = (request: DesktopPreviewNewTabRequest) => Effect.Effect<void>;

/**
 * A tab a remote viewer is watching. Its screencast runs on the tab's control
 * session for as long as the session lives; `webContentsId` is the guest it
 * was started on, so a replaced guest is noticed and the screencast restarted.
 */
interface RemoteFrameSession {
  readonly maxWidth: number;
  readonly maxHeight: number;
  webContentsId: number | null;
  pacer: ScreencastPacer | null;
}

/**
 * The stage a watched background tab rests on: it keeps the guest drawing at
 * the compositor alpha (see `snapshotStageId`) so its screencast has frames.
 */
const REMOTE_VIEW_STAGE_ID = "remote-view";
const REMOTE_VIEW_LEASE_ID = "remote-view";

type PreviewInputSignal =
  | {
      readonly kind: "pointer";
      readonly x: number;
      readonly y: number;
      readonly button: number;
      readonly directNewTabUrl?: string | null;
    }
  | {
      readonly kind: "key";
      readonly key: string;
      readonly code: string;
      /** A keyboard auto-repeat rather than a fresh press. */
      readonly repeat?: boolean;
      readonly directNewTabUrl?: string | null;
    }
  /**
   * The guest's own editor (the annotation comment box the pick preload
   * draws) gained or lost focus. While it holds focus every key belongs to
   * the guest, whatever the user's last click said about focus intent.
   */
  | { readonly kind: "editor-focus"; readonly focused: boolean };

interface ManagedListeners {
  readonly scope: Scope.Closeable;
  /** Completes before this guest is detached, replaced, closed, or destroyed. */
  readonly unavailable: Deferred.Deferred<void>;
}

interface PopupWindowSession {
  readonly window: BrowserWindow;
  readonly webContents: Electron.WebContents;
  readonly sourceWebContentsId: number;
}

type FrameCaptureConsumer = "picture-in-picture" | "recording";

interface FrameCaptureSession {
  readonly scope: Scope.Closeable;
  readonly consumers: ReadonlySet<FrameCaptureConsumer>;
}

interface PictureInPictureSession {
  readonly window: BrowserWindow;
  readonly webContentsId: number;
  readonly ready: Deferred.Deferred<void, PreviewManagerError>;
  readonly initializationScope: Scope.Closeable;
}

interface PickSession {
  readonly cancel: Effect.Effect<void>;
}

interface BrowserControlSession {
  readonly webContentsId: number;
  readonly semaphore: Semaphore.Semaphore;
  readonly scope: Scope.Closeable;
  debuggerAttachedByManager: boolean;
  detachRequested: boolean;
  /**
   * Cross-origin iframes this session has auto-attached to, by frame id
   * (a frame target's id is its frame id), so mouse input can be sent to the
   * frame directly. See `frameInputRouting.ts`.
   */
  readonly frameSessions: Map<string, string>;
  /** Sessions ("" for the page itself) that already auto-attach their iframes. */
  readonly frameAutoAttachSessions: Set<string>;
  readonly onMessage: (
    event: Electron.Event,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ) => void;
  readonly onDetach: (event: Electron.Event, reason: string) => void;
}

interface PlaywrightExecutionContext {
  readonly webContentsId: number;
  readonly executionContextId: number;
}

interface DebuggerEvaluationOptions {
  readonly returnByValue: boolean;
  readonly awaitPromise?: boolean;
  readonly userGesture?: boolean;
  readonly contextId?: number | undefined;
  /** Evaluate in an auto-attached child session, such as a cross-origin iframe. */
  readonly sessionId?: string | undefined;
}

interface BrowserDiagnostics {
  readonly consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>;
  /** Failed or challenged network requests surfaced in `automationSnapshot`. */
  readonly networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
  /** Live in-app Network drawer entries (failed/challenged + interactive XHR/Fetch/Document). */
  readonly liveNetworkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
  readonly requests: ReadonlyMap<string, { url: string; method: string }>;
}

const MAX_DIAGNOSTIC_TEXT_CHARS = 2_048;
const MAX_DIAGNOSTIC_SOURCE_CHARS = 512;
const MAX_DIAGNOSTIC_URL_CHARS = 2_048;
const MAX_DIAGNOSTIC_ERROR_CHARS = 512;

function boundDiagnosticString(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`;
}

function emptyBrowserDiagnostics(): BrowserDiagnostics {
  return {
    consoleEntries: [],
    networkEntries: [],
    liveNetworkEntries: [],
    requests: new Map(),
  };
}

function isInteractiveCdpResourceType(resourceType: unknown): boolean {
  return resourceType === "Document" || resourceType === "XHR" || resourceType === "Fetch";
}

type PointerEventListener = (event: DesktopPreviewPointerEvent) => Effect.Effect<void>;

interface ExpectedAgentInput {
  readonly signal: PreviewInputSignal;
  readonly expiresAt: number;
}

interface AppForwardedShortcut {
  readonly key: string;
  readonly code?: string;
  readonly mod: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
}

const APP_FORWARDED_SHORTCUTS: ReadonlyArray<AppForwardedShortcut> = Object.freeze([
  // mod+shift+J → preview.toggle
  { key: "j", code: "KeyJ", mod: true, shift: true, alt: false },
  // mod+shift+C → preview.pickElement
  { key: "c", code: "KeyC", mod: true, shift: true, alt: false },
  // mod+shift+E → preview.toggleDeviceToolbar
  { key: "e", code: "KeyE", mod: true, shift: true, alt: false },
  // mod+alt+I → preview.toggleDevTools
  { key: "i", code: "KeyI", mod: true, shift: false, alt: true },
  // mod+alt+J → preview.toggleConsole
  { key: "j", code: "KeyJ", mod: true, shift: false, alt: true },
  // mod+K → command palette
  { key: "k", code: "KeyK", mod: true, shift: false, alt: false },
  // mod+, → settings (macOS convention)
  { key: ",", code: "Comma", mod: true, shift: false, alt: false },
  // mod+W → close tab/panel
  { key: "w", code: "KeyW", mod: true, shift: false, alt: false },
]);

const LEGACY_CONSOLE_LEVELS = ["debug", "info", "warning", "error"] as const;

export function parseWebContentsConsoleMessage(
  first: unknown,
  legacyLevel?: unknown,
  legacyMessage?: unknown,
  legacyLine?: unknown,
  legacySourceId?: unknown,
): Omit<PreviewAutomationConsoleEntry, "timestamp"> | null {
  if (typeof first === "object" && first !== null && "message" in first) {
    const details = first as {
      readonly level?: unknown;
      readonly message?: unknown;
      readonly lineNumber?: unknown;
      readonly sourceId?: unknown;
    };
    const text =
      typeof details.message === "string" ? details.message : String(details.message ?? "");
    const level =
      typeof details.level === "string"
        ? details.level
        : typeof details.level === "number"
          ? (LEGACY_CONSOLE_LEVELS[details.level] ?? "log")
          : "log";
    const sourceId = typeof details.sourceId === "string" ? details.sourceId.trim() : "";
    const lineNumber =
      typeof details.lineNumber === "number" &&
      Number.isFinite(details.lineNumber) &&
      details.lineNumber > 0
        ? details.lineNumber
        : null;
    const source = sourceId ? (lineNumber ? `${sourceId}:${lineNumber}` : sourceId) : "console";
    return {
      level: boundDiagnosticString(level, 32),
      text: boundDiagnosticString(text, MAX_DIAGNOSTIC_TEXT_CHARS),
      source: boundDiagnosticString(source, MAX_DIAGNOSTIC_SOURCE_CHARS),
    };
  }
  if (typeof legacyMessage === "string") {
    const level =
      typeof legacyLevel === "number"
        ? (LEGACY_CONSOLE_LEVELS[legacyLevel] ?? "log")
        : typeof legacyLevel === "string"
          ? legacyLevel
          : "log";
    const sourceId = typeof legacySourceId === "string" ? legacySourceId.trim() : "";
    const lineNumber =
      typeof legacyLine === "number" && Number.isFinite(legacyLine) && legacyLine > 0
        ? legacyLine
        : null;
    const source = sourceId ? (lineNumber ? `${sourceId}:${lineNumber}` : sourceId) : "console";
    return {
      level: boundDiagnosticString(level, 32),
      text: boundDiagnosticString(legacyMessage, MAX_DIAGNOSTIC_TEXT_CHARS),
      source: boundDiagnosticString(source, MAX_DIAGNOSTIC_SOURCE_CHARS),
    };
  }
  return null;
}

const isPreviewInputSignal = (value: unknown): value is PreviewInputSignal => {
  if (typeof value !== "object" || value === null || !("kind" in value)) return false;
  if (value.kind === "pointer") {
    return (
      "x" in value &&
      typeof value.x === "number" &&
      "y" in value &&
      typeof value.y === "number" &&
      "button" in value &&
      typeof value.button === "number"
    );
  }
  if (value.kind === "editor-focus") {
    return "focused" in value && typeof value.focused === "boolean";
  }
  return (
    value.kind === "key" &&
    "key" in value &&
    typeof value.key === "string" &&
    "code" in value &&
    typeof value.code === "string"
  );
};

/** The page's own session unless a child session is named. */
const sendDebuggerCommand = (
  wc: Electron.WebContents,
  method: string,
  commandParams: Record<string, unknown> | undefined,
  sessionId: string | undefined,
): Promise<unknown> =>
  sessionId === undefined
    ? wc.debugger.sendCommand(method, commandParams)
    : wc.debugger.sendCommand(method, commandParams, sessionId);

const inputSignalsMatch = (left: PreviewInputSignal, right: PreviewInputSignal): boolean => {
  if (left.kind !== right.kind) return false;
  if (left.kind === "pointer" && right.kind === "pointer") {
    return (
      Math.abs(left.x - right.x) <= 1 &&
      Math.abs(left.y - right.y) <= 1 &&
      left.button === right.button
    );
  }
  return (
    left.kind === "key" &&
    right.kind === "key" &&
    left.key === right.key &&
    left.code === right.code
  );
};

const makeNativeOperations = Effect.fn("PreviewManager.makeOperations")(function* (
  artifactDirectory: string,
  pictureInPicturePreloadPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const browserSession = yield* BrowserSession.BrowserSession;
  const passkeyVault = yield* BrowserPasskeyVault.BrowserPasskeyVault;
  const hostPlatform = yield* HostProcessPlatform;
  const path = yield* Path.Path;
  const parentScope = yield* Scope.Scope;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const resolvedArtifactDirectory = path.resolve(artifactDirectory);
  const playwrightInstallExpression = yield* Effect.cached(
    playwrightInjectedRuntimeInstallExpression(),
  );

  const annotationThemeRef = yield* Ref.make(DEFAULT_ANNOTATION_THEME);
  const mainWindowRef = yield* Ref.make<Option.Option<BrowserWindow>>(Option.none());
  // Window-open handlers are synchronous, so keep a synchronous mirror of the
  // Effect Ref for parenting OAuth children to the app window.
  let mainWindowForPopups: BrowserWindow | null = null;
  const tabsRef = yield* SynchronizedRef.make<ReadonlyMap<string, PreviewTabState>>(new Map());
  const attachedRef = yield* Ref.make<ReadonlyMap<number, ManagedListeners>>(new Map());
  /**
   * OAuth SDKs need a real child BrowserWindow and its synchronous WindowProxy.
   * Keep that native child associated with the durable preview tab so remote
   * screenshots and input follow the page the user can currently see.
   */
  const popupWindowsByTab = new Map<string, ReadonlyArray<PopupWindowSession>>();
  const popupTabByWebContentsId = new Map<number, string>();
  /** Hidden blank windows still waiting for an address; agents keep driving their opener. */
  const pendingBlankPopupIds = new Set<number>();
  const listenersRef = yield* Ref.make<ReadonlySet<Listener>>(new Set());
  const videoSourceListenersRef = yield* Ref.make<ReadonlySet<VideoSourceListener>>(new Set());
  const videoSelections = new Map<
    string,
    { readonly webContentsId: number | null; readonly zoomFactor: number }
  >();
  const pointerEventListenersRef = yield* Ref.make<ReadonlySet<PointerEventListener>>(new Set());
  const newTabRequestListenersRef = yield* Ref.make<ReadonlySet<NewTabRequestListener>>(new Set());
  const recordingFrameListenersRef = yield* Ref.make<ReadonlySet<RecordingFrameListener>>(
    new Set(),
  );
  const remoteFrameListenersRef = yield* Ref.make<ReadonlySet<RemoteFrameListener>>(new Set());
  /** Tabs remote viewers are watching, by tab id. */
  const remoteFrameSessions = new Map<string, RemoteFrameSession>();
  const pickSessionsRef = yield* Ref.make<ReadonlyMap<string, PickSession>>(new Map());
  const controlSessionsRef = yield* SynchronizedRef.make<
    ReadonlyMap<number, BrowserControlSession>
  >(new Map());
  const diagnosticsRef = yield* Ref.make<ReadonlyMap<number, BrowserDiagnostics>>(new Map());
  /** WebContents ids currently streaming diagnostics via an attached CDP session. */
  const cdpDiagnosticsWebContentsIds = new Set<number>();
  const diagnosticsPublishFibers = new Map<string, Fiber.Fiber<void, never>>();
  const lastDiagnosticsPublishMs = new Map<string, number>();
  const DIAGNOSTICS_PUBLISH_INTERVAL_MS = 120;
  /**
   * Where the user last deliberately put their keyboard: the app's own window,
   * or a guest page they clicked into. Only their own clicks move this — an
   * agent's do not, so automation cannot quietly reassign the keyboard.
   */
  let userFocusIntent: UserFocusIntent = { kind: "app" };
  /** The user's latest own click into a tab's guest page. */
  let lastUserGuestClick: { readonly tabId: string; readonly atMs: number } | null = null;
  const claimGuestForUserClick = (tabId: string, atMs: number): void => {
    userFocusIntent = { kind: "guest", tabId };
    lastUserGuestClick = { tabId, atMs };
  };
  const expectedAgentInputsRef = yield* Ref.make<
    ReadonlyMap<string, ReadonlyArray<ExpectedAgentInput>>
  >(new Map());
  /**
   * `before-input-event` is synchronous, so it cannot consult the Effect Ref.
   * Keep only the exact key packet currently crossing the CDP boundary here;
   * it is removed as soon as that dispatch returns. The renderer-side report
   * still consumes the durable one-second entry above.
   */
  const synchronousAgentKeyInputs = new Map<string, ReadonlyArray<PreviewInputSignal>>();
  /**
   * Until when a tab's guest input still belongs to the agent.
   *
   * Per-event matching alone could never work: one click dispatches three CDP
   * events (mouseMoved, mousePressed, mouseReleased) against a single
   * expectation, and a drag interpolates 8 moves per segment against one. Every
   * unmatched signal fell through to `handleHumanInput`, which armed
   * `lastUserInputAtMs`, flipped `controller` to "human", and pointed
   * `userFocusIntent` at the guest — so automation deferred to ITSELF, the
   * "waiting for you" state latched with nobody touching the machine, and the
   * keystroke-reclaim path then forwarded presses into the app window with
   * `sendInputEvent` (reported 2026-08-31: the app icon lighting up mid-run).
   * A window covers every event an action emits, however many that is.
   */
  const agentInputWindows = new Map<string, number>();
  /**
   * Guests whose page file pickers Chromium hands to us instead of showing.
   * An agent's click or key turns this on, since an agent can never work a
   * native picker and one left open sits over the person's window; the
   * person's own click or key turns it off before the page sees it, so they
   * get the real picker.
   */
  const agentFileChooserWebContentsIds = new Set<number>();
  /** The picker a page opened for the agent, per tab, for `preview_upload` to fill. */
  const pendingFileChoosers = new Map<
    string,
    { readonly webContentsId: number; readonly backendNodeId: number; readonly openedAt: number }
  >();
  /** Tabs whose guest-side annotation editor currently holds focus. */
  const guestEditorFocusedTabs = new Set<string>();
  /**
   * A remote viewer's right-click, or an automation right drag, in flight per
   * tab. The guest's next `context-menu` goes here instead of popping a native
   * menu on the desktop, where whoever pressed the button could never see it.
   */
  const remoteContextMenuWaiters = new Map<string, (params: Electron.ContextMenuParams) => void>();
  const controlEpochRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const actionTimelineRef = yield* Ref.make<
    ReadonlyMap<string, ReadonlyArray<PreviewAutomationActionEvent>>
  >(new Map());
  const actionSequenceRef = yield* Ref.make(0);
  const navigationSequenceRef = yield* Ref.make(0);
  const navigationAttemptsByTab = new Map<string, NavigationAttempt>();
  /**
   * Saved passwords filled into each tab. Evaluations and snapshots that read
   * one back (a password field's value, a serialized form, a GET login URL)
   * return it masked.
   */
  const filledSecretsByTab = new Map<string, Set<string>>();
  const signInListeners = new Set<(signal: SignInSignal) => void>();
  const guestsWithSelectMenus = new WeakSet<Electron.WebContents>();
  const pointerSequenceRef = yield* Ref.make(0);
  const frameCaptureSessionsRef = yield* SynchronizedRef.make<
    ReadonlyMap<string, FrameCaptureSession>
  >(new Map());
  const snapshotStageRequestsRef = yield* Ref.make<
    ReadonlyMap<
      string,
      {
        readonly tabId: string;
        readonly ready: Deferred.Deferred<void>;
      }
    >
  >(new Map());
  const snapshotStageSequenceRef = yield* Ref.make(0);
  const activityLeases = new PreviewActivityLeases();
  let forwardedPushToTalkActive = false;
  // The renderer releases its visible-surface lease through React + IPC after
  // BrowserWindow blur. Track native focus too so a snapshot cannot mistake
  // that short handoff window for a currently presented compositor surface.
  let mainWindowFocused = true;
  // Kept separate from shortcut forwarding so a forwarded key-up cannot open
  // the automation gate before the main window records its release timestamp.
  let pushToTalkInputActive = false;
  let pushToTalkInputGeneration = 0;
  /** Epoch millis of the last key the user pressed in the app's own window. */
  /**
   * The hold's memory of the user's input: the timestamp the deferral reads,
   * which observer armed it, and the repeat/storm rules that decide whether an
   * event counts (see userInputHold.ts).
   *
   * The hold itself is one timestamp, so a 50s wait that fails reads the same
   * whether a person typed for 50s or a runaway signal keeps re-arming it.
   * Reported 2026-09-12 (an agent fleet): every action held for the full
   * deadline, over hours, with nothing dispatched; 0.1.546's diagnostics then
   * showed ~24 renderer events a second with nobody typing.
   */
  let userInputHold: UserInputHoldState = initialUserInputHoldState;
  /** Records the input; true when it counted (moved the hold's timestamp). */
  const noteUserInput = (source: string, atMs: number, repeat = false): boolean => {
    const next = armUserInputHold(userInputHold, { source, atMs, repeat });
    const counted = next.armCount !== userInputHold.armCount;
    const previousObservedAt = userInputHold.sources.get(source)?.recentAtMs.at(-1) ?? atMs;
    if (
      isUserInputStorm(next, source, atMs) &&
      !isUserInputStorm(userInputHold, source, previousObservedAt)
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
    userInputHold = next;
    return counted;
  };
  let userInputGeneration = 0;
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
  const pictureInPictureSessionsRef = yield* SynchronizedRef.make<
    ReadonlyMap<string, PictureInPictureSession>
  >(new Map());
  const pictureInPictureAspectRatiosRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const pictureInPictureMutationSemaphore = yield* Semaphore.make(1);
  /**
   * One agent at a time may hold the keyboard and pointer. Concurrent agents
   * used to interleave their clicks and keystrokes into whichever window
   * happened to be focused at that instant; now they line up and each gets the
   * caret to itself for the length of one action.
   */
  const automationInputMutex = yield* Semaphore.make(1);
  const remotePreviewInputMutex = yield* Semaphore.make(1);
  const automationForegroundMutationMutex = yield* Semaphore.make(1);
  let automationForegroundActive = false;
  // Guests holding a passkey authenticator, by webContents id, and their tab.
  const passkeyGuestTabs = new Map<number, string>();
  const passkeyPickerSessions = new WeakSet<Electron.Session>();
  let automationForegroundExpiryFiber: Fiber.Fiber<void, never> | undefined;
  const automationForegroundWebContentsIds = new Set<number>();
  const closingTabIdsRef = yield* Ref.make<ReadonlySet<string>>(new Set());
  const playwrightExecutionContexts = new Map<string, PlaywrightExecutionContext>();
  const playwrightExecutionContextGenerations = new Map<string, number>();
  const tabLifecycleLocks = new Map<
    string,
    { readonly semaphore: Semaphore.Semaphore; users: number }
  >();
  const tabLifecycleGenerations = new Map<string, number>();
  /**
   * A guest can be torn down at any suspension point: the user closes a tab,
   * switches threads, the renderer crashes, or we remount the webview. Calling
   * into a destroyed WebContents is a use-after-free in the browser process,
   * not a catchable exception — it takes the whole app down with SIGSEGV at
   * 0x10 on CrBrowserMain (seen on 0.1.332 and again on 0.1.399, both moments
   * after an agent woke the guest fleet at once). Every native call in this
   * file routes through the helpers below and names the WebContents it targets,
   * so the liveness check belongs here rather than at each of the call sites.
   */
  const isWebContentsGone = (errorContext: PreviewOperationContext): boolean => {
    const webContentsId = errorContext.webContentsId;
    if (webContentsId === undefined) return false;
    const target = webContents.fromId(webContentsId);
    return target === undefined || target === null || target.isDestroyed();
  };
  const webContentsGoneError = (errorContext: PreviewOperationContext) =>
    new PreviewOperationError({
      ...errorContext,
      cause: new Error(
        `WebContents ${String(errorContext.webContentsId)} was destroyed before ${errorContext.operation}`,
      ),
    });
  const attempt = <A>(errorContext: PreviewOperationContext, evaluate: () => A) =>
    Effect.suspend(() =>
      isWebContentsGone(errorContext)
        ? Effect.fail(webContentsGoneError(errorContext))
        : Effect.try({
            try: evaluate,
            catch: (cause) => new PreviewOperationError({ ...errorContext, cause }),
          }),
    );
  const attemptPromise = <A>(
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
  const attemptPromiseWithin = <A>(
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
  const currentIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const inputClock = yield* Clock.Clock;
  const currentMillis = Clock.currentTimeMillis;
  const encodeJson = (errorContext: PreviewOperationContext, value: unknown) =>
    encodeUnknownJson(value).pipe(
      Effect.mapError((cause) => new PreviewOperationError({ ...errorContext, cause })),
    );
  const nextCounter = (ref: Ref.Ref<number>) =>
    Ref.modify(ref, (value) => [value, value + 1] as const);
  const replaceMap = <K, V>(
    source: ReadonlyMap<K, V>,
    update: (copy: Map<K, V>) => void,
  ): ReadonlyMap<K, V> => {
    const copy = new Map(source);
    update(copy);
    return copy;
  };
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

  const deliverEvent = (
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

  const emitVideoSourceChanged = Effect.fn("PreviewManager.emitVideoSourceChanged")(function* (
    tabId: string,
  ) {
    const listeners = yield* Ref.get(videoSourceListenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) => deliverEvent("video-source-change", tabId, () => listener(tabId)),
      { discard: true },
    );
  });

  const emit = Effect.fn("PreviewManager.emit")(function* (tabId: string, state: PreviewTabState) {
    const listeners = yield* Ref.get(listenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) => deliverEvent("state-change", tabId, () => listener(tabId, state)),
      { discard: true },
    );
    const selected = {
      webContentsId: currentWebContentsForTab(state)?.id ?? null,
      zoomFactor: state.zoomFactor,
    };
    const previous = videoSelections.get(tabId);
    if (selected.webContentsId === null) videoSelections.delete(tabId);
    else videoSelections.set(tabId, selected);
    if (
      previous?.webContentsId !== selected.webContentsId ||
      previous?.zoomFactor !== selected.zoomFactor
    ) {
      yield* emitVideoSourceChanged(tabId);
    }
  });

  const emitNewTabRequest = Effect.fn("PreviewManager.emitNewTabRequest")(function* (
    request: DesktopPreviewNewTabRequest,
  ) {
    const listeners = yield* Ref.get(newTabRequestListenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) => deliverEvent("new-tab-request", request.sourceTabId, () => listener(request)),
      { discard: true },
    );
  });

  const update = Effect.fn("PreviewManager.update")(function* (
    tabId: string,
    patch: Partial<PreviewTabState>,
  ) {
    const updatedAt = yield* currentIso;
    const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
      const current = tabs.get(tabId);
      if (!current) return [Option.none<PreviewTabState>(), tabs] as const;
      const state: PreviewTabState = { ...current, ...patch, updatedAt };
      return [
        Option.some(state),
        replaceMap(tabs, (copy) => {
          copy.set(tabId, state);
        }),
      ] as const;
    });
    if (Option.isSome(next)) yield* emit(tabId, next.value);
  });

  /**
   * Moves the "an agent is working here" mark onto one tab and off every other.
   *
   * Kept separate from `controller`, which is only "agent" while a single CDP
   * command is in flight and is back to "none" between them — a tab strip
   * watching it saw a flicker and nothing else. This mark survives between an
   * agent's actions and is only handed to another tab, so at most one tab ever
   * claims to be the one an agent is in.
   */
  const markAgentWorkingTab = Effect.fn("PreviewManager.markAgentWorkingTab")(function* (
    tabId: string,
  ) {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    if (tabs.get(tabId)?.agentActive !== true) {
      yield* update(tabId, { agentActive: true });
    }
    for (const [otherTabId, tab] of tabs) {
      if (otherTabId !== tabId && tab.agentActive) {
        yield* update(otherTabId, { agentActive: false });
      }
    }
  });

  const currentPopupForTab = (tabId: string): PopupWindowSession | null => {
    const sessions = popupWindowsByTab.get(tabId);
    if (!sessions) return null;
    for (let index = sessions.length - 1; index >= 0; index -= 1) {
      const session = sessions[index];
      if (
        session &&
        !session.window.isDestroyed() &&
        !session.webContents.isDestroyed() &&
        !pendingBlankPopupIds.has(session.webContents.id)
      ) {
        return session;
      }
    }
    return null;
  };

  /**
   * Puts a preview page's new sign-in window in front. macOS gives a covered
   * window no frames, so its page stalls on its next animation frame and paints
   * nothing: the window stays white and a phone driving it sees no change.
   * Electron shows a new window by bringing Solla forward, which macOS refuses
   * while someone works in another app; order it to the front without focus.
   */
  const raisePopupWindow = (window: BrowserWindow): void => {
    if (window.isDestroyed() || mainWindowFocused) return;
    window.showInactive();
  };

  /**
   * Uncovers a sign-in window that something buried after it opened, before a
   * phone or agent reads it. A child window cannot rise above its parent, so a
   * covered one is detached first. A minimized one was put away on purpose.
   */
  const uncoverPopupWindow = (popup: PopupWindowSession): void => {
    const { window } = popup;
    if (window.isDestroyed() || window.isMinimized() || window.isVisible()) return;
    if (window.getParentWindow() !== null) window.setParentWindow(null);
    window.showInactive();
  };

  const currentWebContentsForTab = (tab: PreviewTabState): Electron.WebContents | null => {
    const popup = currentPopupForTab(tab.tabId);
    if (popup) return popup.webContents;
    if (tab.webContentsId === null) return null;
    const wc = webContents.fromId(tab.webContentsId);
    return wc && !wc.isDestroyed() ? wc : null;
  };

  const isCurrentWebContentsForTab = (tab: PreviewTabState, webContentsId: number): boolean =>
    currentWebContentsForTab(tab)?.id === webContentsId;

  const isCurrentOrPopupOpenerWebContentsForTab = (
    tab: PreviewTabState,
    webContentsId: number,
  ): boolean => {
    if (isCurrentWebContentsForTab(tab, webContentsId)) return true;
    // window.open() can synchronously promote the new child before the input
    // command that opened it resolves. The command already landed on the live
    // opener; treating that successful handoff as a vanished target makes an
    // OAuth click report failure and invites an unsafe retry.
    return currentPopupForTab(tab.tabId)?.sourceWebContentsId === webContentsId;
  };

  /** Newest-first, and short: this is a notice, not a download history. */
  const TAB_DOWNLOAD_LIMIT = 5;
  /** Short enough to feel immediate once the user answers. */
  const WAIT_FOR_DOWNLOAD_POLL_MS = 250;
  browserSession.onDownload((webContentsId, download) => {
    runFork(
      Effect.gen(function* () {
        const tabs = yield* SynchronizedRef.get(tabsRef);
        // The guest that started it owns the notice, so it appears on the tab
        // that fetched the file rather than wherever the user happens to be.
        const popupTabId = popupTabByWebContentsId.get(webContentsId);
        const entry = popupTabId
          ? ([popupTabId, tabs.get(popupTabId)] as const)
          : [...tabs.entries()].find(([, tab]) => tab.webContentsId === webContentsId);
        if (!entry?.[1]) return;
        const [tabId, tab] = entry;
        yield* update(tabId, {
          downloads: [download, ...tab.downloads].slice(0, TAB_DOWNLOAD_LIMIT),
        });
      }),
    );
  });

  browserSession.onDownloadApproval((webContentsId, event) => {
    runFork(
      Effect.gen(function* () {
        const tabs = yield* SynchronizedRef.get(tabsRef);
        if (event.kind === "pending") {
          // The guest that asked for the file owns the question, so the card
          // appears on that tab rather than wherever the user happens to be.
          const popupTabId = popupTabByWebContentsId.get(webContentsId);
          const entry = popupTabId
            ? ([popupTabId, tabs.get(popupTabId)] as const)
            : [...tabs.entries()].find(([, tab]) => tab.webContentsId === webContentsId);
          if (!entry?.[1]) return;
          const [tabId, tab] = entry;
          yield* update(tabId, {
            pendingDownloadApprovals: [...tab.pendingDownloadApprovals, event.approval],
          });
          return;
        }
        // Settling searches every tab: the guest may already be gone by the
        // time an answer lands, and a card that outlives its download would
        // never clear.
        for (const [tabId, tab] of tabs) {
          if (!tab.pendingDownloadApprovals.some((held) => held.id === event.id)) continue;
          yield* update(tabId, {
            pendingDownloadApprovals: tab.pendingDownloadApprovals.filter(
              (held) => held.id !== event.id,
            ),
          });
        }
      }),
    );
  });

  /**
   * Passes a guest's sign-in signals along, except while an agent is driving the
   * tab: an agent typing a password is not a person who might want it remembered.
   * Removed with the guest, which takes its `ipc` listeners with it.
   */
  /** Stores what the authenticator made or used, since it forgets with its document. */
  const keepPasskeyFromEvent = (method: string, params: Record<string, unknown>): void => {
    if (
      method !== "WebAuthn.credentialAdded" &&
      method !== "WebAuthn.credentialAsserted" &&
      method !== "WebAuthn.credentialUpdated"
    ) {
      return;
    }
    const credential = passkeyCredentialFromEvent(params);
    if (!credential) return;
    runFork(
      passkeyVault.capture(credential).pipe(
        Effect.catchCause(() =>
          // Says only that it failed: the cause could quote the credential.
          Effect.logWarning("Could not keep a passkey the browser reported."),
        ),
      ),
    );
  };

  /** Keeps every dropdown's list inside the page, in every frame. See `GuestSelectMenu.ts`. */
  const installSelectMenus = (wc: Electron.WebContents): void => {
    if (guestsWithSelectMenus.has(wc)) return;
    guestsWithSelectMenus.add(wc);
    wc.on("did-frame-navigate", (_event, _url, _code, _text, _isMain, processId, routingId) => {
      void webFrameMain
        .fromId(processId, routingId)
        ?.executeJavaScript(GUEST_SELECT_MENU_SOURCE)
        // The frame went away, or the page was replaced before it could run.
        .catch(() => undefined);
    });
  };

  const recheckSignInPage = (wc: Electron.WebContents): void => {
    if (!wc.isDestroyed() && typeof wc.send === "function") {
      wc.send(SIGN_IN_RECHECK_CHANNEL);
    }
  };

  const installSignInListeners = (tabId: string, wc: Electron.WebContents): (() => void) => {
    const directoryOf = () => (wc.session.storagePath ?? "").split(/[\\/]/).pop() ?? "";
    const forward = (signal: SignInSignal) => {
      if (signInListeners.size === 0) return;
      runFork(
        Effect.gen(function* () {
          const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
          // Suppress only while an agent CDP command is actively running on this
          // tab. `agentActive` stays true once an agent ever opens or touches a
          // tab, so checking it blocked human sign-in capture and saved-login
          // prompts on every agent-opened tab even after the person took over.
          if (!tab || tab.controller === "agent") return;
          for (const listener of signInListeners) listener(signal);
        }),
      );
    };
    const onUsername = (
      _event: Electron.IpcMainEvent,
      raw: { origin: string; username: string },
    ) => {
      forward({
        kind: "username",
        webContentsId: wc.id,
        tabId,
        directory: directoryOf(),
        origin: raw.origin,
        username: raw.username,
      });
    };
    const onAttempt = (
      _event: Electron.IpcMainEvent,
      raw: { origin: string; username: string; password: string },
    ) => {
      forward({
        kind: "attempt",
        webContentsId: wc.id,
        tabId,
        directory: directoryOf(),
        origin: raw.origin,
        username: raw.username,
        password: raw.password,
      });
    };
    const onPage = (
      _event: Electron.IpcMainEvent,
      raw: { origin: string; hasPasswordField: boolean },
    ) => {
      forward({
        kind: "page",
        webContentsId: wc.id,
        tabId,
        directory: directoryOf(),
        origin: raw.origin,
        hasPasswordField: raw.hasPasswordField,
      });
    };
    wc.ipc.on(SIGN_IN_USERNAME_CHANNEL, onUsername);
    wc.ipc.on(SIGN_IN_ATTEMPT_CHANNEL, onAttempt);
    wc.ipc.on(SIGN_IN_PAGE_CHANNEL, onPage);
    // Re-check once attached in case the guest finished loading before attach.
    recheckSignInPage(wc);
    return () => {
      if (wc.isDestroyed()) return;
      wc.ipc.off(SIGN_IN_USERNAME_CHANNEL, onUsername);
      wc.ipc.off(SIGN_IN_ATTEMPT_CHANNEL, onAttempt);
      wc.ipc.off(SIGN_IN_PAGE_CHANNEL, onPage);
    };
  };

  /** Types a saved login into the page's own fields, with no debugger involved. */
  const fillPasswordForPerson = Effect.fn("PreviewManager.fillPasswordForPerson")(function* (
    tabId: string,
    origin: string,
    secret: string,
    username?: string,
  ) {
    const wc = yield* requireWebContents(tabId);
    const secrets = filledSecretsByTab.get(tabId) ?? new Set<string>();
    secrets.add(secret);
    filledSecretsByTab.set(tabId, secrets);
    yield* Effect.tryPromise({
      try: async () => {
        const assertCurrentOrigin = () => {
          if (wc.isDestroyed() || URL.parse(wc.getURL())?.origin !== origin) {
            throw new Error("The browser left the site for this saved login.");
          }
          if (tabControllers.get(tabId) === "agent") {
            throw new Error("Take over the tab before filling a saved login.");
          }
        };
        assertCurrentOrigin();
        if (username && username.trim().length > 0) {
          const focusedUsername = (await wc.executeJavaScript(
            `(() => {
              const visible = (el) => el.getClientRects().length > 0 || el.offsetParent !== null;
              const pass = [...document.querySelectorAll("input[type=password]")].find(visible);
              const scope = pass?.form ?? document;
              const types = new Set(["email", "text", "tel", ""]);
              const hint = /user|email|login|account|identifier|handle|phone/i;
              const candidates = [...scope.querySelectorAll("input")].filter(
                (input) => input !== pass && types.has(input.type) && visible(input) && input.value.trim().length === 0,
              );
              const field =
                candidates.find(
                  (input) =>
                    input.type === "email" ||
                    input.autocomplete.toLowerCase().includes("username") ||
                    hint.test(input.name + " " + input.id + " " + input.placeholder),
                ) ?? candidates[0];
              if (!field) return false;
              field.focus();
              field.select();
              return true;
            })()`,
          )) as boolean;
          assertCurrentOrigin();
          if (focusedUsername) wc.insertText(username);
        }
        const focused = (await wc.executeJavaScript(
          `(() => {
            const field = [...document.querySelectorAll("input[type=password]")]
              .find((input) => !input.disabled && !input.readOnly &&
                (input.getClientRects().length > 0 || input.offsetParent !== null));
            if (!field) return false;
            field.focus();
            field.select();
            return document.activeElement === field && field.isConnected && field.type === "password";
          })()`,
        )) as boolean;
        assertCurrentOrigin();
        if (!focused) throw new Error("The page no longer has a password field.");
        wc.insertText(secret);
      },
      catch: (cause) => new PreviewOperationError({ operation: "fillPasswordForPerson", cause }),
    });
  });

  const requireWebContents = Effect.fn("PreviewManager.requireWebContents")(function* (
    tabId: string,
  ) {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    const tab = tabs.get(tabId);
    if (!tab) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    if (tab.webContentsId == null) {
      return yield* new PreviewWebviewNotInitializedError({ tabId });
    }
    const wc = currentWebContentsForTab(tab);
    if (!wc) {
      return yield* new PreviewWebContentsNotFoundError({
        tabId,
        webContentsId: tab.webContentsId,
      });
    }
    return wc;
  });

  const ensureCurrentWebContents = Effect.fn("PreviewManager.ensureCurrentWebContents")(function* (
    tabId: string,
    wc: Electron.WebContents,
  ) {
    const webContentsId = wc.id;
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab || (yield* Ref.get(closingTabIdsRef)).has(tabId)) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    if (!isCurrentOrPopupOpenerWebContentsForTab(tab, webContentsId) || wc.isDestroyed()) {
      return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
    }
  });

  const failWhenWebContentsUnavailable = Effect.fn("PreviewManager.failWhenWebContentsUnavailable")(
    function* (tabId: string, webContentsId: number) {
      const managed = (yield* Ref.get(attachedRef)).get(webContentsId);
      if (!managed) {
        return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
      }
      yield* Deferred.await(managed.unavailable);
      return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
    },
  );

  const whileWebContentsAvailable = <A, E, R>(
    tabId: string,
    wc: Electron.WebContents,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | PreviewManagerError, R> =>
    Effect.gen(function* () {
      yield* ensureCurrentWebContents(tabId, wc);
      return yield* Effect.raceFirst(effect, failWhenWebContentsUnavailable(tabId, wc.id));
    });

  const markWebContentsUnavailable = Effect.fn("PreviewManager.markWebContentsUnavailable")(
    function* (webContentsId: number) {
      const managed = (yield* Ref.get(attachedRef)).get(webContentsId);
      if (managed) yield* Deferred.succeed(managed.unavailable, undefined);
    },
  );

  const resolveArtifactPath = (artifactPath: string) =>
    attempt({ operation: "resolveArtifactPath", artifactPath }, () => {
      const resolvedPath = path.resolve(artifactPath);
      const relativePath = path.relative(resolvedArtifactDirectory, resolvedPath);
      if (
        relativePath.length === 0 ||
        relativePath === ".." ||
        relativePath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativePath)
      ) {
        return null;
      }
      return resolvedPath;
    }).pipe(
      Effect.flatMap((resolvedPath) =>
        resolvedPath === null
          ? Effect.fail(
              new PreviewArtifactPathOutsideDirectoryError({
                artifactPath,
                artifactDirectory: resolvedArtifactDirectory,
              }),
            )
          : Effect.succeed(resolvedPath),
      ),
    );

  const tabIdForWebContents = Effect.fnUntraced(function* (webContentsId: number) {
    const popupTabId = popupTabByWebContentsId.get(webContentsId);
    if (popupTabId) return popupTabId;
    const tabs = yield* SynchronizedRef.get(tabsRef);
    return (
      Array.from(tabs.entries()).find(([, tab]) => tab.webContentsId === webContentsId)?.[0] ?? null
    );
  });

  const mainTabIdForWebContents = Effect.fnUntraced(function* (webContentsId: number) {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    return (
      Array.from(tabs.entries()).find(([, tab]) => tab.webContentsId === webContentsId)?.[0] ?? null
    );
  });

  const cancelTabDiagnosticsPublish = Effect.fnUntraced(function* (tabId: string) {
    lastDiagnosticsPublishMs.delete(tabId);
    const pendingFiber = diagnosticsPublishFibers.get(tabId);
    if (pendingFiber) {
      diagnosticsPublishFibers.delete(tabId);
      yield* Fiber.interrupt(pendingFiber);
    }
  });

  const pushBounded = <A>(buffer: ReadonlyArray<A>, entry: A): ReadonlyArray<A> =>
    [...buffer, entry].slice(-DIAGNOSTIC_BUFFER_LIMIT);

  const publishTabDiagnosticsNow = Effect.fnUntraced(function* (
    tabId: string,
    webContentsId: number,
  ) {
    const now = yield* currentMillis;
    const updatedAt = yield* currentIso;
    const next = yield* SynchronizedRef.modifyEffect(tabsRef, (tabs) =>
      Effect.gen(function* () {
        const current = tabs.get(tabId);
        if (!current || current.webContentsId !== webContentsId) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        const diagnostics = (yield* Ref.get(diagnosticsRef)).get(webContentsId);
        const secrets = filledSecretsByTab.get(tabId);
        const consoleEntries = redactFilledSecrets(
          [...(diagnostics?.consoleEntries ?? [])],
          secrets,
        );
        const networkEntries = redactFilledSecrets(
          [...(diagnostics?.liveNetworkEntries ?? [])],
          secrets,
        );
        lastDiagnosticsPublishMs.set(tabId, now);
        const state: PreviewTabState = {
          ...current,
          consoleEntries,
          networkEntries,
          updatedAt,
        };
        return [
          Option.some(state),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, state);
          }),
        ] as const;
      }),
    );
    if (Option.isSome(next)) yield* emit(tabId, next.value);
  });

  const scheduleTabDiagnosticsPublish = Effect.fnUntraced(function* (
    tabId: string,
    webContentsId: number,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab || tab.webContentsId !== webContentsId) return;
    if (diagnosticsPublishFibers.has(tabId)) return;
    const now = yield* currentMillis;
    const lastPublished = lastDiagnosticsPublishMs.get(tabId) ?? 0;
    const elapsed = now - lastPublished;
    if (elapsed >= DIAGNOSTICS_PUBLISH_INTERVAL_MS) {
      yield* publishTabDiagnosticsNow(tabId, webContentsId);
      return;
    }
    const delayMs = Math.max(0, DIAGNOSTICS_PUBLISH_INTERVAL_MS - elapsed);
    let fiber!: Fiber.Fiber<void, never>;
    fiber = runFork(
      Effect.sleep(delayMs).pipe(
        Effect.andThen(publishTabDiagnosticsNow(tabId, webContentsId)),
        Effect.ensuring(
          Effect.sync(() => {
            if (diagnosticsPublishFibers.get(tabId) === fiber) {
              diagnosticsPublishFibers.delete(tabId);
            }
          }),
        ),
        Effect.ignore,
      ),
    );
    diagnosticsPublishFibers.set(tabId, fiber);
  });

  const appendLiveConsoleEntry = Effect.fnUntraced(function* (
    tabId: string,
    webContentsId: number,
    entry: Omit<PreviewAutomationConsoleEntry, "timestamp">,
  ) {
    if (cdpDiagnosticsWebContentsIds.has(webContentsId)) return;
    const timestamp = yield* currentIso;
    yield* Ref.update(diagnosticsRef, (allDiagnostics) => {
      const current = allDiagnostics.get(webContentsId) ?? emptyBrowserDiagnostics();
      return replaceMap(allDiagnostics, (copy) => {
        copy.set(webContentsId, {
          ...current,
          consoleEntries: pushBounded(current.consoleEntries, { ...entry, timestamp }),
        });
      });
    });
    yield* scheduleTabDiagnosticsPublish(tabId, webContentsId);
  });

  browserSession.onNetworkEvent?.((event) => {
    if (cdpDiagnosticsWebContentsIds.has(event.webContentsId)) return;
    runFork(
      Effect.gen(function* () {
        const tabId = yield* mainTabIdForWebContents(event.webContentsId);
        if (!tabId) return;
        const boundedEntry: PreviewAutomationNetworkEntry = {
          ...event.entry,
          url: boundDiagnosticString(event.entry.url, MAX_DIAGNOSTIC_URL_CHARS),
          method: boundDiagnosticString(event.entry.method, 32),
          ...(event.entry.errorText !== undefined
            ? {
                errorText: boundDiagnosticString(event.entry.errorText, MAX_DIAGNOSTIC_ERROR_CHARS),
              }
            : {}),
        };
        const recordForSnapshot = boundedEntry.failed || boundedEntry.cfMitigated === true;
        yield* Ref.update(diagnosticsRef, (allDiagnostics) => {
          const current = allDiagnostics.get(event.webContentsId) ?? emptyBrowserDiagnostics();
          return replaceMap(allDiagnostics, (copy) => {
            copy.set(event.webContentsId, {
              ...current,
              networkEntries: recordForSnapshot
                ? pushBounded(current.networkEntries, boundedEntry)
                : current.networkEntries,
              liveNetworkEntries: pushBounded(current.liveNetworkEntries, boundedEntry),
            });
          });
        });
        yield* scheduleTabDiagnosticsPublish(tabId, event.webContentsId);
      }).pipe(Effect.ignore),
    );
  });

  const captureDiagnosticMessage = Effect.fnUntraced(function* (
    webContentsId: number,
    method: string,
    params: Record<string, unknown>,
  ) {
    const timestamp = yield* currentIso;
    const updatedVisibleDiagnostics = yield* Ref.modify(diagnosticsRef, (allDiagnostics) => {
      const current = allDiagnostics.get(webContentsId);
      if (!current) return [false, allDiagnostics] as const;
      const requestId = typeof params["requestId"] === "string" ? params["requestId"] : null;
      const next = (() => {
        if (method === "Runtime.consoleAPICalled") {
          const args = Array.isArray(params["args"]) ? params["args"] : [];
          const text = args
            .map((arg) => {
              if (typeof arg !== "object" || arg === null) return String(arg);
              const value = arg as Record<string, unknown>;
              return String(value["value"] ?? value["description"] ?? "");
            })
            .join(" ");
          return {
            ...current,
            consoleEntries: pushBounded(current.consoleEntries, {
              level: boundDiagnosticString(
                typeof params["type"] === "string" ? params["type"] : "log",
                32,
              ),
              text: boundDiagnosticString(text, MAX_DIAGNOSTIC_TEXT_CHARS),
              timestamp,
              source: "console",
            }),
          };
        }
        if (method === "Runtime.exceptionThrown") {
          const details =
            typeof params["exceptionDetails"] === "object" && params["exceptionDetails"] !== null
              ? (params["exceptionDetails"] as Record<string, unknown>)
              : {};
          return {
            ...current,
            consoleEntries: pushBounded(current.consoleEntries, {
              level: "error",
              text: boundDiagnosticString(
                String(details["text"] ?? "Uncaught exception"),
                MAX_DIAGNOSTIC_TEXT_CHARS,
              ),
              timestamp,
              source: "exception",
            }),
          };
        }
        if (method === "Log.entryAdded") {
          const entry =
            typeof params["entry"] === "object" && params["entry"] !== null
              ? (params["entry"] as Record<string, unknown>)
              : {};
          return {
            ...current,
            consoleEntries: pushBounded(current.consoleEntries, {
              level: boundDiagnosticString(
                typeof entry["level"] === "string" ? entry["level"] : "info",
                32,
              ),
              text: boundDiagnosticString(String(entry["text"] ?? ""), MAX_DIAGNOSTIC_TEXT_CHARS),
              timestamp,
              source: boundDiagnosticString(
                typeof entry["source"] === "string" ? entry["source"] : "log",
                MAX_DIAGNOSTIC_SOURCE_CHARS,
              ),
            }),
          };
        }
        if (method === "Network.requestWillBeSent" && requestId) {
          const request =
            typeof params["request"] === "object" && params["request"] !== null
              ? (params["request"] as Record<string, unknown>)
              : {};
          return {
            ...current,
            requests: replaceMap(current.requests, (copy) => {
              copy.set(requestId, {
                url: boundDiagnosticString(String(request["url"] ?? ""), MAX_DIAGNOSTIC_URL_CHARS),
                method: boundDiagnosticString(String(request["method"] ?? "GET"), 32),
              });
            }),
          };
        }
        if (method === "Network.responseReceived" && requestId) {
          const request = current.requests.get(requestId);
          const response =
            typeof params["response"] === "object" && params["response"] !== null
              ? (params["response"] as Record<string, unknown>)
              : {};
          const status = typeof response["status"] === "number" ? response["status"] : null;
          const classification =
            status === null ? null : classifyPreviewNetworkResponse(status, response["headers"]);
          const isInteractive =
            isInteractiveCdpResourceType(params["type"]) &&
            request !== undefined &&
            /^https?:/i.test(request.url);
          if (!request || status === null || (!classification?.record && !isInteractive)) {
            return current;
          }
          const networkEntry: PreviewAutomationNetworkEntry = {
            ...request,
            status,
            failed: classification?.failed ?? false,
            ...(classification?.cfMitigated ? { cfMitigated: true } : {}),
            timestamp,
          };
          return {
            ...current,
            networkEntries: classification?.record
              ? pushBounded(current.networkEntries, networkEntry)
              : current.networkEntries,
            liveNetworkEntries: pushBounded(current.liveNetworkEntries, networkEntry),
          };
        }
        if (method === "Network.loadingFailed" && requestId) {
          const request = current.requests.get(requestId);
          const failedEntry: PreviewAutomationNetworkEntry | null = request
            ? {
                ...request,
                status: null,
                failed: true,
                errorText: boundDiagnosticString(
                  String(params["errorText"] ?? "Network request failed"),
                  MAX_DIAGNOSTIC_ERROR_CHARS,
                ),
                timestamp,
              }
            : null;
          return {
            ...current,
            requests: replaceMap(current.requests, (copy) => {
              copy.delete(requestId);
            }),
            networkEntries: failedEntry
              ? pushBounded(current.networkEntries, failedEntry)
              : current.networkEntries,
            liveNetworkEntries: failedEntry
              ? pushBounded(current.liveNetworkEntries, failedEntry)
              : current.liveNetworkEntries,
          };
        }
        if (method === "Network.loadingFinished" && requestId) {
          return {
            ...current,
            requests: replaceMap(current.requests, (copy) => {
              copy.delete(requestId);
            }),
          };
        }
        return current;
      })();
      const changed =
        next.consoleEntries !== current.consoleEntries ||
        next.liveNetworkEntries !== current.liveNetworkEntries;
      return [
        changed,
        replaceMap(allDiagnostics, (copy) => {
          copy.set(webContentsId, next);
        }),
      ] as const;
    });
    if (updatedVisibleDiagnostics) {
      const tabId = yield* mainTabIdForWebContents(webContentsId);
      if (tabId) yield* scheduleTabDiagnosticsPublish(tabId, webContentsId);
    }
  });

  const detachControlSession = Effect.fn("PreviewManager.detachControlSession")(function* (
    webContentsId: number,
  ) {
    // The authenticator goes with the session, and whoever reattaches installs it again.
    const passkeyTabId = passkeyGuestTabs.get(webContentsId);
    if (passkeyTabId !== undefined) {
      passkeyGuestTabs.delete(webContentsId);
      activityLeases.release(passkeyTabId, passkeyLeaseId(webContentsId));
    }
    const control = yield* SynchronizedRef.modify(controlSessionsRef, (sessions) => [
      sessions.get(webContentsId),
      replaceMap(sessions, (copy) => {
        copy.delete(webContentsId);
      }),
    ]);
    if (control) {
      yield* Scope.close(control.scope, Exit.void).pipe(Effect.ignore);
    }
  });

  const clearWebContentsDiagnostics = (webContentsId: number) =>
    Ref.update(diagnosticsRef, (diagnostics) =>
      replaceMap(diagnostics, (copy) => {
        copy.delete(webContentsId);
      }),
    );

  const hasControlActivity = (tabId: string): boolean =>
    activityLeases.has(tabId, PreviewActivityConsumer.Automation) ||
    activityLeases.has(tabId, PreviewActivityConsumer.Diagnostics) ||
    activityLeases.has(tabId, PreviewActivityConsumer.Passkeys) ||
    // The remote frame stream is a screencast on this debugger session.
    activityLeases.has(tabId, PreviewActivityConsumer.RemoteView);

  const detachControlSessionIfIdle = Effect.fn("PreviewManager.detachControlSessionIfIdle")(
    function* (tabId: string, webContentsId: number) {
      if (hasControlActivity(tabId)) return;
      const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (!tab || !isCurrentWebContentsForTab(tab, webContentsId) || tab.colorScheme !== "system") {
        return;
      }
      yield* detachControlSession(webContentsId);
    },
  );

  const ensureControlSession = Effect.fn("PreviewManager.ensureControlSession")(function* (
    tabId: string,
    wc: Electron.WebContents,
  ) {
    yield* ensureCurrentWebContents(tabId, wc);
    return yield* SynchronizedRef.modifyEffect(
      controlSessionsRef,
      (
        sessions,
      ): Effect.Effect<
        readonly [BrowserControlSession, ReadonlyMap<number, BrowserControlSession>],
        PreviewManagerError
      > => {
        if (wc.isDestroyed()) {
          return Effect.fail(new PreviewWebContentsNotFoundError({ tabId, webContentsId: wc.id }));
        }
        const existing = sessions.get(wc.id);
        if (wc.isDevToolsOpened()) {
          return Effect.fail(
            new PreviewAutomationDevToolsOpenError({
              webContentsId: wc.id,
            }),
          );
        }
        if (existing?.debuggerAttachedByManager) {
          return Effect.succeed([existing, sessions] as const);
        }
        if (wc.debugger.isAttached()) {
          return Effect.fail(
            new PreviewAutomationDebuggerAttachedError({
              webContentsId: wc.id,
            }),
          );
        }
        const createControlSession = Effect.fn("PreviewManager.createControlSession")(function* () {
          if (existing) {
            yield* Scope.close(existing.scope, Exit.void).pipe(Effect.ignore);
          }
          // Keep the Debugger wrapper alive until its native client is detached.
          // WebContents destruction does not detach it, and the WebContents
          // getter is no longer safe once that wrapper has been destroyed.
          const debuggerApi = wc.debugger;
          const semaphore = yield* Semaphore.make(1);
          const scope = yield* Scope.fork(parentScope, "sequential");
          const handleDebuggerMessage = Effect.fnUntraced(function* (
            method: string,
            params: Record<string, unknown>,
          ) {
            const remoteTabId =
              method === "Page.screencastFrame" ? yield* tabIdForWebContents(wc.id) : null;
            const remote = remoteTabId === null ? undefined : remoteFrameSessions.get(remoteTabId);
            if (
              remoteTabId !== null &&
              remote?.webContentsId === wc.id &&
              remote.pacer !== null &&
              typeof params["sessionId"] === "number" &&
              typeof params["data"] === "string"
            ) {
              // A remote viewer's picture: hand it on at once, and let the
              // pacer decide when Chromium may draw the next one.
              const frame: DesktopPreviewRemoteFrame = {
                tabId: remoteTabId,
                data: params["data"],
                receivedAt: yield* currentMillis,
              };
              const listeners = yield* Ref.get(remoteFrameListenersRef);
              yield* Effect.forEach(
                listeners,
                (listener) => deliverEvent("remote-frame", remoteTabId, () => listener(frame)),
                { discard: true },
              );
              remote.pacer.onFrame(params["sessionId"]);
            } else if (method === "Page.screencastFrame") {
              const sessionId = params["sessionId"];
              if (typeof sessionId === "number") {
                yield* attemptPromise(
                  {
                    operation: "ackScreencastFrame",
                    webContentsId: wc.id,
                  },
                  () => debuggerApi.sendCommand("Page.screencastFrameAck", { sessionId }),
                ).pipe(Effect.ignore);
              }
              const tabId = yield* tabIdForWebContents(wc.id);
              const metadata =
                typeof params["metadata"] === "object" && params["metadata"] !== null
                  ? (params["metadata"] as Record<string, unknown>)
                  : {};
              if (tabId && typeof params["data"] === "string") {
                const captureSession = (yield* SynchronizedRef.get(frameCaptureSessionsRef)).get(
                  tabId,
                );
                if (captureSession?.consumers.has("recording")) {
                  const receivedAt = yield* currentIso;
                  const listeners = yield* Ref.get(recordingFrameListenersRef);
                  const frame: DesktopPreviewRecordingFrame = {
                    tabId,
                    data: params["data"],
                    width:
                      typeof metadata["deviceWidth"] === "number" ? metadata["deviceWidth"] : 0,
                    height:
                      typeof metadata["deviceHeight"] === "number" ? metadata["deviceHeight"] : 0,
                    receivedAt,
                  };
                  yield* Effect.forEach(
                    listeners,
                    (listener) =>
                      deliverEvent("recording-frame", frame.tabId, () => listener(frame)),
                    { discard: true },
                  );
                }
              }
            }
            if (method === "Page.fileChooserOpened") {
              const tabId = yield* tabIdForWebContents(wc.id);
              const backendNodeId = params["backendNodeId"];
              // Only an <input type=file> picker names its node; it is what
              // preview_upload fills, even when the page never attached it.
              if (tabId && typeof backendNodeId === "number") {
                pendingFileChoosers.set(tabId, {
                  webContentsId: wc.id,
                  backendNodeId,
                  openedAt: yield* currentMillis,
                });
              }
            }
            yield* captureDiagnosticMessage(wc.id, method, params);
          });
          const onMessage: BrowserControlSession["onMessage"] = (
            _event,
            method,
            params,
            sessionId,
          ) => {
            if (method === "Target.attachedToTarget" || method === "Target.detachedFromTarget") {
              trackFrameTarget(control, method, params);
              return;
            }
            // An auto-attached iframe's own events are not the page's: they
            // must not reach diagnostics or invalidate the page's contexts.
            if (typeof sessionId === "string" && sessionId.length > 0) return;
            // These carry private keys, so they stop here: past this point
            // messages reach diagnostics.
            if (method.startsWith("WebAuthn.")) {
              keepPasskeyFromEvent(method, params);
              return;
            }
            if (method === "Runtime.executionContextDestroyed") {
              invalidateDestroyedPlaywrightExecutionContext(
                tabId,
                wc.id,
                params["executionContextId"],
              );
            } else if (method === "Runtime.executionContextsCleared") {
              invalidatePlaywrightExecutionContext(tabId, wc.id);
            }
            runFork(handleDebuggerMessage(method, params));
          };
          const onDetach: BrowserControlSession["onDetach"] = (_event, reason) => {
            control.debuggerAttachedByManager = false;
            cdpDiagnosticsWebContentsIds.delete(wc.id);
            agentFileChooserWebContentsIds.delete(wc.id);
            // Every flattened child session ends with the debugger.
            control.frameSessions.clear();
            control.frameAutoAttachSessions.clear();
            if (control.detachRequested) return;
            const remote = remoteFrameSessions.get(tabId);
            if (remote?.webContentsId === wc.id) {
              remote.pacer?.dispose();
              remote.pacer = null;
              remote.webContentsId = null;
              runFork(
                Effect.gen(function* () {
                  const frame: DesktopPreviewRemoteFrame = {
                    tabId,
                    receivedAt: yield* currentMillis,
                    unavailable: "The browser capture connection was interrupted.",
                  };
                  const listeners = yield* Ref.get(remoteFrameListenersRef);
                  yield* Effect.forEach(
                    listeners,
                    (listener) => deliverEvent("remote-frame", tabId, () => listener(frame)),
                    { discard: true },
                  );
                }),
              );
            }
            // Close the availability gap synchronously. Until a replacement
            // control session is attached and focus emulation succeeds, MCP
            // status must treat this guest as not foreground-ready.
            automationForegroundWebContentsIds.delete(wc.id);
            invalidatePlaywrightExecutionContext(tabId, wc.id);
            runFork(
              automationForegroundMutationMutex
                .withPermit(
                  Effect.gen(function* () {
                    if (control.detachRequested) return;
                    const removed = yield* SynchronizedRef.modify(
                      controlSessionsRef,
                      (sessions) => {
                        if (sessions.get(wc.id) !== control) return [false, sessions] as const;
                        return [
                          true,
                          replaceMap(sessions, (copy) => {
                            copy.delete(wc.id);
                          }),
                        ] as const;
                      },
                    );
                    control.detachRequested = true;
                    yield* Scope.close(control.scope, Exit.void).pipe(Effect.ignore);
                    if (!removed) return;
                    if (!wc.isDestroyed() && passkeyGuestTabs.has(wc.id)) {
                      yield* syncPasskeysForGuest(tabId, wc, wc.getURL());
                    }
                    if (!automationForegroundActive || wc.isDestroyed()) return;
                    yield* activateAutomationForegroundForTab(tabId, wc);
                    yield* recordActivityLeaseMetrics();
                  }),
                )
                .pipe(
                  // Restart outside the foreground mutation permit: remote
                  // capture owns its own per-tab lifecycle lock.
                  Effect.andThen(
                    Effect.suspend(() =>
                      remoteFrameSessions.has(tabId) && !wc.isDestroyed()
                        ? refreshRemoteFrame(tabId)
                        : Effect.void,
                    ),
                  ),
                  Effect.catch((cause) =>
                    Effect.logWarning(
                      "Preview debugger detached and foreground reactivation failed closed.",
                      { tabId, webContentsId: wc.id, reason, cause },
                    ),
                  ),
                ),
            );
          };
          const control: BrowserControlSession = {
            webContentsId: wc.id,
            semaphore,
            scope,
            debuggerAttachedByManager: false,
            detachRequested: false,
            frameSessions: new Map(),
            frameAutoAttachSessions: new Set(),
            onMessage,
            onDetach,
          };
          yield* Scope.addFinalizer(
            scope,
            // This targets the retained Debugger, not WebContents. The generic
            // liveness guard would skip the required detach after guest teardown.
            Effect.try({
              try: () => {
                control.detachRequested = true;
                cdpDiagnosticsWebContentsIds.delete(wc.id);
                agentFileChooserWebContentsIds.delete(wc.id);
                debuggerApi.off("message", onMessage);
                debuggerApi.off("detach", onDetach);
                if (control.debuggerAttachedByManager && debuggerApi.isAttached()) {
                  debuggerApi.detach();
                }
              },
              catch: (cause) =>
                new PreviewOperationError({
                  operation: "detachNativeDebugger",
                  webContentsId: wc.id,
                  cause,
                }),
            }).pipe(Effect.ignore),
          );
          const initialize = Effect.fn("PreviewManager.initializeControlSession")(function* () {
            yield* Ref.update(diagnosticsRef, (diagnostics) =>
              replaceMap(diagnostics, (copy) => {
                if (!copy.has(wc.id)) {
                  copy.set(wc.id, emptyBrowserDiagnostics());
                }
              }),
            );
            const attached = yield* Effect.exit(
              attempt({ operation: "attachDebuggerListeners", webContentsId: wc.id }, () => {
                debuggerApi.on("message", onMessage);
                debuggerApi.on("detach", onDetach);
                debuggerApi.attach("1.3");
                control.debuggerAttachedByManager = true;
              }),
            );
            if (Exit.isFailure(attached)) {
              if (wc.isDevToolsOpened()) {
                return yield* new PreviewAutomationDevToolsOpenError({ webContentsId: wc.id });
              }
              if (debuggerApi.isAttached()) {
                return yield* new PreviewAutomationDebuggerAttachedError({
                  webContentsId: wc.id,
                });
              }
              return yield* Effect.failCause(attached.cause);
            }
            // Mark CDP diagnostics ownership BEFORE enabling CDP domains so Chromium's
            // domain-enablement replay does not race or duplicate live webRequest/console events.
            cdpDiagnosticsWebContentsIds.add(wc.id);
            const initialized = yield* Effect.exit(
              Effect.all(
                ["Runtime.enable", "Accessibility.enable", "Network.enable", "Log.enable"].map(
                  (method) =>
                    attemptPromise(
                      { operation: `initializeDebugger.${method}`, webContentsId: wc.id },
                      () => debuggerApi.sendCommand(method),
                    ),
                ),
                { concurrency: "unbounded", discard: true },
              ),
            );
            if (Exit.isFailure(initialized)) {
              cdpDiagnosticsWebContentsIds.delete(wc.id);
              if (wc.isDevToolsOpened()) {
                return yield* new PreviewAutomationDevToolsOpenError({ webContentsId: wc.id });
              }
              if (!control.debuggerAttachedByManager) {
                return yield* new PreviewAutomationDebuggerAttachedError({
                  webContentsId: wc.id,
                });
              }
              return yield* Effect.failCause(initialized.cause);
            }
            // CDP may emit detach while resolving an initialization command.
            // Do not publish a control that already lost debugger ownership;
            // the queued detach cleanup can run after this synchronized block.
            if (wc.isDevToolsOpened()) {
              cdpDiagnosticsWebContentsIds.delete(wc.id);
              return yield* new PreviewAutomationDevToolsOpenError({ webContentsId: wc.id });
            }
            if (!control.debuggerAttachedByManager) {
              cdpDiagnosticsWebContentsIds.delete(wc.id);
              return yield* new PreviewAutomationDebuggerAttachedError({
                webContentsId: wc.id,
              });
            }
            return [
              control,
              replaceMap(sessions, (copy) => {
                copy.set(wc.id, control);
              }),
            ] as const;
          });
          return yield* initialize().pipe(
            Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)),
          );
        });
        return createControlSession();
      },
    );
  });

  const isAutomationDebuggerOwnershipConflict = (
    cause: Cause.Cause<PreviewManagerError>,
  ): boolean => {
    const error = Option.getOrNull(Cause.findErrorOption(cause));
    return (
      error?._tag === "PreviewAutomationDevToolsOpenError" ||
      error?._tag === "PreviewAutomationDebuggerAttachedError"
    );
  };

  const pushAction = (tabId: string, event: PreviewAutomationActionEvent) =>
    Ref.update(actionTimelineRef, (timelines) =>
      replaceMap(timelines, (copy) => {
        copy.set(tabId, [...(timelines.get(tabId) ?? []), event].slice(-200));
      }),
    );
  const replaceAction = (tabId: string, event: PreviewAutomationActionEvent) =>
    Ref.update(actionTimelineRef, (timelines) => {
      const timeline = timelines.get(tabId);
      if (!timeline) return timelines;
      return replaceMap(timelines, (copy) => {
        copy.set(
          tabId,
          timeline.map((candidate) => (candidate.id === event.id ? event : candidate)),
        );
      });
    });

  type SendCommand = (
    method: string,
    commandParams?: Record<string, unknown>,
    /** A child target's flattened session, such as an auto-attached iframe. */
    sessionId?: string,
  ) => Effect.Effect<unknown, PreviewManagerError>;

  const prepareAutomationInput = Effect.fn("PreviewManager.prepareAutomationInput")(function* (
    send: SendCommand,
    enableRuntime: boolean,
  ) {
    yield* Effect.all(
      [
        ...(enableRuntime ? [send("Runtime.enable")] : []),
        send("Input.setIgnoreInputEvents", { ignore: false }),
      ],
      { concurrency: 2, discard: true },
    );
  });

  /**
   * Where a mouse event at a page point has to be sent: the page's own
   * session, or the session of the cross-origin iframe under the point with
   * the transform into that frame's coordinates. See `frameInputRouting.ts`
   * for why the page's session cannot reach those frames in a parked tab.
   */
  interface MouseInputTarget {
    readonly sessionId: string | undefined;
    readonly transform: FrameTransform;
  }
  const PAGE_MOUSE_INPUT_TARGET: MouseInputTarget = {
    sessionId: undefined,
    transform: IDENTITY_FRAME_TRANSFORM,
  };
  const FRAME_ROUTING_OBJECT_GROUP = "t3-frame-input-routing";

  const frameSessionFor = Effect.fn("PreviewManager.frameSessionFor")(function* (
    control: BrowserControlSession,
    send: SendCommand,
    parentSessionId: string | undefined,
    frameId: string,
  ) {
    const key = parentSessionId ?? "";
    if (!control.frameAutoAttachSessions.has(key)) {
      // Existing iframes are announced before this command answers.
      yield* send(
        "Target.setAutoAttach",
        {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
          filter: [{ type: "iframe", exclude: false }],
        },
        parentSessionId,
      );
      control.frameAutoAttachSessions.add(key);
    }
    return control.frameSessions.get(frameId);
  });

  /** The frame id of the `<iframe>` an expression returns, in the given session. */
  const frameIdOfElement = (
    send: SendCommand,
    sessionId: string | undefined,
    expression: string,
  ): Effect.Effect<string | undefined, PreviewManagerError> =>
    Effect.gen(function* () {
      const elementResponse = (yield* send(
        "Runtime.evaluate",
        { expression, returnByValue: false, objectGroup: FRAME_ROUTING_OBJECT_GROUP },
        sessionId,
      )) as CdpEvaluationResult | undefined;
      const objectId = elementResponse?.exceptionDetails
        ? undefined
        : elementResponse?.result?.objectId;
      if (!objectId) return undefined;
      const described = (yield* send("DOM.describeNode", { objectId }, sessionId)) as
        | { readonly node?: { readonly frameId?: unknown } }
        | undefined;
      const frameId = described?.node?.frameId;
      return typeof frameId === "string" ? frameId : undefined;
    }).pipe(
      Effect.ensuring(
        send(
          "Runtime.releaseObjectGroup",
          { objectGroup: FRAME_ROUTING_OBJECT_GROUP },
          sessionId,
        ).pipe(Effect.ignore),
      ),
    );

  const resolveMouseInputTarget = Effect.fn("PreviewManager.resolveMouseInputTarget")(function* (
    control: BrowserControlSession,
    send: SendCommand,
    point: FramePoint,
  ) {
    let target = PAGE_MOUSE_INPUT_TARGET;
    for (let depth = 0; depth < MAX_FRAME_ROUTING_DEPTH; depth += 1) {
      const local = toFramePoint(target.transform, point);
      const geometryResponse = (yield* send(
        "Runtime.evaluate",
        { expression: frameAtPointExpression(local, "geometry"), returnByValue: true },
        target.sessionId,
      )) as CdpEvaluationResult | undefined;
      const geometry = geometryResponse?.exceptionDetails ? null : geometryResponse?.result?.value;
      if (!isFrameHitGeometry(geometry)) break;
      const parentSessionId = target.sessionId;
      const frameId = yield* frameIdOfElement(
        send,
        parentSessionId,
        frameAtPointExpression(local, "element"),
      );
      if (frameId === undefined) break;
      const sessionId = yield* frameSessionFor(control, send, parentSessionId, frameId);
      // A cross-origin frame that shares the page's process has no target of
      // its own, and the session that holds it already reaches it.
      if (sessionId === undefined) break;
      target = { sessionId, transform: composeFrameTransform(target.transform, geometry) };
    }
    return target;
  });

  /**
   * Routing is best effort: if it cannot work out the frame, the event goes
   * to the page as it always did. A human interrupt still stops the action.
   */
  const mouseInputTargetAt = (
    control: BrowserControlSession,
    send: SendCommand,
    point: FramePoint,
  ): Effect.Effect<MouseInputTarget, PreviewManagerError> =>
    resolveMouseInputTarget(control, send, point).pipe(
      Effect.catch((error: PreviewManagerError) =>
        isPreviewAutomationControlInterruptedError(error)
          ? Effect.fail(error)
          : Effect.succeed(PAGE_MOUSE_INPUT_TARGET),
      ),
    );

  /** The session of the cross-origin iframe that holds keyboard focus, if any. */
  const focusedFrameSession = (
    control: BrowserControlSession,
    send: SendCommand,
  ): Effect.Effect<string | undefined, PreviewManagerError> =>
    Effect.gen(function* () {
      let sessionId: string | undefined;
      for (let depth = 0; depth < MAX_FRAME_ROUTING_DEPTH; depth += 1) {
        const frameId = yield* frameIdOfElement(
          send,
          sessionId,
          FOCUSED_CROSS_ORIGIN_FRAME_EXPRESSION,
        );
        if (frameId === undefined) break;
        const child = yield* frameSessionFor(control, send, sessionId, frameId);
        if (child === undefined) break;
        sessionId = child;
      }
      return sessionId;
    }).pipe(
      Effect.catch((error: PreviewManagerError) =>
        isPreviewAutomationControlInterruptedError(error)
          ? Effect.fail(error)
          : Effect.succeed(undefined),
      ),
    );

  const withControlSession = Effect.fn("PreviewManager.withControlSession")(function* <A>(
    tabId: string,
    wc: Electron.WebContents,
    action: string,
    use: (
      send: SendCommand,
      sendCleanup: SendCommand,
      control: BrowserControlSession,
    ) => Effect.Effect<A, PreviewManagerError>,
    remoteUserInput?: true,
  ) {
    const sequence = yield* nextCounter(actionSequenceRef);
    const startedAt = yield* currentIso;
    const millis = yield* currentMillis;
    const actionEvent: PreviewAutomationActionEvent = {
      id: `browser-action-${millis.toString(36)}-${sequence.toString(36)}`,
      action,
      status: "running",
      startedAt,
    };
    if (!remoteUserInput) yield* pushAction(tabId, actionEvent);
    const epoch = (yield* Ref.get(controlEpochRef)).get(tabId) ?? 0;
    const inputGeneration = userInputGeneration;
    const inputAction = ["type", "press", "click", "drag"].includes(action);
    activityLeases.acquire(tabId, actionEvent.id, PreviewActivityConsumer.Automation);
    yield* recordActivityLeaseMetrics();
    const finalize = Effect.fn("PreviewManager.finalizeControlAction")(function* (
      exit: Exit.Exit<A, PreviewManagerError>,
    ) {
      if (remoteUserInput) return;
      const completedAt = yield* currentIso;
      if (exit._tag === "Success") {
        yield* replaceAction(tabId, {
          ...actionEvent,
          status: "succeeded",
          completedAt,
        });
      } else {
        const error = Option.getOrNull(Cause.findErrorOption(exit.cause));
        const interrupted = isPreviewAutomationControlInterruptedError(error);
        const errorMessage = isPreviewOperationError(error)
          ? PreviewOperationError.toTimelineMessage(error)
          : isPreviewAutomationEvaluationError(error)
            ? PreviewAutomationEvaluationError.toTimelineMessage(error)
            : isPreviewAutomationInvalidSelectorError(error)
              ? PreviewAutomationInvalidSelectorError.toTimelineMessage(error)
              : error instanceof Error
                ? error.message
                : String(error);
        yield* replaceAction(tabId, {
          ...actionEvent,
          status: interrupted ? "interrupted" : "failed",
          completedAt,
          error: errorMessage,
        });
      }
      const tabs = yield* SynchronizedRef.get(tabsRef);
      if (tabs.has(tabId)) yield* update(tabId, { controller: "none" });
    });
    return yield* Effect.gen(function* () {
      const control = yield* whileWebContentsAvailable(tabId, wc, ensureControlSession(tabId, wc));
      const execute = Effect.fn("PreviewManager.executeControlAction")(function* () {
        if (!remoteUserInput) {
          yield* update(tabId, { controller: "agent" });
          yield* markAgentWorkingTab(tabId);
        }
        const send: SendCommand = Effect.fn("PreviewManager.sendCommand")(
          function* (method, commandParams, sessionId) {
            const before = (yield* Ref.get(controlEpochRef)).get(tabId) ?? 0;
            if (
              !remoteUserInput &&
              (before !== epoch || (inputAction && inputGeneration !== userInputGeneration))
            ) {
              return yield* new PreviewAutomationControlInterruptedError({
                operation: action,
                tabId,
                webContentsId: wc.id,
              });
            }
            yield* ensureCurrentWebContents(tabId, wc);
            const result = yield* attemptPromise(
              { operation: `${action}.${method}`, tabId, webContentsId: wc.id },
              () => sendDebuggerCommand(wc, method, commandParams, sessionId),
            );
            yield* ensureCurrentWebContents(tabId, wc);
            const after = (yield* Ref.get(controlEpochRef)).get(tabId) ?? 0;
            if (
              !remoteUserInput &&
              (after !== epoch || (inputAction && inputGeneration !== userInputGeneration))
            ) {
              return yield* new PreviewAutomationControlInterruptedError({
                operation: action,
                tabId,
                webContentsId: wc.id,
              });
            }
            return result;
          },
        );
        // Cleanup commands must still run after human input invalidates the action's
        // control epoch. Otherwise a partially dispatched input can leave Chromium
        // with a held key or focus emulation enabled for subsequent actions.
        const sendCleanup: SendCommand = Effect.fn("PreviewManager.sendCleanupCommand")(
          function* (method, commandParams, sessionId) {
            yield* ensureCurrentWebContents(tabId, wc);
            return yield* attemptPromise(
              {
                operation: `${action}.cleanup.${method}`,
                tabId,
                webContentsId: wc.id,
              },
              () => sendDebuggerCommand(wc, method, commandParams, sessionId),
            );
          },
        );
        // Best effort: without it a picker simply opens natively, as before.
        if (inputAction) yield* holdFileChoosersForAgent(tabId, wc, send).pipe(Effect.ignore);
        return yield* use(send, sendCleanup, control);
      });
      return yield* whileWebContentsAvailable(tabId, wc, control.semaphore.withPermit(execute()));
    }).pipe(
      Effect.onExit(finalize),
      Effect.ensuring(
        Effect.gen(function* () {
          activityLeases.release(tabId, actionEvent.id);
          yield* recordActivityLeaseMetrics();
          if (
            !hasControlActivity(tabId) &&
            (yield* SynchronizedRef.get(tabsRef)).get(tabId)?.colorScheme === "system"
          ) {
            yield* detachControlSession(wc.id);
          }
        }),
      ),
    );
  });

  const evaluateWithDebugger = <A = unknown>(
    tabId: string,
    send: SendCommand,
    expression: string,
    options: DebuggerEvaluationOptions,
  ): Effect.Effect<A, PreviewManagerError> =>
    send(
      "Runtime.evaluate",
      {
        expression,
        awaitPromise: options.awaitPromise ?? true,
        returnByValue: options.returnByValue,
        userGesture: options.userGesture ?? false,
        ...(options.contextId === undefined ? {} : { contextId: options.contextId }),
      },
      options.sessionId,
    ).pipe(
      Effect.flatMap((rawResponse) => {
        const response = rawResponse as CdpEvaluationResult;
        if (!response.exceptionDetails) {
          return Effect.succeed(response.result?.value as A);
        }
        const detail = previewAutomationEvaluationDetail(response.exceptionDetails);
        return Effect.fail(
          new PreviewAutomationEvaluationError({
            tabId,
            detailKind: detail.detailKind,
            detailLength: detail.detail?.length ?? 0,
            cause: response.exceptionDetails,
          }),
        );
      }),
    );

  const automationLocator = (input: {
    readonly selector?: string | undefined;
    readonly locator?: string | undefined;
  }): string | null => input.locator ?? (input.selector ? `css=${input.selector}` : null);

  const automationSelectorDiagnostics = (input: {
    readonly selector?: string | undefined;
    readonly locator?: string | undefined;
  }): {
    readonly selectorKind: PreviewAutomationSelectorKind;
    readonly selectorLength?: number;
  } => {
    if (input.locator !== undefined) {
      return { selectorKind: "locator", selectorLength: input.locator.length };
    }
    if (input.selector !== undefined) {
      return { selectorKind: "selector", selectorLength: input.selector.length };
    }
    return { selectorKind: "focused-element" };
  };

  const ensurePlaywrightInjected = Effect.fn("PreviewManager.ensurePlaywrightInjected")(function* (
    tabId: string,
    send: SendCommand,
  ) {
    while (true) {
      const wc = yield* requireWebContents(tabId);
      const cached = playwrightExecutionContexts.get(tabId);
      if (cached?.webContentsId === wc.id) return cached.executionContextId;
      if (cached) invalidatePlaywrightExecutionContext(tabId);

      const generation = playwrightExecutionContextGenerations.get(tabId) ?? 0;
      yield* send("Page.enable");
      const frameTreeResponse = (yield* send("Page.getFrameTree")) as {
        readonly frameTree?: { readonly frame?: { readonly id?: unknown } };
      };
      const frameId = frameTreeResponse.frameTree?.frame?.id;
      if (typeof frameId !== "string" || frameId.length === 0) {
        return yield* new PreviewOperationError({
          operation: "ensurePlaywrightInjected.getMainFrame",
          tabId,
          webContentsId: wc.id,
          cause: new Error("Chromium did not return a main frame for the preview."),
        });
      }
      const isolatedWorldResponse = (yield* send("Page.createIsolatedWorld", {
        frameId,
        worldName: "t3-preview-playwright",
      })) as { readonly executionContextId?: unknown };
      const executionContextId = isolatedWorldResponse.executionContextId;
      if (typeof executionContextId !== "number") {
        return yield* new PreviewOperationError({
          operation: "ensurePlaywrightInjected.createIsolatedWorld",
          tabId,
          webContentsId: wc.id,
          cause: new Error("Chromium did not create a utility-world execution context."),
        });
      }
      const expression = yield* playwrightInstallExpression.pipe(
        Effect.mapError(
          (cause) =>
            new PreviewOperationError({
              operation: "ensurePlaywrightInjected",
              tabId,
              webContentsId: wc.id,
              cause,
            }),
        ),
      );
      yield* evaluateWithDebugger<boolean>(tabId, send, expression, {
        returnByValue: true,
        contextId: executionContextId,
      });
      yield* ensureCurrentWebContents(tabId, wc);
      if (generation !== (playwrightExecutionContextGenerations.get(tabId) ?? 0)) continue;
      playwrightExecutionContexts.set(tabId, {
        webContentsId: wc.id,
        executionContextId,
      });
      return executionContextId;
    }
  });

  const cancelPickElement = Effect.fn("PreviewManager.cancelPickElement")(function* (
    tabId: string,
  ) {
    const session = (yield* Ref.get(pickSessionsRef)).get(tabId);
    if (session) yield* session.cancel;
  });

  const detachListeners = Effect.fn("PreviewManager.detachListeners")(function* (
    webContentsId: number,
  ) {
    const managed = yield* Ref.modify(attachedRef, (attached) => [
      attached.get(webContentsId),
      replaceMap(attached, (copy) => {
        copy.delete(webContentsId);
      }),
    ]);
    if (managed) {
      yield* Deferred.succeed(managed.unavailable, undefined);
      yield* Scope.close(managed.scope, Exit.void).pipe(Effect.ignore);
    }
  });

  const handleWebContentsDestroyed = Effect.fn("PreviewManager.handleWebContentsDestroyed")(
    function* (tabId: string, webContentsId: number) {
      const currentTab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (currentTab?.webContentsId === webContentsId) {
        yield* closePopupWindowsForTab(tabId);
        yield* cancelTabDiagnosticsPublish(tabId);
      }
      // Wake any action blocked on Chromium before closing its debugger/listener
      // scopes. This prevents teardown from leaving an in-flight Promise holding
      // the dead Electron wrapper until a command timeout fires.
      invalidatePlaywrightExecutionContext(tabId, webContentsId);
      automationForegroundWebContentsIds.delete(webContentsId);
      yield* markWebContentsUnavailable(webContentsId);
      const updatedAt = yield* currentIso;
      const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
        const current = tabs.get(tabId);
        if (current?.webContentsId !== webContentsId) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        const state: PreviewTabState = {
          ...current,
          webContentsId: null,
          snapshotStageId: null,
          controller: "none",
          devToolsOpen: false,
          consoleEntries: [],
          networkEntries: [],
          updatedAt,
        };
        return [
          Option.some(state),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, state);
          }),
        ] as const;
      });
      if (Option.isSome(next)) {
        yield* Ref.update(controlEpochRef, (epochs) =>
          replaceMap(epochs, (copy) => {
            copy.set(tabId, (epochs.get(tabId) ?? 0) + 1);
          }),
        );
      }
      yield* Effect.all(
        [
          detachControlSession(webContentsId),
          detachListeners(webContentsId),
          clearWebContentsDiagnostics(webContentsId),
        ],
        { concurrency: 3, discard: true },
      );
      if (Option.isSome(next)) yield* emit(tabId, next.value);
    },
  );

  const detachPopupWindow = Effect.fn("PreviewManager.detachPopupWindow")(function* (
    tabId: string,
    webContentsId: number,
  ) {
    const sessions = popupWindowsByTab.get(tabId) ?? [];
    const session = sessions.find((candidate) => candidate.webContents.id === webContentsId);
    if (!session) return;

    const remaining = sessions.filter((candidate) => candidate.webContents.id !== webContentsId);
    if (remaining.length > 0) popupWindowsByTab.set(tabId, remaining);
    else popupWindowsByTab.delete(tabId);
    popupTabByWebContentsId.delete(webContentsId);
    invalidatePlaywrightExecutionContext(tabId, webContentsId);
    automationForegroundWebContentsIds.delete(webContentsId);
    yield* markWebContentsUnavailable(webContentsId);
    yield* Effect.all(
      [
        detachControlSession(webContentsId),
        detachListeners(webContentsId),
        clearWebContentsDiagnostics(webContentsId),
      ],
      { concurrency: 3, discard: true },
    );
    if ((yield* SynchronizedRef.get(tabsRef)).has(tabId)) {
      // The remote frame switches back to the opener as soon as the child
      // closes. Emit even though the persisted tab fields did not change so
      // every client refreshes that surface promptly.
      yield* update(tabId, {});
    }
  });

  const closePopupWindowsForTab = Effect.fn("PreviewManager.closePopupWindowsForTab")(function* (
    tabId: string,
  ) {
    const sessions = [...(popupWindowsByTab.get(tabId) ?? [])];
    for (const session of sessions) {
      yield* detachPopupWindow(tabId, session.webContents.id);
      yield* attempt(
        {
          operation: "closePopupWindow",
          tabId,
          webContentsId: session.webContents.id,
        },
        () => {
          if (session.window.isDestroyed()) return;
          recordWindowsDesktopShutdown(environment, {
            event: "preview-popup-close-requested",
            windowId: session.window.id,
            source: "tab-cleanup",
          });
          session.window.close();
        },
      ).pipe(Effect.ignore);
    }
  });

  const attachPopupWindow = Effect.fn("PreviewManager.attachPopupWindow")(function* (
    tabId: string,
    sourceWebContentsId: number,
    window: BrowserWindow,
    blankHandoff = false,
  ) {
    const popupWebContents = window.webContents;
    if (window.isDestroyed() || popupWebContents.isDestroyed()) return;
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (
      !tab ||
      (yield* Ref.get(closingTabIdsRef)).has(tabId) ||
      (currentPopupForTab(tabId)?.webContents.id !== sourceWebContentsId &&
        tab.webContentsId !== sourceWebContentsId)
    ) {
      yield* attempt(
        { operation: "closeOrphanedPopupWindow", tabId, webContentsId: popupWebContents.id },
        () => {
          if (window.isDestroyed()) return;
          recordWindowsDesktopShutdown(environment, {
            event: "preview-popup-close-requested",
            windowId: window.id,
            source: "orphan-cleanup",
          });
          window.close();
        },
      ).pipe(Effect.ignore);
      return;
    }
    if (popupTabByWebContentsId.has(popupWebContents.id)) return;

    const scope = yield* Scope.fork(parentScope, "sequential");
    const unavailable = yield* Deferred.make<void>();
    let active = true;
    let humanInputGeneration = 0;
    let oauthCallbackPrepared = false;
    // A blank window opens hidden (see guestWindowOpenTarget) and its page's
    // first navigation decides what it becomes. A web page turns into a
    // preview tab, and the hidden window closes before its request goes out,
    // so a one-use signed link is only ever loaded once. A sign-in page,
    // content written straight into the window, or a long wait shows it.
    let blankHandoffPending = blankHandoff;
    const settleBlankHandoff = (): void => {
      blankHandoffPending = false;
      pendingBlankPopupIds.delete(popupWebContents.id);
    };
    const revealBlankPopup = (): void => {
      if (!blankHandoffPending) return;
      settleBlankHandoff();
      if (!active || window.isDestroyed()) return;
      if (mainWindowFocused) window.show();
      else window.showInactive();
      runFork(update(tabId, {}));
    };
    // A real timer tick (sleep(0) only yields), so the navigation callback
    // that asked for it has returned to Chromium first.
    const afterNavigationCallback = (action: () => void) =>
      runFork(Effect.sleep("1 millis").pipe(Effect.andThen(Effect.sync(action))));
    const handOffBlankPopup = (url: string, cancel: () => void): boolean => {
      if (!blankHandoffPending || !active) return false;
      if (blankPopupDestination(url) === "window") {
        revealBlankPopup();
        return false;
      }
      settleBlankHandoff();
      cancel();
      runFork(emitNewTabRequest({ sourceTabId: tabId, url }));
      // Never destroy the window from inside its own navigation callback:
      // Chromium keeps using it after the listener returns, and closing it
      // there crashed the app (0.1.775). Close it on a later task instead.
      afterNavigationCallback(() => {
        if (!window.isDestroyed()) window.close();
      });
      return true;
    };
    const blankNavigationStarted = (
      details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    ): void => {
      if (!blankHandoffPending || details.isSameDocument) return;
      // A frame loading inside the blank window means the page wrote content
      // into it (an iframe preview); that window is the content, so show it.
      if (!details.isMainFrame) {
        revealBlankPopup();
        return;
      }
      // `will-navigate` normally takes this first; stop a navigation it missed.
      if (/^https?:/iu.test(details.url)) {
        handOffBlankPopup(details.url, () =>
          afterNavigationCallback(() => {
            if (!popupWebContents.isDestroyed()) popupWebContents.stop();
          }),
        );
      }
    };
    const blankTitleUpdated = (): void => revealBlankPopup();
    const closed = (): void => {
      if (active) {
        runFork(detachPopupWindow(tabId, popupWebContents.id));
      }
    };
    const videoSourceChanged = () => {
      if (active && currentPopupForTab(tabId)?.webContents.id === popupWebContents.id)
        runFork(emitVideoSourceChanged(tabId));
    };
    const handleHumanInput = Effect.fn("PreviewManager.handlePopupHumanInput")(function* (
      rawSignal?: unknown,
    ) {
      if (!active || currentPopupForTab(tabId)?.webContents.id !== popupWebContents.id) return;
      if (isPreviewInputSignal(rawSignal) && rawSignal.kind === "editor-focus") {
        if (rawSignal.focused) {
          guestEditorFocusedTabs.add(tabId);
          userFocusIntent = { kind: "guest", tabId };
        } else {
          guestEditorFocusedTabs.delete(tabId);
        }
        return;
      }
      if (isPreviewInputSignal(rawSignal) && (yield* consumeExpectedAgentInput(tabId, rawSignal))) {
        return;
      }
      yield* update(tabId, { lastInteractionAt: yield* currentIso });
      noteUserInput(
        `popup-${isPreviewInputSignal(rawSignal) ? rawSignal.kind : "signal"}:${tabId}`,
        yield* currentMillis,
      );
      if (isPreviewInputSignal(rawSignal) && rawSignal.kind === "pointer") {
        userFocusIntent = { kind: "guest", tabId };
      }
      const generation = ++humanInputGeneration;
      yield* Ref.update(controlEpochRef, (epochs) =>
        replaceMap(epochs, (copy) => {
          copy.set(tabId, (epochs.get(tabId) ?? 0) + 1);
        }),
      );
      yield* update(tabId, { controller: "human" });
      yield* Effect.sleep(750);
      if (
        !active ||
        humanInputGeneration !== generation ||
        currentPopupForTab(tabId)?.webContents.id !== popupWebContents.id
      ) {
        return;
      }
      const latest = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (latest?.controller === "human") yield* update(tabId, { controller: "none" });
    });
    const humanInput = (_event: unknown, rawSignal?: unknown): void => {
      if (active) runFork(handleHumanInput(rawSignal));
    };
    const willNavigate = (
      event: Electron.Event & { readonly isMainFrame: boolean; readonly url: string },
    ): void => {
      if (event.isMainFrame && handOffBlankPopup(event.url, () => event.preventDefault())) return;
      if (
        !active ||
        oauthCallbackPrepared ||
        !event.isMainFrame ||
        !isPopupOauthCallbackNavigation(popupWebContents.getURL(), event.url)
      ) {
        return;
      }

      // A stale V8 code-cache entry can leave a script-rendered callback as a
      // permanent white window. The URL carries a one-use authorization code,
      // so reloading after the failure is inherently unreliable. Hold the
      // original navigation, clear generated code only (cookies and site data
      // stay intact), then dispatch that exact URL for its first request.
      event.preventDefault();
      oauthCallbackPrepared = true;
      const callbackUrl = event.url;
      runFork(
        Effect.gen(function* () {
          const cleared = yield* Effect.exit(
            attemptPromiseWithin(
              {
                operation: "preparePopupOauthCallback.clearCodeCaches",
                tabId,
                webContentsId: popupWebContents.id,
              },
              () => popupWebContents.session.clearCodeCaches({ urls: [] }),
              2_000,
            ),
          );
          if (Exit.isFailure(cleared)) {
            yield* Effect.logWarning("Could not clear the preview OAuth callback code cache.", {
              tabId,
              webContentsId: popupWebContents.id,
            });
          }
          if (!active || popupWebContents.isDestroyed()) return;
          yield* attemptPromise(
            {
              operation: "preparePopupOauthCallback.loadURL",
              tabId,
              webContentsId: popupWebContents.id,
            },
            () => popupWebContents.loadURL(callbackUrl),
          );
        }).pipe(
          Effect.catchCause(() =>
            Effect.sync(() => {
              // The provider can retry from the page that stayed visible. Do
              // not log the callback error: Chromium commonly embeds the full
              // one-time URL, including its authorization code, in that text.
              oauthCallbackPrepared = false;
            }).pipe(
              Effect.andThen(
                Effect.logWarning("Could not continue the preview OAuth callback.", {
                  tabId,
                  webContentsId: popupWebContents.id,
                }),
              ),
            ),
          ),
        ),
      );
    };
    yield* Scope.addFinalizer(scope, Deferred.succeed(unavailable, undefined).pipe(Effect.asVoid));
    yield* Scope.addFinalizer(
      scope,
      attempt(
        { operation: "detachPopupWindowListeners", tabId, webContentsId: popupWebContents.id },
        () => {
          active = false;
          blankHandoffPending = false;
          pendingBlankPopupIds.delete(popupWebContents.id);
          window.off("closed", closed);
          window.off("resize", videoSourceChanged);
          popupWebContents.off("zoom-changed", videoSourceChanged);
          popupWebContents.off("did-navigate", videoSourceChanged);
          if (!popupWebContents.isDestroyed()) {
            popupWebContents.off("destroyed", closed);
            popupWebContents.off("will-navigate", willNavigate);
            popupWebContents.off("did-start-navigation", blankNavigationStarted);
            popupWebContents.off("page-title-updated", blankTitleUpdated);
            popupWebContents.ipc.off(HUMAN_INPUT_CHANNEL, humanInput);
          }
        },
      ).pipe(Effect.ignore),
    );
    yield* attempt(
      { operation: "attachPopupWindowListeners", tabId, webContentsId: popupWebContents.id },
      () => {
        window.on("closed", closed);
        window.on("resize", videoSourceChanged);
        popupWebContents.on("zoom-changed", videoSourceChanged);
        popupWebContents.on("did-navigate", videoSourceChanged);
        popupWebContents.on("destroyed", closed);
        popupWebContents.on("will-navigate", willNavigate);
        popupWebContents.ipc.on(HUMAN_INPUT_CHANNEL, humanInput);
        installSignInListeners(tabId, popupWebContents);
        installSelectMenus(popupWebContents);
        popupWebContents.on("did-navigate", (_event, url) => {
          if (!popupWebContents.isDestroyed()) {
            runFork(syncPasskeysForGuest(tabId, popupWebContents, url));
          }
        });
        // "Sign in with Google" usually opens here, not in the tab itself.
        popupWebContents.on("did-start-navigation", (_event, url, _isInPlace, isMainFrame) => {
          if (isMainFrame && isPersonOnlySignInOrigin(url)) {
            runFork(releaseGuestForPersonSignIn(tabId, popupWebContents).pipe(Effect.ignore));
          }
        });
        if (blankHandoff) {
          pendingBlankPopupIds.add(popupWebContents.id);
          popupWebContents.on("did-start-navigation", blankNavigationStarted);
          popupWebContents.on("page-title-updated", blankTitleUpdated);
        }
      },
    ).pipe(Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)));
    if (blankHandoff) {
      runFork(
        Effect.sleep(BLANK_POPUP_REVEAL_MS).pipe(Effect.andThen(Effect.sync(revealBlankPopup))),
      );
    }

    const sessions = popupWindowsByTab.get(tabId) ?? [];
    popupWindowsByTab.set(tabId, [
      ...sessions,
      { window, webContents: popupWebContents, sourceWebContentsId },
    ]);
    popupTabByWebContentsId.set(popupWebContents.id, tabId);
    yield* Ref.update(attachedRef, (attached) =>
      replaceMap(attached, (copy) => {
        copy.set(popupWebContents.id, { scope, unavailable });
      }),
    );
    invalidatePlaywrightExecutionContext(tabId);
    yield* update(tabId, {});
    // A popup can appear while an agent's one-minute foreground lease is
    // active. Bring the new target into that same lease immediately so the
    // very next snapshot or phone tap sees a ready auth page.
    yield* activateAutomationForegroundIfActiveForTab(tabId, popupWebContents).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not foreground a preview popup window.", {
          tabId,
          webContentsId: popupWebContents.id,
          cause,
        }),
      ),
    );
  });

  const matchAppForwardedShortcut = (input: Electron.Input): AppForwardedShortcut | null => {
    if (input.type !== "keyDown") return null;
    const modPressed =
      hostPlatform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
    const normalizedKey = input.key.toLowerCase();
    const byKey =
      APP_FORWARDED_SHORTCUTS.find(
        (shortcut) =>
          shortcut.key.toLowerCase() === normalizedKey &&
          shortcut.mod === modPressed &&
          shortcut.shift === input.shift &&
          shortcut.alt === input.alt,
      ) ?? null;
    if (byKey) return byKey;
    // Only fall back to physical `code` when Alt/Option or a dead/non-printable key
    // mangled `input.key` (e.g. macOS Option+Cmd+I -> "Dead" or Option+Cmd+J -> "∆"),
    // preserving logical key positions on non-QWERTY layouts like Dvorak/Colemak.
    if (!input.alt && input.key !== "Dead" && input.key.length === 1) return null;
    return (
      APP_FORWARDED_SHORTCUTS.find(
        (shortcut) =>
          shortcut.code !== undefined &&
          shortcut.code === input.code &&
          shortcut.mod === modPressed &&
          shortcut.shift === input.shift &&
          shortcut.alt === input.alt,
      ) ?? null
    );
  };

  const isAppShortcutPress = (input: Electron.Input): boolean =>
    matchAppForwardedShortcut(input) !== null;

  const isPushToTalkKey = (input: Electron.Input): boolean =>
    input.code === "KeyD" || input.key.toLowerCase() === "d";

  const isPushToTalkPress = (input: Electron.Input): boolean =>
    input.type === "keyDown" &&
    isPushToTalkKey(input) &&
    !input.shift &&
    !input.alt &&
    (hostPlatform === "darwin" ? input.meta && !input.control : input.control && !input.meta);

  const isPushToTalkRelease = (
    input: Electron.Input,
    active = forwardedPushToTalkActive,
  ): boolean => {
    if (input.type !== "keyUp" || !active) return false;
    const key = input.key.toLowerCase();
    return (
      isPushToTalkKey(input) ||
      (hostPlatform === "darwin"
        ? key === "meta" || input.code === "MetaLeft" || input.code === "MetaRight"
        : key === "control" || input.code === "ControlLeft" || input.code === "ControlRight")
    );
  };

  const beginPushToTalkInput = (): void => {
    // Every physical press owns a generation, including one that arrives while
    // an older release is still recording its timestamp asynchronously.
    pushToTalkInputGeneration += 1;
    pushToTalkInputActive = true;
    forwardedPushToTalkActive = true;
  };

  /** Records the release before reopening the automation gate. */
  const finishPushToTalkInput = (): void => {
    forwardedPushToTalkActive = false;
    if (!pushToTalkInputActive) return;
    const generation = pushToTalkInputGeneration;
    runFork(
      Effect.gen(function* () {
        noteUserInput("push-to-talk-release", yield* currentMillis);
        // A rapid new press owns a new generation. Its hold must not be cleared
        // by an older release whose clock read happened to resume afterwards.
        if (pushToTalkInputGeneration === generation) pushToTalkInputActive = false;
      }),
    );
  };

  const shouldForwardAppShortcut = (input: Electron.Input): boolean => {
    if (isPushToTalkPress(input)) {
      beginPushToTalkInput();
      return true;
    }
    if (isPushToTalkRelease(input)) {
      finishPushToTalkInput();
      return true;
    }
    return isAppShortcutPress(input);
  };

  const computeNavStatus = (wc: Electron.WebContents): PreviewNavStatus => {
    const url = wc.getURL();
    const title = wc.getTitle();
    if (url === "" || url === "about:blank") return { kind: "Idle" };
    if (wc.isLoading()) return { kind: "Loading", url, title };
    return { kind: "Success", url, title };
  };

  const settleDispatchedNavigation = Effect.fn("PreviewManager.settleDispatchedNavigation")(
    function* (
      tabId: string,
      wc: Electron.WebContents,
      url: string,
      sequence: number,
      failure?: unknown,
    ) {
      const activeAttempt = navigationAttemptsByTab.get(tabId);
      if (
        wc.isDestroyed() ||
        activeAttempt?.sequence !== sequence ||
        activeAttempt.webContentsId !== wc.id
      ) {
        return;
      }
      const attemptState = activeAttempt;
      const navStatus =
        failure === undefined
          ? computeNavStatus(wc)
          : (() => {
              const described = describeNavigationLoadFailure(failure);
              if (
                described.code === -3 &&
                attemptState.mainFrameStarted &&
                !attemptState.mainFrameCommitted
              ) {
                return null;
              }
              return described.code === -3 && attemptState.mainFrameCommitted
                ? computeNavStatus(wc)
                : ({
                    kind: "LoadFailed",
                    url,
                    title: wc.getTitle(),
                    ...described,
                  } satisfies PreviewNavStatus);
            })();
      // Redirects often reject the original loadURL Promise with ERR_ABORTED
      // after the requested main frame has started. That rejection is not a
      // receipt for either success or failure; keep the optimistic target
      // until the redirect chain commits or emits a main-frame load failure.
      if (navStatus === null) return;
      const updatedAt = yield* currentIso;
      const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
        const current = tabs.get(tabId);
        if (
          !current ||
          current.webContentsId !== wc.id ||
          current.navStatus.kind !== "Loading" ||
          current.navStatus.url !== url ||
          navigationAttemptsByTab.get(tabId)?.sequence !== sequence ||
          navigationAttemptsByTab.get(tabId)?.webContentsId !== wc.id
        ) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        const state: PreviewTabState = { ...current, navStatus, updatedAt };
        return [
          Option.some(state),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, state);
          }),
        ] as const;
      });
      if (Option.isNone(next)) {
        const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
        if (
          navigationAttemptsByTab.get(tabId)?.sequence === sequence &&
          navigationAttemptsByTab.get(tabId)?.webContentsId === wc.id &&
          (!current ||
            (current.webContentsId === wc.id &&
              (current.navStatus.kind !== "Loading" || current.navStatus.url !== url)))
        ) {
          navigationAttemptsByTab.delete(tabId);
        }
        return;
      }
      navigationAttemptsByTab.delete(tabId);
      yield* emit(tabId, next.value);
      if (failure !== undefined) {
        yield* Effect.logWarning("Desktop preview navigation did not complete.", {
          tabId,
          webContentsId: wc.id,
          url,
          cause: failure,
        });
      }
    },
  );

  const dispatchNavigation = Effect.fn("PreviewManager.dispatchNavigation")(function* (
    tabId: string,
    wc: Electron.WebContents,
    url: string,
    sequence: number,
  ) {
    const dispatched = yield* Effect.exit(
      attempt({ operation: "navigate.dispatchLoadURL", tabId, webContentsId: wc.id }, () =>
        wc.loadURL(url),
      ),
    );
    if (Exit.isFailure(dispatched)) {
      const failure = Option.getOrThrow(Cause.findErrorOption(dispatched.cause));
      yield* settleDispatchedNavigation(tabId, wc, url, sequence, failure);
      return;
    }
    const load = dispatched.value;
    runFork(
      whileWebContentsAvailable(
        tabId,
        wc,
        attemptPromise({ operation: "navigate.loadURL", tabId, webContentsId: wc.id }, () => load),
      ).pipe(
        Effect.matchEffect({
          onFailure: (failure) =>
            failure._tag === "PreviewOperationError"
              ? settleDispatchedNavigation(tabId, wc, url, sequence, failure)
              : Effect.void,
          onSuccess: () => settleDispatchedNavigation(tabId, wc, url, sequence),
        }),
        Effect.catchCause((cause) =>
          Effect.logError("Desktop preview navigation watcher failed.", {
            tabId,
            webContentsId: wc.id,
            url,
            cause,
          }),
        ),
      ),
    );
  });

  const consumeExpectedAgentInput = Effect.fn("PreviewManager.consumeExpectedAgentInput")(
    function* (tabId: string, signal: PreviewInputSignal) {
      const now = yield* currentMillis;
      const windowUntil = agentInputWindows.get(tabId);
      const windowOpen = windowUntil !== undefined && windowUntil > now;
      if (windowUntil !== undefined && !windowOpen) {
        agentInputWindows.delete(tabId);
      }
      return yield* Ref.modify(expectedAgentInputsRef, (allExpected) => {
        const pending = (allExpected.get(tabId) ?? []).filter(
          (expected) => expected.expiresAt > now,
        );
        const index = pending.findIndex((expected) => inputSignalsMatch(expected.signal, signal));
        if (index >= 0) {
          // One action emits several events against a single registration
          // (a click is mouseMoved + mousePressed + mouseReleased). While its
          // window is open the same expectation covers the whole burst, so
          // match without consuming; outside it, consume as before.
          const nextPending = windowOpen
            ? pending
            : pending.filter((_, pendingIndex) => pendingIndex !== index);
          return [
            true,
            replaceMap(allExpected, (copy) => {
              if (nextPending.length === 0) copy.delete(tabId);
              else copy.set(tabId, nextPending);
            }),
          ] as const;
        }
        return [
          false,
          replaceMap(allExpected, (copy) => {
            if (pending.length === 0) copy.delete(tabId);
            else copy.set(tabId, pending);
          }),
        ] as const;
      });
    },
  );

  const expectAgentInput = Effect.fn("PreviewManager.expectAgentInput")(function* (
    tabId: string,
    signal: PreviewInputSignal,
  ) {
    const now = yield* currentMillis;
    agentInputWindows.set(tabId, now + AGENT_INPUT_WINDOW_MS);
    yield* Ref.update(expectedAgentInputsRef, (allExpected) =>
      replaceMap(allExpected, (copy) => {
        const pending = (allExpected.get(tabId) ?? []).filter(
          (expected) => expected.expiresAt > now,
        );
        copy.set(tabId, [...pending, { signal, expiresAt: now + 1_000 }]);
      }),
    );
  });

  const registerSynchronousAgentKey = (tabId: string, signal: PreviewInputSignal): void => {
    if (signal.kind !== "key") return;
    synchronousAgentKeyInputs.set(tabId, [...(synchronousAgentKeyInputs.get(tabId) ?? []), signal]);
  };

  const unregisterSynchronousAgentKey = (tabId: string, signal: PreviewInputSignal): void => {
    if (signal.kind !== "key") return;
    const pending = synchronousAgentKeyInputs.get(tabId) ?? [];
    const index = pending.findIndex((expected) => inputSignalsMatch(expected, signal));
    if (index < 0) return;
    const next = pending.filter((_, pendingIndex) => pendingIndex !== index);
    if (next.length === 0) synchronousAgentKeyInputs.delete(tabId);
    else synchronousAgentKeyInputs.set(tabId, next);
  };

  const isSynchronousAgentKey = (tabId: string, input: Electron.Input): boolean =>
    (synchronousAgentKeyInputs.get(tabId) ?? []).some((expected) =>
      inputSignalsMatch(expected, { kind: "key", key: input.key, code: input.code }),
    );

  /**
   * Tabs being handed an agent's key with `sendInputEvent` right now. The call
   * runs `before-input-event` before it returns, so every packet it sends,
   * whatever key and code Electron derives for it, is the agent's.
   */
  const directAgentKeyTabs = new Set<string>();

  /** Only the exact key currently being dispatched is agent input. */
  const isAgentOriginatedKey = (tabId: string, input: Electron.Input): boolean =>
    directAgentKeyTabs.has(tabId) || isSynchronousAgentKey(tabId, input);

  /**
   * The person pressed or clicked in this guest, so its next file picker is
   * theirs to see. Synchronous on purpose: the debugger applies the change
   * before the press that may open a picker reaches the page.
   */
  const returnFileChoosersToPerson = (wc: Electron.WebContents): void => {
    if (!agentFileChooserWebContentsIds.delete(wc.id)) return;
    try {
      wc.debugger
        .sendCommand("Page.setInterceptFileChooserDialog", { enabled: false })
        .catch(() => undefined);
    } catch {
      // The debugger already detached, and nothing intercepts without it.
    }
  };

  /** An agent is about to press or click: a picker the page opens is held for it. */
  const holdFileChoosersForAgent = Effect.fn("PreviewManager.holdFileChoosersForAgent")(function* (
    tabId: string,
    wc: Electron.WebContents,
    send: SendCommand,
  ) {
    if (agentFileChooserWebContentsIds.has(wc.id)) return;
    // Chromium only reports a held picker on a session with Page enabled;
    // without it the picker opens natively even while interception is on.
    yield* send("Page.enable");
    yield* attemptPromise(
      { operation: "holdFileChoosersForAgent", tabId, webContentsId: wc.id },
      () => {
        // Marked in the same turn as the dispatch, so a person's press that
        // lands after it always sees the mark and turns interception back off.
        agentFileChooserWebContentsIds.add(wc.id);
        return wc.debugger.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true });
      },
    ).pipe(Effect.tapError(() => Effect.sync(() => agentFileChooserWebContentsIds.delete(wc.id))));
  });

  // Chrome's right-click menu, rebuilt for the embedded browser. The guest is a
  // <webview> living inside the main window, so the menu pops against that
  // window; and every item drives this WebContents by hand rather than using
  // Electron's menu roles, because a role targets whichever WebContents the app
  // considers focused, which is not reliably the guest the user clicked in.
  const showGuestContextMenu = Effect.fn("PreviewManager.showGuestContextMenu")(function* (
    tabId: string,
    wc: Electron.WebContents,
    params: Electron.ContextMenuParams,
  ) {
    if (wc.isDestroyed()) return;
    const mainWindow = yield* Ref.get(mainWindowRef);
    const window = Option.getOrElse(mainWindow, () => BrowserWindow.fromWebContents(wc));
    if (window === null || window.isDestroyed()) return;
    // Fire-and-forget so a click handler never leaves a native menu on screen
    // waiting for an Effect: the menu is already gone by the time these run.
    const guest = (act: (contents: Electron.WebContents) => void) => (): void => {
      if (wc.isDestroyed()) return;
      runFork(
        attempt({ operation: "contextMenuAction", tabId, webContentsId: wc.id }, () =>
          act(wc),
        ).pipe(Effect.ignore),
      );
    };
    const openTab = (url: string): void => {
      runFork(emitNewTabRequest({ sourceTabId: tabId, url }));
    };
    const template = buildPreviewContextMenuTemplate(
      {
        pageURL: params.pageURL,
        linkURL: params.linkURL,
        linkText: params.linkText,
        srcURL: params.srcURL,
        mediaType: params.mediaType,
        isEditable: params.isEditable,
        selectionText: params.selectionText,
        misspelledWord: params.misspelledWord,
        dictionarySuggestions: params.dictionarySuggestions,
        editFlags: params.editFlags,
      },
      {
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
      },
      {
        goBack: guest((contents) => {
          if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
        }),
        goForward: guest((contents) => {
          if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
        }),
        reload: guest((contents) => contents.reload()),
        openInNewTab: (url) => openTab(url),
        // Anything leaving for the user's real browser goes through the same
        // normalizer as an address-bar entry, so a javascript: or file: target
        // in a page cannot become a shell.openExternal argument.
        openExternally: (url) => {
          runFork(
            attempt({ operation: "contextMenuOpenExternal", tabId }, () =>
              normalizePreviewUrl(url),
            ).pipe(
              Effect.flatMap((normalized) =>
                attemptPromise({ operation: "contextMenuOpenExternal", tabId }, () =>
                  shell.openExternal(normalized),
                ),
              ),
              Effect.ignore,
            ),
          );
        },
        downloadUrl: guest((contents) => contents.downloadURL(params.srcURL)),
        copyText: (text) => {
          runFork(
            attempt({ operation: "contextMenuCopyText", tabId }, () =>
              clipboard.writeText(text),
            ).pipe(Effect.ignore),
          );
        },
        copyImage: guest((contents) => contents.copyImageAt(params.x, params.y)),
        searchWeb: (query) => openTab(webSearchUrl(query)),
        replaceMisspelling: (word) => guest((contents) => contents.replaceMisspelling(word))(),
        addToDictionary: (word) =>
          guest((contents) => contents.session.addWordToSpellCheckerDictionary(word))(),
        undo: guest((contents) => contents.undo()),
        redo: guest((contents) => contents.redo()),
        cut: guest((contents) => contents.cut()),
        copy: guest((contents) => contents.copy()),
        paste: guest((contents) => contents.paste()),
        pasteAndMatchStyle: guest((contents) => contents.pasteAndMatchStyle()),
        selectAll: guest((contents) => contents.selectAll()),
        print: guest((contents) => contents.print()),
        inspect: guest((contents) => contents.inspectElement(params.x, params.y)),
      },
    );
    yield* attempt({ operation: "contextMenu", tabId, webContentsId: wc.id }, () =>
      Menu.buildFromTemplate(template).popup({ window }),
    ).pipe(Effect.ignore);
  });

  const attachListeners = Effect.fn("PreviewManager.attachListeners")(function* (
    tabId: string,
    wc: Electron.WebContents,
  ) {
    const scope = yield* Scope.fork(parentScope, "sequential");
    const unavailable = yield* Deferred.make<void>();
    const webContentsId = wc.id;
    let listenersActive = true;
    const videoSourceChanged = (event?: Electron.IpcMainEvent) => {
      if (!listenersActive || (event !== undefined && event.senderFrame !== wc.mainFrame)) return;
      const current = SynchronizedRef.getUnsafe(tabsRef).get(tabId);
      if (current && isCurrentWebContentsForTab(current, wc.id))
        runFork(emitVideoSourceChanged(tabId));
    };
    const videoZoomChanged = () => videoSourceChanged();
    let humanInputGeneration = 0;
    let directNewTabIntent: string | null = null;
    let directNewTabIntentGeneration = 0;
    const updateCurrentWebContents = Effect.fn("PreviewManager.updateCurrentWebContents")(
      function* (
        patch: Partial<PreviewTabState>,
        predicate: (state: PreviewTabState) => boolean = () => true,
      ) {
        const updatedAt = yield* currentIso;
        const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
          const current = tabs.get(tabId);
          if (current?.webContentsId !== webContentsId || !predicate(current)) {
            return [Option.none<PreviewTabState>(), tabs] as const;
          }
          const state: PreviewTabState = { ...current, ...patch, updatedAt };
          return [
            Option.some(state),
            replaceMap(tabs, (copy) => {
              copy.set(tabId, state);
            }),
          ] as const;
        });
        if (Option.isSome(next)) yield* emit(tabId, next.value);
        return next;
      },
    );
    const syncState = Effect.fn("PreviewManager.syncWebContentsState")(function* (
      preserveLoadFailure: boolean,
    ) {
      if (wc.isDestroyed()) return;
      const zoomFactor = yield* attempt(
        { operation: "syncWebContentsState.getZoomFactor", tabId, webContentsId: wc.id },
        () => wc.getZoomFactor(),
      ).pipe(Effect.option);
      if (wc.isDestroyed()) return;
      const computedNavStatus = computeNavStatus(wc);
      const canGoBack = wc.navigationHistory.canGoBack();
      const canGoForward = wc.navigationHistory.canGoForward();
      const updatedAt = yield* currentIso;
      const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
        const current = tabs.get(tabId);
        if (!current || current.webContentsId !== webContentsId) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        const candidateNavigation =
          current.navStatus.kind === "Loading" ? navigationAttemptsByTab.get(tabId) : undefined;
        const pendingNavigation =
          candidateNavigation?.webContentsId === webContentsId ? candidateNavigation : undefined;
        // Gmail and similar apps keep `isLoading()` true after the main frame
        // commits (inbox sync, long poll). Requiring Success here froze the
        // chrome and agent on the pre-redirect URL (accounts.google.com)
        // while the guest was already showing the committed page.
        const lifecycleCanSettlePendingNavigation = pendingNavigation?.mainFrameCommitted === true;
        // Electron emits did-stop-loading after did-fail-load. At that point the
        // failed guest is no longer "loading", but it has not successfully
        // navigated anywhere. Keep the failure until a new load actually starts.
        // A title/stop event from the previous page may also already be queued
        // when loadURL is dispatched. It is not a receipt for the requested
        // page and must not replace the optimistic Loading target.
        const navStatus = pendingNavigation
          ? lifecycleCanSettlePendingNavigation
            ? computedNavStatus
            : current.navStatus
          : preserveLoadFailure &&
              current.navStatus.kind === "LoadFailed" &&
              computedNavStatus.kind === "Success"
            ? current.navStatus
            : computedNavStatus;
        const state: PreviewTabState = {
          ...current,
          navStatus,
          canGoBack,
          canGoForward,
          ...(Option.isSome(zoomFactor) ? { zoomFactor: zoomFactor.value } : {}),
          updatedAt,
        };
        return [
          Option.some(state),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, state);
          }),
        ] as const;
      });
      if (Option.isSome(next)) {
        if (next.value.navStatus.kind !== "Loading") navigationAttemptsByTab.delete(tabId);
        yield* emit(tabId, next.value);
      }
    });
    const sync = () => {
      if (listenersActive) runFork(syncState(true));
    };
    // Remote listeners hear a tab only while it makes sound, so the renderer
    // that captures it needs to know the moment that starts and stops.
    const audioStateChanged = (event: { readonly audible: boolean }): void => {
      if (!listenersActive) return;
      runFork(
        Effect.gen(function* () {
          const updatedAt = yield* currentIso;
          const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
            const current = tabs.get(tabId);
            if (
              !current ||
              current.webContentsId !== webContentsId ||
              (current.audible ?? false) === event.audible
            ) {
              return [Option.none<PreviewTabState>(), tabs] as const;
            }
            const state: PreviewTabState = { ...current, audible: event.audible, updatedAt };
            return [
              Option.some(state),
              replaceMap(tabs, (copy) => {
                copy.set(tabId, state);
              }),
            ] as const;
          });
          if (Option.isSome(next)) yield* emit(tabId, next.value);
        }),
      );
    };
    const navigationCommitted = (_event: Electron.Event, url: string): void => {
      if (!listenersActive) return;
      // A new document has no authenticator, and any sooner the old one is still there.
      runFork(syncPasskeysForGuest(tabId, wc, url));
      invalidatePlaywrightExecutionContext(tabId, webContentsId);
      const attempt = navigationAttemptsByTab.get(tabId);
      if (attempt?.webContentsId === webContentsId && attempt.mainFrameStarted) {
        navigationAttemptsByTab.set(tabId, { ...attempt, mainFrameCommitted: true });
      }
      recheckSignInPage(wc);
      runFork(syncState(false));
      videoSourceChanged();
    };
    const inPageNavigationCommitted = (
      _event: Electron.Event,
      _url: string,
      isMainFrame: boolean,
    ): void => {
      if (!listenersActive || !isMainFrame) return;
      invalidatePlaywrightExecutionContext(tabId, webContentsId);
      const attempt = navigationAttemptsByTab.get(tabId);
      if (attempt?.webContentsId === webContentsId && attempt.mainFrameStarted) {
        navigationAttemptsByTab.set(tabId, { ...attempt, mainFrameCommitted: true });
      }
      recheckSignInPage(wc);
      runFork(syncState(false));
    };
    const navigationStarted = (
      _event: Electron.Event,
      url: string,
      _isInPlace: boolean,
      isMainFrame: boolean,
    ): void => {
      if (!listenersActive || !isMainFrame) return;
      if (isPersonOnlySignInOrigin(url)) {
        runFork(releaseGuestForPersonSignIn(tabId, wc).pipe(Effect.ignore));
      }
      invalidatePlaywrightExecutionContext(tabId, webContentsId);
      const attempt = navigationAttemptsByTab.get(tabId);
      if (attempt?.webContentsId === webContentsId && attempt.url === url) {
        navigationAttemptsByTab.set(tabId, { ...attempt, mainFrameStarted: true });
      }
    };
    const failed = (
      _event: Event,
      code: number,
      description: string,
      validatedUrl: string,
      isMainFrame: boolean,
    ): void => {
      if (!listenersActive || code === -3 || !isMainFrame || wc.isDestroyed()) return;
      runFork(
        Effect.gen(function* () {
          const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
          if (current?.webContentsId !== webContentsId) return;
          const pendingNavigation = navigationAttemptsByTab.get(tabId);
          const matchedNavigationStarted =
            current?.navStatus.kind === "Loading" &&
            pendingNavigation?.webContentsId === webContentsId &&
            pendingNavigation?.url === current.navStatus.url &&
            pendingNavigation.mainFrameStarted;
          if (
            current?.navStatus.kind === "Loading" &&
            validatedUrl.length > 0 &&
            current.navStatus.url !== validatedUrl &&
            !matchedNavigationStarted
          ) {
            return;
          }
          const updatedAt = yield* currentIso;
          const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
            const latest = tabs.get(tabId);
            if (latest?.webContentsId !== webContentsId) {
              return [Option.none<PreviewTabState>(), tabs] as const;
            }
            const state: PreviewTabState = {
              ...latest,
              navStatus: {
                kind: "LoadFailed",
                url: validatedUrl || wc.getURL(),
                title: wc.getTitle(),
                code,
                description,
              },
              updatedAt,
            };
            return [
              Option.some(state),
              replaceMap(tabs, (copy) => {
                copy.set(tabId, state);
              }),
            ] as const;
          });
          if (Option.isSome(next)) yield* emit(tabId, next.value);
          if (Option.isSome(next) && navigationAttemptsByTab.get(tabId) === pendingNavigation) {
            navigationAttemptsByTab.delete(tabId);
          }
        }),
      );
    };
    let lastPassiveInputStampMs = 0;
    const handleHumanInput = Effect.fn("PreviewManager.handleHumanInput")(function* (
      rawSignal?: unknown,
    ) {
      if (!listenersActive) return;
      const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (current?.webContentsId !== webContentsId) return;
      if (isPreviewInputSignal(rawSignal) && rawSignal.kind === "editor-focus") {
        // Focus moving into the guest's own editor is the user choosing to
        // type there; it hands the keyboard to this tab like a click would.
        if (rawSignal.focused) {
          guestEditorFocusedTabs.add(tabId);
          userFocusIntent = { kind: "guest", tabId };
        } else {
          guestEditorFocusedTabs.delete(tabId);
        }
        return;
      }
      if (isPreviewInputSignal(rawSignal) && (yield* consumeExpectedAgentInput(tabId, rawSignal))) {
        return;
      }
      const marked = yield* updateCurrentWebContents({
        controller: "human",
        lastInteractionAt: yield* currentIso,
      });
      if (Option.isNone(marked)) return;
      const generation = ++humanInputGeneration;
      // Anything reaching here is the human, typing or clicking inside a guest.
      // The main window's `before-input-event` cannot see that, so without this
      // the deferral gate goes blind exactly when it matters most: once an agent
      // click has moved their focus into the page, every further keystroke of
      // theirs is invisible and the next automation call steals focus again.
      const inputAtMs = yield* currentMillis;
      noteUserInput(
        `guest-${isPreviewInputSignal(rawSignal) ? rawSignal.kind : "signal"}:${tabId}`,
        inputAtMs,
        isPreviewInputSignal(rawSignal) && rawSignal.kind === "key" && rawSignal.repeat === true,
      );
      // Only their own clicks hand the keyboard to a page. Typing does not:
      // a keystroke that arrives because an agent moved the caret here is the
      // thing being corrected, not a choice to work in this tab.
      if (isPreviewInputSignal(rawSignal) && rawSignal.kind === "pointer") {
        claimGuestForUserClick(tabId, inputAtMs);
      }
      yield* Ref.update(controlEpochRef, (epochs) =>
        replaceMap(epochs, (copy) => {
          copy.set(tabId, (epochs.get(tabId) ?? 0) + 1);
        }),
      );
      yield* Effect.sleep(750);
      if (!listenersActive || humanInputGeneration !== generation) return;
      yield* updateCurrentWebContents(
        { controller: "none" },
        (state) => state.controller === "human",
      );
    });
    const beforeMouse = (_event: Electron.Event, mouse: Electron.MouseInputEvent): void => {
      if (!listenersActive) return;
      if (mouse.type === "mouseWheel" || mouse.type === "mouseMove") {
        // Scrolling or moving over the page is the person using it, which
        // keeps a takeover's hold alive. It is only an activity stamp, at most
        // once a second: unlike a click it says nothing about where they mean
        // to type, so it must not arm the typing hold or interrupt an agent.
        const now = inputClock.currentTimeMillisUnsafe();
        if (now - lastPassiveInputStampMs >= 1_000) {
          lastPassiveInputStampMs = now;
          runFork(
            Effect.gen(function* () {
              yield* updateCurrentWebContents({ lastInteractionAt: yield* currentIso });
            }),
          );
        }
        return;
      }
      if (mouse.type !== "mouseDown" && mouse.type !== "contextMenu") return;
      let zoomFactor: number;
      try {
        zoomFactor = wc.getZoomFactor();
      } catch {
        return;
      }
      if (!Number.isFinite(zoomFactor) || zoomFactor <= 0) return;
      // Electron reports widget coordinates after page zoom; CDP and the
      // preload report CSS pixels. Compare in CSS space so our own mouse-down
      // cannot invalidate its control session on a zoomed page.
      const signal: PreviewInputSignal = {
        kind: "pointer",
        x: mouse.x / zoomFactor,
        y: mouse.y / zoomFactor,
        button: mouse.button === "middle" ? 1 : mouse.button === "right" ? 2 : 0,
      };
      const now = inputClock.currentTimeMillisUnsafe();
      const expected = Ref.getUnsafe(expectedAgentInputsRef).get(tabId) ?? [];
      if (
        expected.some((entry) => entry.expiresAt > now && inputSignalsMatch(entry.signal, signal))
      )
        return;
      // DOM pointer events in child frames do not reach the top-frame preload.
      // Claim the guest synchronously, before before-input-event can redirect
      // the user's first key. Agent clicks keep their exact-input exemption.
      claimGuestForUserClick(tabId, now);
      returnFileChoosersToPerson(wc);
      noteUserInput(`guest-mouse:${tabId}`, now);
      runFork(handleHumanInput(signal));
    };
    const humanInput = (_event: unknown, rawSignal?: unknown): void => {
      if (!listenersActive) return;
      if (
        isPreviewInputSignal(rawSignal) &&
        (rawSignal.kind === "pointer" || rawSignal.kind === "key")
      ) {
        const generation = ++directNewTabIntentGeneration;
        directNewTabIntent = rawSignal.directNewTabUrl ?? null;
        if (directNewTabIntent !== null) {
          runFork(
            Effect.sleep("2 seconds").pipe(
              Effect.andThen(
                Effect.sync(() => {
                  if (directNewTabIntentGeneration === generation) directNewTabIntent = null;
                }),
              ),
            ),
          );
        }
      }
      runFork(handleHumanInput(rawSignal));
    };
    const forwardShortcut = Effect.fn("PreviewManager.forwardShortcut")(function* (
      input: Electron.Input,
    ) {
      const mainWindow = yield* Ref.get(mainWindowRef);
      if (Option.isNone(mainWindow) || mainWindow.value.isDestroyed()) {
        return;
      }
      const matched = matchAppForwardedShortcut(input);
      mainWindow.value.webContents.sendInputEvent({
        type: input.type === "keyUp" ? "keyUp" : "keyDown",
        keyCode: matched ? matched.key : input.key,
        modifiers: [
          ...(input.meta ? (["meta"] as const) : []),
          ...(input.shift ? (["shift"] as const) : []),
          ...(input.control ? (["control"] as const) : []),
          ...(input.alt ? (["alt"] as const) : []),
        ],
      });
    });
    /**
     * Hands a keystroke back to the app window and types it there.
     *
     * The guest never sees the character — it is prevented before delivery —
     * so nothing leaks into the page the user was not choosing to type in.
     * `char` is what actually inserts text; the surrounding keyDown/keyUp keep
     * the composer's own key handling (Enter to send, shortcuts) intact.
     */
    const reclaimKeyForUserFocus = Effect.fn("PreviewManager.reclaimKeyForUserFocus")(function* (
      input: Electron.Input,
    ) {
      const focusIntent = userFocusIntent;
      let target: Electron.WebContents | null = null;
      if (focusIntent.kind === "app") {
        const mainWindow = yield* Ref.get(mainWindowRef);
        if (Option.isNone(mainWindow) || mainWindow.value.isDestroyed()) return;
        target = mainWindow.value.webContents;
        yield* attempt(
          { operation: "reclaimKeyForUserFocus.focusApp", tabId, webContentsId: target.id },
          () => {
            mainWindow.value.focus();
            target?.focus();
          },
        ).pipe(Effect.ignore);
        // An agent can leave Chromium's native focus on the <webview> even
        // after the app WebContents is restored. Focus the last editable app
        // element, falling back to the newly mounted thread composer.
        yield* attemptPromise(
          { operation: "reclaimKeyForUserFocus.restoreElement", tabId, webContentsId: target.id },
          () =>
            // Visibility is the whole point of these queries: the app keeps
            // several threads mounted at once, so `querySelector` returns
            // whichever composer is first in the DOM rather than the one on
            // screen — switching threads then yanked the caret into a thread
            // the user had left (reported 2026-09-01). A retained-but-hidden
            // thread has no offsetParent, which separates them.
            target!.executeJavaScript(`(() => {
              const onScreen = (el) => el instanceof HTMLElement && el.isConnected &&
                el.offsetParent !== null;
              const marked = [...document.querySelectorAll('[${APP_FOCUS_MARKER_ATTRIBUTE}]')]
                .find(onScreen) ?? null;
              const composer =
                [...document.querySelectorAll('[data-testid="composer-editor"][contenteditable="true"]')]
                  .find(onScreen) ?? null;
              const markedUsable = marked instanceof HTMLElement && marked.isConnected &&
                (marked.isContentEditable || marked.matches('input, textarea'));
              const candidate = markedUsable
                ? marked
                : composer instanceof HTMLElement
                  ? composer
                  : null;
              if (!candidate) return false;
              candidate.focus({ preventScroll: true });
              return document.activeElement === candidate;
            })()`),
        ).pipe(Effect.ignore);
      } else {
        const tabs = yield* SynchronizedRef.get(tabsRef);
        const targetState = tabs.get(focusIntent.tabId);
        target =
          targetState?.webContentsId == null
            ? null
            : (webContents.fromId(targetState.webContentsId) ?? null);
        if (!target || target.isDestroyed()) return;
        yield* attempt(
          {
            operation: "reclaimKeyForUserFocus.focusGuest",
            tabId: focusIntent.tabId,
            webContentsId: target.id,
          },
          () => target?.focus(),
        ).pipe(Effect.ignore);
      }
      noteUserInput(`reclaimed-key:${tabId}`, yield* currentMillis);
      const modifiers = [
        ...(input.meta ? (["meta"] as const) : []),
        ...(input.shift ? (["shift"] as const) : []),
        ...(input.control ? (["control"] as const) : []),
        ...(input.alt ? (["alt"] as const) : []),
      ];
      yield* attempt(
        { operation: "reclaimKeyForUserFocus.send", tabId, webContentsId: target.id },
        () => {
          target!.sendInputEvent({ type: "keyDown", keyCode: input.key, modifiers });
          // Only a lone printable character should insert; a chord is a command.
          if (input.key.length === 1 && !input.meta && !input.control && !input.alt) {
            target!.sendInputEvent({ type: "char", keyCode: input.key, modifiers });
          }
          target!.sendInputEvent({ type: "keyUp", keyCode: input.key, modifiers });
        },
      ).pipe(Effect.ignore);
      yield* Effect.logInfo("Returned a keystroke to the user's last focused surface.", {
        tabId,
        focusKind: focusIntent.kind,
        key: input.key.length === 1 ? "<character>" : input.key,
      });
    });
    const beforeInput = (event: Electron.Event, input: Electron.Input): void => {
      if (!listenersActive) return;
      if (!isAgentOriginatedKey(tabId, input) && input.type === "keyDown") {
        returnFileChoosersToPerson(wc);
        // Known automation is excluded by the dispatch-origin check above.
        // Repeats and event rate cannot establish whether input is human.
        if (
          // Labelled apart from the preload's report of the same keystroke:
          // the storm rate is per label, and one key seen twice under one
          // label would read as double speed.
          noteUserInput(
            `guest-key-native:${tabId}`,
            inputClock.currentTimeMillisUnsafe(),
            input.isAutoRepeat === true,
          )
        ) {
          userInputGeneration++;
        }
      }
      // Never forward a chord the AGENT dispatched. This gate had no agent
      // check at all, while its sibling below took `expectedAgentInput` — so an
      // automated Cmd+V inside a guest was classified as an app shortcut and
      // replayed into the main window with sendInputEvent, pasting the agent's
      // clipboard into whatever the user had focused, typically the composer
      // (reported 2026-08-31). Preview automation must never produce input
      // outside its own guest.
      if (!isAgentOriginatedKey(tabId, input) && shouldForwardAppShortcut(input)) {
        event.preventDefault();
        runFork(forwardShortcut(input));
        return;
      }
      if (
        shouldReclaimGuestKeyForApp({
          focusIntent: userFocusIntent,
          currentTabId: tabId,
          // Same predicate as the shortcut gate above. The per-event list
          // alone under-reports: a paste or a typed sequence emits more key
          // events than are individually registered, so the extras looked
          // human here and were replayed into the app window.
          expectedAgentInput: isAgentOriginatedKey(tabId, input),
          inputType: input.type,
          key: input.key,
          guestEditorFocused: guestEditorFocusedTabs.has(tabId),
        })
      ) {
        event.preventDefault();
        runFork(reclaimKeyForUserFocus(input));
        return;
      }
      // The page keeps the key-up of a chord it already received the key-down
      // for; only the reclaimed key-down is suppressed above.
    };
    const consoleMessage = (
      first: unknown,
      legacyLevel?: unknown,
      legacyMessage?: unknown,
      legacyLine?: unknown,
      legacySourceId?: unknown,
    ): void => {
      if (!listenersActive) return;
      const parsed = parseWebContentsConsoleMessage(
        first,
        legacyLevel,
        legacyMessage,
        legacyLine,
        legacySourceId,
      );
      if (!parsed) return;
      runFork(appendLiveConsoleEntry(tabId, webContentsId, parsed).pipe(Effect.ignore));
    };
    const devToolsOpened = (): void => {
      if (!listenersActive) return;
      runFork(updateCurrentWebContents({ devToolsOpen: true }).pipe(Effect.ignore));
    };
    const devToolsClosed = (): void => {
      if (!listenersActive) return;
      runFork(updateCurrentWebContents({ devToolsOpen: false }).pipe(Effect.ignore));
    };
    const destroyed = (): void => {
      if (listenersActive) runFork(handleWebContentsDestroyed(tabId, webContentsId));
    };
    const contextMenu = (_event: Electron.Event, params: Electron.ContextMenuParams): void => {
      if (!listenersActive) return;
      const remoteWaiter = remoteContextMenuWaiters.get(tabId);
      if (remoteWaiter !== undefined) {
        remoteContextMenuWaiters.delete(tabId);
        remoteWaiter(params);
        return;
      }
      runFork(showGuestContextMenu(tabId, wc, params));
    };
    const didCreateWindow = (
      window: BrowserWindow,
      details?: { readonly options?: Electron.BrowserWindowConstructorOptions },
    ): void => {
      const blankHandoff = details?.options?.show === false;
      if (!blankHandoff) raisePopupWindow(window);
      if (listenersActive) runFork(attachPopupWindow(tabId, wc.id, window, blankHandoff));
    };
    let detachSignInListeners: (() => void) | null = null;
    yield* Scope.addFinalizer(scope, Deferred.succeed(unavailable, undefined).pipe(Effect.asVoid));
    yield* Scope.addFinalizer(
      scope,
      attempt({ operation: "detachListeners", tabId, webContentsId }, () => {
        listenersActive = false;
        detachSignInListeners?.();
        detachSignInListeners = null;
        if (pendingFileChoosers.get(tabId)?.webContentsId === webContentsId) {
          pendingFileChoosers.delete(tabId);
        }
        if (wc.isDestroyed()) return;
        wc.off("did-navigate", navigationCommitted);
        wc.off("did-navigate-in-page", inPageNavigationCommitted);
        wc.off("did-start-navigation", navigationStarted);
        wc.off("page-title-updated", sync);
        wc.off("audio-state-changed", audioStateChanged);
        wc.off("did-start-loading", sync);
        wc.off("did-stop-loading", sync);
        wc.off("did-fail-load", failed as never);
        wc.off("before-input-event", beforeInput);
        wc.off("before-mouse-event", beforeMouse);
        wc.off("context-menu", contextMenu);
        wc.off("did-create-window", didCreateWindow);
        wc.off("console-message", consoleMessage as never);
        wc.off("devtools-opened", devToolsOpened);
        wc.off("devtools-closed", devToolsClosed);
        wc.off("destroyed", destroyed);
        wc.ipc.off(HUMAN_INPUT_CHANNEL, humanInput);
        wc.ipc.off(VIDEO_SOURCE_CHANGED_CHANNEL, videoSourceChanged);
        wc.off("zoom-changed", videoZoomChanged);
        guestEditorFocusedTabs.delete(tabId);
      }).pipe(Effect.ignore),
    );
    const install = Effect.fn("PreviewManager.installWebContentsListeners")(function* () {
      yield* attempt({ operation: "attachListeners", tabId, webContentsId: wc.id }, () => {
        wc.on("before-mouse-event", beforeMouse);
        wc.on("did-navigate", navigationCommitted);
        wc.on("did-navigate-in-page", inPageNavigationCommitted);
        wc.on("did-start-navigation", navigationStarted);
        wc.on("page-title-updated", sync);
        wc.on("audio-state-changed", audioStateChanged);
        wc.on("did-start-loading", sync);
        wc.on("did-stop-loading", sync);
        wc.on("did-fail-load", failed as never);
        wc.on("destroyed", destroyed);
        wc.on("console-message", consoleMessage as never);
        wc.on("devtools-opened", devToolsOpened);
        wc.on("devtools-closed", devToolsClosed);
        wc.on("did-create-window", didCreateWindow);
        wc.ipc.on(HUMAN_INPUT_CHANNEL, humanInput);
        wc.ipc.on(VIDEO_SOURCE_CHANGED_CHANNEL, videoSourceChanged);
        detachSignInListeners = installSignInListeners(tabId, wc);
        installSelectMenus(wc);
        wc.on("zoom-changed", videoZoomChanged);
        wc.setWindowOpenHandler(({ url, disposition, features, frameName, postBody }) => {
          if (!listenersActive) return { action: "deny" };
          // OAuth SDKs retain the child's WindowProxy so the provider can
          // message the opener and close the child, and some submit POST data
          // to it. Denying such a request returns null, which reads as a popup
          // blocker and turns the sign-in button into an apparent no-op. Every
          // other request becomes a sibling preview tab so the page stays in
          // the panel; see guestWindowOpenTarget.
          //
          // Chromium reports a direct `<a target="_blank">` click exactly like
          // a featureless `window.open(url, "_blank")`. The preload records the
          // direct-link URL before this synchronous callback.
          const requestedDirectTab = directNewTabIntent === url;
          directNewTabIntent = null;
          directNewTabIntentGeneration += 1;
          const hasWindowFeatures = features.trim().length > 0;
          const target = guestWindowOpenTarget({
            url,
            openerUrl: wc.getURL(),
            disposition,
            features,
            frameName,
            hasPostBody: postBody !== undefined,
            requestedDirectTab,
          });
          const isChildWindow = target !== "preview-tab";
          runFork(
            Effect.logInfo("Desktop preview handled a guest window-open request.", {
              tabId,
              webContentsId: wc.id,
              disposition,
              decision: target,
              requestedDirectTab,
              hasPostBody: postBody !== undefined,
              hasFeatures: hasWindowFeatures,
              frameTarget:
                frameName.trim().length === 0
                  ? "unnamed"
                  : frameName.toLowerCase() === "_blank"
                    ? "blank"
                    : "named",
            }),
          );
          if (isChildWindow) {
            // A child window is only ever as visible as its parent: macOS
            // hides it with a minimized Solla window and buries it under
            // whatever covers one. Parent it only to a window on screen.
            const parent =
              mainWindowForPopups &&
              !mainWindowForPopups.isDestroyed() &&
              mainWindowForPopups.isVisible() &&
              !mainWindowForPopups.isMinimized()
                ? mainWindowForPopups
                : undefined;
            return {
              action: "allow",
              // Centred on the app rather than wherever the OS would drop it.
              // The window itself has to stay real — the OAuth WindowProxy
              // contract above depends on it — but an unparented sign-in
              // window opening off to one side is easy to miss entirely.
              // `did-create-window` raises it; see raisePopupWindow.
              overrideBrowserWindowOptions: {
                autoHideMenuBar: true,
                center: true,
                // A blank window opens hidden until its page says where it
                // goes; `did-create-window` reads this to hand it off.
                ...(target === "blank-handoff" ? { show: false } : {}),
                ...(parent ? { parent, modal: false } : {}),
                webPreferences: previewPopupWebPreferences(url),
              },
            };
          }
          // Browser-style new-tab requests become durable sibling preview
          // sessions in the renderer. Never navigate the source tab as a
          // fallback: that makes target=_blank indistinguishable from a normal
          // link and destroys the page the user intentionally kept open.
          runFork(
            emitNewTabRequest({
              sourceTabId: tabId,
              url,
              ...(disposition === "background-tab" ? { background: true } : {}),
            }),
          );
          return { action: "deny" };
        });
        wc.on("before-input-event", beforeInput);
        wc.on("context-menu", contextMenu);
      });
      yield* Ref.update(attachedRef, (attached) =>
        replaceMap(attached, (copy) => {
          copy.set(webContentsId, { scope, unavailable });
        }),
      );
    });
    yield* install().pipe(Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)));
  });

  const setMainWindow = Effect.fn("PreviewManager.setMainWindow")(function* (
    window: BrowserWindow,
  ) {
    yield* Ref.set(mainWindowRef, Option.some(window));
    mainWindowForPopups = window;
    mainWindowFocused = typeof window.isFocused !== "function" || window.isFocused();
    const mainWebContents = window.webContents;
    const mainRendererIpc = mainWebContents.ipc;
    // Observe the chord in the main renderer as well as in guest webviews. A
    // live UI update can move focus from the composer into a guest between the
    // press and release; remembering the press here lets that guest forward
    // the release instead of leaving dictation latched on.
    const observePushToTalk = (_event: Electron.Event, input: Electron.Input): void => {
      const pushToTalkPressed = isPushToTalkPress(input);
      const pushToTalkReleased = isPushToTalkRelease(input, pushToTalkInputActive);
      if (pushToTalkPressed) beginPushToTalkInput();
      // Only a physical key-down starts or extends the cooldown. Counting the
      // matching key-up and char packets made a single keystroke look like
      // several independent activity windows, and synthetic redispatches could
      // keep the gate open for themselves.
      if (pushToTalkReleased) finishPushToTalkInput();
      else if (input.type === "keyDown") {
        userFocusIntent = { kind: "app" };
        if (
          noteUserInput(
            "app-key",
            inputClock.currentTimeMillisUnsafe(),
            input.isAutoRepeat === true,
          )
        ) {
          userInputGeneration++;
        }
      }
    };
    mainWebContents.on("before-input-event", observePushToTalk);
    const stopPushToTalkForWindowDeparture = (): void => {
      mainWindowFocused = false;
      if (!pushToTalkInputActive && !forwardedPushToTalkActive) return;
      finishPushToTalkInput();
    };
    window.on("blur", stopPushToTalkForWindowDeparture);
    const refreshPresentedGuests = (): void => {
      mainWindowFocused = true;
      runFork(
        Effect.gen(function* () {
          const tabs = yield* SynchronizedRef.get(tabsRef);
          yield* Effect.forEach(
            tabs.values(),
            (tab) => {
              if (
                tab.webContentsId === null ||
                !activityLeases.has(tab.tabId, PreviewActivityConsumer.Ui)
              ) {
                return Effect.void;
              }
              const wc = webContents.fromId(tab.webContentsId);
              if (!wc || wc.isDestroyed()) return Effect.void;
              return attempt(
                {
                  operation: "mainWindow.focus.invalidatePresentedGuest",
                  tabId: tab.tabId,
                  webContentsId: wc.id,
                },
                () => wc.invalidate(),
              ).pipe(Effect.ignore);
            },
            { discard: true },
          );
        }),
      );
    };
    window.on("focus", refreshPresentedGuests);
    // `before-input-event` is keyboard-only, so a click into the composer left
    // no trace and automation was free to take the caret from someone who had
    // just placed it. `input-event` carries the pointer too.
    const observeUserPointer = (_event: Electron.Event, input: Electron.InputEvent): void => {
      if (!isDeliberateUserInputEvent(input.type)) return;
      // A click in the app's own window is the user claiming the keyboard back
      // from whatever a preview tab was holding.
      userFocusIntent = { kind: "app" };
      userInputGeneration++;
      // Deliberately does NOT arm the deferral cooldown. This observer cannot
      // see WHAT was clicked, so arming here held automation for 5s after any
      // click anywhere — reading through threads parked every agent and the
      // hold re-armed faster than it expired. The renderer reports the clicks
      // that matter (PREVIEW_USER_INPUT_CHANNEL, gated on a real typing
      // surface), and guest input arms on the guest's own webContents.
    };
    mainWebContents.on("input-event", observeUserPointer);
    const observeRendererUserInput = (_event: unknown, rawReport?: unknown): void => {
      userFocusIntent = { kind: "app" };
      // The preload says what it saw (key or pointer, repeat or not, which
      // key or pointer type) so a runaway source can be named from the error
      // alone; an old preload sends no report and reads as plain typing.
      const report = describeRendererUserInput(rawReport);
      if (noteUserInput(report.source, inputClock.currentTimeMillisUnsafe(), report.repeat)) {
        userInputGeneration++;
      }
    };
    // The preload reports trusted pointer/key presses from the renderer. Keep
    // the native observers above as coverage for events Chromium handles
    // before DOM dispatch (shortcuts, wheel input, and platform gestures).
    mainRendererIpc?.on(PREVIEW_USER_INPUT_CHANNEL, observeRendererUserInput);
    window.once("closed", () => {
      // BrowserWindow.webContents can itself throw after the native window has
      // closed. Keep the captured wrapper and only detach while it is alive;
      // Chromium releases all listeners with a destroyed WebContents anyway.
      if (!mainWebContents.isDestroyed()) {
        mainWebContents.off("before-input-event", observePushToTalk);
        mainWebContents.off("input-event", observeUserPointer);
        mainRendererIpc?.off(PREVIEW_USER_INPUT_CHANNEL, observeRendererUserInput);
      }
      window.off("blur", stopPushToTalkForWindowDeparture);
      window.off("focus", refreshPresentedGuests);
      if (mainWindowForPopups === window) mainWindowForPopups = null;
      mainWindowFocused = false;
      forwardedPushToTalkActive = false;
      pushToTalkInputActive = false;
      pushToTalkInputGeneration += 1;
      runFork(closeAllPictureInPicture());
    });
  });

  const createTabUnlocked = Effect.fn("PreviewManager.createTabUnlocked")(function* (
    tabId: string,
  ) {
    const updatedAt = yield* currentIso;
    const result = yield* SynchronizedRef.modify(
      tabsRef,
      (
        tabs,
      ): readonly [
        { readonly state: PreviewTabState; readonly created: boolean },
        ReadonlyMap<string, PreviewTabState>,
      ] => {
        const existing = tabs.get(tabId);
        if (existing) return [{ state: existing, created: false }, tabs] as const;
        const initial: PreviewTabState = {
          tabId,
          webContentsId: null,
          snapshotStageId: null,
          navStatus: { kind: "Idle" },
          canGoBack: false,
          canGoForward: false,
          zoomFactor: DEFAULT_ZOOM_FACTOR,
          pictureInPicture: false,
          colorScheme: "system",
          controller: "none",
          agentActive: false,
          downloads: [],
          pendingDownloadApprovals: [],
          accountPrompts: [],
          updatedAt,
        };
        return [
          { state: initial, created: true },
          replaceMap(tabs, (copy) => {
            copy.set(tabId, initial);
          }),
        ] as const;
      },
    );
    if (result.created) {
      tabLifecycleGenerations.set(tabId, (tabLifecycleGenerations.get(tabId) ?? 0) + 1);
    }
    yield* emit(tabId, result.state);
    return result.state;
  });

  const createTab = Effect.fn("PreviewManager.createTab")(function* (tabId: string) {
    return yield* withTabLifecycleLock(tabId, createTabUnlocked(tabId));
  });

  const closeTabUnlocked = Effect.fn("PreviewManager.closeTabUnlocked")(function* (tabId: string) {
    const initial = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!initial) return;
    navigationAttemptsByTab.delete(tabId);
    // The card asking about a held download lives on this tab, so closing it
    // would leave a question nobody can answer and staged bytes nothing will
    // ever move or remove. Closing the tab is a refusal.
    for (const held of initial.pendingDownloadApprovals) {
      yield* Effect.sync(() => browserSession.answerDownloadApproval(held.id, "deny"));
    }
    invalidatePlaywrightExecutionContext(tabId, initial.webContentsId ?? undefined);
    if (initial.webContentsId != null) {
      yield* markWebContentsUnavailable(initial.webContentsId);
    }
    yield* Effect.all(
      [
        cancelPickElement(tabId),
        closePictureInPicture(tabId),
        closePopupWindowsForTab(tabId),
        stopFrameCapture(tabId, "recording"),
      ],
      {
        concurrency: 4,
        discard: true,
      },
    );
    const tab = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
      const current = tabs.get(tabId);
      if (!current) return [Option.none<PreviewTabState>(), tabs] as const;
      return [
        Option.some(current),
        replaceMap(tabs, (copy) => {
          copy.delete(tabId);
        }),
      ] as const;
    });
    if (Option.isNone(tab)) return;
    const closedTab = tab.value;
    if (closedTab.webContentsId != null) {
      yield* Effect.all(
        [
          detachControlSession(closedTab.webContentsId),
          detachListeners(closedTab.webContentsId),
          clearWebContentsDiagnostics(closedTab.webContentsId),
        ],
        { concurrency: 2, discard: true },
      );
    }
    activityLeases.clearTab(tabId);
    filledSecretsByTab.delete(tabId);
    yield* cancelTabDiagnosticsPublish(tabId);
    for (const listener of signInListeners) listener({ kind: "tab-closed", tabId });
    remoteFrameSessions.get(tabId)?.pacer?.dispose();
    remoteFrameSessions.delete(tabId);
    yield* recordActivityLeaseMetrics();
    const updatedAt = yield* currentIso;
    const closed: PreviewTabState = {
      ...closedTab,
      webContentsId: null,
      snapshotStageId: null,
      navStatus: { kind: "Idle" },
      canGoBack: false,
      canGoForward: false,
      zoomFactor: DEFAULT_ZOOM_FACTOR,
      pictureInPicture: false,
      colorScheme: "system",
      controller: "none",
      agentActive: false,
      downloads: [],
      pendingDownloadApprovals: [],
      accountPrompts: [],
      devToolsOpen: false,
      consoleEntries: [],
      networkEntries: [],
      updatedAt,
    };
    yield* emit(tabId, closed);
  });

  const closeTab = Effect.fn("PreviewManager.closeTab")(function* (tabId: string) {
    const claimed = yield* Ref.modify(closingTabIdsRef, (closingTabIds) => {
      if (closingTabIds.has(tabId)) return [false, closingTabIds] as const;
      return [true, new Set([...closingTabIds, tabId])] as const;
    });
    if (!claimed) return;
    return yield* withTabLifecycleLock(tabId, closeTabUnlocked(tabId)).pipe(
      Effect.ensuring(
        Ref.update(closingTabIdsRef, (closingTabIds) => {
          if (!closingTabIds.has(tabId)) return closingTabIds;
          const next = new Set(closingTabIds);
          next.delete(tabId);
          return next;
        }),
      ),
    );
  });

  const registerWebviewUnlocked = Effect.fn("PreviewManager.registerWebviewUnlocked")(function* (
    tabId: string,
    webContentsId: number,
    expectedGeneration: number | undefined,
  ) {
    browserSession.noteGuestThread(webContentsId, threadIdOfRuntimeTab(tabId));
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (
      !tab ||
      tabLifecycleGenerations.get(tabId) !== expectedGeneration ||
      (yield* Ref.get(closingTabIdsRef)).has(tabId)
    ) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    const wc = webContents.fromId(webContentsId);
    const mainWindow = yield* Ref.get(mainWindowRef);
    if (
      !wc ||
      wc.isDestroyed() ||
      wc.getType() !== "webview" ||
      (Option.isSome(mainWindow) && wc.hostWebContents !== mainWindow.value.webContents)
    ) {
      return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
    }
    // Which cookie jar a guest actually attached to. The partition handed out
    // by `getConfig` is only a request; this is what Chromium gave the guest,
    // and a mismatch is what "the agent sees a logged-out page" looks like.
    yield* Effect.logInfo("Preview guest attached to a browser session.", {
      tabId,
      webContentsId,
      // Read defensively: this is diagnostics, and a guest whose session is
      // not introspectable is not a reason to fail the attach it describes.
      storagePath: wc.session?.storagePath ?? null,
      isPersistent: wc.session?.isPersistent?.() ?? null,
    });
    const attached = yield* Ref.get(attachedRef);
    const annotationTheme = yield* Ref.get(annotationThemeRef);
    if (tab.webContentsId === webContentsId && attached.has(webContentsId)) {
      const zoomFactor = yield* attempt(
        { operation: "registerWebview.getZoomFactor", tabId, webContentsId },
        () => wc.getZoomFactor(),
      );
      yield* update(tabId, { zoomFactor });
      yield* attempt({ operation: "registerWebview.sendTheme", tabId, webContentsId }, () =>
        wc.send(ANNOTATION_THEME_CHANNEL, annotationTheme),
      );
      const activation = yield* Effect.exit(activateAutomationForegroundIfActiveForTab(tabId, wc));
      if (Exit.isFailure(activation) && !isAutomationDebuggerOwnershipConflict(activation.cause)) {
        return yield* Effect.failCause(activation.cause);
      }
      return;
    }
    const replacedWebContentsId =
      tab.webContentsId != null && tab.webContentsId !== webContentsId ? tab.webContentsId : null;
    if (replacedWebContentsId !== null) {
      // A child belongs to its opener. If React replaces that opener after a
      // renderer crash or remount, keeping the old child would leave a visible
      // but disconnected authentication window and route remote input into it.
      yield* closePopupWindowsForTab(tabId);
    }
    const currentTab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (
      !currentTab ||
      tabLifecycleGenerations.get(tabId) !== expectedGeneration ||
      (yield* Ref.get(closingTabIdsRef)).has(tabId)
    ) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    const zoomFactor =
      replacedWebContentsId !== null
        ? yield* attempt(
            { operation: "registerWebview.restoreZoomFactor", tabId, webContentsId },
            () => {
              wc.setZoomFactor(currentTab.zoomFactor);
              return currentTab.zoomFactor;
            },
          )
        : yield* attempt({ operation: "registerWebview.getZoomFactor", tabId, webContentsId }, () =>
            wc.getZoomFactor(),
          );
    yield* attachListeners(tabId, wc);
    if (wc.isDestroyed()) {
      yield* detachListeners(webContentsId);
      return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
    }
    const registeredAt = yield* currentIso;
    const registrationBarrier = yield* automationForegroundMutationMutex.withPermit(
      Effect.gen(function* () {
        const registered = yield* SynchronizedRef.modifyEffect(tabsRef, (tabs) =>
          Effect.gen(function* () {
            const current = tabs.get(tabId);
            if (
              !current ||
              tabLifecycleGenerations.get(tabId) !== expectedGeneration ||
              (yield* Ref.get(closingTabIdsRef)).has(tabId) ||
              wc.isDestroyed()
            ) {
              return [
                Option.none<{
                  readonly state: PreviewTabState;
                  readonly pendingUrl: string | null;
                }>(),
                tabs,
              ] as const;
            }
            const pendingUrl = current.navStatus.kind === "Loading" ? current.navStatus.url : null;
            const next: PreviewTabState = {
              ...current,
              webContentsId,
              snapshotStageId: replacedWebContentsId === null ? current.snapshotStageId : null,
              controller: replacedWebContentsId === null ? current.controller : "none",
              navStatus: pendingUrl === null ? computeNavStatus(wc) : current.navStatus,
              canGoBack: wc.navigationHistory.canGoBack(),
              canGoForward: wc.navigationHistory.canGoForward(),
              zoomFactor,
              devToolsOpen:
                typeof wc.isDevToolsOpened === "function" ? wc.isDevToolsOpened() : false,
              ...(replacedWebContentsId !== null ? { consoleEntries: [], networkEntries: [] } : {}),
              updatedAt: registeredAt,
            };
            return [
              Option.some({
                state: next,
                pendingUrl,
              }),
              replaceMap(tabs, (copy) => {
                copy.set(tabId, next);
              }),
            ] as const;
          }),
        );
        if (Option.isSome(registered) && replacedWebContentsId !== null) {
          // Publish the successor before retiring its predecessor. If the new
          // guest dies during the publication check, the old guest remains
          // authoritative and attached instead of leaving the tab stranded.
          // Both operations stay inside the foreground mutation barrier, so a
          // fleet renewal cannot re-activate the predecessor between them.
          invalidatePlaywrightExecutionContext(tabId, replacedWebContentsId);
          automationForegroundWebContentsIds.delete(replacedWebContentsId);
          yield* cancelTabDiagnosticsPublish(tabId);
          yield* markWebContentsUnavailable(replacedWebContentsId);
          yield* Effect.all(
            [
              detachControlSession(replacedWebContentsId),
              detachListeners(replacedWebContentsId),
              clearWebContentsDiagnostics(replacedWebContentsId),
              cancelPickElement(tabId),
            ],
            { concurrency: 4, discard: true },
          );
        }
        const activation =
          Option.isSome(registered) && automationForegroundActive
            ? yield* Effect.exit(
                Effect.gen(function* () {
                  // Publishing and foregrounding are one closed registration
                  // barrier: a renewal either sees this guest in its fleet
                  // snapshot, or this registration itself activates it before
                  // the barrier opens.
                  yield* activateAutomationForegroundForTab(tabId, wc);
                  yield* recordActivityLeaseMetrics();
                }),
              )
            : Exit.void;
        // A guest mounted again after its page loaded sees no navigation.
        if (Option.isSome(registered)) runFork(syncPasskeysForGuest(tabId, wc, wc.getURL()));
        return { activation, registration: registered };
      }),
    );
    const { activation, registration } = registrationBarrier;
    if (Option.isNone(registration)) {
      yield* Effect.all(
        [
          detachControlSession(webContentsId),
          detachListeners(webContentsId),
          clearWebContentsDiagnostics(webContentsId),
        ],
        {
          concurrency: 3,
          discard: true,
        },
      );
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    const { state: registered, pendingUrl } = registration.value;
    runFork(restoreControlSession(tabId, wc));
    yield* emit(tabId, registered);
    // A replaced guest takes over a remote viewer's screencast and stage.
    if (remoteFrameSessions.has(tabId)) runFork(refreshRemoteFrame(tabId).pipe(Effect.ignore));
    yield* attempt({ operation: "registerWebview.sendTheme", tabId, webContentsId }, () =>
      wc.send(ANNOTATION_THEME_CHANNEL, annotationTheme),
    );
    if (activityLeases.has(tabId, PreviewActivityConsumer.Ui)) {
      yield* attempt(
        { operation: "registerWebview.invalidatePresentedGuest", tabId, webContentsId },
        () => wc.invalidate(),
      ).pipe(Effect.ignore);
    }
    const latestNavStatus = (yield* SynchronizedRef.get(tabsRef)).get(tabId)?.navStatus;
    if (pendingUrl && latestNavStatus?.kind === "Loading" && latestNavStatus.url === pendingUrl) {
      const sequence =
        navigationAttemptsByTab.get(tabId)?.sequence ?? (yield* nextCounter(navigationSequenceRef));
      navigationAttemptsByTab.set(tabId, {
        sequence,
        url: pendingUrl,
        webContentsId: wc.id,
        mainFrameStarted: false,
        mainFrameCommitted: false,
      });
      if (wc.getURL() === pendingUrl) {
        const reload = yield* Effect.exit(
          attempt(
            { operation: "registerWebview.reloadPendingUrl", tabId, webContentsId: wc.id },
            () => wc.reload(),
          ),
        );
        if (Exit.isFailure(reload)) {
          yield* settleDispatchedNavigation(
            tabId,
            wc,
            pendingUrl,
            sequence,
            Option.getOrThrow(Cause.findErrorOption(reload.cause)),
          );
        }
      } else {
        runFork(dispatchNavigation(tabId, wc, pendingUrl, sequence));
      }
    }
    if (Exit.isFailure(activation) && !isAutomationDebuggerOwnershipConflict(activation.cause)) {
      // Registration is already coherently published (and pending navigation
      // has been dispatched), but genuine activation failures must still fail
      // closed so an MCP operation cannot continue with a partially
      // foregrounded fleet. Debugger ownership only makes this tab unavailable.
      return yield* Effect.failCause(activation.cause);
    }
  });

  const registerWebview = Effect.fn("PreviewManager.registerWebview")(function* (
    tabId: string,
    webContentsId: number,
  ) {
    const expectedGeneration = tabLifecycleGenerations.get(tabId);
    return yield* withTabLifecycleLock(
      tabId,
      registerWebviewUnlocked(tabId, webContentsId, expectedGeneration),
    );
  });

  const setUiActivity = Effect.fn("PreviewManager.setUiActivity")(function* (
    tabId: string,
    leaseId: string,
    active: boolean,
  ) {
    const stableLeaseId = `ui:${leaseId}`;
    if (active) {
      const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (!tab) {
        return yield* new PreviewTabNotFoundError({ tabId });
      }
      const leaseAcquired = activityLeases.acquire(
        tabId,
        stableLeaseId,
        PreviewActivityConsumer.Ui,
      );
      if (leaseId.startsWith("snapshot-stage:")) {
        const stageId = leaseId.slice("snapshot-stage:".length);
        const latestTab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
        const request = (yield* Ref.get(snapshotStageRequestsRef)).get(stageId);
        if (latestTab?.snapshotStageId !== stageId || request?.tabId !== tabId) {
          // A renderer receipt can arrive after the stage timed out and its
          // cleanup released the lease. Reject that stale generation so it
          // cannot resurrect a permanent Ui lease for a background guest.
          activityLeases.release(tabId, stableLeaseId);
          yield* recordActivityLeaseMetrics();
          return;
        }
        yield* Deferred.succeed(request.ready, undefined);
      }
      if (leaseId === "visible-surface" && leaseAcquired && tab.webContentsId !== null) {
        const wc = webContents.fromId(tab.webContentsId);
        if (wc && !wc.isDestroyed()) {
          // A guest can finish navigation while its thread is backgrounded,
          // leaving Chromium's last presented frame from the previous page.
          // The URL and live DOM are already current in that state, but the
          // user (and a native screenshot) still sees the old pixels until a
          // reload happens to schedule another paint. Invalidating on the
          // hidden-to-presented transition makes the live surface catch up
          // without reloading it or disturbing its authenticated JS state.
          yield* attempt(
            {
              operation: "setUiActivity.invalidatePresentedGuest",
              tabId,
              webContentsId: wc.id,
            },
            () => wc.invalidate(),
          ).pipe(Effect.ignore);
        }
      }
    } else {
      activityLeases.release(tabId, stableLeaseId);
      if (leaseId === "visible-surface") {
        const click = lastUserGuestClick;
        const settleMs =
          click?.tabId === tabId
            ? click.atMs + GUEST_CLICK_SURFACE_SETTLE_MS - (yield* currentMillis)
            : 0;
        if (settleMs > 0) {
          // Most likely the click's own focus handoff flickering the panel.
          // Look again once the renderer has settled; a newer click is the
          // user choosing again, so it leaves the keyboard where it put it.
          yield* Effect.forkIn(
            Effect.sleep(settleMs).pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  lastUserGuestClick === click
                    ? restoreAppFocusFromHiddenGuest(tabId)
                    : Effect.void,
                ),
              ),
            ),
            parentScope,
          );
        } else {
          yield* restoreAppFocusFromHiddenGuest(tabId);
        }
      }
    }
    yield* recordActivityLeaseMetrics();
  });

  /**
   * Keys follow the panel: when a tab stops being presented while its guest
   * still holds focus, give focus back to the app so typing cannot land in a
   * page nobody can see.
   */
  const restoreAppFocusFromHiddenGuest = Effect.fn("PreviewManager.restoreAppFocusFromHiddenGuest")(
    function* (tabId: string) {
      if (!mainWindowFocused || activityLeases.holds(tabId, "ui:visible-surface")) return;
      const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      const focused = yield* attempt(
        {
          operation: "setUiActivity.getFocusedWebContents",
          tabId,
          ...(tab?.webContentsId != null ? { webContentsId: tab.webContentsId } : {}),
        },
        () => webContents.getFocusedWebContents(),
      ).pipe(Effect.orElseSucceed(() => null));
      if (!focused || focused.id !== tab?.webContentsId) return;
      userFocusIntent = { kind: "app" };
      const mainWindow = yield* Ref.get(mainWindowRef);
      if (Option.isSome(mainWindow) && !mainWindow.value.webContents.isDestroyed()) {
        yield* attempt(
          {
            operation: "setUiActivity.restoreAppFocus",
            tabId,
            webContentsId: focused.id,
          },
          () => mainWindow.value.webContents.focus(),
        ).pipe(Effect.ignore);
      }
    },
  );

  const navigate = Effect.fn("PreviewManager.navigate")(function* (tabId: string, rawUrl: string) {
    const url = yield* attempt({ operation: "navigate.normalizeUrl", tabId }, () =>
      normalizePreviewUrl(rawUrl),
    );
    const sequence = yield* nextCounter(navigationSequenceRef);
    const updatedAt = yield* currentIso;
    const pending = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
      const current = tabs.get(tabId);
      const next: PreviewTabState = {
        tabId,
        webContentsId: current?.webContentsId ?? null,
        snapshotStageId: current?.snapshotStageId ?? null,
        navStatus: {
          kind: "Loading",
          url,
          title: current?.navStatus.kind === "Idle" || !current ? "" : current.navStatus.title,
        },
        canGoBack: current?.canGoBack ?? false,
        canGoForward: current?.canGoForward ?? false,
        zoomFactor: current?.zoomFactor ?? DEFAULT_ZOOM_FACTOR,
        pictureInPicture: current?.pictureInPicture ?? false,
        colorScheme: current?.colorScheme ?? "system",
        controller: current?.controller ?? "none",
        agentActive: current?.agentActive ?? false,
        downloads: current?.downloads ?? [],
        pendingDownloadApprovals: current?.pendingDownloadApprovals ?? [],
        accountPrompts: current?.accountPrompts ?? [],
        updatedAt,
      };
      return [
        next,
        replaceMap(tabs, (copy) => {
          copy.set(tabId, next);
        }),
      ] as const;
    });
    navigationAttemptsByTab.set(tabId, {
      sequence,
      url,
      webContentsId: pending.webContentsId,
      mainFrameStarted: false,
      mainFrameCommitted: false,
    });
    yield* emit(tabId, pending);
    if (pending.webContentsId == null) return;
    const wc = webContents.fromId(pending.webContentsId);
    if (!wc) {
      const detached = { ...pending, webContentsId: null };
      yield* SynchronizedRef.update(tabsRef, (tabs) =>
        tabs.get(tabId)?.webContentsId !== pending.webContentsId
          ? tabs
          : replaceMap(tabs, (copy) => {
              copy.set(tabId, detached);
            }),
      );
      yield* emit(tabId, detached);
      return;
    }
    if (wc.getURL() === url) {
      const reload = yield* Effect.exit(
        attempt({ operation: "navigate.reload", tabId, webContentsId: wc.id }, () => wc.reload()),
      );
      if (Exit.isFailure(reload)) {
        yield* settleDispatchedNavigation(
          tabId,
          wc,
          url,
          sequence,
          Option.getOrThrow(Cause.findErrorOption(reload.cause)),
        );
      }
      return;
    }
    yield* dispatchNavigation(tabId, wc, url, sequence);
  });

  const withWebContents = Effect.fn("PreviewManager.withWebContents")(function* (
    operation: string,
    tabId: string,
    use: (wc: Electron.WebContents) => void,
  ) {
    const wc = yield* requireWebContents(tabId);
    yield* attempt({ operation, tabId, webContentsId: wc.id }, () => use(wc));
  });

  const goBack = (tabId: string) =>
    withWebContents("goBack", tabId, (wc) => {
      if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    });
  const goForward = (tabId: string) =>
    withWebContents("goForward", tabId, (wc) => {
      if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    });
  const refresh = (tabId: string) => withWebContents("refresh", tabId, (wc) => wc.reload());
  const hardReload = (tabId: string) =>
    withWebContents("hardReload", tabId, (wc) => wc.reloadIgnoringCache());

  const openDevTools = Effect.fn("PreviewManager.openDevTools")(function* (tabId: string) {
    const wc = yield* requireWebContents(tabId);
    if (wc.isDevToolsOpened()) {
      yield* attempt({ operation: "openDevTools.focus", tabId, webContentsId: wc.id }, () =>
        wc.devToolsWebContents?.focus(),
      );
      return;
    }
    automationForegroundWebContentsIds.delete(wc.id);
    yield* detachControlSession(wc.id);
    yield* attempt({ operation: "openDevTools", tabId, webContentsId: wc.id }, () => {
      wc.once("devtools-closed", () => {
        if (wc.isDestroyed()) return;
        runFork(
          activateAutomationForegroundIfActiveForTab(tabId, wc).pipe(
            Effect.andThen(restoreControlSession(tabId, wc)),
            Effect.andThen(syncPasskeysForGuest(tabId, wc, wc.getURL())),
            Effect.ignore,
          ),
        );
      });
      wc.openDevTools({ mode: "detach" });
    });
    yield* update(tabId, { devToolsOpen: true });
  });

  const toggleDevTools = Effect.fn("PreviewManager.toggleDevTools")(function* (tabId: string) {
    const wc = yield* requireWebContents(tabId);
    const currentlyOpen = yield* attempt(
      { operation: "toggleDevTools.isOpen", tabId, webContentsId: wc.id },
      () => wc.isDevToolsOpened(),
    );
    if (currentlyOpen) {
      yield* attempt({ operation: "toggleDevTools.close", tabId, webContentsId: wc.id }, () =>
        wc.closeDevTools(),
      );
      yield* update(tabId, { devToolsOpen: false });
      return;
    }
    yield* openDevTools(tabId);
  });

  const clearDiagnostics = Effect.fn("PreviewManager.clearDiagnostics")(function* (tabId: string) {
    yield* cancelTabDiagnosticsPublish(tabId);
    const updatedAt = yield* currentIso;
    const next = yield* SynchronizedRef.modifyEffect(tabsRef, (tabs) =>
      Effect.gen(function* () {
        const current = tabs.get(tabId);
        if (!current) return [Option.none<PreviewTabState>(), tabs] as const;
        if (current.webContentsId !== null) {
          const targetWebContentsId = current.webContentsId;
          yield* Ref.update(diagnosticsRef, (diagnostics) => {
            const existing = diagnostics.get(targetWebContentsId);
            if (!existing) return diagnostics;
            return replaceMap(diagnostics, (copy) => {
              copy.set(targetWebContentsId, {
                ...existing,
                consoleEntries: [],
                networkEntries: [],
                liveNetworkEntries: [],
              });
            });
          });
        }
        const state: PreviewTabState = {
          ...current,
          consoleEntries: [],
          networkEntries: [],
          updatedAt,
        };
        return [
          Option.some(state),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, state);
          }),
        ] as const;
      }),
    );
    if (Option.isSome(next)) yield* emit(tabId, next.value);
  });

  const setAnnotationTheme = Effect.fn("PreviewManager.setAnnotationTheme")(function* (
    theme: DesktopPreviewAnnotationTheme,
  ) {
    yield* Ref.set(annotationThemeRef, theme);
    const tabs = yield* SynchronizedRef.get(tabsRef);
    yield* Effect.forEach(
      tabs.values(),
      (tab) => {
        if (tab.webContentsId == null) return Effect.void;
        const wc = webContents.fromId(tab.webContentsId);
        return !wc || wc.isDestroyed()
          ? Effect.void
          : attempt(
              {
                operation: "setAnnotationTheme",
                tabId: tab.tabId,
                webContentsId: tab.webContentsId,
              },
              () => wc.send(ANNOTATION_THEME_CHANNEL, theme),
            ).pipe(Effect.ignore);
      },
      { discard: true },
    );
  });

  const pickElement = Effect.fn("PreviewManager.pickElement")(function* (tabId: string) {
    const wc = yield* requireWebContents(tabId);
    yield* cancelPickElement(tabId);
    const annotationTheme = yield* Ref.get(annotationThemeRef);
    return yield* Effect.callback<PreviewAnnotationPayload | null, PreviewManagerError>(
      (resume) => {
        const cleanup = Effect.fn("PreviewManager.cleanupPickElement")(function* () {
          yield* attempt({ operation: "pickElement.cleanup", tabId, webContentsId: wc.id }, () => {
            wc.ipc.removeListener(ELEMENT_PICKED_CHANNEL, onMessage);
            wc.off("destroyed", onDestroyed);
            wc.off("did-start-navigation", onNavigated);
          }).pipe(Effect.ignore);
          yield* Ref.update(pickSessionsRef, (sessions) =>
            replaceMap(sessions, (copy) => {
              copy.delete(tabId);
            }),
          );
        });
        const settlePick = Effect.fn("PreviewManager.settlePickElement")(function* (
          payload: PreviewAnnotationPayload | null,
        ) {
          const active = (yield* Ref.get(pickSessionsRef)).get(tabId);
          if (!active || active.cancel !== cancel) return;
          yield* cleanup();
          resume(Effect.succeed(payload));
        });
        const settle = (payload: PreviewAnnotationPayload | null) => {
          runFork(settlePick(payload));
        };
        const cancelPickSession = Effect.fn("PreviewManager.cancelPickSession")(function* () {
          yield* cleanup();
          const tabs = yield* SynchronizedRef.get(tabsRef);
          const activeTab = tabs.get(tabId);
          if (activeTab?.webContentsId != null) {
            const activeWc = webContents.fromId(activeTab.webContentsId);
            if (activeWc && !activeWc.isDestroyed()) {
              yield* attempt(
                {
                  operation: "cancelPickElement",
                  tabId,
                  webContentsId: activeWc.id,
                },
                () => activeWc.send(CANCEL_PICK_CHANNEL),
              ).pipe(Effect.ignore);
            }
          }
          resume(Effect.succeed(null));
        });
        const cancel = cancelPickSession();
        const onMessage = (_event: Electron.IpcMainEvent, ...args: unknown[]): void => {
          const payload = args[0];
          if (!isPreviewAnnotationPayload(payload)) {
            settle(null);
            return;
          }
          const cropRect = normalizeCaptureRect(args[1]);
          runFork(
            captureAnnotationScreenshot(tabId, wc, cropRect).pipe(
              Effect.matchEffect({
                onFailure: () => Effect.sync(() => settle(payload)),
                onSuccess: (screenshot) => Effect.sync(() => settle({ ...payload, screenshot })),
              }),
              Effect.ensuring(
                attempt(
                  { operation: "pickElement.captureComplete", tabId, webContentsId: wc.id },
                  () => {
                    if (!wc.isDestroyed()) wc.send(ANNOTATION_CAPTURED_CHANNEL);
                  },
                ).pipe(Effect.ignore),
              ),
            ),
          );
        };
        const onDestroyed = () => settle(null);
        const onNavigated = (
          event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
        ) => {
          if (event.isMainFrame) settle(null);
        };
        const registerPickElement = Effect.fn("PreviewManager.registerPickElement")(function* () {
          yield* attempt({ operation: "pickElement.register", tabId, webContentsId: wc.id }, () => {
            wc.ipc.on(ELEMENT_PICKED_CHANNEL, onMessage);
            wc.once("destroyed", onDestroyed);
            wc.on("did-start-navigation", onNavigated);
            if (!wc.isFocused()) wc.focus();
            wc.send(START_PICK_CHANNEL, annotationTheme);
          });
          yield* Ref.update(pickSessionsRef, (sessions) =>
            replaceMap(sessions, (copy) => {
              copy.set(tabId, { cancel });
            }),
          );
        });
        runFork(
          registerPickElement().pipe(
            Effect.catch((error: PreviewManagerError) => {
              resume(Effect.fail(error));
              return cleanup();
            }),
          ),
        );
        return cancel;
      },
    );
  });

  const applyZoom = Effect.fn("PreviewManager.applyZoom")(function* (
    tabId: string,
    transform: (current: number) => number,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab) return;
    const next = transform(tab.zoomFactor);
    if (Math.abs(next - tab.zoomFactor) < ZOOM_EPSILON) return;
    if (tab.webContentsId != null) {
      const wc = webContents.fromId(tab.webContentsId);
      if (wc && !wc.isDestroyed()) {
        yield* attempt({ operation: "applyZoom", tabId, webContentsId: wc.id }, () =>
          wc.setZoomFactor(next),
        );
      }
    }
    yield* update(tabId, { zoomFactor: next });
  });

  // Emulated media lives on the CDP debugger session, not the WebContents, so
  // it is lost whenever the session detaches (webview swap, DevTools
  // open/close) and must be re-applied after every (re)attach.
  const applyColorScheme = Effect.fn("PreviewManager.applyColorScheme")(function* (
    tabId: string,
    wc: Electron.WebContents,
    colorScheme: DesktopPreviewColorScheme,
  ) {
    yield* ensureControlSession(tabId, wc);
    yield* attemptPromise({ operation: "applyColorScheme", tabId, webContentsId: wc.id }, () =>
      wc.debugger.sendCommand("Emulation.setEmulatedMedia", {
        features: [
          {
            name: "prefers-color-scheme",
            // An empty value clears the override so the page follows the OS.
            value: colorScheme === "system" ? "" : colorScheme,
          },
        ],
      }),
    );
  });

  // Re-establish the control session after a detach, restoring any
  // color-scheme override the tab carries. The scheme is read after the
  // session attaches so a concurrent setColorScheme is not overwritten with
  // a stale snapshot.
  const restoreControlSession = (tabId: string, wc: Electron.WebContents) =>
    Effect.gen(function* () {
      const beforeAttach = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (!beforeAttach || !isCurrentWebContentsForTab(beforeAttach, wc.id)) return;
      if (beforeAttach.colorScheme === "system" && !hasControlActivity(tabId)) return;
      yield* ensureControlSession(tabId, wc);
      const afterAttach = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (!afterAttach || !isCurrentWebContentsForTab(afterAttach, wc.id)) {
        yield* detachControlSession(wc.id);
        return;
      }
      if (afterAttach.colorScheme !== "system") {
        yield* attemptPromise({ operation: "applyColorScheme", tabId, webContentsId: wc.id }, () =>
          wc.debugger.sendCommand("Emulation.setEmulatedMedia", {
            features: [
              {
                name: "prefers-color-scheme",
                value: afterAttach.colorScheme,
              },
            ],
          }),
        );
      }
    }).pipe(Effect.ignore);

  /**
   * Makes one live guest behave like a foreground page without moving the
   * user's keyboard focus or surfacing its thread. Disabling background
   * throttling also keeps the Page Visibility API foreground-visible, which
   * is required by auth SDKs that defer session hydration while hidden.
   */
  const activateAutomationForegroundForTab = Effect.fn(
    "PreviewManager.activateAutomationForegroundForTab",
  )(function* (tabId: string, wc: Electron.WebContents) {
    yield* ensureCurrentWebContents(tabId, wc);
    if (automationForegroundWebContentsIds.has(wc.id)) return;
    // Every touch of `wc` below happens after an await, and a guest can be
    // torn down at any point in between — a thread switch, a closed tab, a
    // crashed renderer, or our own remount. Calling into a destroyed
    // WebContents is a use-after-free in the browser process, not an
    // exception: it took the app down with SIGSEGV at 0x10 on CrBrowserMain
    // on 0.1.332 and again on 0.1.399, both times moments after an agent
    // connected and woke the whole guest fleet at once. A dead guest simply
    // has no foreground to activate, so bail rather than fail.
    if (wc.isDestroyed()) return;
    // No agent is using this guest, and the fleet would otherwise put a debugger
    // on it: any agent working anywhere made Google refuse a person's sign-in.
    if (isPersonOnlySignInOrigin(wc.getURL())) return;
    yield* attempt(
      {
        operation: "automationForeground.setBackgroundThrottling",
        tabId,
        webContentsId: wc.id,
      },
      () => {
        if (wc.isDestroyed()) return;
        wc.setBackgroundThrottling(false);
      },
    );
    activityLeases.acquire(
      tabId,
      AUTOMATION_FOREGROUND_LEASE_ID,
      PreviewActivityConsumer.Automation,
    );

    const control = yield* ensureControlSession(tabId, wc);
    if (wc.isDestroyed()) return;
    const focused = yield* Effect.exit(
      control.semaphore
        .withPermit(
          attemptPromiseWithin(
            {
              operation: "automationForeground.enableFocusEmulation",
              tabId,
              webContentsId: wc.id,
            },
            async () => {
              // Attaching the debugger is what makes this reachable at all;
              // upstream electron#43452 reports the same fault from
              // setFocusEmulationEnabled racing teardown.
              if (wc.isDestroyed()) return undefined;
              return await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", {
                enabled: true,
              });
            },
            AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS,
          ),
        )
        .pipe(
          Effect.timeout(AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS),
          Effect.mapError((cause) =>
            isPreviewOperationError(cause)
              ? cause
              : new PreviewOperationError({
                  operation: "automationForeground.waitForControlSession",
                  tabId,
                  webContentsId: wc.id,
                  cause,
                }),
          ),
        ),
    );
    if (wc.isDestroyed()) return;
    if (Exit.isFailure(focused)) {
      if (wc.isDevToolsOpened()) {
        return yield* new PreviewAutomationDevToolsOpenError({ webContentsId: wc.id });
      }
      if (!control.debuggerAttachedByManager) {
        return yield* new PreviewAutomationDebuggerAttachedError({ webContentsId: wc.id });
      }
      return yield* Effect.failCause(focused.cause);
    }
    yield* attempt(
      {
        operation: "automationForeground.invalidateGuest",
        tabId,
        webContentsId: wc.id,
      },
      () => {
        if (wc.isDestroyed()) return;
        wc.invalidate();
      },
    );
    // Detach can fire during focus emulation or invalidate even when the
    // Chromium command itself resolves. Check after the last callback-capable
    // operation and publish readiness in the same JavaScript turn. A later
    // detach synchronously removes the id again in onDetach.
    if (wc.isDestroyed()) return;
    if (wc.isDevToolsOpened()) {
      return yield* new PreviewAutomationDevToolsOpenError({ webContentsId: wc.id });
    }
    if (!control.debuggerAttachedByManager) {
      return yield* new PreviewAutomationDebuggerAttachedError({ webContentsId: wc.id });
    }
    automationForegroundWebContentsIds.add(wc.id);
  });

  /**
   * Tabs can attach or regain their debugger while the one-minute foreground
   * lease is expiring. Serialize that handoff with fleet renewal/release so a
   * late activation cannot leave a stale id behind after the lease was
   * cleared. The active flag is deliberately checked inside the permit.
   */
  const activateAutomationForegroundIfActiveForTab = Effect.fn(
    "PreviewManager.activateAutomationForegroundIfActiveForTab",
  )(function* (tabId: string, wc: Electron.WebContents) {
    yield* automationForegroundMutationMutex.withPermit(
      Effect.gen(function* () {
        if (!automationForegroundActive) return;
        yield* activateAutomationForegroundForTab(tabId, wc);
        yield* recordActivityLeaseMetrics();
      }),
    );
  });

  /**
   * How long one guest may take to be foregrounded before it is treated as
   * unavailable.
   *
   * Generous relative to the work (a CDP round trip to a healthy guest is
   * milliseconds) and small relative to the damage: this runs under a global
   * mutex, so the wait is paid by every other tab.
   */
  const AUTOMATION_FOREGROUND_ACTIVATION_TIMEOUT_MS = 4_000;

  const activateAutomationForegroundFleet = Effect.fn(
    "PreviewManager.activateAutomationForegroundFleet",
  )(function* () {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    const results = yield* Effect.forEach(
      tabs.values(),
      (tab) => {
        const wc = currentWebContentsForTab(tab);
        if (!wc) return Effect.succeed(null);
        // Bounded per guest, not just per failure. `Effect.exit` already keeps
        // one guest's ERROR from rejecting the others - that is this function's
        // stated intent - but it says nothing about TIME, and a wedged renderer
        // never settles at all. This whole loop runs inside
        // `automationForegroundMutationMutex`, so one unresponsive guest held
        // that global lock forever and took the entire automation pipeline with
        // it: every later call queued behind it, and even opening a brand-new
        // tab timed out because registration needs the same mutex. A guest that
        // will not answer in time is simply an unavailable guest, which is a
        // state the code below and `automationStatus` already handle.
        return Effect.exit(
          activateAutomationForegroundForTab(tab.tabId, wc).pipe(
            Effect.timeout(AUTOMATION_FOREGROUND_ACTIVATION_TIMEOUT_MS),
            Effect.catchTag("TimeoutError", () =>
              Effect.fail(
                new PreviewOperationError({
                  operation: "automationForeground.activateTimedOut",
                  tabId: tab.tabId,
                  webContentsId: wc.id,
                  cause: new Error(
                    "The preview guest did not answer in time and was left unavailable.",
                  ),
                }),
              ),
            ),
          ),
        ).pipe(Effect.map((exit) => ({ tabId: tab.tabId, webContentsId: wc.id, exit })));
      },
      { concurrency: "unbounded" },
    );
    yield* recordActivityLeaseMetrics();
    for (const failure of results) {
      if (failure === null || Exit.isSuccess(failure.exit)) continue;
      if (isAutomationDebuggerOwnershipConflict(failure.exit.cause)) continue;
      yield* Effect.logWarning("Could not foreground one preview automation guest.", {
        tabId: failure.tabId,
        webContentsId: failure.webContentsId,
        cause: failure.exit.cause,
      });
    }
  });

  /**
   * Gives a guest the authenticator its site's passkeys need, or takes it away
   * when the guest is somewhere passkeys aren't on. Holding the lease keeps the
   * debugger attached for as long as the guest stays on that site. Sent past
   * the control semaphore: an agent's action can hold that across this very
   * navigation, and the page starts running as soon as it commits.
   */
  const syncPasskeysForGuest = Effect.fn("PreviewManager.syncPasskeysForGuest")(function* (
    tabId: string,
    wc: Electron.WebContents,
    url: string,
  ) {
    if (wc.isDestroyed()) return;
    const on = yield* passkeyVault.isOnForUrl(url).pipe(Effect.orElseSucceed(() => false));
    if (!on) {
      if (!passkeyGuestTabs.delete(wc.id)) return;
      activityLeases.release(tabId, passkeyLeaseId(wc.id));
      if (wc.debugger.isAttached()) {
        yield* attemptPromise({ operation: "passkeys.disable", tabId, webContentsId: wc.id }, () =>
          wc.debugger.sendCommand("WebAuthn.disable"),
        ).pipe(Effect.ignore);
      }
      yield* detachControlSessionIfIdle(tabId, wc.id);
      yield* recordActivityLeaseMetrics();
      return;
    }
    passkeyGuestTabs.set(wc.id, tabId);
    activityLeases.acquire(tabId, passkeyLeaseId(wc.id), PreviewActivityConsumer.Passkeys);
    if (!passkeyPickerSessions.has(wc.session)) {
      passkeyPickerSessions.add(wc.session);
      wc.session.on("select-webauthn-account", (event, details, callback) => {
        event.preventDefault();
        const chosenId = pickPasskeyAccount(details.accounts, passkeyVault.createdAt);
        if (!chosenId || !desktopPasskeyApprovalGate.isRequired()) {
          callback(chosenId);
          return;
        }
        const account =
          details.accounts.find((entry) => entry.credentialId === chosenId) ?? details.accounts[0];
        const accountName = account?.name || account?.displayName;
        void desktopPasskeyApprovalGate
          .requestApproval({
            rpId: details.relyingPartyId || "passkey",
            operation: "get",
            ...(accountName ? { accountName } : {}),
          })
          .then((approved) => {
            callback(approved ? chosenId : null);
          })
          .catch(() => {
            callback(null);
          });
      });
    }
    const installed = yield* Effect.exit(
      Effect.gen(function* () {
        yield* ensureControlSession(tabId, wc);
        const credentials = yield* passkeyVault.credentialsForUrl(url);
        yield* attemptPromise({ operation: "passkeys.install", tabId, webContentsId: wc.id }, () =>
          installPasskeyAuthenticator(
            (method, params) => wc.debugger.sendCommand(method, params),
            credentials,
          ),
        );
      }),
    );
    if (Exit.isFailure(installed)) {
      // Open DevTools holds the debugger; its closing or the next navigation tries again.
      passkeyGuestTabs.delete(wc.id);
      activityLeases.release(tabId, passkeyLeaseId(wc.id));
      yield* Effect.logWarning("Could not give a preview guest its passkeys.", { tabId });
    }
    yield* recordActivityLeaseMetrics();
  });

  /** Carries a change of sites or passkeys to open pages, without waiting for a navigation. */
  const refreshPasskeyGuests = Effect.fn("PreviewManager.refreshPasskeyGuests")(function* () {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    const guests: Array<readonly [string, Electron.WebContents]> = [];
    for (const tab of tabs.values()) {
      const wc = currentWebContentsForTab(tab);
      if (wc) guests.push([tab.tabId, wc]);
    }
    for (const [tabId, sessions] of popupWindowsByTab) {
      for (const session of sessions) guests.push([tabId, session.webContents]);
    }
    yield* Effect.forEach(
      guests,
      ([tabId, wc]) =>
        wc.isDestroyed() ? Effect.void : syncPasskeysForGuest(tabId, wc, wc.getURL()),
      { discard: true },
    );
  });

  /** Undoes what foregrounding did to one guest, down to detaching when nothing else needs it. */
  const restoreGuestFromAutomationForeground = Effect.fn(
    "PreviewManager.restoreGuestFromAutomationForeground",
  )(function* (tabId: string, wc: Electron.WebContents) {
    // A request that itself outlives the fleet lease still owns its own
    // Automation activity lease. Let that action keep focus emulation;
    // its normal cleanup disables it when the action actually finishes.
    if (!activityLeases.has(tabId, PreviewActivityConsumer.Automation)) {
      // Symmetry for the setBackgroundThrottling(false) that acquiring
      // this lease performed. Without it a tab stayed unthrottled for
      // the rest of the app's life after a single automated action, so
      // every tab an agent had ever touched kept running timers and
      // decoding media off screen (measured 2026-09-03).
      yield* attempt(
        {
          operation: "automationForeground.restoreBackgroundThrottling",
          tabId,
          webContentsId: wc.id,
        },
        () => wc.setBackgroundThrottling(true),
      ).pipe(Effect.ignore);
      const control = (yield* SynchronizedRef.get(controlSessionsRef)).get(wc.id);
      if (control) {
        yield* control.semaphore
          .withPermit(
            attemptPromiseWithin(
              {
                operation: "automationForeground.disableFocusEmulation",
                tabId,
                webContentsId: wc.id,
              },
              () =>
                wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", {
                  enabled: false,
                }),
              AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS,
            ),
          )
          .pipe(Effect.timeout(AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS), Effect.ignore);
      }
    }
    yield* detachControlSessionIfIdle(tabId, wc.id);
  });

  /**
   * A guest arriving at a person-only sign-in page leaves the foreground fleet
   * at once, since the page judges whether a debugger is attached as it loads.
   * An agent's own action still attaches for as long as that action runs.
   */
  const releaseGuestForPersonSignIn = Effect.fn("PreviewManager.releaseGuestForPersonSignIn")(
    function* (tabId: string, wc: Electron.WebContents) {
      yield* automationForegroundMutationMutex.withPermit(
        Effect.gen(function* () {
          automationForegroundWebContentsIds.delete(wc.id);
          activityLeases.release(tabId, AUTOMATION_FOREGROUND_LEASE_ID);
          passkeyGuestTabs.delete(wc.id);
          activityLeases.release(tabId, passkeyLeaseId(wc.id));
          if (wc.isDestroyed()) return;
          yield* restoreGuestFromAutomationForeground(tabId, wc);
          // A popup shares its tab's leases, and the tab may hold on to its own session.
          if (
            popupTabByWebContentsId.has(wc.id) &&
            !activityLeases.has(tabId, PreviewActivityConsumer.Automation) &&
            !activityLeases.has(tabId, PreviewActivityConsumer.RemoteView)
          ) {
            yield* detachControlSession(wc.id);
          }
        }),
      );
      yield* recordActivityLeaseMetrics();
    },
  );

  const releaseAutomationForegroundFleet = Effect.fn(
    "PreviewManager.releaseAutomationForegroundFleet",
  )(function* () {
    automationForegroundActive = false;
    const foregroundWebContentsIds = [...automationForegroundWebContentsIds];
    automationForegroundWebContentsIds.clear();
    const tabs = yield* SynchronizedRef.get(tabsRef);
    for (const tab of tabs.values()) {
      activityLeases.release(tab.tabId, AUTOMATION_FOREGROUND_LEASE_ID);
    }
    yield* Effect.forEach(
      foregroundWebContentsIds,
      (webContentsId) =>
        Effect.gen(function* () {
          const tabId =
            popupTabByWebContentsId.get(webContentsId) ??
            [...tabs.entries()].find(([, tab]) => tab.webContentsId === webContentsId)?.[0];
          if (!tabId) return;
          const wc = webContents.fromId(webContentsId);
          if (!wc || wc.isDestroyed()) return;

          yield* restoreGuestFromAutomationForeground(tabId, wc);
        }),
      { concurrency: "unbounded", discard: true },
    );
    yield* recordActivityLeaseMetrics();
  });

  const renewAutomationForeground = Effect.fn("PreviewManager.renewAutomationForeground")(
    function* () {
      yield* automationForegroundMutationMutex.withPermit(
        Effect.gen(function* () {
          const previousExpiry = automationForegroundExpiryFiber;
          automationForegroundExpiryFiber = undefined;
          if (previousExpiry) yield* Fiber.interrupt(previousExpiry);

          automationForegroundActive = true;
          // Fleet renewal is target-agnostic: one unavailable hidden guest
          // must not reject an operation for another tab. Each failed guest
          // remains unavailable in automationStatus, where the actual target
          // still fails closed. Arm expiry so every acquired lease is released.
          yield* activateAutomationForegroundFleet();
          automationForegroundExpiryFiber = yield* Effect.forkIn(
            Effect.sleep(AUTOMATION_FOREGROUND_IDLE_MS).pipe(
              Effect.andThen(
                automationForegroundMutationMutex.withPermit(
                  Effect.gen(function* () {
                    automationForegroundExpiryFiber = undefined;
                    yield* releaseAutomationForegroundFleet();
                  }),
                ),
              ),
            ),
            parentScope,
          );
        }),
      );
    },
  );

  const setColorScheme = Effect.fn("PreviewManager.setColorScheme")(function* (
    tabId: string,
    colorScheme: DesktopPreviewColorScheme,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    if (tab.colorScheme !== colorScheme) {
      // Record the choice even when the CDP call below can't run yet (no
      // webview, DevTools holding the debugger) — it is re-applied on the
      // next control-session (re)attach.
      yield* update(tabId, { colorScheme });
    }
    // Re-read after the update: registerWebview may have swapped the guest
    // in the meantime and the override must land on the current one.
    const webContentsId = (yield* SynchronizedRef.get(tabsRef)).get(tabId)?.webContentsId;
    if (webContentsId == null) return;
    const wc = webContents.fromId(webContentsId);
    if (!wc || wc.isDestroyed()) return;
    yield* applyColorScheme(tabId, wc, colorScheme);
    if (colorScheme === "system") {
      yield* detachControlSessionIfIdle(tabId, wc.id);
    }
  });

  const captureScreenshot = Effect.fn("PreviewManager.captureScreenshot")(function* (
    tabId: string,
  ) {
    const wc = yield* requireWebContents(tabId);
    const [createdAt, millis, image] = yield* Effect.all([
      currentIso,
      currentMillis,
      attemptPromise(
        {
          operation: "captureScreenshot.capturePage",
          tabId,
          webContentsId: wc.id,
        },
        () => wc.capturePage(),
      ),
    ]);
    const id = `browser-screenshot-${artifactSiteSlug(wc.getURL())}-${millis.toString(36)}`;
    const artifactPath = path.join(resolvedArtifactDirectory, `${id}.png`);
    const data = image.toPNG();
    yield* fileSystem.makeDirectory(resolvedArtifactDirectory, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewOperationError({
            operation: "captureScreenshot.makeDirectory",
            tabId,
            webContentsId: wc.id,
            artifactPath,
            cause,
          }),
      ),
    );
    yield* fileSystem.writeFile(artifactPath, data).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewOperationError({
            operation: "captureScreenshot.writeFile",
            tabId,
            webContentsId: wc.id,
            artifactPath,
            cause,
          }),
      ),
    );
    return {
      id,
      tabId,
      path: artifactPath,
      mimeType: "image/png" as const,
      sizeBytes: data.byteLength,
      createdAt,
    };
  });

  const capturePreviewFrame = Effect.fn("PreviewManager.capturePreviewFrame")(function* (
    tabId: string,
  ) {
    const captureSession = (yield* SynchronizedRef.get(frameCaptureSessionsRef)).get(tabId);
    if (!captureSession) return;
    const wc = yield* requireWebContents(tabId);
    const image = yield* attemptPromise(
      {
        operation: "frameCapture.capturePage",
        tabId,
        webContentsId: wc.id,
      },
      () => wc.capturePage(),
    );
    const currentCaptureSession = yield* Effect.all(
      [SynchronizedRef.get(frameCaptureSessionsRef), SynchronizedRef.get(tabsRef)],
      { concurrency: 2 },
    ).pipe(
      Effect.map(([captureSessions, tabs]) => {
        const current = captureSessions.get(tabId);
        return current?.scope === captureSession.scope &&
          tabs.get(tabId)?.webContentsId === wc.id &&
          !wc.isDestroyed()
          ? current
          : undefined;
      }),
    );
    if (!currentCaptureSession) return;
    const size = yield* attempt(
      {
        operation: "frameCapture.measureFrame",
        tabId,
        webContentsId: wc.id,
      },
      () => image.getSize(),
    );
    if (
      !Number.isFinite(size.width) ||
      !Number.isFinite(size.height) ||
      size.width <= 0 ||
      size.height <= 0
    ) {
      return;
    }
    const encoded = yield* attempt(
      {
        operation: "frameCapture.encodeFrame",
        tabId,
        webContentsId: wc.id,
      },
      () => image.toJPEG(RECORDING_JPEG_QUALITY).toString("base64"),
    );
    const receivedAt = yield* currentIso;
    const frame: DesktopPreviewRecordingFrame = {
      tabId,
      data: encoded,
      width: size.width,
      height: size.height,
      receivedAt,
    };
    const deliveries: Array<Effect.Effect<void>> = [];
    if (currentCaptureSession.consumers.has("recording")) {
      const listeners = yield* Ref.get(recordingFrameListenersRef);
      deliveries.push(
        Effect.forEach(
          listeners,
          (listener) => deliverEvent("recording-frame", frame.tabId, () => listener(frame)),
          { discard: true },
        ),
      );
    }
    if (currentCaptureSession.consumers.has("picture-in-picture")) {
      const pictureInPictureWindow = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(
        tabId,
      )?.window;
      if (pictureInPictureWindow && !pictureInPictureWindow.isDestroyed()) {
        deliveries.push(
          Effect.gen(function* () {
            const previousAspectRatio = (yield* Ref.get(pictureInPictureAspectRatiosRef)).get(
              tabId,
            );
            const aspectRatio = frame.width / frame.height;
            if (
              previousAspectRatio === undefined ||
              Math.abs(previousAspectRatio - aspectRatio) > PICTURE_IN_PICTURE_ASPECT_RATIO_EPSILON
            ) {
              yield* attempt(
                {
                  operation: "pictureInPicture.setAspectRatio",
                  tabId,
                  webContentsId: wc.id,
                },
                () => {
                  const contentSize = fitPictureInPictureContentSize(
                    pictureInPictureWindow.getContentSize(),
                    aspectRatio,
                  );
                  pictureInPictureWindow.setAspectRatio(0);
                  pictureInPictureWindow.setContentSize(contentSize[0], contentSize[1], false);
                  pictureInPictureWindow.setAspectRatio(aspectRatio);
                },
              );
              yield* Ref.update(pictureInPictureAspectRatiosRef, (aspectRatios) =>
                replaceMap(aspectRatios, (copy) => {
                  copy.set(tabId, aspectRatio);
                }),
              );
            }
            yield* attempt(
              {
                operation: "pictureInPicture.deliverFrame",
                tabId,
                webContentsId: wc.id,
              },
              () => {
                pictureInPictureWindow.webContents.send(
                  PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL,
                  frame,
                );
              },
            );
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Picture-in-picture frame delivery failed.", {
                tabId,
                error,
              }),
            ),
          ),
        );
      }
    }
    yield* Effect.all(deliveries, { concurrency: 2, discard: true });
  });

  const startFrameCapture = Effect.fn("PreviewManager.startFrameCapture")(function* (
    tabId: string,
    consumer: FrameCaptureConsumer,
  ) {
    // Validate the tab synchronously, but treat capturePage failures as
    // transient. Chromium can return UnknownVizError while a hidden guest is
    // warming its first compositor frame; the scheduled loop should keep the
    // consumer alive and recover instead of tearing recording/PiP back down.
    yield* requireWebContents(tabId);
    const captureNextFrame = Effect.sleep(RECORDING_FRAME_INTERVAL_MS).pipe(
      Effect.andThen(capturePreviewFrame(tabId)),
      Effect.catch((error) =>
        Effect.logWarning("Background preview frame capture failed.", {
          tabId,
          error,
        }),
      ),
    );
    const created = yield* SynchronizedRef.modifyEffect(frameCaptureSessionsRef, (sessions) => {
      return Effect.gen(function* () {
        const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
        if (!tab || (yield* Ref.get(closingTabIdsRef)).has(tabId)) {
          return yield* new PreviewTabNotFoundError({ tabId });
        }
        const current = sessions.get(tabId);
        if (current) {
          if (current.consumers.has(consumer)) {
            return [false, sessions] as const;
          }
          return [
            false,
            replaceMap(sessions, (copy) => {
              copy.set(tabId, {
                ...current,
                consumers: new Set([...current.consumers, consumer]),
              });
            }),
          ] as const;
        }
        const scope = yield* Scope.fork(parentScope, "sequential");
        yield* Effect.forkIn(Effect.forever(captureNextFrame), scope);
        return [
          true,
          replaceMap(sessions, (copy) => {
            copy.set(tabId, {
              scope,
              consumers: new Set([consumer]),
            });
          }),
        ] as const;
      });
    });
    activityLeases.acquire(
      tabId,
      `frame-capture:${consumer}`,
      consumer === "recording"
        ? PreviewActivityConsumer.Recording
        : PreviewActivityConsumer.PictureInPicture,
    );
    yield* recordActivityLeaseMetrics();
    if (!created) return;
    yield* capturePreviewFrame(tabId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Initial background preview frame was not ready; capture will retry.", {
          tabId,
          consumer,
          error,
        }),
      ),
    );
  });

  /**
   * Puts a watched tab on (or takes it off) its resting stage, so a background
   * guest keeps drawing while a remote viewer watches it. A snapshot that
   * stages the tab meanwhile hands the stage back when it finishes.
   */
  const setRemoteViewStage = Effect.fn("PreviewManager.setRemoteViewStage")(function* (
    tabId: string,
    active: boolean,
  ) {
    const updatedAt = yield* currentIso;
    const staged = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
      const current = tabs.get(tabId);
      if (!current) return [Option.none<PreviewTabState>(), tabs] as const;
      const snapshotStageId = active
        ? (current.snapshotStageId ?? REMOTE_VIEW_STAGE_ID)
        : current.snapshotStageId === REMOTE_VIEW_STAGE_ID
          ? null
          : current.snapshotStageId;
      if (snapshotStageId === current.snapshotStageId) {
        return [Option.none<PreviewTabState>(), tabs] as const;
      }
      const state: PreviewTabState = { ...current, snapshotStageId, updatedAt };
      return [
        Option.some(state),
        replaceMap(tabs, (copy) => {
          copy.set(tabId, state);
        }),
      ] as const;
    });
    if (Option.isSome(staged)) yield* emit(tabId, staged.value);
  });

  /**
   * (Re)starts the screencast of a watched tab on its current guest. The
   * pacer acknowledges frames; `invalidate` makes a still page draw once, so
   * the first picture arrives now rather than at the page's next change.
   */
  const startRemoteScreencast = Effect.fn("PreviewManager.startRemoteScreencast")(function* (
    tabId: string,
    wc: Electron.WebContents,
  ) {
    const session = remoteFrameSessions.get(tabId);
    if (!session) return;
    yield* ensureControlSession(tabId, wc);
    if (remoteFrameSessions.get(tabId) !== session || wc.isDestroyed()) return;
    session.pacer?.dispose();
    session.webContentsId = wc.id;
    session.pacer = createScreencastPacer({
      minIntervalMs: REMOTE_FRAME_MIN_INTERVAL_MS,
      settleMs: REMOTE_FRAME_SETTLE_MS,
      now: () => performance.now(),
      setTimer: (run, ms) => {
        const timer = runFork(
          Effect.sleep(Duration.millis(ms)).pipe(Effect.andThen(Effect.sync(run))),
        );
        return () => {
          runFork(Fiber.interrupt(timer));
        };
      },
      ack: (sessionId) => {
        if (wc.isDestroyed()) return;
        wc.debugger.sendCommand("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
      },
      refresh: () => {
        if (!wc.isDestroyed()) wc.invalidate();
      },
    });
    yield* attemptPromise(
      { operation: "remoteFrames.startScreencast", tabId, webContentsId: wc.id },
      () =>
        wc.debugger.sendCommand("Page.startScreencast", {
          format: "jpeg",
          quality: REMOTE_FRAME_SCREENCAST_QUALITY,
          maxWidth: session.maxWidth,
          maxHeight: session.maxHeight,
          everyNthFrame: 1,
        }),
    );
    yield* attempt({ operation: "remoteFrames.invalidate", tabId, webContentsId: wc.id }, () =>
      wc.invalidate(),
    );
  });

  const stopRemoteFramesUnlocked = Effect.fn("PreviewManager.stopRemoteFrames")(function* (
    tabId: string,
  ) {
    const session = remoteFrameSessions.get(tabId);
    if (!session) return;
    remoteFrameSessions.delete(tabId);
    session.pacer?.dispose();
    activityLeases.release(tabId, REMOTE_VIEW_LEASE_ID);
    yield* recordActivityLeaseMetrics();
    yield* setRemoteViewStage(tabId, false);
    const webContentsId = session.webContentsId;
    if (webContentsId === null) return;
    const wc = webContents.fromId(webContentsId);
    if (wc && !wc.isDestroyed() && wc.debugger.isAttached()) {
      yield* attemptPromise(
        { operation: "remoteFrames.stopScreencast", tabId, webContentsId },
        () => wc.debugger.sendCommand("Page.stopScreencast"),
      ).pipe(Effect.ignore);
    }
    yield* detachControlSessionIfIdle(tabId, webContentsId);
  });

  /**
   * Streams a tab to remote viewers at up to `size` device pixels. Starting
   * again at the same size only asks the page to draw, so a viewer that joins
   * gets a current picture at once.
   */
  const startRemoteFramesUnlocked = Effect.fn("PreviewManager.startRemoteFrames")(function* (
    tabId: string,
    size: { readonly maxWidth: number; readonly maxHeight: number },
  ) {
    const wc = yield* requireWebContents(tabId);
    const existing = remoteFrameSessions.get(tabId);
    if (
      existing?.maxWidth === size.maxWidth &&
      existing.maxHeight === size.maxHeight &&
      existing.webContentsId === wc.id &&
      existing.pacer !== null
    ) {
      yield* attempt({ operation: "remoteFrames.invalidate", tabId, webContentsId: wc.id }, () =>
        wc.invalidate(),
      );
      return;
    }
    existing?.pacer?.dispose();
    remoteFrameSessions.set(tabId, {
      maxWidth: size.maxWidth,
      maxHeight: size.maxHeight,
      webContentsId: null,
      pacer: null,
    });
    activityLeases.acquire(tabId, REMOTE_VIEW_LEASE_ID, PreviewActivityConsumer.RemoteView);
    yield* recordActivityLeaseMetrics();
    yield* setRemoteViewStage(tabId, true);
    yield* startRemoteScreencast(tabId, wc).pipe(
      Effect.tapError(() => stopRemoteFramesUnlocked(tabId).pipe(Effect.ignore)),
    );
  });

  /** Asks a watched tab for one fresh picture; restarts its screencast on a replaced guest. */
  const refreshRemoteFrameUnlocked = Effect.fn("PreviewManager.refreshRemoteFrame")(function* (
    tabId: string,
  ) {
    const session = remoteFrameSessions.get(tabId);
    if (!session) return;
    const wc = yield* requireWebContents(tabId);
    if (session.webContentsId !== wc.id || session.pacer === null) {
      yield* setRemoteViewStage(tabId, true);
      yield* startRemoteScreencast(tabId, wc);
      return;
    }
    yield* attempt({ operation: "remoteFrames.invalidate", tabId, webContentsId: wc.id }, () =>
      wc.invalidate(),
    );
  });

  const stopRemoteFrames = (tabId: string) =>
    withTabLifecycleLock(tabId, stopRemoteFramesUnlocked(tabId));
  const startRemoteFrames = (
    tabId: string,
    size: { readonly maxWidth: number; readonly maxHeight: number },
  ) => withTabLifecycleLock(tabId, startRemoteFramesUnlocked(tabId, size));
  const refreshRemoteFrame = (tabId: string) =>
    withTabLifecycleLock(tabId, refreshRemoteFrameUnlocked(tabId));

  const releasePictureInPicture = Effect.fn("PreviewManager.releasePictureInPicture")(function* (
    tabId: string,
    expectedSession: PictureInPictureSession,
    closeWindow: boolean,
  ) {
    const removed = yield* SynchronizedRef.modify(pictureInPictureSessionsRef, (sessions) => {
      if (sessions.get(tabId) !== expectedSession) {
        return [false, sessions] as const;
      }
      return [
        true,
        replaceMap(sessions, (copy) => {
          copy.delete(tabId);
        }),
      ] as const;
    });
    if (!removed) return;
    yield* Deferred.interrupt(expectedSession.ready);
    yield* Scope.close(expectedSession.initializationScope, Exit.void).pipe(Effect.ignore);
    yield* Ref.update(pictureInPictureAspectRatiosRef, (aspectRatios) =>
      replaceMap(aspectRatios, (copy) => {
        copy.delete(tabId);
      }),
    );
    yield* stopFrameCapture(tabId, "picture-in-picture");
    const tabs = yield* SynchronizedRef.get(tabsRef);
    if (tabs.has(tabId)) {
      yield* update(tabId, { pictureInPicture: false });
    }
    if (closeWindow && !expectedSession.window.isDestroyed()) {
      yield* attempt({ operation: "pictureInPicture.close", tabId }, () =>
        expectedSession.window.close(),
      ).pipe(Effect.ignore);
    }
  });

  const closePictureInPictureUnlocked = Effect.fn("PreviewManager.closePictureInPictureUnlocked")(
    function* (tabId: string) {
      const pictureInPictureSession = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(
        tabId,
      );
      if (!pictureInPictureSession) {
        yield* stopFrameCapture(tabId, "picture-in-picture");
        const tabs = yield* SynchronizedRef.get(tabsRef);
        if (tabs.has(tabId)) {
          yield* update(tabId, { pictureInPicture: false });
        }
        return;
      }
      yield* releasePictureInPicture(tabId, pictureInPictureSession, true);
    },
  );

  const closePictureInPicture = Effect.fn("PreviewManager.closePictureInPicture")(function* (
    tabId: string,
  ) {
    yield* pictureInPictureMutationSemaphore.withPermit(closePictureInPictureUnlocked(tabId));
  });

  const closeAllPictureInPicture = Effect.fn("PreviewManager.closeAllPictureInPicture")(
    function* () {
      const sessions = yield* SynchronizedRef.get(pictureInPictureSessionsRef);
      yield* Effect.forEach(sessions.keys(), closePictureInPicture, {
        concurrency: "unbounded",
        discard: true,
      });
    },
  );

  const openPictureInPicture = Effect.fn("PreviewManager.openPictureInPicture")(function* (
    tabId: string,
  ) {
    const claim = yield* pictureInPictureMutationSemaphore.withPermit(
      Effect.gen(function* () {
        const existing = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(tabId);
        if (existing && !existing.window.isDestroyed()) {
          return { kind: "existing" as const, session: existing };
        }
        if (existing) {
          yield* releasePictureInPicture(tabId, existing, false);
        }
        const wc = yield* requireWebContents(tabId);
        const title = yield* attempt(
          {
            operation: "pictureInPicture.readTitle",
            tabId,
            webContentsId: wc.id,
          },
          () => wc.getTitle().trim(),
        );
        const pictureInPictureWindow = yield* attempt(
          {
            operation: "pictureInPicture.create",
            tabId,
            webContentsId: wc.id,
          },
          () =>
            new BrowserWindow({
              width: PICTURE_IN_PICTURE_INITIAL_WIDTH,
              height: PICTURE_IN_PICTURE_INITIAL_HEIGHT,
              minWidth: PICTURE_IN_PICTURE_MIN_WIDTH,
              minHeight: PICTURE_IN_PICTURE_MIN_HEIGHT,
              title: title.length > 0 ? `Preview · ${title}` : "Browser preview",
              show: false,
              alwaysOnTop: true,
              autoHideMenuBar: true,
              fullscreenable: false,
              maximizable: false,
              minimizable: false,
              resizable: true,
              skipTaskbar: true,
              backgroundColor: "#111111",
              ...(hostPlatform === "darwin" ? { type: "panel" as const } : {}),
              webPreferences: {
                preload: pictureInPicturePreloadPath,
                backgroundThrottling: false,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
              },
            }),
        );
        const initializationScope = yield* Scope.fork(parentScope, "sequential");
        const ready = yield* Deferred.make<void, PreviewManagerError>();
        const session: PictureInPictureSession = {
          window: pictureInPictureWindow,
          webContentsId: wc.id,
          ready,
          initializationScope,
        };
        const onClosed = () => {
          runFork(
            pictureInPictureMutationSemaphore.withPermit(
              releasePictureInPicture(tabId, session, false),
            ),
          );
        };
        yield* attempt(
          {
            operation: "pictureInPicture.configure",
            tabId,
            webContentsId: wc.id,
          },
          () => {
            pictureInPictureWindow.once("closed", onClosed);
            pictureInPictureWindow.setAlwaysOnTop(
              true,
              hostPlatform === "darwin" ? "floating" : "normal",
            );
            if (hostPlatform === "darwin") {
              pictureInPictureWindow.setVisibleOnAllWorkspaces(true, {
                visibleOnFullScreen: true,
                // Electron otherwise temporarily transforms the entire app into
                // a UIElement process, which removes the owning app from the Dock.
                skipTransformProcessType: true,
              });
            }
          },
        ).pipe(
          Effect.onError(() =>
            Effect.all(
              [
                Scope.close(initializationScope, Exit.void).pipe(Effect.ignore),
                attempt({ operation: "pictureInPicture.close", tabId }, () =>
                  pictureInPictureWindow.close(),
                ).pipe(Effect.ignore),
              ],
              { discard: true },
            ),
          ),
        );
        yield* SynchronizedRef.update(pictureInPictureSessionsRef, (sessions) =>
          replaceMap(sessions, (copy) => {
            copy.set(tabId, session);
          }),
        );
        return { kind: "created" as const, session };
      }),
    );
    const pictureInPictureSession = claim.session;
    if (claim.kind === "existing") {
      yield* Deferred.await(pictureInPictureSession.ready);
      return yield* pictureInPictureMutationSemaphore.withPermit(
        Effect.gen(function* () {
          const current = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(tabId);
          if (current !== pictureInPictureSession || pictureInPictureSession.window.isDestroyed()) {
            return yield* new PreviewOperationError({
              operation: "pictureInPicture.showExisting",
              tabId,
              webContentsId: pictureInPictureSession.webContentsId,
              cause: new Error("Picture-in-picture session closed before it became visible."),
            });
          }
          yield* attempt(
            {
              operation: "pictureInPicture.showExisting",
              tabId,
              webContentsId: pictureInPictureSession.webContentsId,
            },
            () => pictureInPictureSession.window.showInactive(),
          );
        }),
      );
    }

    const initialize = Effect.gen(function* () {
      yield* attemptPromise(
        {
          operation: "pictureInPicture.load",
          tabId,
          webContentsId: pictureInPictureSession.webContentsId,
        },
        () => pictureInPictureSession.window.loadURL(buildPreviewPictureInPictureDataUrl()),
      );
      const currentWebContents = yield* requireWebContents(tabId);
      if (
        currentWebContents.id !== pictureInPictureSession.webContentsId ||
        currentWebContents.isDestroyed()
      ) {
        return yield* new PreviewOperationError({
          operation: "pictureInPicture.validateWebContents",
          tabId,
          webContentsId: pictureInPictureSession.webContentsId,
          cause: new Error("Preview webview changed while picture-in-picture was opening."),
        });
      }
      yield* startFrameCapture(tabId, "picture-in-picture");
      yield* attempt(
        {
          operation: "pictureInPicture.show",
          tabId,
          webContentsId: pictureInPictureSession.webContentsId,
        },
        () => pictureInPictureSession.window.showInactive(),
      );
    });
    const initializationExit = yield* Effect.gen(function* () {
      const initializationFiber = yield* Effect.forkIn(
        initialize,
        pictureInPictureSession.initializationScope,
      );
      return yield* Fiber.await(initializationFiber);
    }).pipe(
      Effect.onInterrupt(() =>
        pictureInPictureMutationSemaphore.withPermit(
          releasePictureInPicture(tabId, pictureInPictureSession, true),
        ),
      ),
    );
    if (Exit.isSuccess(initializationExit)) {
      const published = yield* pictureInPictureMutationSemaphore.withPermit(
        Effect.gen(function* () {
          const current = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(tabId);
          if (current !== pictureInPictureSession || pictureInPictureSession.window.isDestroyed()) {
            if (current === pictureInPictureSession) {
              yield* releasePictureInPicture(tabId, pictureInPictureSession, false);
            }
            return false;
          }
          yield* update(tabId, { pictureInPicture: true });
          yield* Deferred.done(pictureInPictureSession.ready, initializationExit);
          return true;
        }),
      );
      if (published) return;
      return yield* Deferred.await(pictureInPictureSession.ready);
    }
    yield* Deferred.done(pictureInPictureSession.ready, initializationExit);
    const current = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(tabId);
    if (current === pictureInPictureSession) {
      yield* pictureInPictureMutationSemaphore.withPermit(
        releasePictureInPicture(tabId, pictureInPictureSession, true),
      );
    }
    return yield* Effect.failCause(initializationExit.cause);
  });

  /** Measures and captures exactly the surface receiving preview input. */
  const getTabVideoSource = Effect.fn("PreviewManager.getTabVideoSource")(function* (
    tabId: string,
    requesterWebContentsId: number,
  ): Effect.fn.Return<DesktopPreviewVideoSource | null> {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab || tab.webContentsId === null) return null;
    const opener = webContents.fromId(tab.webContentsId);
    const requester = webContents.fromId(requesterWebContentsId);
    const wc = currentWebContentsForTab(tab);
    if (
      !opener ||
      opener.isDestroyed() ||
      !requester ||
      requester.isDestroyed() ||
      opener.hostWebContents !== requester ||
      !wc ||
      wc.isDestroyed()
    )
      return null;
    const geometry = yield* attemptPromiseWithin<unknown>(
      { operation: "getTabVideoSource.viewport", tabId, webContentsId: wc.id },
      () =>
        wc.executeJavaScriptInIsolatedWorld(991, [
          {
            code: "({width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio})",
          },
        ]),
      2_000,
    ).pipe(Effect.orElseSucceed(() => null));
    if (typeof geometry !== "object" || geometry === null) return null;
    const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (
      !current ||
      current.webContentsId !== tab.webContentsId ||
      currentWebContentsForTab(current) !== wc ||
      wc.isDestroyed() ||
      requester.isDestroyed()
    )
      return null;
    const descriptor = { ...geometry, sourceId: "pending", webContentsId: wc.id };
    if (!isDesktopPreviewVideoSource(descriptor)) return null;
    const sourceId = yield* attempt(
      { operation: "getTabVideoSource", tabId, webContentsId: wc.id },
      () => wc.getMediaSourceId(requester),
    ).pipe(Effect.orElseSucceed(() => null));
    return sourceId ? { ...descriptor, sourceId } : null;
  });

  /**
   * A one-shot id the window showing this tab can pass to getUserMedia to
   * capture the tab's sound. Chromium binds it to that window, so it is only
   * ever minted for the guest's own embedder.
   */
  const getTabAudioSource = Effect.fn("PreviewManager.getTabAudioSource")(function* (
    tabId: string,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab || tab.webContentsId === null) return null;
    const wc = webContents.fromId(tab.webContentsId);
    if (!wc || wc.isDestroyed() || !wc.hostWebContents || wc.hostWebContents.isDestroyed()) {
      return null;
    }
    const embedder = wc.hostWebContents;
    return yield* attempt({ operation: "getTabAudioSource", tabId, webContentsId: wc.id }, () =>
      wc.getMediaSourceId(embedder),
    ).pipe(Effect.orElseSucceed(() => null));
  });

  const startRecording = Effect.fn("PreviewManager.startRecording")(function* (tabId: string) {
    yield* startFrameCapture(tabId, "recording");
  });

  const stopRecording = Effect.fn("PreviewManager.stopRecording")(function* (tabId: string) {
    yield* stopFrameCapture(tabId, "recording");
  });

  const saveRecording = Effect.fn("PreviewManager.saveRecording")(function* (
    tabId: string,
    mimeType: string,
    data: Uint8Array,
  ) {
    const [createdAt, millis] = yield* Effect.all([currentIso, currentMillis]);
    const id = `browser-recording-${millis.toString(36)}`;
    const extension = mimeType.includes("mp4") ? "mp4" : "webm";
    const artifactPath = path.join(resolvedArtifactDirectory, `${id}.${extension}`);
    yield* fileSystem.makeDirectory(resolvedArtifactDirectory, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewOperationError({
            operation: "saveRecording.makeDirectory",
            tabId,
            artifactPath,
            cause,
          }),
      ),
    );
    yield* fileSystem.writeFile(artifactPath, data).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewOperationError({
            operation: "saveRecording.writeFile",
            tabId,
            artifactPath,
            cause,
          }),
      ),
    );
    return {
      id,
      tabId,
      path: artifactPath,
      mimeType,
      sizeBytes: data.byteLength,
      createdAt,
    };
  });

  const readAutomationStatus = Effect.fn("PreviewManager.automationStatus")(function* (
    tabId: string,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    const downloadApprovalRequired = (tab?.pendingDownloadApprovals.length ?? 0) > 0;
    if (!tab || tab.webContentsId == null) {
      const navStatus = tab?.navStatus;
      return {
        available: false,
        visible: true,
        tabId,
        url: !navStatus || navStatus.kind === "Idle" ? null : navStatus.url,
        title: !navStatus || navStatus.kind === "Idle" ? null : navStatus.title,
        loading: navStatus?.kind === "Loading",
        ...(navStatus?.kind === "LoadFailed"
          ? { loadFailure: { code: navStatus.code, description: navStatus.description } }
          : {}),
        ...(downloadApprovalRequired ? { downloadApprovalRequired: true } : {}),
      };
    }
    const popupActive = currentPopupForTab(tabId) !== null;
    const wc = currentWebContentsForTab(tab);
    const foregroundReady =
      !automationForegroundActive ||
      Boolean(
        wc &&
        (automationForegroundWebContentsIds.has(wc.id) || isPersonOnlySignInOrigin(wc.getURL())),
      );
    const viewport = wc
      ? yield* attemptPromise(
          { operation: "automationStatus.viewport", tabId, webContentsId: wc.id },
          () =>
            wc.executeJavaScript(
              "({ width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) })",
            ),
        ).pipe(
          Effect.map((value) => {
            if (typeof value !== "object" || value === null) return null;
            const measured = value as { readonly width?: unknown; readonly height?: unknown };
            return typeof measured.width === "number" &&
              Number.isInteger(measured.width) &&
              measured.width > 0 &&
              typeof measured.height === "number" &&
              Number.isInteger(measured.height) &&
              measured.height > 0
              ? { width: measured.width, height: measured.height }
              : null;
          }),
          Effect.timeout("750 millis"),
          Effect.orElseSucceed(() => null),
        )
      : null;
    const viewportStatus = viewport ? { viewport } : {};
    if (!popupActive && tab.navStatus.kind === "LoadFailed") {
      return {
        available: Boolean(wc && !wc.isDestroyed() && foregroundReady),
        visible: true,
        tabId,
        url: tab.navStatus.url,
        title: tab.navStatus.title || null,
        loading: false,
        loadFailure: {
          code: tab.navStatus.code,
          description: tab.navStatus.description,
        },
        ...viewportStatus,
        ...(downloadApprovalRequired ? { downloadApprovalRequired: true } : {}),
      };
    }
    if (!popupActive && wc && !wc.isDestroyed() && tab.navStatus.kind === "Loading") {
      // loadURL can remain pending before a background renderer emits its
      // first navigation event. During that gap Electron still exposes the
      // previous page as idle; reporting it as ready lets automation capture
      // stale pixels while the tab model already advertises the target URL.
      return {
        available: foregroundReady,
        visible: true,
        tabId,
        url: tab.navStatus.url,
        title: tab.navStatus.title || null,
        loading: true,
        ...viewportStatus,
        ...(downloadApprovalRequired ? { downloadApprovalRequired: true } : {}),
      };
    }
    return !wc || wc.isDestroyed()
      ? {
          available: false,
          visible: true,
          tabId,
          url: null,
          title: null,
          loading: false,
          ...(downloadApprovalRequired ? { downloadApprovalRequired: true } : {}),
        }
      : {
          available: foregroundReady,
          visible: true,
          tabId,
          url: wc.getURL() || null,
          title: wc.getTitle() || null,
          loading: wc.isLoading(),
          ...viewportStatus,
          ...(downloadApprovalRequired ? { downloadApprovalRequired: true } : {}),
        };
  });

  const captureAutomationSnapshot = Effect.fn("PreviewManager.captureAutomationSnapshot")(
    function* (
      tabId: string,
      wc: Electron.WebContents,
      stageSnapshotSurface: StageSnapshotSurface | null,
    ) {
      const send: SendCommand = (method, commandParams) =>
        attemptPromiseWithin(
          {
            operation: `automationSnapshot.${method}`,
            tabId,
            webContentsId: wc.id,
          },
          () => wc.debugger.sendCommand(method, commandParams),
          AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS,
        );
      yield* Effect.all(
        [send("Page.enable"), send("Runtime.enable"), send("Accessibility.enable")],
        {
          concurrency: 3,
          discard: true,
        },
      );
      const readPage = Effect.fn("PreviewManager.readAutomationSnapshotPage")(function* () {
        const navigationGeneration = playwrightExecutionContextGenerations.get(tabId) ?? 0;
        const snapshotPage = yield* evaluateWithDebugger<
          Omit<AutomationSnapshotPage, "navigationGeneration" | "navigationGenerationAfterRead">
        >(
          tabId,
          send,
          `(() => {
          const selectorFor = (element) => {
            if (element.id) return "#" + CSS.escape(element.id);
            for (const attribute of ["data-testid", "name"]) {
              const value = element.getAttribute(attribute);
              if (value) return element.tagName.toLowerCase() + "[" + attribute + "=" + JSON.stringify(value) + "]";
            }
            const buildParts = (current, parts = []) => {
              if (!current || current.nodeType !== Node.ELEMENT_NODE || parts.length >= 8) {
                return parts;
              }
              const parent = current.parentElement;
              const siblings = parent
                ? Array.from(parent.children).filter((child) => child.tagName === current.tagName)
                : [];
              const base = current.tagName.toLowerCase();
              const part = siblings.length > 1
                ? base + ":nth-of-type(" + (siblings.indexOf(current) + 1) + ")"
                : base;
              return buildParts(parent, [part, ...parts]);
            };
            return buildParts(element).join(" > ");
          };
          const visible = (element) => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
          };
          const elements = Array.from(document.querySelectorAll(
            "a[href],button,input,textarea,select,[role],[tabindex]"
          )).filter(visible).slice(0, ${MAX_INTERACTIVE_ELEMENTS}).map((element) => {
            const rect = element.getBoundingClientRect();
            const select = element instanceof HTMLSelectElement ? element : null;
            return {
              tag: element.tagName.toLowerCase(),
              role: element.getAttribute("role"),
              // A select's innerText is every option run together, which reads
              // as a name and is not one. Its label belongs to the control.
              name: element.getAttribute("aria-label") ||
                (select ? (element.getAttribute("name") || "") : (element.innerText || element.getAttribute("name") || "")),
              selector: selectorFor(element),
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
              // A password is never read back, only whether the field holds one.
              ...(typeof element.value === "string"
                ? {
                    value: element instanceof HTMLInputElement && element.type === "password"
                      ? (element.value ? "${FILLED_SECRET_MASK}" : "")
                      : element.value
                  }
                : {}),
              ...(element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")
                ? { checked: element.checked }
                : {}),
              // The only way these ever reach a caller: the menu that shows
              // them is drawn outside the page.
              ...(select
                ? {
                    options: Array.from(select.options).slice(0, ${MAX_SELECT_OPTIONS}).map((option) => ({
                      label: (option.label || option.text || "").trim(),
                      value: option.value,
                      selected: option.selected
                    }))
                  }
                : {})
            };
          });
          const structuralElements = Array.from(document.querySelectorAll(
            "main,nav,form,dialog,[role=dialog],[role=main],[role=navigation],input[type=password]"
          )).filter(visible).slice(0, ${MAX_INTERACTIVE_ELEMENTS}).map((element) => ({
            tag: element.tagName.toLowerCase(),
            role: element.getAttribute("role"),
            selector: selectorFor(element)
          }));
          return {
            url: location.href,
            title: document.title,
            loading: document.readyState !== "complete",
            visibleText: (document.body?.innerText || "").slice(0, ${MAX_VISIBLE_TEXT_LENGTH}),
            documentKind: (document.contentType || "").toLowerCase().includes("pdf") ||
              /\\.pdf(?:$|[?#])/i.test(location.pathname) ||
              /\\.pdf\\b/i.test(document.title)
              ? "pdf"
              : "page",
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            interactiveElements: elements,
            structuralElements
          };
          })()`,
          { returnByValue: true },
        );
        return {
          ...redactFilledSecrets(snapshotPage, filledSecretsByTab.get(tabId)),
          navigationGeneration,
          navigationGenerationAfterRead: playwrightExecutionContextGenerations.get(tabId) ?? 0,
        };
      });
      let page = yield* readPage();
      const encodeNativeScreenshot = (operation: string, sourceImage: Electron.NativeImage) =>
        attempt({ operation, tabId, webContentsId: wc.id }, () => {
          const sourceSize = sourceImage.getSize();
          if (sourceSize.width <= 0 || sourceSize.height <= 0) {
            throw new Error("Chromium returned an empty preview frame.");
          }
          const image =
            sourceSize.width > MAX_AUTOMATION_SCREENSHOT_WIDTH
              ? sourceImage.resize({ width: MAX_AUTOMATION_SCREENSHOT_WIDTH })
              : sourceImage;
          const size = image.getSize();
          return {
            mimeType: "image/jpeg" as const,
            data: image.toJPEG(AUTOMATION_SNAPSHOT_JPEG_QUALITY).toString("base64"),
            width: size.width,
            height: size.height,
          };
        });
      const capturePresentedFrame = Effect.fn("PreviewManager.capturePresentedFrame")(function* () {
        const frameReady = yield* Deferred.make<Electron.NativeImage>();
        let acceptFrame = false;
        let presentationBoundarySeen = false;
        const onFrame = (image: Electron.NativeImage): void => {
          // beginFrameSubscription may immediately replay Chromium's cached
          // frame. That is exactly the stale pre-navigation/login image this
          // path exists to reject; only accept callbacks after we are ready to
          // invalidate the live guest below.
          if (!acceptFrame) return;
          const size = image.getSize();
          if (size.width <= 0 || size.height <= 0) return;
          if (!presentationBoundarySeen) {
            // A cached callback can already be queued when subscription
            // returns. Discard the first full frame, then schedule a second
            // repaint from inside that presentation boundary. The next frame
            // therefore cannot be the pre-subscription replay.
            presentationBoundarySeen = true;
            try {
              if (!wc.isDestroyed()) wc.invalidate();
            } catch {
              // Destruction wakes the surrounding availability race/timeout.
            }
            return;
          }
          runFork(Deferred.succeed(frameReady, image));
        };
        yield* attempt(
          {
            operation: "automationSnapshot.beginFrameSubscription",
            tabId,
            webContentsId: wc.id,
          },
          () => wc.beginFrameSubscription(false, onFrame),
        );
        const cleanup = attempt(
          {
            operation: "automationSnapshot.endFrameSubscription",
            tabId,
            webContentsId: wc.id,
          },
          () => {
            if (!wc.isDestroyed()) wc.endFrameSubscription();
          },
        ).pipe(Effect.ignore);
        return yield* Effect.gen(function* () {
          // Subscription establishes a hidden capturer before invalidation,
          // so the callback is proof that the staged guest actually painted.
          acceptFrame = true;
          yield* attempt(
            {
              operation: "automationSnapshot.invalidatePresentedFrame",
              tabId,
              webContentsId: wc.id,
            },
            () => wc.invalidate(),
          );
          const image = yield* Deferred.await(frameReady).pipe(
            Effect.timeout(AUTOMATION_SNAPSHOT_PRESENTATION_TIMEOUT),
            Effect.mapError(
              (cause) =>
                new PreviewOperationError({
                  operation: "automationSnapshot.presentationFrame",
                  tabId,
                  webContentsId: wc.id,
                  cause,
                }),
            ),
          );
          return yield* encodeNativeScreenshot(
            "automationSnapshot.presentationFrame.encode",
            image,
          );
        }).pipe(Effect.ensuring(cleanup));
      });
      const nativeScreenshot = () =>
        Effect.suspend(() =>
          activityLeases.has(tabId, PreviewActivityConsumer.Ui)
            ? capturePresentedFrame()
            : Effect.fail(
                new PreviewOperationError({
                  operation: "automationSnapshot.presentationFrame",
                  tabId,
                  webContentsId: wc.id,
                  cause: new Error("The preview has no visible compositor surface."),
                }),
              ),
        );
      const captureDebuggerScreenshot = () => {
        return send("Page.captureScreenshot", {
          format: "jpeg",
          quality: AUTOMATION_SNAPSHOT_JPEG_QUALITY,
          // View capture can include the enclosing Solla window when the guest
          // has no surface. Every screenshot must stay scoped to the page.
          fromSurface: true,
          captureBeyondViewport: false,
        }).pipe(
          Effect.flatMap((result) => {
            const data =
              typeof result === "object" &&
              result !== null &&
              "data" in result &&
              typeof result.data === "string"
                ? result.data
                : null;
            if (!data) {
              return Effect.fail(
                new PreviewOperationError({
                  operation: "automationSnapshot.Page.captureScreenshot",
                  tabId,
                  webContentsId: wc.id,
                  cause: new Error("Chromium returned an invalid debugger screenshot."),
                }),
              );
            }
            return attempt(
              {
                operation: "automationSnapshot.Page.captureScreenshot.decode",
                tabId,
                webContentsId: wc.id,
              },
              () => {
                const image = nativeImage.createFromBuffer(Buffer.from(data, "base64"));
                const sourceSize = image.getSize();
                if (sourceSize.width <= 0 || sourceSize.height <= 0) {
                  throw new Error("Chromium returned an empty debugger screenshot.");
                }
                if (sourceSize.width <= MAX_AUTOMATION_SCREENSHOT_WIDTH) {
                  // Page.captureScreenshot already produced the requested JPEG.
                  // Preserve those exact bytes instead of applying a second
                  // lossy encode that blurs small text and wastes CPU.
                  return {
                    mimeType: "image/jpeg" as const,
                    data,
                    width: sourceSize.width,
                    height: sourceSize.height,
                  };
                }
                const resized = image.resize({ width: MAX_AUTOMATION_SCREENSHOT_WIDTH });
                const size = resized.getSize();
                return {
                  mimeType: "image/jpeg" as const,
                  data: resized.toJPEG(AUTOMATION_SNAPSHOT_JPEG_QUALITY).toString("base64"),
                  width: size.width,
                  height: size.height,
                };
              },
            );
          }),
        );
      };
      const captureDebuggerScreencast = Effect.fn("PreviewManager.captureDebuggerScreencast")(
        function* () {
          const scale =
            page.viewportWidth > MAX_AUTOMATION_SCREENSHOT_WIDTH
              ? MAX_AUTOMATION_SCREENSHOT_WIDTH / page.viewportWidth
              : 1;
          const frameReady = yield* Deferred.make<string>();
          const onMessage = (
            _event: Electron.Event,
            method: string,
            params: Record<string, unknown>,
          ): void => {
            if (method !== "Page.screencastFrame" || typeof params["data"] !== "string") return;
            runFork(Deferred.succeed(frameReady, params["data"]));
          };
          yield* attempt(
            {
              operation: "automationSnapshot.Page.listenForScreencastFrame",
              tabId,
              webContentsId: wc.id,
            },
            () => wc.debugger.on("message", onMessage),
          );
          const cleanup = Effect.all(
            [
              attempt(
                {
                  operation: "automationSnapshot.Page.removeScreencastListener",
                  tabId,
                  webContentsId: wc.id,
                },
                () => wc.debugger.off("message", onMessage),
              ).pipe(Effect.ignore),
              attemptPromiseWithin(
                {
                  operation: "automationSnapshot.Page.stopScreencast",
                  tabId,
                  webContentsId: wc.id,
                },
                () => wc.debugger.sendCommand("Page.stopScreencast"),
                AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS,
              ).pipe(
                Effect.ignore,
                // A tab has one screencast; a remote viewer's takes it back.
                Effect.andThen(
                  Effect.suspend(() =>
                    remoteFrameSessions.has(tabId)
                      ? startRemoteScreencast(tabId, wc).pipe(Effect.ignore)
                      : Effect.void,
                  ),
                ),
              ),
            ],
            { concurrency: 2, discard: true },
          );
          return yield* Effect.gen(function* () {
            yield* send("Page.startScreencast", {
              format: "jpeg",
              quality: AUTOMATION_SNAPSHOT_JPEG_QUALITY,
              maxWidth: Math.max(1, Math.round(page.viewportWidth * scale)),
              maxHeight: Math.max(1, Math.round(page.viewportHeight * scale)),
              everyNthFrame: 1,
            });
            const data = yield* Deferred.await(frameReady).pipe(
              Effect.timeout(AUTOMATION_SNAPSHOT_SCREENCAST_TIMEOUT),
              Effect.mapError(
                (cause) =>
                  new PreviewOperationError({
                    operation: "automationSnapshot.Page.screencastFrame",
                    tabId,
                    webContentsId: wc.id,
                    cause,
                  }),
              ),
            );
            return {
              mimeType: "image/jpeg" as const,
              data,
              width: Math.max(1, Math.round(page.viewportWidth * scale)),
              height: Math.max(1, Math.round(page.viewportHeight * scale)),
            };
          }).pipe(Effect.ensuring(cleanup));
        },
      );
      const debuggerScreenshotWithScreencast = () =>
        captureDebuggerScreenshot().pipe(Effect.catch(() => captureDebuggerScreencast()));
      const captureHiddenFallback = (debuggerCause: unknown) =>
        stageSnapshotSurface!(
          nativeScreenshot().pipe(
            Effect.tap(() =>
              Effect.logWarning(
                "Live renderer capture was unavailable; a staged native frame succeeded.",
                { tabId, debuggerCause },
              ),
            ),
            Effect.catch((nativeCause) =>
              captureDebuggerScreencast().pipe(
                Effect.tap(() =>
                  Effect.logWarning(
                    "Direct and native capture were unavailable; a live screencast frame succeeded.",
                    { tabId, debuggerCause, nativeCause },
                  ),
                ),
                Effect.tapError((screencastCause) =>
                  Effect.logWarning(
                    "Preview screenshot capture was unavailable from the hidden live guest.",
                    { tabId, debuggerCause, nativeCause, screencastCause },
                  ),
                ),
              ),
            ),
          ),
        );
      const captureVisibleScreenshot = () =>
        nativeScreenshot().pipe(
          Effect.catch((nativeCause) =>
            debuggerScreenshotWithScreencast().pipe(
              Effect.tap(() =>
                Effect.logWarning(
                  "Native preview capture was unavailable; a live background frame succeeded.",
                  { tabId, nativeCause },
                ),
              ),
              Effect.tapError((debuggerCause) =>
                Effect.logWarning(
                  "Preview screenshot capture was unavailable from the live guest.",
                  { tabId, nativeCause, debuggerCause },
                ),
              ),
            ),
          ),
        );
      const captureSameRendererScreenshot = () =>
        (stageSnapshotSurface === null
          ? captureVisibleScreenshot()
          : captureDebuggerScreenshot().pipe(Effect.catch(captureHiddenFallback))
        ).pipe(
          // A picture is one field of a snapshot. Failing the whole call for
          // it throws away the live URL, text, accessibility tree and
          // diagnostics. Never re-load the URL in a second renderer as a
          // fallback: cookies alone do not reproduce in-memory auth or
          // sessionStorage, so those pixels can lie about the live tab.
          // A replaced guest is different: the rest of the snapshot is also
          // from the predecessor, so retry the whole operation against the
          // successor instead of mixing its pixels with the old DOM.
          Effect.catch((cause) =>
            isReplacedGuestSnapshotFailure(cause)
              ? Effect.fail(cause)
              : Effect.succeed({
                  screenshotError: describeScreenshotFailure(cause),
                } as const),
          ),
        );
      const captureFrameAccessibility = (frameId?: string) =>
        send("Accessibility.getFullAXTree", frameId === undefined ? undefined : { frameId }).pipe(
          Effect.catch(() => Effect.succeed({ nodes: [] })),
        );
      const captureAccessibility = () =>
        Effect.gen(function* () {
          // Chromium's PDF viewer (and other plugins) keep the page text in a
          // child frame. Main-frame getFullAXTree is then just an empty iframe.
          const frameTreeResult = yield* send("Page.getFrameTree").pipe(
            Effect.catch(() => Effect.succeed({})),
          );
          const frameIds = collectFrameIdsFromTree(frameTreeResult).slice(0, 16);
          const trees =
            frameIds.length === 0
              ? [yield* captureFrameAccessibility()]
              : yield* Effect.forEach(frameIds, (frameId) => captureFrameAccessibility(frameId));
          return mergeAccessibilityTrees(trees);
        });
      const captureBracket = Effect.fn("PreviewManager.captureAutomationSnapshotBracket")(
        function* (openingPage: AutomationSnapshotPage) {
          page = openingPage;
          const screenshot = yield* captureSameRendererScreenshot();
          const accessibility = yield* captureAccessibility();
          const closingPage = yield* readPage();
          return { accessibility, closingPage, openingPage, screenshot };
        },
      );

      let bracket = yield* captureBracket(page);
      if (!isSameAutomationSnapshotPage(bracket.openingPage, bracket.closingPage)) {
        // Auth hydration and SPA navigation can legitimately win during a
        // capture. Retry the whole semantic interval once against the same
        // live guest; never mix the first image or AX tree with the new DOM.
        const retryOpeningPage = yield* readPage();
        bracket = yield* captureBracket(retryOpeningPage);
      }

      const remainedUnstable = !isSameAutomationSnapshotPage(
        bracket.openingPage,
        bracket.closingPage,
      );
      if (remainedUnstable) {
        yield* Effect.logWarning(
          "The live preview changed throughout both snapshot capture intervals.",
          { tabId },
        );
      }
      page = bracket.closingPage;
      const accessibilityTree = remainedUnstable ? { nodes: [] } : bracket.accessibility;
      const axText = visibleTextFromAccessibilityTree(accessibilityTree, MAX_VISIBLE_TEXT_LENGTH);
      const pdfDocument =
        page.documentKind === "pdf" || isPdfPreviewDocument({ url: page.url, title: page.title });
      if (axText.length > 0 && (pdfDocument || page.visibleText.trim().length === 0)) {
        page = {
          ...page,
          visibleText: axText,
          ...(pdfDocument ? { documentKind: "pdf" as const } : {}),
        };
      } else if (pdfDocument && page.documentKind !== "pdf") {
        page = { ...page, documentKind: "pdf" };
      }
      if (!remainedUnstable) {
        const updatedAt = yield* currentIso;
        const reconciledNavigation = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
          const current = tabs.get(tabId);
          if (current?.webContentsId !== wc.id) {
            return [Option.none<PreviewTabState>(), tabs] as const;
          }
          const pendingNavigation = navigationAttemptsByTab.get(tabId);
          if (
            current.navStatus.kind === "Loading" &&
            pendingNavigation?.webContentsId === wc.id &&
            pendingNavigation.url === current.navStatus.url &&
            page.url !== pendingNavigation.url
          ) {
            // A snapshot of the previous page is not a lifecycle receipt for
            // a just-dispatched navigation. Keep the optimistic target until
            // that guest starts or settles its own main-frame load.
            return [Option.none<PreviewTabState>(), tabs] as const;
          }
          const navStatus: PreviewNavStatus = page.loading
            ? { kind: "Loading", url: page.url, title: page.title }
            : { kind: "Success", url: page.url, title: page.title };
          if (
            current.navStatus.kind === navStatus.kind &&
            current.navStatus.url === navStatus.url &&
            current.navStatus.title === navStatus.title
          ) {
            return [Option.none<PreviewTabState>(), tabs] as const;
          }
          const state: PreviewTabState = { ...current, navStatus, updatedAt };
          return [
            Option.some(state),
            replaceMap(tabs, (copy) => {
              copy.set(tabId, state);
            }),
          ] as const;
        });
        if (Option.isSome(reconciledNavigation)) {
          yield* emit(tabId, reconciledNavigation.value);
        }
      }
      const screenshot = remainedUnstable
        ? ({
            screenshotError:
              "The live page changed while its frame was being captured, so no screenshot was returned. The URL, text, and controls below are from the latest page state; wait for the page to settle before relying on its visual state.",
          } as const)
        : bracket.screenshot;
      const accessibility = remainedUnstable ? { nodes: [] } : bracket.accessibility;
      const [diagnostics, timelines] = yield* Effect.all([
        Ref.get(diagnosticsRef),
        Ref.get(actionTimelineRef),
      ]);
      const snapshotTabs = yield* SynchronizedRef.get(tabsRef);
      const browserDiagnostics = diagnostics.get(wc.id);
      const {
        navigationGeneration: _navigationGeneration,
        navigationGenerationAfterRead: _navigationGenerationAfterRead,
        structuralElements: _structuralElements,
        viewportWidth: _viewportWidth,
        viewportHeight: _viewportHeight,
        ...snapshotPage
      } = page;
      // The screenshot stays out of the redaction: rewriting base64 would
      // corrupt it, and a password field paints as dots anyway.
      const readBack = redactFilledSecrets(
        {
          ...snapshotPage,
          accessibilityTree: boundAccessibilityTree(accessibility),
          consoleEntries: [...(browserDiagnostics?.consoleEntries ?? [])],
          networkEntries: [...(browserDiagnostics?.networkEntries ?? [])],
          actionTimeline: [...(timelines.get(tabId) ?? [])],
          // Downloads finish with no save panel and no on-screen trace, so an
          // agent that asked for one has no other way to learn it arrived — or
          // where. Without this, a silent success is indistinguishable from a
          // failure, and the agent simply asks again.
          downloads: browserSession.recentDownloads(),
          // A held download looks exactly like a failed one from inside the
          // page, so say it is waiting on a person rather than letting the
          // agent conclude nothing happened and fetch it again.
          pendingDownloadApprovals: [...(snapshotTabs.get(tabId)?.pendingDownloadApprovals ?? [])],
        },
        filledSecretsByTab.get(tabId),
      );
      return {
        ...readBack,
        ...("screenshotError" in screenshot
          ? { screenshotError: screenshot.screenshotError }
          : { screenshot }),
      };
    },
  );

  const withStagedSnapshotSurface = <A, E, R>(
    tabId: string,
    wc: Electron.WebContents,
    capture: Effect.Effect<A, E, R>,
  ): Effect.Effect<
    A,
    E | PreviewOperationError | PreviewTabNotFoundError | PreviewWebContentsNotFoundError,
    R
  > =>
    Effect.gen(function* () {
      const sequence = yield* nextCounter(snapshotStageSequenceRef);
      const stageId = `${wc.id}:${sequence}`;
      const ready = yield* Deferred.make<void>();
      yield* Ref.update(snapshotStageRequestsRef, (requests) =>
        replaceMap(requests, (copy) => {
          copy.set(stageId, { tabId, ready });
        }),
      );

      const cleanup = Effect.gen(function* () {
        activityLeases.release(tabId, `ui:snapshot-stage:${stageId}`);
        yield* recordActivityLeaseMetrics();
        yield* Ref.update(snapshotStageRequestsRef, (requests) =>
          replaceMap(requests, (copy) => {
            copy.delete(stageId);
          }),
        );
        const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
        if (current?.webContentsId === wc.id && current.snapshotStageId === stageId) {
          const updatedAt = yield* currentIso;
          const cleared = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
            const latest = tabs.get(tabId);
            if (latest?.webContentsId !== wc.id || latest.snapshotStageId !== stageId) {
              return [Option.none<PreviewTabState>(), tabs] as const;
            }
            // A tab a remote viewer watches goes back to its resting stage.
            const state: PreviewTabState = {
              ...latest,
              snapshotStageId: remoteFrameSessions.has(tabId) ? REMOTE_VIEW_STAGE_ID : null,
              updatedAt,
            };
            return [
              Option.some(state),
              replaceMap(tabs, (copy) => {
                copy.set(tabId, state);
              }),
            ] as const;
          });
          if (Option.isSome(cleared)) yield* emit(tabId, cleared.value);
        }
      });

      return yield* Effect.gen(function* () {
        const updatedAt = yield* currentIso;
        const staged = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
          const current = tabs.get(tabId);
          if (current?.webContentsId !== wc.id) {
            return [Option.none<PreviewTabState>(), tabs] as const;
          }
          const state: PreviewTabState = { ...current, snapshotStageId: stageId, updatedAt };
          return [
            Option.some(state),
            replaceMap(tabs, (copy) => {
              copy.set(tabId, state);
            }),
          ] as const;
        });
        if (Option.isNone(staged)) {
          return yield* new PreviewWebContentsNotFoundError({
            tabId,
            webContentsId: wc.id,
          });
        }
        yield* emit(tabId, staged.value);
        yield* Deferred.await(ready).pipe(
          Effect.timeout(AUTOMATION_SNAPSHOT_STAGE_TIMEOUT),
          Effect.mapError(
            (cause) =>
              new PreviewOperationError({
                operation: "automationSnapshot.stageBackgroundTab",
                tabId,
                webContentsId: wc.id,
                cause,
              }),
          ),
        );
        yield* ensureCurrentWebContents(tabId, wc);
        // The renderer receipt proves the guest is attached at compositor-
        // eligible geometry. The staged capture then subscribes before its
        // invalidate call and waits for an actual presentation callback.
        return yield* capture;
      }).pipe(Effect.ensuring(cleanup));
    });

  const captureTabThumbnail = Effect.fn("PreviewManager.captureTabThumbnail")(function* (
    tabId: string,
  ) {
    const wc = yield* requireWebContents(tabId);
    const url = wc.getURL();
    const generation = playwrightExecutionContextGenerations.get(tabId);
    const screenshot = yield* attemptPromiseWithin(
      { operation: "captureTabThumbnail.capturePage", tabId, webContentsId: wc.id },
      () => wc.capturePage(undefined, { stayHidden: true }),
      AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS,
    ).pipe(
      Effect.flatMap((image) =>
        attempt({ operation: "captureTabThumbnail.encode", tabId, webContentsId: wc.id }, () => {
          const size = image.getSize();
          if (size.width <= 0 || size.height <= 0) throw new Error("The preview frame is empty.");
          const thumbnail = size.width > 640 ? image.resize({ width: 640 }) : image;
          return {
            mimeType: "image/jpeg" as const,
            data: thumbnail.toJPEG(AUTOMATION_SNAPSHOT_JPEG_QUALITY).toString("base64"),
            ...thumbnail.getSize(),
          };
        }),
      ),
    );
    yield* ensureCurrentWebContents(tabId, wc);
    if (url !== wc.getURL() || generation !== playwrightExecutionContextGenerations.get(tabId)) {
      return yield* new PreviewOperationError({
        operation: "captureTabThumbnail",
        tabId,
        webContentsId: wc.id,
        cause: new Error("The tab navigated while its thumbnail was being captured."),
      });
    }
    return {
      url,
      title: wc.getTitle(),
      loading: wc.isLoading(),
      visibleText: "",
      interactiveElements: [],
      accessibilityTree: null,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
      screenshot,
    } satisfies PreviewAutomationSnapshot;
  });

  const automationSnapshot = Effect.fn("PreviewManager.automationSnapshot")(function* (
    tabId: string,
    thumbnail?: true,
  ) {
    // Hovering a mention must never stage a tab or claim browser control.
    if (thumbnail) return yield* captureTabThumbnail(tabId);
    return yield* Effect.gen(function* () {
      // Navigation can replace a guest or its JavaScript context between the
      // host readiness check and the first CDP command. Snapshot is read-only,
      // so retry the whole operation and resolve WebContents again instead of
      // retrying capturePage alone against a stale guest.
      const wc = yield* requireWebContents(tabId);
      return yield* withControlSession(tabId, wc, "snapshot", () => {
        const popup = currentPopupForTab(tabId);
        const popupVisible = popup?.webContents.id === wc.id;
        const stageSnapshotSurface: StageSnapshotSurface | null =
          popupVisible ||
          (mainWindowFocused && activityLeases.has(tabId, PreviewActivityConsumer.Ui))
            ? null
            : (capture) => withStagedSnapshotSurface(tabId, wc, capture);
        const capture = captureAutomationSnapshot(tabId, wc, stageSnapshotSurface);
        if (!popupVisible || popup === null) return capture;
        return attempt({ operation: "uncoverPopupWindow", tabId, webContentsId: wc.id }, () =>
          uncoverPopupWindow(popup),
        ).pipe(Effect.ignore, Effect.andThen(capture));
      });
    }).pipe(
      Effect.retry({
        times: AUTOMATION_SNAPSHOT_RETRIES,
        schedule: Schedule.spaced(AUTOMATION_SNAPSHOT_RETRY_MS),
        while: isRetryableAutomationSnapshotFailure,
      }),
    );
  });

  const resolveClickPoint = Effect.fn("PreviewManager.resolveClickPoint")(function* (
    tabId: string,
    send: SendCommand,
    input: PreviewAutomationClickInput,
  ) {
    if (!("selector" in input) && !("locator" in input)) {
      return { x: input.x!, y: input.y! };
    }
    const locator = automationLocator(input)!;
    const executionContextId = yield* ensurePlaywrightInjected(tabId, send);
    const locatorJson = yield* encodeJson(
      { operation: "automationClick.encodeLocator", tabId },
      locator,
    );
    const point = yield* evaluateWithDebugger<
      | { x: number; y: number }
      | { invalidSelector: true; message: string }
      | { notFound: true }
      | { nativeMenu: true }
    >(
      tabId,
      send,
      `(() => {
          try {
            const injected = globalThis.__t3PlaywrightInjected;
            const parsed = injected.parseSelector(${locatorJson});
            const element = injected.querySelector(parsed, document, true);
            if (!element) return { notFound: true };
            // selectOption does this in one step. An older page document can
            // still have the browser's own popup, which nothing here can dismiss.
            if (element instanceof HTMLSelectElement) return { nativeMenu: true };
            const visible = injected.elementState(element, "visible");
            const enabled = injected.elementState(element, "enabled");
            if (!visible.matches || !enabled.matches) return { notFound: true };
            element.scrollIntoView({ block: "center", inline: "center" });
            const rect = element.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          } catch (error) {
            return { invalidSelector: true, message: String(error) };
          }
        })()`,
      { returnByValue: true, contextId: executionContextId },
    );
    if ("invalidSelector" in point) {
      return yield* new PreviewAutomationInvalidSelectorError({
        operation: "click",
        tabId,
        ...automationSelectorDiagnostics(input),
        reasonLength: point.message.length,
        cause: point,
      });
    }
    if ("nativeMenu" in point) {
      return yield* new PreviewAutomationTargetNotEditableError({
        tabId,
        ...automationSelectorDiagnostics(input),
        nativeMenu: true,
      });
    }
    if ("notFound" in point) {
      return yield* new PreviewAutomationTargetNotFoundError({
        operation: "click",
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }
    return point;
  });

  const emitPointerEvent = Effect.fn("PreviewManager.emitPointerEvent")(function* (
    event: DesktopPreviewPointerEvent,
  ) {
    const listeners = yield* Ref.get(pointerEventListenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) => deliverEvent("pointer-event", event.tabId, () => listener(event)),
      { discard: true },
    );
  });
  /**
   * When the person last took each tab over, per the server (the renderer
   * relays it through `setTabController`). An agent action admitted before
   * that moment may still be queued behind the input turn or held by the
   * typing deferral; it must not land on a page the person now holds.
   */
  const personTakeoverAtByTab = new Map<string, number>();
  const tabControllers = new Map<string, "agent" | "user">();
  const setTabController = Effect.fn("PreviewManager.setTabController")(function* (
    tabId: string,
    controller: "agent" | "user" | null,
  ) {
    const previous = tabControllers.get(tabId);
    if (controller === null) tabControllers.delete(tabId);
    else tabControllers.set(tabId, controller);
    if (controller === "user" && previous !== "user") {
      personTakeoverAtByTab.set(tabId, yield* currentMillis);
      // Interrupts a command already running, at its next CDP step.
      yield* Ref.update(controlEpochRef, (epochs) =>
        replaceMap(epochs, (copy) => {
          copy.set(tabId, (epochs.get(tabId) ?? 0) + 1);
        }),
      );
    }
    if (controller !== "agent" && controller !== previous) {
      const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      const wc = tab?.webContentsId != null ? webContents.fromId(tab.webContentsId) : undefined;
      if (wc) recheckSignInPage(wc);
    }
    if (
      controller === "agent" &&
      userFocusIntent.kind === "guest" &&
      userFocusIntent.tabId === tabId
    ) {
      // The page is covered while an agent drives it; keys the person types
      // go back to the app instead of into the page (see
      // shouldReclaimGuestKeyForApp).
      userFocusIntent = { kind: "app" };
    }
    if (controller === null) personTakeoverAtByTab.delete(tabId);
  });

  /** Drop the "waiting for you" badge once the wait ends, however it ended. */
  const clearWaitingForUser = Effect.fn("PreviewManager.clearWaitingForUser")(function* (
    tabId: string,
    deferred: boolean,
  ) {
    if (!deferred) return;
    const tabs = yield* SynchronizedRef.get(tabsRef);
    if (tabs.get(tabId)?.controller === "waiting-for-user") {
      yield* update(tabId, { controller: "none" });
    }
  });

  const rememberAppFocusTarget = Effect.fn("PreviewManager.rememberAppFocusTarget")(function* (
    tabId: string,
  ) {
    if (userFocusIntent.kind !== "app") return;
    const mainWindow = yield* Ref.get(mainWindowRef);
    if (Option.isNone(mainWindow) || mainWindow.value.isDestroyed()) return;
    const target = mainWindow.value.webContents;
    yield* attemptPromise(
      { operation: "rememberAppFocusTarget", tabId, webContentsId: target.id },
      () =>
        target.executeJavaScript(`(() => {
          // The renderer marks the user's own last-clicked editor; that choice
          // always wins over this per-turn fallback snapshot.
          const existing = document.querySelector('[${APP_FOCUS_MARKER_ATTRIBUTE}]');
          if (existing instanceof HTMLElement && existing.isConnected) return true;
          const active = document.activeElement;
          const activeEditable = active instanceof HTMLElement && (
            active.matches('input:not([type="button"]):not([type="submit"]), textarea') ||
            active.isContentEditable
          );
          const composer = document.querySelector('[data-testid="composer-editor"][contenteditable="true"]');
          const candidate = activeEditable
            ? active
            : composer instanceof HTMLElement
              ? composer
              : null;
          if (!candidate) return false;
          document.querySelectorAll('[${APP_FOCUS_MARKER_ATTRIBUTE}]').forEach((element) => {
            if (element !== candidate) element.removeAttribute('${APP_FOCUS_MARKER_ATTRIBUTE}');
          });
          candidate.setAttribute('${APP_FOCUS_MARKER_ATTRIBUTE}', 'true');
          return true;
        })()`),
    ).pipe(Effect.ignore);
  });

  /**
   * Hold automation off the keyboard while the user is actively using it.
   *
   * The action waits its turn rather than failing: taking the caret out from
   * under someone mid-sentence cannot be undone, whereas waiting costs a
   * moment. Their typing inside a guest counts too, which is what makes this
   * hold after an agent click has moved their focus into a page.
   */
  const deferToUserInput = Effect.fn("PreviewManager.deferToUserInput")(function* (
    operation: string,
    tabId: string,
    expiresAt?: number,
  ) {
    const startedAt = yield* currentMillis;
    const armCountAtStart = userInputHold.armCount;
    let deferred = false;
    while (true) {
      const now = yield* currentMillis;
      if (
        resolveUserInputDeferral({
          lastUserInputAtMs: userInputHold.lastArmAtMs,
          nowMs: now,
          pushToTalkActive: pushToTalkInputActive,
        }) === "proceed"
      ) {
        break;
      }
      // Say so before the caller's deadline cuts the wait off: an interrupted
      // wait reports as a generic expiry, and the model cannot tell "the user
      // was typing" from "the page hung". Failing here, one poll ahead of the
      // deadline, keeps the reason.
      if (deferred && expiresAt !== undefined && now + USER_INPUT_DEFERRAL_POLL_MS >= expiresAt) {
        return yield* new PreviewAutomationDeferredToUserInputError({
          operation,
          tabId,
          waitedMs: now - startedAt,
          source: userInputHold.lastSource,
          renewals: userInputHold.armCount - armCountAtStart,
          lastInputAgoMs: now - userInputHold.lastArmAtMs,
          pushToTalkActive: pushToTalkInputActive,
        });
      }
      if (!deferred) {
        // Say why nothing is happening: waiting silently looks identical to the
        // agent being stuck.
        yield* Effect.logInfo("Preview automation waiting for user input.", {
          operation,
          tabId,
          source: userInputHold.lastSource,
          lastInputAgoMs: now - userInputHold.lastArmAtMs,
          pushToTalkActive: pushToTalkInputActive,
        });
        const tabs = yield* SynchronizedRef.get(tabsRef);
        if (tabs.has(tabId)) yield* update(tabId, { controller: "waiting-for-user" });
      }
      deferred = true;
      yield* Effect.sleep(USER_INPUT_DEFERRAL_POLL_MS);
    }
    if (deferred) {
      const settledAt = yield* currentMillis;
      yield* Effect.logInfo("Preview automation deferred to user input.", {
        operation,
        tabId,
        waitedMs: settledAt - startedAt,
        source: userInputHold.lastSource,
        renewals: userInputHold.armCount - armCountAtStart,
      });
    }
  });

  /**
   * Serialises everything that takes the caret so queued actions run one at a
   * time in arrival order, and the wait for the user happens inside that turn.
   * Without this, two agents racing the same window fight over focus.
   */
  const withAutomationInputTurn = <A, E, R>(
    operation: string,
    tabId: string,
    action: Effect.Effect<A, E, R>,
    options?: AutomationInputOptions,
  ) =>
    // The agent can hold its queue while waiting on a person. Remote viewer
    // input uses its own queue and still serializes with other commands in the tab.
    options?.remoteUserInput
      ? remotePreviewInputMutex.withPermits(1)(action)
      : Effect.flatMap(currentMillis, (admittedAt) =>
          automationInputMutex.withPermits(1)(
            Effect.gen(function* () {
              yield* deferToUserInput(operation, tabId, options?.expiresAt);
              yield* rememberAppFocusTarget(tabId);
              // The renderer round trip may overlap the first physical keystroke.
              yield* deferToUserInput(operation, tabId, options?.expiresAt);
              // Taken over while this waited its turn: the person holds the page now.
              if ((personTakeoverAtByTab.get(tabId) ?? Number.NEGATIVE_INFINITY) >= admittedAt) {
                return yield* new PreviewAutomationControlInterruptedError({
                  operation,
                  tabId,
                  webContentsId: -1,
                });
              }
              return yield* action;
            }).pipe(
              // Also runs when the wait is interrupted, so the badge can never
              // outlive the thing it describes.
              Effect.ensuring(clearWaitingForUser(tabId, true)),
            ),
          ),
        );

  const animateAgentPointerPress = Effect.fn("PreviewManager.animateAgentPointerPress")(function* (
    tabId: string,
    point: FramePoint,
    viewport: { width: number; height: number },
  ) {
    const moveSequence = yield* nextCounter(pointerSequenceRef);
    const moveCreatedAt = yield* currentIso;
    yield* emitPointerEvent({
      tabId,
      phase: "move",
      ...point,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      sequence: moveSequence,
      createdAt: moveCreatedAt,
    });
    yield* Effect.sleep(AGENT_CURSOR_MOVE_MS);
    const clickSequence = yield* nextCounter(pointerSequenceRef);
    const clickCreatedAt = yield* currentIso;
    yield* emitPointerEvent({
      tabId,
      phase: "click",
      ...point,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      sequence: clickSequence,
      createdAt: clickCreatedAt,
    });
    yield* Effect.sleep(AGENT_CURSOR_CLICK_LEAD_MS);
  });

  const performAutomationClick = Effect.fn("PreviewManager.performAutomationClick")(function* (
    tabId: string,
    input: PreviewAutomationClickInput,
    send: SendCommand,
    sendCleanup: SendCommand,
    control: BrowserControlSession,
    remoteUserInput?: true,
  ) {
    yield* prepareAutomationInput(send, true);
    const point = yield* resolveClickPoint(tabId, send, input);
    const viewport = yield* evaluateWithDebugger<{ width: number; height: number }>(
      tabId,
      send,
      "({ width: window.innerWidth, height: window.innerHeight })",
      { returnByValue: true },
    );
    if (point.x < 0 || point.y < 0 || point.x > viewport.width || point.y > viewport.height) {
      return yield* new PreviewAutomationCoordinatesOutsideViewportError({
        tabId,
        x: point.x,
        y: point.y,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
      });
    }
    if (!remoteUserInput) yield* animateAgentPointerPress(tabId, point, viewport);
    const target = yield* mouseInputTargetAt(control, send, point);
    const framePoint = toFramePoint(target.transform, point);
    // Register before the first dispatch: this leading mouseMoved used to be
    // emitted while no expectation and no window existed, so it was always
    // attributed to the human. An iframe's widget reports its own coordinates.
    yield* expectAgentInput(tabId, { kind: "pointer", ...point, button: 0 });
    if (target.sessionId !== undefined) {
      yield* expectAgentInput(tabId, { kind: "pointer", ...framePoint, button: 0 });
    }
    let mouseDown = false;
    const releaseMouse = Effect.gen(function* () {
      if (!mouseDown) return;
      mouseDown = false;
      yield* sendCleanup(
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          ...framePoint,
          button: "left",
          clickCount: 1,
        },
        target.sessionId,
      ).pipe(Effect.ignore);
    });
    yield* Effect.gen(function* () {
      yield* send(
        "Input.dispatchMouseEvent",
        {
          type: "mouseMoved",
          ...framePoint,
          button: "none",
        },
        target.sessionId,
      );
      yield* send(
        "Input.dispatchMouseEvent",
        {
          type: "mousePressed",
          ...framePoint,
          button: "left",
          clickCount: 1,
        },
        target.sessionId,
      );
      mouseDown = true;
      yield* send(
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          ...framePoint,
          button: "left",
          clickCount: 1,
        },
        target.sessionId,
      );
      mouseDown = false;
    }).pipe(Effect.ensuring(releaseMouse));
  });

  const automationClickUnlocked = Effect.fn("PreviewManager.automationClickUnlocked")(function* (
    tabId: string,
    input: PreviewAutomationClickInput,
    remoteUserInput?: true,
  ) {
    const wc = yield* requireWebContents(tabId);
    // A synthetic mouse press focuses the guest exactly like a real one, and
    // that focus outlives the click. Every agent click therefore moved the
    // user's caret out of the chat composer into the page, and their next
    // keystroke went to the site instead of their message. Put focus back
    // where they left it.
    const previouslyFocused = yield* attempt(
      { operation: "automationClick.getFocusedWebContents", tabId, webContentsId: wc.id },
      () => webContents.getFocusedWebContents(),
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    yield* withControlSession(
      tabId,
      wc,
      "click",
      (send, sendCleanup, control) =>
        performAutomationClick(tabId, input, send, sendCleanup, control, remoteUserInput),
      remoteUserInput,
    );
    if (previouslyFocused && previouslyFocused.id !== wc.id && !previouslyFocused.isDestroyed()) {
      // Only if the click is what moved focus. If the user clicked into the
      // preview themselves meanwhile, leave their focus alone.
      const focusedNow = yield* attempt(
        {
          operation: "automationClick.getFocusedWebContentsAfterDispatch",
          tabId,
          webContentsId: wc.id,
        },
        () => webContents.getFocusedWebContents(),
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      if (focusedNow === null || focusedNow.id === wc.id) {
        yield* attempt(
          {
            operation: "automationClick.restoreFocusedWebContents",
            tabId,
            webContentsId: previouslyFocused.id,
          },
          () => previouslyFocused.focus(),
        ).pipe(Effect.ignore);
      }
    }
  });

  const automationClick = Effect.fn("PreviewManager.automationClick")(function* (
    tabId: string,
    input: PreviewAutomationClickInput,
    options?: AutomationInputOptions,
  ) {
    yield* withAutomationInputTurn(
      "click",
      tabId,
      automationClickUnlocked(tabId, input, options?.remoteUserInput),
      options,
    );
  });

  /**
   * Dispatch a trusted click-and-drag: press at the first path point, drag
   * through interpolated moves with the button held, then release at the last.
   *
   * Mirrors {@link performAutomationClick}: it moves to the start (button
   * none), emits the same UI pointer events, honours expectAgentInput, and
   * dispatches real CDP mouse events so the guest sees `isTrusted` pointer
   * events with a correct target — the thing hand-rolled PointerEvents cannot
   * give a Phaser canvas. Every held move carries the `buttons` bitmask so the
   * page reads it as a drag rather than a hover.
   */
  const performAutomationDrag = Effect.fn("PreviewManager.performAutomationDrag")(function* (
    tabId: string,
    input: PreviewAutomationDragInput,
    send: SendCommand,
    sendCleanup: SendCommand,
    control: BrowserControlSession,
    remoteUserInput?: true,
  ) {
    yield* prepareAutomationInput(send, true);
    const vertices =
      input.path !== undefined && input.path.length >= 2
        ? input.path
        : input.from !== undefined && input.to !== undefined
          ? [input.from, input.to]
          : [];
    if (vertices.length < 2) {
      return yield* new PreviewAutomationCoordinatesOutsideViewportError({
        tabId,
        x: vertices[0]?.x ?? 0,
        y: vertices[0]?.y ?? 0,
        viewportWidth: 0,
        viewportHeight: 0,
      });
    }
    const viewport = yield* evaluateWithDebugger<{ width: number; height: number }>(
      tabId,
      send,
      "({ width: window.innerWidth, height: window.innerHeight })",
      { returnByValue: true },
    );
    for (const vertex of vertices) {
      if (vertex.x < 0 || vertex.y < 0 || vertex.x > viewport.width || vertex.y > viewport.height) {
        return yield* new PreviewAutomationCoordinatesOutsideViewportError({
          tabId,
          x: vertex.x,
          y: vertex.y,
          viewportWidth: viewport.width,
          viewportHeight: viewport.height,
        });
      }
    }
    const button = input.button ?? "left";
    const buttonMask = DRAG_BUTTON_MASK[button];
    const steps = input.steps ?? AGENT_DRAG_DEFAULT_STEPS;
    const start = vertices[0]!;
    const moves = interpolateDragMoves(vertices, steps);

    if (!remoteUserInput) yield* animateAgentPointerPress(tabId, start, viewport);
    // The whole drag goes where it starts, like a real pointer the pressed
    // frame has captured.
    const target = yield* mouseInputTargetAt(control, send, start);
    const inFrame = (point: FramePoint): FramePoint => toFramePoint(target.transform, point);
    let mouseDown = false;
    let last = start;
    const releaseMouse = Effect.gen(function* () {
      if (!mouseDown) return;
      mouseDown = false;
      yield* sendCleanup(
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          ...inFrame(last),
          button,
          buttons: 0,
          clickCount: 1,
        },
        target.sessionId,
      ).pipe(Effect.ignore);
    });
    yield* Effect.gen(function* () {
      yield* send(
        "Input.dispatchMouseEvent",
        {
          type: "mouseMoved",
          ...inFrame(start),
          button: "none",
        },
        target.sessionId,
      );
      yield* expectAgentInput(tabId, {
        kind: "pointer",
        ...start,
        button: DRAG_BUTTON_CODE[button],
      });
      if (target.sessionId !== undefined) {
        yield* expectAgentInput(tabId, {
          kind: "pointer",
          ...inFrame(start),
          button: DRAG_BUTTON_CODE[button],
        });
      }
      yield* send(
        "Input.dispatchMouseEvent",
        {
          type: "mousePressed",
          ...inFrame(start),
          button,
          buttons: buttonMask,
          clickCount: 1,
        },
        target.sessionId,
      );
      mouseDown = true;
      for (const move of moves) {
        if (!remoteUserInput) {
          const dragSequence = yield* nextCounter(pointerSequenceRef);
          const dragCreatedAt = yield* currentIso;
          yield* emitPointerEvent({
            tabId,
            phase: "move",
            ...move,
            viewportWidth: viewport.width,
            viewportHeight: viewport.height,
            sequence: dragSequence,
            createdAt: dragCreatedAt,
          });
        }
        yield* send(
          "Input.dispatchMouseEvent",
          {
            type: "mouseMoved",
            ...inFrame(move),
            button,
            buttons: buttonMask,
          },
          target.sessionId,
        );
        last = move;
        if (!remoteUserInput) yield* Effect.sleep(AGENT_DRAG_STEP_MS);
      }
      if (input.holdMs !== undefined && input.holdMs > 0) {
        yield* Effect.sleep(input.holdMs);
      }
      yield* send(
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          ...inFrame(last),
          button,
          buttons: 0,
          clickCount: 1,
        },
        target.sessionId,
      );
      mouseDown = false;
    }).pipe(Effect.ensuring(releaseMouse));
  });

  const automationDragUnlocked = Effect.fn("PreviewManager.automationDragUnlocked")(function* (
    tabId: string,
    input: PreviewAutomationDragInput,
    remoteUserInput?: true,
  ) {
    const wc = yield* requireWebContents(tabId);
    // A synthetic mouse press focuses the guest exactly like a real one, and
    // that focus outlives the drag. Put focus back where the user left it, the
    // same way automationClickUnlocked does.
    const previouslyFocused = yield* attempt(
      { operation: "automationDrag.getFocusedWebContents", tabId, webContentsId: wc.id },
      () => webContents.getFocusedWebContents(),
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    // A right press makes the guest report a context menu, which would pop
    // natively on the desktop where neither an agent nor a remote viewer can
    // see or dismiss it. A remote right-click has already registered a waiter
    // that captures the menu; any other right drag swallows it. Windows reports
    // the menu after the release, so the swallow outlives the drag briefly.
    const swallowMenu =
      input.button === "right" && !remoteContextMenuWaiters.has(tabId)
        ? (): void => undefined
        : undefined;
    if (swallowMenu !== undefined) remoteContextMenuWaiters.set(tabId, swallowMenu);
    yield* withControlSession(
      tabId,
      wc,
      "drag",
      (send, sendCleanup, control) =>
        performAutomationDrag(tabId, input, send, sendCleanup, control, remoteUserInput),
      remoteUserInput,
    ).pipe(
      Effect.ensuring(
        swallowMenu === undefined
          ? Effect.void
          : Effect.sleep(REMOTE_CONTEXT_MENU_WAIT_MS).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  if (remoteContextMenuWaiters.get(tabId) === swallowMenu) {
                    remoteContextMenuWaiters.delete(tabId);
                  }
                }),
              ),
              Effect.forkDetach,
              Effect.asVoid,
            ),
      ),
    );
    if (previouslyFocused && previouslyFocused.id !== wc.id && !previouslyFocused.isDestroyed()) {
      // Only if the drag is what moved focus. If the user clicked into the
      // preview themselves meanwhile, leave their focus alone.
      const focusedNow = yield* attempt(
        {
          operation: "automationDrag.getFocusedWebContentsAfterDispatch",
          tabId,
          webContentsId: wc.id,
        },
        () => webContents.getFocusedWebContents(),
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      if (focusedNow === null || focusedNow.id === wc.id) {
        yield* attempt(
          {
            operation: "automationDrag.restoreFocusedWebContents",
            tabId,
            webContentsId: previouslyFocused.id,
          },
          () => previouslyFocused.focus(),
        ).pipe(Effect.ignore);
      }
    }
  });

  const automationDrag = Effect.fn("PreviewManager.automationDrag")(function* (
    tabId: string,
    input: PreviewAutomationDragInput,
    options?: AutomationInputOptions,
  ) {
    yield* withAutomationInputTurn(
      "drag",
      tabId,
      automationDragUnlocked(tabId, input, options?.remoteUserInput),
      options,
    );
  });

  /**
   * Remote-viewer right-click: a trusted right-button press at the point,
   * with the guest's `context-menu` captured (see remoteContextMenuWaiters)
   * and returned as data for the viewer to draw. `menu` is null when the page
   * swallowed the event to show its own menu, which then appears in the frame.
   * With `command`, runs one of that menu's editing items instead.
   */
  const automationContextMenuUnlocked = Effect.fn("PreviewManager.automationContextMenuUnlocked")(
    function* (tabId: string, input: PreviewAutomationContextMenuInput, remoteUserInput?: true) {
      const wc = yield* requireWebContents(tabId);
      const command = input.command;
      if (command !== undefined) {
        yield* attempt(
          { operation: "automationContextMenu.command", tabId, webContentsId: wc.id },
          () => {
            switch (command) {
              case "undo":
                return wc.undo();
              case "redo":
                return wc.redo();
              case "delete":
                return wc.delete();
              case "selectAll":
                return wc.selectAll();
            }
          },
        );
        return { menu: null } satisfies PreviewAutomationContextMenuResult;
      }
      const point = { x: input.x ?? 0, y: input.y ?? 0 };
      const captured = yield* Deferred.make<Electron.ContextMenuParams>();
      const waiter = (params: Electron.ContextMenuParams): void => {
        runFork(Deferred.succeed(captured, params));
      };
      remoteContextMenuWaiters.set(tabId, waiter);
      const params = yield* Effect.gen(function* () {
        yield* automationDragUnlocked(
          tabId,
          { from: point, to: point, button: "right" },
          remoteUserInput,
        );
        return yield* Deferred.await(captured).pipe(
          Effect.timeoutOption(REMOTE_CONTEXT_MENU_WAIT_MS),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (remoteContextMenuWaiters.get(tabId) === waiter) {
              remoteContextMenuWaiters.delete(tabId);
            }
          }),
        ),
      );
      if (Option.isNone(params) || wc.isDestroyed()) {
        return { menu: null } satisfies PreviewAutomationContextMenuResult;
      }
      return {
        menu: remoteContextMenuTarget(params.value, {
          canGoBack: wc.navigationHistory.canGoBack(),
          canGoForward: wc.navigationHistory.canGoForward(),
        }),
      } satisfies PreviewAutomationContextMenuResult;
    },
  );

  const automationContextMenu = Effect.fn("PreviewManager.automationContextMenu")(function* (
    tabId: string,
    input: PreviewAutomationContextMenuInput,
    options?: AutomationInputOptions,
  ) {
    return yield* withAutomationInputTurn(
      "contextMenu",
      tabId,
      automationContextMenuUnlocked(tabId, input, options?.remoteUserInput),
      options,
    );
  });

  const typeIntoAutomationTarget = Effect.fn("PreviewManager.typeIntoAutomationTarget")(function* (
    tabId: string,
    send: SendCommand,
    input: PreviewAutomationTypeInput,
    rule: EditTargetRule = "any",
    control?: BrowserControlSession,
  ) {
    const locator = automationLocator(input);
    const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
    let point = input.x !== undefined && input.y !== undefined ? { x: input.x, y: input.y } : null;
    // A field inside a cross-origin iframe (Azure's blades) is edited in that
    // frame's own session. Saved credentials never are: they are filed under
    // the tab's site, and another site's frame must not receive them.
    let sessionId: string | undefined;
    if (!locator && control !== undefined && rule === "any") {
      if (point) {
        const target = yield* mouseInputTargetAt(control, send, point);
        sessionId = target.sessionId;
        point = toFramePoint(target.transform, point);
      } else {
        sessionId = yield* focusedFrameSession(control, send);
      }
    }
    const targetJson = yield* encodeJson(
      { operation: "automationType.encodeTarget", tabId },
      locator
        ? { kind: "locator", parts: splitFrameLocator(locator) }
        : point
          ? { kind: "point", x: point.x, y: point.y }
          : { kind: "focused" },
    );
    const textJson = yield* encodeJson(
      { operation: "automationType.encodeText", tabId },
      input.text.replace(/\r\n?/g, "\n"),
    );
    const allowedInputTypes =
      rule === "password"
        ? ["password"]
        : rule === "code"
          ? CODE_CREDENTIAL_INPUT_TYPES
          : rule === "username"
            ? USERNAME_CREDENTIAL_INPUT_TYPES
            : null;
    const allowedInputTypesJson = yield* encodeJson(
      { operation: "automationType.encodeRule", tabId },
      allowedInputTypes,
    );
    const result = yield* evaluateWithDebugger<
      | { ok: true }
      | { insertionFailed: true }
      | { invalidSelector: true; message: string }
      | { notEditable: true }
      | { notFound: true }
      | { crossOriginFrame: true }
      | { credentialFieldRejected: true }
    >(
      tabId,
      send,
      `(async () => {
          try {
            const target = ${PREVIEW_EDIT_TARGET_JS}(${targetJson}, (part, root) => {
              const injected = globalThis.__t3PlaywrightInjected;
              return injected.querySelector(injected.parseSelector(part), root, true);
            });
            if (!target.element) return target;
            const element = target.element;
            // Tag names, not instanceof: a field in an iframe is from that frame's realm.
            const allowedInputTypes = ${allowedInputTypesJson};
            if (allowedInputTypes && !(element.tagName === "INPUT" && allowedInputTypes.includes(element.type))) {
              return { credentialFieldRejected: true };
            }
            const textControl =
              element.tagName === "TEXTAREA" ||
              (element.tagName === "INPUT" &&
                !new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"]).has(element.type));
            const editable = textControl || element.isContentEditable;
            if (!editable || element.disabled || element.readOnly) return { notEditable: true };
            const doc = element.ownerDocument;
            element.focus();
            if (doc.activeElement !== element) return { notEditable: true };
            const clear = ${input.clear ?? false};
            if (clear) {
              if (textControl) {
                element.select();
              } else {
                const range = doc.createRange();
                range.selectNodeContents(element);
                const selection = doc.getSelection();
                selection?.removeAllRanges();
                selection?.addRange(range);
              }
            }
            // Insert once inside this document, then observe the editor commit.
            // Native keyboard dispatch can target a different focused widget.
            const text = ${textJson};
            if (!await ${PREVIEW_INSERT_TEXT_JS}(element, text, clear, textControl)) {
              return { insertionFailed: true };
            }
            return { ok: true };
          } catch (error) {
            return { invalidSelector: true, message: String(error) };
          }
        })()`,
      { returnByValue: true, contextId: executionContextId, sessionId },
    );
    if ("insertionFailed" in result) {
      return yield* new PreviewOperationError({
        operation: "automationType.textDidNotReachGuest",
        tabId,
        cause: new Error("The target rejected document-scoped text insertion."),
      });
    }
    if ("invalidSelector" in result) {
      return yield* new PreviewAutomationInvalidSelectorError({
        operation: "type",
        tabId,
        ...automationSelectorDiagnostics(input),
        reasonLength: result.message.length,
        cause: result,
      });
    }
    if ("notFound" in result) {
      return yield* new PreviewAutomationTargetNotFoundError({
        operation: "type",
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }
    if ("notEditable" in result) {
      return yield* new PreviewAutomationTargetNotEditableError({
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }
    if ("crossOriginFrame" in result) {
      return yield* new PreviewAutomationTargetInCrossOriginFrameError({
        tabId,
        credentialFill: rule !== "any",
        ...automationSelectorDiagnostics(input),
      });
    }
    if ("credentialFieldRejected" in result && rule !== "any") {
      return yield* new PreviewCredentialTargetRejectedError({
        tabId,
        credentialKind: rule,
        ...automationSelectorDiagnostics(input),
      });
    }
  });

  const performAutomationType = Effect.fn("PreviewManager.performAutomationType")(function* (
    tabId: string,
    input: PreviewAutomationTypeInput,
    send: SendCommand,
    rule: EditTargetRule = "any",
    control?: BrowserControlSession,
  ) {
    // No native focus, mouse events, or keyboard packets: the renderer owns
    // this edit atomically even if the user is typing in the app at the same time.
    yield* send("Runtime.enable");
    yield* typeIntoAutomationTarget(tabId, send, input, rule, control);
  });

  const automationType = Effect.fn("PreviewManager.automationType")(function* (
    tabId: string,
    input: PreviewAutomationTypeInput,
    options?: AutomationInputOptions,
  ) {
    yield* withAutomationInputTurn(
      "type",
      tabId,
      Effect.gen(function* () {
        const wc = yield* requireWebContents(tabId);
        yield* withControlSession(
          tabId,
          wc,
          "type",
          (send, _sendCleanup, control) =>
            performAutomationType(tabId, input, send, "any", control),
          options?.remoteUserInput,
        );
      }),
      options,
    );
  });

  /**
   * Types a saved secret. A password goes only into an `<input type="password">`,
   * since any other target leaves it in plain view; a PIN or code may also go
   * into a single-line text, tel, number, or search input, because sites
   * collect those in plain view themselves. The tab remembers the secret, so
   * evaluations and snapshots return it masked.
   */
  const automationFillCredential = Effect.fn("PreviewManager.automationFillCredential")(function* (
    tabId: string,
    kind: PreviewCredentialKind,
    input: PreviewAutomationTypeInput,
    options?: AutomationInputOptions,
  ) {
    if (input.text.length > 0) {
      const secrets = filledSecretsByTab.get(tabId) ?? new Set<string>();
      secrets.add(input.text);
      filledSecretsByTab.set(tabId, secrets);
    }
    yield* withAutomationInputTurn(
      "type",
      tabId,
      Effect.gen(function* () {
        const wc = yield* requireWebContents(tabId);
        yield* withControlSession(tabId, wc, "type", (send) =>
          performAutomationType(tabId, input, send, kind),
        );
      }),
      options,
    );
  });

  const performAutomationUpload = Effect.fn("PreviewManager.performAutomationUpload")(function* (
    tabId: string,
    webContentsId: number,
    input: PreviewAutomationUploadInput,
    send: SendCommand,
  ) {
    const files = yield* Effect.forEach(
      input.paths,
      (filePath) =>
        Effect.gen(function* () {
          if (!path.isAbsolute(filePath)) {
            return yield* new PreviewOperationError({
              operation: "automationUpload.validatePath",
              tabId,
              cause: new Error(`Upload path must be absolute: ${filePath}`),
            });
          }
          const stat = yield* fileSystem.stat(filePath).pipe(
            Effect.mapError(
              (cause) =>
                new PreviewOperationError({
                  operation: "automationUpload.statPath",
                  tabId,
                  cause,
                }),
            ),
          );
          if (stat.type !== "File") {
            return yield* new PreviewOperationError({
              operation: "automationUpload.validatePath",
              tabId,
              cause: new Error(`Upload path is not a regular file: ${filePath}`),
            });
          }
          return path.resolve(filePath);
        }),
      { concurrency: 4 },
    );

    const uploaded = {
      fileCount: files.length,
      fileNames: files.map((filePath) => path.basename(filePath)),
    } satisfies PreviewAutomationUploadResult;
    const locator = automationLocator(input);
    // Without a target, fill the picker the page just opened for the agent:
    // that is the input it meant, and it may never have been in the document.
    const held = locator ? undefined : pendingFileChoosers.get(tabId);
    if (held) {
      pendingFileChoosers.delete(tabId);
      const now = yield* currentMillis;
      if (held.webContentsId === webContentsId && now - held.openedAt <= HELD_FILE_CHOOSER_TTL_MS) {
        const filled = yield* Effect.exit(
          send("DOM.setFileInputFiles", { files, backendNodeId: held.backendNodeId }),
        );
        if (Exit.isSuccess(filled)) return uploaded;
        // The page has dropped that input since; use its first file input.
      }
    }
    const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
    const locatorJson = locator
      ? yield* encodeJson({ operation: "automationUpload.encodeLocator", tabId }, locator)
      : null;
    const elementExpression = locatorJson
      ? `(() => { const injected = globalThis.__t3PlaywrightInjected; return injected.querySelector(injected.parseSelector(${locatorJson}), document, true); })()`
      : `document.querySelector('input[type="file"]')`;
    const validation = yield* evaluateWithDebugger<
      | { ok: true }
      | { invalidSelector: true; message: string }
      | { notFileInput: true }
      | { notFound: true }
    >(
      tabId,
      send,
      `(() => {
          try {
            const element = ${elementExpression};
            if (!element) return { notFound: true };
            if (!(element instanceof HTMLInputElement) || element.type !== "file" || element.disabled) {
              return { notFileInput: true };
            }
            return { ok: true };
          } catch (error) {
            return { invalidSelector: true, message: String(error) };
          }
        })()`,
      { returnByValue: true, contextId: executionContextId },
    );
    if ("invalidSelector" in validation) {
      return yield* new PreviewAutomationInvalidSelectorError({
        operation: "upload",
        tabId,
        ...automationSelectorDiagnostics(input),
        reasonLength: validation.message.length,
        cause: validation,
      });
    }
    if ("notFound" in validation) {
      return yield* new PreviewAutomationTargetNotFoundError({
        operation: "upload",
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }
    if ("notFileInput" in validation) {
      return yield* new PreviewAutomationTargetNotEditableError({
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }

    const rawTarget = (yield* send("Runtime.evaluate", {
      expression: elementExpression,
      awaitPromise: true,
      returnByValue: false,
      userGesture: false,
      ...(executionContextId === undefined ? {} : { contextId: executionContextId }),
    })) as CdpEvaluationResult;
    if (rawTarget.exceptionDetails || typeof rawTarget.result?.objectId !== "string") {
      const detail = previewAutomationEvaluationDetail(rawTarget.exceptionDetails ?? rawTarget);
      return yield* new PreviewAutomationEvaluationError({
        tabId,
        detailKind: detail.detailKind,
        detailLength: detail.detail?.length ?? 0,
        cause: rawTarget.exceptionDetails ?? rawTarget,
      });
    }
    yield* send("DOM.setFileInputFiles", {
      files,
      objectId: rawTarget.result.objectId,
    });
    // Whatever picker was held is answered now; a later upload without a
    // target must not land on it.
    pendingFileChoosers.delete(tabId);
    return uploaded;
  });

  const automationUpload = Effect.fn("PreviewManager.automationUpload")(function* (
    tabId: string,
    input: PreviewAutomationUploadInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    return yield* withControlSession(tabId, wc, "upload", (send) =>
      performAutomationUpload(tabId, wc.id, input, send),
    );
  });

  const performAutomationSelectOption = Effect.fn("PreviewManager.performAutomationSelectOption")(
    function* (tabId: string, input: PreviewAutomationSelectOptionInput, send: SendCommand) {
      const locator = automationLocator(input);
      const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
      const locatorJson = locator
        ? yield* encodeJson({ operation: "automationSelectOption.encodeLocator", tabId }, locator)
        : null;
      const elementExpression = locatorJson
        ? `(() => { const injected = globalThis.__t3PlaywrightInjected; return injected.querySelector(injected.parseSelector(${locatorJson}), document, true); })()`
        : `document.querySelector("select")`;
      const choiceJson = yield* encodeJson(
        { operation: "automationSelectOption.encodeChoice", tabId },
        { value: input.value, label: input.label, index: input.index },
      );
      // Resolve, match and commit in one page turn. Splitting them would let the
      // option list change between deciding and choosing.
      const outcome = yield* evaluateWithDebugger<
        | { ok: true; value: string; label: string; index: number }
        | { invalidSelector: true; message: string }
        | { notSelect: true }
        | { notFound: true }
        | { noSuchOption: true; available: ReadonlyArray<string> }
      >(
        tabId,
        send,
        `(() => {
          try {
            const element = ${elementExpression};
            if (!element) return { notFound: true };
            if (!(element instanceof HTMLSelectElement) || element.disabled) return { notSelect: true };
            const choice = ${choiceJson};
            const options = Array.from(element.options);
            const labelOf = (option) => (option.label || option.text || "").trim();
            let index = -1;
            if (choice.index !== undefined && choice.index !== null) {
              index = choice.index < options.length ? choice.index : -1;
            } else if (choice.value !== undefined && choice.value !== null) {
              index = options.findIndex((option) => option.value === choice.value);
            } else {
              index = options.findIndex((option) => labelOf(option) === String(choice.label).trim());
            }
            const option = index >= 0 ? options[index] : undefined;
            if (!option || option.disabled) {
              return { noSuchOption: true, available: options.map(labelOf).slice(0, 50) };
            }
            if (element.selectedIndex !== index) {
              element.selectedIndex = index;
              // What a real choice fires. Frameworks listen for one or both,
              // so a bare value assignment leaves their state stale.
              element.dispatchEvent(new Event("input", { bubbles: true }));
              element.dispatchEvent(new Event("change", { bubbles: true }));
            }
            return { ok: true, value: option.value, label: labelOf(option), index };
          } catch (error) {
            return { invalidSelector: true, message: String(error) };
          }
        })()`,
        { returnByValue: true, contextId: executionContextId },
      );
      if ("invalidSelector" in outcome) {
        return yield* new PreviewAutomationInvalidSelectorError({
          operation: "selectOption",
          tabId,
          ...automationSelectorDiagnostics(input),
          reasonLength: outcome.message.length,
          cause: outcome,
        });
      }
      if ("notFound" in outcome) {
        return yield* new PreviewAutomationTargetNotFoundError({
          operation: "selectOption",
          tabId,
          ...automationSelectorDiagnostics(input),
        });
      }
      if ("notSelect" in outcome || "noSuchOption" in outcome) {
        return yield* new PreviewAutomationTargetNotEditableError({
          tabId,
          ...automationSelectorDiagnostics(input),
        });
      }
      return {
        value: outcome.value,
        label: outcome.label,
        index: outcome.index,
      } satisfies PreviewAutomationSelectOptionResult;
    },
  );

  const automationSelectOption = Effect.fn("PreviewManager.automationSelectOption")(function* (
    tabId: string,
    input: PreviewAutomationSelectOptionInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    return yield* withControlSession(tabId, wc, "selectOption", (send) =>
      performAutomationSelectOption(tabId, input, send),
    );
  });

  /**
   * Presses a key on the tab's own page with `sendInputEvent`, which delivers
   * to that page whatever holds focus in the window, so the person can keep
   * working in the app while an agent types into a sign-in.
   */
  const pressOnGuestPage = Effect.fn("PreviewManager.pressOnGuestPage")(function* (
    tabId: string,
    wc: Electron.WebContents,
    signal: PreviewInputSignal,
    events: ReturnType<typeof makePreviewDirectKeyEvents> & {},
    send: SendCommand,
    sendCleanup: SendCommand,
  ) {
    yield* Effect.gen(function* () {
      // The page behaves as focused, so it takes the key while the window's
      // focus is elsewhere.
      yield* send("Emulation.setFocusEmulationEnabled", { enabled: true });
      yield* expectAgentInput(tabId, signal);
      yield* attempt(
        { operation: "automationPress.sendToPage", tabId, webContentsId: wc.id },
        () => {
          directAgentKeyTabs.add(tabId);
          let keyIsDown = false;
          try {
            for (const event of events) {
              wc.sendInputEvent({
                type: event.type,
                keyCode: event.keyCode,
                modifiers: [...event.modifiers],
              });
              if (event.type === "keyDown") keyIsDown = true;
              if (event.type === "keyUp") keyIsDown = false;
            }
          } finally {
            const keyUp = events.at(-1);
            if (keyIsDown && keyUp !== undefined) {
              try {
                wc.sendInputEvent({ ...keyUp, modifiers: [...keyUp.modifiers] });
              } catch {
                // The page is gone; nothing is left holding the key.
              }
            }
            directAgentKeyTabs.delete(tabId);
          }
        },
      );
    }).pipe(
      Effect.ensuring(
        sendCleanup("Emulation.setFocusEmulationEnabled", {
          enabled: automationForegroundActive,
        }).pipe(Effect.ignore),
      ),
    );
  });

  /**
   * Presses a key in a focused cross-origin frame on that frame's own session.
   * Chromium hands a frame's key straight to that frame, never to whatever
   * holds focus in the window.
   */
  const pressInFrame = Effect.fn("PreviewManager.pressInFrame")(function* (
    tabId: string,
    keySequence: ReturnType<typeof makePreviewAutomationKeySequence>,
    sessionId: string,
    send: SendCommand,
    sendCleanup: SendCommand,
  ) {
    let keyIsDown = false;
    yield* Effect.gen(function* () {
      yield* send("Emulation.setFocusEmulationEnabled", { enabled: true });
      yield* expectAgentInput(tabId, keySequence.signal);
      yield* Effect.sync(() => registerSynchronousAgentKey(tabId, keySequence.signal));
      keyIsDown = true;
      yield* send("Input.dispatchKeyEvent", keySequence.keyDown, sessionId);
      yield* sendCleanup("Input.dispatchKeyEvent", keySequence.keyUp, sessionId);
      keyIsDown = false;
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (keyIsDown) {
            yield* sendCleanup("Input.dispatchKeyEvent", keySequence.keyUp, sessionId).pipe(
              Effect.ignore,
            );
          }
          yield* Effect.sync(() => unregisterSynchronousAgentKey(tabId, keySequence.signal));
          yield* sendCleanup("Emulation.setFocusEmulationEnabled", {
            enabled: automationForegroundActive,
          }).pipe(Effect.ignore);
        }),
      ),
    );
  });

  const performAutomationPress = Effect.fn("PreviewManager.performAutomationPress")(function* (
    tabId: string,
    wc: Electron.WebContents,
    input: PreviewAutomationPressInput,
    send: SendCommand,
    sendCleanup: SendCommand,
    control: BrowserControlSession,
  ) {
    yield* prepareAutomationInput(send, false);
    const keySequence = makePreviewAutomationKeySequence(input, {
      isMac: hostPlatform === "darwin",
    });
    // A CDP key on the tab's main session goes to whichever page holds focus
    // in the window, which is the composer once the person clicks back into
    // the app. So a key never takes that route unless the tab holds the
    // keyboard: a field in a cross-origin frame gets it on that frame's own
    // session, and while the person is in the app any key without Meta,
    // Control, or Alt is handed to the tab's page directly.
    const frameSessionId = yield* focusedFrameSession(control, send);
    if (frameSessionId !== undefined) {
      return yield* pressInFrame(tabId, keySequence, frameSessionId, send, sendCleanup);
    }
    const tabHoldsKeyboard = yield* attempt(
      { operation: "automationPress.checkTabKeyboard", tabId, webContentsId: wc.id },
      () => webContents.getFocusedWebContents()?.id === wc.id,
    );
    const directEvents = tabHoldsKeyboard ? null : makePreviewDirectKeyEvents(input);
    if (directEvents !== null) {
      return yield* pressOnGuestPage(
        tabId,
        wc,
        keySequence.signal,
        directEvents,
        send,
        sendCleanup,
      );
    }
    const previouslyFocused = yield* attempt(
      { operation: "automationPress.getFocusedWebContents", tabId, webContentsId: wc.id },
      () => webContents.getFocusedWebContents(),
    );
    let keyDownAttempted = false;
    const releaseInput = Effect.gen(function* () {
      if (keyDownAttempted) {
        yield* sendCleanup("Input.dispatchKeyEvent", keySequence.keyUp).pipe(
          Effect.catch(() =>
            Effect.logWarning("Preview automation could not release its dispatched key.", {
              tabId,
              webContentsId: wc.id,
              inputOrigin: "preview-automation",
              // No text or key value: the dispatch origin is sufficient to
              // distinguish this failure from observed user activity.
              operation: "automationPress.keyUp",
            }),
          ),
        );
      }
      yield* Effect.sync(() => unregisterSynchronousAgentKey(tabId, keySequence.signal));
      yield* sendCleanup("Emulation.setFocusEmulationEnabled", {
        enabled: automationForegroundActive,
      }).pipe(Effect.ignore);
      if (previouslyFocused && previouslyFocused.id !== wc.id && !previouslyFocused.isDestroyed()) {
        // Only hand focus back if the guest we borrowed still holds it. When the
        // user moves focus mid-dispatch — typically by clicking into the visible
        // preview — restoring would pull the caret out from under them, and the
        // next thing they type or paste lands in the composer instead of the
        // page they are looking at.
        const focusedNow = yield* attempt(
          {
            operation: "automationPress.getFocusedWebContentsAfterDispatch",
            tabId,
            webContentsId: wc.id,
          },
          () => webContents.getFocusedWebContents(),
        ).pipe(Effect.catch(() => Effect.succeed(null)));
        if (focusedNow === null || focusedNow.id === wc.id) {
          yield* attempt(
            {
              operation: "automationPress.restoreFocusedWebContents",
              tabId,
              webContentsId: previouslyFocused.id,
            },
            () => previouslyFocused.focus(),
          ).pipe(Effect.ignore);
        }
      }
    });

    // Focus the guest WebContents itself, not its containing BrowserWindow. This
    // activates native keyboard behavior for hidden/background previews without
    // changing which thread is mounted in the UI. Focus emulation alone does not
    // substitute for it: without this call native keyboard input lands nowhere.
    // Focus is handed back after the dispatch.
    yield* Effect.gen(function* () {
      yield* attempt(
        { operation: "automationPress.focusWebContents", tabId, webContentsId: wc.id },
        () => wc.focus(),
      );
      // Focusing a tab brings its window forward; it does not move the
      // window's keyboard into the tab. If the person is in the app, the
      // shortcut would land there, so it is not sent at all.
      const focusedGuest = yield* attempt(
        { operation: "automationPress.checkGuestFocus", tabId, webContentsId: wc.id },
        () => webContents.getFocusedWebContents(),
      );
      if (focusedGuest?.id !== wc.id) {
        return yield* new PreviewOperationError({
          operation: "automationPress.shortcutWithoutFocus",
          tabId,
          webContentsId: wc.id,
          cause: new Error(
            "Nothing was pressed: the page does not have the keyboard right now (the person is using the app), and a shortcut sent now would land in the app instead. To replace a field's text use preview_type with clear: true; otherwise click into the page with preview_click and press again.",
          ),
        });
      }
      yield* send("Page.bringToFront");
      yield* send("Emulation.setFocusEmulationEnabled", { enabled: true });
      yield* expectAgentInput(tabId, keySequence.signal);
      keyDownAttempted = true;
      yield* Effect.sync(() => registerSynchronousAgentKey(tabId, keySequence.signal));
      yield* send("Input.dispatchKeyEvent", keySequence.keyDown);
      // Releasing is part of a successful press. If it fails, the finalizer
      // retries this owned key once and the caller still receives the failure.
      yield* sendCleanup("Input.dispatchKeyEvent", keySequence.keyUp);
      keyDownAttempted = false;
    }).pipe(Effect.ensuring(releaseInput));
  });

  const automationPress = Effect.fn("PreviewManager.automationPress")(function* (
    tabId: string,
    input: PreviewAutomationPressInput,
    options?: AutomationInputOptions,
  ) {
    yield* withAutomationInputTurn(
      "press",
      tabId,
      Effect.gen(function* () {
        const wc = yield* requireWebContents(tabId);
        yield* withControlSession(
          tabId,
          wc,
          "press",
          (send, sendCleanup, control) =>
            performAutomationPress(tabId, wc, input, send, sendCleanup, control),
          options?.remoteUserInput,
        );
      }),
      options,
    );
  });

  // Turns a real wheel at a point, so the panel under it scrolls the way it
  // would for a mouse: most web apps scroll an inner container, which
  // `window.scrollBy` never reaches. Wheels are never attributed to the human
  // (only presses and keys are), so no agent-input expectation is needed.
  const performAutomationWheel = Effect.fn("PreviewManager.performAutomationWheel")(function* (
    tabId: string,
    input: PreviewAutomationScrollInput & { readonly x: number; readonly y: number },
    send: SendCommand,
    control: BrowserControlSession,
  ) {
    yield* prepareAutomationInput(send, true);
    const viewport = yield* evaluateWithDebugger<{ width: number; height: number }>(
      tabId,
      send,
      "({ width: window.innerWidth, height: window.innerHeight })",
      { returnByValue: true },
    );
    if (input.x < 0 || input.y < 0 || input.x > viewport.width || input.y > viewport.height) {
      return yield* new PreviewAutomationCoordinatesOutsideViewportError({
        tabId,
        x: input.x,
        y: input.y,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
      });
    }
    const target = yield* mouseInputTargetAt(control, send, input);
    yield* send(
      "Input.dispatchMouseEvent",
      {
        type: "mouseWheel",
        ...toFramePoint(target.transform, input),
        deltaX: input.deltaX ?? 0,
        deltaY: input.deltaY ?? 0,
      },
      target.sessionId,
    );
    // The compositor applies the scroll on its next frame; wait for it so the
    // capture that follows shows where the page landed. Capped, because a
    // hidden guest may not produce frames at all.
    yield* evaluateWithDebugger(
      tabId,
      send,
      "new Promise((resolve) => { const done = () => resolve(true); requestAnimationFrame(() => requestAnimationFrame(done)); setTimeout(done, 120); })",
      { returnByValue: true },
    ).pipe(Effect.ignore);
  });

  const performAutomationScroll = Effect.fn("PreviewManager.performAutomationScroll")(function* (
    tabId: string,
    input: PreviewAutomationScrollInput,
    send: SendCommand,
    control: BrowserControlSession,
  ) {
    if (input.x !== undefined && input.y !== undefined) {
      return yield* performAutomationWheel(
        tabId,
        { ...input, x: input.x, y: input.y },
        send,
        control,
      );
    }
    yield* send("Runtime.enable");
    const locator = automationLocator(input);
    const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
    const locatorJson = locator
      ? yield* encodeJson({ operation: "automationScroll.encodeLocator", tabId }, locator)
      : null;
    const result = yield* evaluateWithDebugger<
      { ok: true } | { invalidSelector: true; message: string } | { notFound: true }
    >(
      tabId,
      send,
      `(() => {
        try {
          const target = ${locatorJson ? `(() => { const injected = globalThis.__t3PlaywrightInjected; return injected.querySelector(injected.parseSelector(${locatorJson}), document, true); })()` : "window"};
          if (!target) return { notFound: true };
          target.scrollBy({ left: ${input.deltaX ?? 0}, top: ${input.deltaY ?? 0}, behavior: "instant" });
          return { ok: true };
        } catch (error) {
          return { invalidSelector: true, message: String(error) };
        }
      })()`,
      { returnByValue: true, contextId: executionContextId },
    );
    if ("invalidSelector" in result) {
      return yield* new PreviewAutomationInvalidSelectorError({
        operation: "scroll",
        tabId,
        ...automationSelectorDiagnostics(input),
        reasonLength: result.message.length,
        cause: result,
      });
    }
    if ("notFound" in result) {
      return yield* new PreviewAutomationTargetNotFoundError({
        operation: "scroll",
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }
  });

  const automationScroll = Effect.fn("PreviewManager.automationScroll")(function* (
    tabId: string,
    input: PreviewAutomationScrollInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    yield* withControlSession(tabId, wc, "scroll", (send, _sendCleanup, control) =>
      performAutomationScroll(tabId, input, send, control),
    );
  });

  const performAutomationEvaluate = Effect.fn("PreviewManager.performAutomationEvaluate")(
    function* (tabId: string, input: PreviewAutomationEvaluateInput, send: SendCommand) {
      yield* send("Runtime.enable");
      const value = redactFilledSecrets(
        yield* evaluateWithDebugger(tabId, send, input.expression, {
          returnByValue: input.returnByValue ?? true,
          awaitPromise: input.awaitPromise ?? true,
        }),
        filledSecretsByTab.get(tabId),
      );
      const serialized = yield* encodeJson(
        { operation: "automationEvaluate.encodeResult", tabId },
        value,
      );
      const actualBytes = Buffer.byteLength(serialized, "utf8");
      // A result the server writes to a file never reaches the model, so it
      // may be a whole render; `saveTo` itself is the server's to act on.
      const maximumBytes =
        input.saveTo === undefined
          ? MAX_EVALUATION_BYTES
          : // A data: URL's base64 is 4/3 of the bytes the server writes.
            Math.ceil((PREVIEW_EVALUATE_SAVE_MAX_BYTES * 4) / 3) + 1_024;
      if (actualBytes > maximumBytes) {
        return yield* new PreviewAutomationResultTooLargeError({
          tabId,
          actualBytes,
          maximumBytes,
        });
      }
      return value;
    },
  );

  const automationEvaluate = Effect.fn("PreviewManager.automationEvaluate")(function* (
    tabId: string,
    input: PreviewAutomationEvaluateInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    return yield* withControlSession(tabId, wc, "evaluate", (send) =>
      performAutomationEvaluate(tabId, input, send),
    );
  });

  const performAutomationWaitFor = Effect.fn("PreviewManager.performAutomationWaitFor")(function* (
    tabId: string,
    input: PreviewAutomationWaitForInput,
    send: SendCommand,
  ) {
    const timeoutMs = input.timeoutMs ?? 15_000;
    yield* send("Runtime.enable");
    const locator = automationLocator(input);
    const [locatorJson, textJson, urlIncludesJson] = yield* Effect.all([
      locator
        ? encodeJson({ operation: "automationWaitFor.encodeLocator", tabId }, locator)
        : Effect.succeed(null),
      input.text
        ? encodeJson({ operation: "automationWaitFor.encodeText", tabId }, input.text)
        : Effect.succeed(null),
      input.urlIncludes
        ? encodeJson({ operation: "automationWaitFor.encodeUrl", tabId }, input.urlIncludes)
        : Effect.succeed(null),
    ]);
    const deadline = (yield* currentMillis) + timeoutMs;
    while ((yield* currentMillis) <= deadline) {
      const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
      const result = yield* evaluateWithDebugger<
        { matched: boolean } | { invalidSelector: true; message: string }
      >(
        tabId,
        send,
        `(() => {
              try {
                const selectorMatched = ${locatorJson ? `(() => { const injected = globalThis.__t3PlaywrightInjected; return injected.querySelector(injected.parseSelector(${locatorJson}), document, false) !== null; })()` : "true"};
                const textMatched = ${
                  textJson ? `(document.body?.innerText || "").includes(${textJson})` : "true"
                };
                const urlMatched = ${
                  urlIncludesJson ? `location.href.includes(${urlIncludesJson})` : "true"
                };
                return { matched: selectorMatched && textMatched && urlMatched };
              } catch (error) {
                return { invalidSelector: true, message: String(error) };
              }
            })()`,
        { returnByValue: true, contextId: executionContextId },
      );
      if ("invalidSelector" in result) {
        return yield* new PreviewAutomationInvalidSelectorError({
          operation: "waitFor",
          tabId,
          ...automationSelectorDiagnostics(input),
          reasonLength: result.message.length,
          cause: result,
        });
      }
      if (result.matched) return;
      yield* Effect.sleep(100);
    }
    return yield* new PreviewAutomationTimeoutError({
      tabId,
      timeoutMs,
    });
  });

  const automationWaitFor = Effect.fn("PreviewManager.automationWaitFor")(function* (
    tabId: string,
    input: PreviewAutomationWaitForInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    yield* withControlSession(tabId, wc, "waitFor", (send) =>
      performAutomationWaitFor(tabId, input, send),
    );
  });

  /**
   * Waits for a download this tab started to finish, including the time a
   * held one spends waiting for the user to allow it.
   *
   * Without this an agent has to poll snapshots, and a hold looks the same as
   * a slow server on every poll. Waiting on a person is why the bound is
   * minutes rather than the seconds the page-condition waits use.
   */
  const automationWaitForDownload = Effect.fn("PreviewManager.automationWaitForDownload")(
    function* (tabId: string, input: { readonly timeoutMs?: number | undefined }) {
      const deadlineMs = Math.min(Math.max(input.timeoutMs ?? 120_000, 1), 600_000);
      const readTab = Effect.map(SynchronizedRef.get(tabsRef), (tabs) => tabs.get(tabId));
      const initial = yield* readTab;
      if (!initial) return yield* new PreviewTabNotFoundError({ tabId });
      const known = new Set(initial.downloads.map((download) => download.path));
      const startedAtMs = yield* Clock.currentTimeMillis;
      // Empty pending at t=0 is the gap between click and the hold appearing,
      // not a denial. Wait until a hold shows, a file lands, or the bound runs
      // out — otherwise click-then-wait looks like "settled, nothing happened"
      // and the agent fetches again.
      let seenHold = initial.pendingDownloadApprovals.length > 0;

      while (true) {
        const tab = yield* readTab;
        if (!tab) return yield* new PreviewTabNotFoundError({ tabId });
        if (tab.pendingDownloadApprovals.length > 0) seenHold = true;
        const arrived = tab.downloads.filter((download) => !known.has(download.path));
        if (arrived.length > 0) {
          return {
            tabId,
            settled: true,
            outcome: "downloaded" as const,
            downloads: arrived,
            pendingDownloadApprovals: [...tab.pendingDownloadApprovals],
          };
        }
        if (seenHold && tab.pendingDownloadApprovals.length === 0) {
          return {
            tabId,
            settled: true,
            outcome: "denied" as const,
            downloads: [],
            pendingDownloadApprovals: [],
            accountPrompts: [],
          };
        }
        if ((yield* Clock.currentTimeMillis) - startedAtMs >= deadlineMs) {
          const waiting = tab.pendingDownloadApprovals.length > 0 || seenHold;
          return {
            tabId,
            settled: false,
            outcome: waiting ? ("waiting" as const) : ("none" as const),
            ...(waiting
              ? {
                  message:
                    "The user still has to Allow or Deny this download. Do not retry the fetch. End the turn now; in Agent mode emit AGENT_STOP.",
                }
              : {}),
            downloads: [],
            pendingDownloadApprovals: [...tab.pendingDownloadApprovals],
          };
        }
        yield* Effect.sleep(WAIT_FOR_DOWNLOAD_POLL_MS);
      }
    },
  );

  const revealArtifact = Effect.fn("PreviewManager.revealArtifact")(function* (
    artifactPath: string,
  ) {
    const resolvedPath = yield* resolveArtifactPath(artifactPath);
    yield* attempt({ operation: "revealArtifact", artifactPath: resolvedPath }, () =>
      shell.showItemInFolder(resolvedPath),
    );
  });

  /**
   * Reveals a finished download in the OS file manager.
   *
   * Separate from `revealArtifact`, which sandboxes to the artifacts folder:
   * downloads now land in the thread's own workspace, so that check would
   * refuse them. Rather than widen it to a directory prefix, only paths this
   * manager actually recorded as completed downloads are accepted — an
   * allow-list of known files rather than a writable region.
   */
  const revealDownload = Effect.fn("PreviewManager.revealDownload")(function* (
    downloadPath: string,
  ) {
    const known = browserSession.recentDownloads().some((entry) => entry.path === downloadPath);
    if (!known) {
      return yield* new PreviewOperationError({
        operation: "revealDownload.unknownPath",
        cause: downloadPath,
      });
    }
    yield* attempt({ operation: "revealDownload", artifactPath: downloadPath }, () =>
      shell.showItemInFolder(downloadPath),
    );
  });

  /**
   * Answers a download held for the user's approval.
   *
   * The tab card is cleared by the session's settled event rather than here,
   * so an answer arriving from anywhere — a second window, a reload — clears
   * every copy of the card rather than only the one that was clicked.
   */
  const answerDownloadApproval = Effect.fn("PreviewManager.answerDownloadApproval")(function* (
    id: string,
    decision: "allow-domain" | "allow-once" | "deny",
  ) {
    yield* Effect.sync(() => browserSession.answerDownloadApproval(id, decision));
  });

  const copyArtifactToClipboard = Effect.fn("PreviewManager.copyArtifactToClipboard")(function* (
    artifactPath: string,
  ) {
    const resolvedPath = yield* resolveArtifactPath(artifactPath);
    const image = yield* attempt(
      { operation: "copyArtifactToClipboard.load", artifactPath: resolvedPath },
      () => nativeImage.createFromPath(resolvedPath),
    );
    if (image.isEmpty()) {
      return yield* new PreviewArtifactImageLoadError({ artifactPath: resolvedPath });
    }
    yield* attempt({ operation: "copyArtifactToClipboard.write", artifactPath: resolvedPath }, () =>
      clipboard.writeImage(image),
    );
  });

  const subscribe = <A>(
    ref: Ref.Ref<ReadonlySet<A>>,
    listener: A,
  ): Effect.Effect<void, never, Scope.Scope> =>
    Effect.acquireRelease(
      Ref.update(ref, (listeners) => new Set([...listeners, listener])),
      () =>
        Ref.update(ref, (listeners) => {
          const next = new Set(listeners);
          next.delete(listener);
          return next;
        }),
    ).pipe(Effect.asVoid);

  const destroy = Effect.fn("PreviewManager.destroy")(function* () {
    const foregroundExpiry = automationForegroundExpiryFiber;
    automationForegroundExpiryFiber = undefined;
    automationForegroundActive = false;
    if (foregroundExpiry) yield* Fiber.interrupt(foregroundExpiry);
    const tabs = yield* SynchronizedRef.get(tabsRef);
    yield* Effect.forEach(tabs.keys(), closeTab, { discard: true });
    const remainingDiagnosticsFibers = [...diagnosticsPublishFibers.values()];
    diagnosticsPublishFibers.clear();
    lastDiagnosticsPublishMs.clear();
    cdpDiagnosticsWebContentsIds.clear();
    yield* Effect.forEach(remainingDiagnosticsFibers, Fiber.interrupt, { discard: true });
    yield* Effect.all(
      [
        Ref.set(listenersRef, new Set()),
        Ref.set(videoSourceListenersRef, new Set()),
        Ref.set(expectedAgentInputsRef, new Map()),
        Ref.set(pointerEventListenersRef, new Set()),
        Ref.set(newTabRequestListenersRef, new Set()),
        Ref.set(recordingFrameListenersRef, new Set()),
        Ref.set(remoteFrameListenersRef, new Set()),
      ],
      { discard: true },
    );
  });

  yield* Effect.addFinalizer(() => destroy().pipe(Effect.ignore));

  return {
    automationClick,
    automationContextMenu,
    automationDrag,
    automationEvaluate,
    automationPress,
    automationScroll,
    automationSnapshot,
    automationStatus: (tabId: string) =>
      readAutomationStatus(tabId).pipe(
        Effect.map((status) => redactFilledSecrets(status, filledSecretsByTab.get(tabId))),
      ),
    automationType,
    automationFillCredential,
    refreshPasskeyGuests,
    fillPasswordForPerson,
    setAccountPrompts: (tabId: string, prompts: ReadonlyArray<PreviewAccountPrompt>) =>
      runFork(update(tabId, { accountPrompts: prompts }).pipe(Effect.ignore)),
    subscribeSignInSignals: (listener: (signal: SignInSignal) => void) => {
      signInListeners.add(listener);
    },
    automationUpload,
    automationSelectOption,
    automationWaitFor,
    automationWaitForDownload,
    cancelPickElement,
    captureScreenshot,
    closeTab,
    copyArtifactToClipboard,
    createTab,
    goBack,
    goForward,
    hardReload,
    navigate,
    openPictureInPicture,
    openDevTools,
    toggleDevTools,
    clearDiagnostics,
    pickElement,
    refresh,
    registerWebview,
    renewAutomationForeground,
    setUiActivity,
    resetZoom: (tabId: string) => applyZoom(tabId, () => DEFAULT_ZOOM_FACTOR),
    revealArtifact,
    revealDownload,
    answerDownloadApproval,
    setTabController,
    saveRecording,
    setAnnotationTheme,
    setColorScheme,
    setMainWindow,
    getTabAudioSource,
    getTabVideoSource,
    startRemoteFrames,
    stopRemoteFrames,
    refreshRemoteFrame,
    startRecording,
    closePictureInPicture,
    stopRecording,
    subscribeRemoteFrames: (listener: RemoteFrameListener) =>
      subscribe(remoteFrameListenersRef, listener),
    subscribePointerEvents: (listener: PointerEventListener) =>
      subscribe(pointerEventListenersRef, listener),
    subscribeNewTabRequests: (listener: NewTabRequestListener) =>
      subscribe(newTabRequestListenersRef, listener),
    subscribeRecordingFrames: (listener: RecordingFrameListener) =>
      subscribe(recordingFrameListenersRef, listener),
    subscribeStateChanges: (listener: Listener) => subscribe(listenersRef, listener),
    subscribeVideoSourceChanges: (listener: VideoSourceListener) =>
      subscribe(videoSourceListenersRef, listener),
    zoomIn: (tabId: string) => applyZoom(tabId, (current) => nextZoomLevel(current, "in")),
    zoomOut: (tabId: string) => applyZoom(tabId, (current) => nextZoomLevel(current, "out")),
  };
});

/** What a guest reports about a person signing in. The password never leaves the desktop. */
export type SignInSignal =
  | {
      readonly kind: "username";
      readonly webContentsId: number;
      readonly tabId: string;
      readonly directory: string;
      readonly origin: string;
      readonly username: string;
    }
  | {
      readonly kind: "attempt";
      readonly webContentsId: number;
      readonly tabId: string;
      readonly directory: string;
      readonly origin: string;
      readonly username: string;
      readonly password: string;
    }
  | {
      readonly kind: "page";
      readonly webContentsId: number;
      readonly tabId: string;
      readonly directory: string;
      readonly origin: string;
      readonly hasPasswordField: boolean;
    }
  | { readonly kind: "tab-closed"; readonly tabId: string };

/** A runtime tab id is `[environmentId, threadId, epoch, tabId]`; see `previewRuntimeTabId`. */
export function threadIdOfRuntimeTab(tabId: string): string | null {
  try {
    const parsed = JSON.parse(tabId) as unknown;
    return Array.isArray(parsed) && typeof parsed[1] === "string" ? parsed[1] : null;
  } catch {
    return null;
  }
}

export class PreviewManager extends Context.Service<
  PreviewManager,
  {
    readonly setMainWindow: (window: BrowserWindow) => Effect.Effect<void, PreviewManagerError>;
    readonly getBrowserSession: (scope: string) => Effect.Effect<Session, PreviewManagerError>;
    readonly isBrowserPartition: (partition: string) => boolean;
    readonly createTab: (tabId: string) => Effect.Effect<PreviewTabState, PreviewManagerError>;
    readonly closeTab: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly registerWebview: (
      tabId: string,
      webContentsId: number,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly renewAutomationForeground: () => Effect.Effect<void, PreviewManagerError>;
    readonly setUiActivity: (
      tabId: string,
      leaseId: string,
      active: boolean,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly navigate: (tabId: string, url: string) => Effect.Effect<void, PreviewManagerError>;
    readonly goBack: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly goForward: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly refresh: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly zoomIn: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly zoomOut: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly resetZoom: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly hardReload: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly setColorScheme: (
      tabId: string,
      colorScheme: DesktopPreviewColorScheme,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly openDevTools: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly toggleDevTools: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly clearDiagnostics: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly clearCookies: () => Effect.Effect<void, PreviewManagerError>;
    readonly clearCache: () => Effect.Effect<void, PreviewManagerError>;
    /** Forget every site remembered by "Allow for this domain". */
    readonly forgetDownloadDomains: () => Effect.Effect<void>;
    readonly getBrowserPartition: (scope: string) => Effect.Effect<string, PreviewManagerError>;
    readonly reconcileBrowserProfiles: (inventory: BrowserProfileInventory) => Effect.Effect<void>;
    readonly setDownloadDirectory: (
      scope: string,
      directory: string,
      threadId?: string,
    ) => Effect.Effect<void, PreviewOperationError>;
    readonly revealDownload: (downloadPath: string) => Effect.Effect<void, PreviewManagerError>;
    readonly answerDownloadApproval: (
      id: string,
      decision: "allow-domain" | "allow-once" | "deny",
    ) => Effect.Effect<void>;
    /** The server's controller for a tab, relayed by the renderer (see setTabController in the bridge). */
    readonly setTabController: (
      tabId: string,
      controller: "agent" | "user" | null,
    ) => Effect.Effect<void>;
    readonly setAnnotationTheme: (
      theme: DesktopPreviewAnnotationTheme,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly pickElement: (
      tabId: string,
    ) => Effect.Effect<PreviewAnnotationPayload | null, PreviewManagerError>;
    readonly cancelPickElement: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly captureScreenshot: (
      tabId: string,
    ) => Effect.Effect<DesktopPreviewScreenshotArtifact, PreviewManagerError>;
    readonly revealArtifact: (path: string) => Effect.Effect<void, PreviewManagerError>;
    readonly copyArtifactToClipboard: (path: string) => Effect.Effect<void, PreviewManagerError>;
    readonly openPictureInPicture: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly closePictureInPicture: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly startRecording: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly getTabAudioSource: (tabId: string) => Effect.Effect<string | null>;
    readonly getTabVideoSource: (
      tabId: string,
      requesterWebContentsId: number,
    ) => Effect.Effect<DesktopPreviewVideoSource | null>;
    /** Streams a tab to remote viewers; see `subscribeRemoteFrames`. */
    readonly startRemoteFrames: (
      tabId: string,
      size: { readonly maxWidth: number; readonly maxHeight: number },
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly stopRemoteFrames: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly refreshRemoteFrame: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly stopRecording: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly saveRecording: (
      tabId: string,
      mimeType: string,
      data: Uint8Array,
    ) => Effect.Effect<DesktopPreviewRecordingArtifact, PreviewManagerError>;
    readonly automationStatus: (
      tabId: string,
    ) => Effect.Effect<DesktopPreviewAutomationStatus, PreviewManagerError>;
    readonly automationSnapshot: (
      tabId: string,
      thumbnail?: true,
    ) => Effect.Effect<PreviewAutomationSnapshot, PreviewManagerError>;
    readonly automationClick: (
      tabId: string,
      input: PreviewAutomationClickInput,
      options?: AutomationInputOptions,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly automationDrag: (
      tabId: string,
      input: PreviewAutomationDragInput,
      options?: AutomationInputOptions,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly automationContextMenu: (
      tabId: string,
      input: PreviewAutomationContextMenuInput,
      options?: AutomationInputOptions,
    ) => Effect.Effect<PreviewAutomationContextMenuResult, PreviewManagerError>;
    readonly automationType: (
      tabId: string,
      input: PreviewAutomationTypeInput,
      options?: AutomationInputOptions,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly fillPasswordForPerson: (
      tabId: string,
      origin: string,
      secret: string,
      username?: string,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly setAccountPrompts: (
      tabId: string,
      prompts: ReadonlyArray<PreviewAccountPrompt>,
    ) => void;
    readonly subscribeSignInSignals: (listener: (signal: SignInSignal) => void) => void;
    readonly browserAccounts: BrowserAccountTracker;
    readonly browserProfileKind: (directory: string) => "project" | "agent" | null;
    readonly browserProfileCounts: () => {
      readonly profiles: number;
      readonly retired: number;
      readonly encrypted: number;
    };
    readonly browserProfileDirectory: (scope: string) => Effect.Effect<string, PreviewManagerError>;
    readonly subscribeAccountEvents: (listener: (event: PreviewAccountEvent) => void) => void;
    /** Applies a change of passkey sites or passkeys to the guests open now. */
    readonly refreshPasskeyGuests: () => Effect.Effect<void>;
    readonly automationFillCredential: (
      tabId: string,
      kind: PreviewCredentialKind,
      input: PreviewAutomationTypeInput,
      options?: AutomationInputOptions,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly automationUpload: (
      tabId: string,
      input: PreviewAutomationUploadInput,
    ) => Effect.Effect<PreviewAutomationUploadResult, PreviewManagerError>;
    readonly automationSelectOption: (
      tabId: string,
      input: PreviewAutomationSelectOptionInput,
    ) => Effect.Effect<PreviewAutomationSelectOptionResult, PreviewManagerError>;
    readonly automationPress: (
      tabId: string,
      input: PreviewAutomationPressInput,
      options?: AutomationInputOptions,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly automationScroll: (
      tabId: string,
      input: PreviewAutomationScrollInput,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly automationEvaluate: (
      tabId: string,
      input: PreviewAutomationEvaluateInput,
    ) => Effect.Effect<unknown, PreviewManagerError>;
    readonly automationWaitFor: (
      tabId: string,
      input: PreviewAutomationWaitForInput,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly automationWaitForDownload: (
      tabId: string,
      input: { readonly timeoutMs?: number | undefined },
    ) => Effect.Effect<PreviewAutomationWaitForDownloadResult, PreviewManagerError>;
    readonly subscribeStateChanges: (listener: Listener) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeVideoSourceChanges: (
      listener: VideoSourceListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribePointerEvents: (
      listener: PointerEventListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeNewTabRequests: (
      listener: NewTabRequestListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeRecordingFrames: (
      listener: RecordingFrameListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeRemoteFrames: (
      listener: RemoteFrameListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/preview/Manager/PreviewManager") {}

export const make = Effect.gen(function* PreviewManagerMake() {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const browserSession = yield* BrowserSession.BrowserSession;
  const operations = yield* makeNativeOperations(
    environment.browserArtifactsDir,
    environment.path.join(environment.dirname, "preview-pip-preload.cjs"),
  );

  return PreviewManager.of({
    setMainWindow: operations.setMainWindow,
    getBrowserSession: Effect.fn("PreviewManager.getBrowserSession")(function* (scope) {
      return yield* browserSession
        .getSession(scope)
        .pipe(
          Effect.mapError(
            (cause) => new PreviewOperationError({ operation: "getBrowserSession", cause }),
          ),
        );
    }),
    isBrowserPartition: browserSession.isPartition,
    setDownloadDirectory: Effect.fn("PreviewManager.setDownloadDirectory")(
      function* (scope, directory, threadId) {
        yield* browserSession
          .setDownloadDirectory(scope, directory, threadId)
          .pipe(
            Effect.mapError(
              (cause) => new PreviewOperationError({ operation: "setDownloadDirectory", cause }),
            ),
          );
      },
    ),
    createTab: operations.createTab,
    closeTab: operations.closeTab,
    registerWebview: operations.registerWebview,
    renewAutomationForeground: operations.renewAutomationForeground,
    setUiActivity: operations.setUiActivity,
    navigate: operations.navigate,
    goBack: operations.goBack,
    goForward: operations.goForward,
    refresh: operations.refresh,
    zoomIn: operations.zoomIn,
    zoomOut: operations.zoomOut,
    resetZoom: operations.resetZoom,
    hardReload: operations.hardReload,
    setColorScheme: operations.setColorScheme,
    openDevTools: operations.openDevTools,
    toggleDevTools: operations.toggleDevTools,
    clearDiagnostics: operations.clearDiagnostics,
    clearCookies: Effect.fn("PreviewManager.clearCookies")(function* () {
      yield* browserSession
        .clearCookies()
        .pipe(
          Effect.mapError(
            (cause) => new PreviewOperationError({ operation: "clearCookies", cause }),
          ),
        );
    }),
    clearCache: Effect.fn("PreviewManager.clearCache")(function* () {
      yield* browserSession
        .clearCache()
        .pipe(
          Effect.mapError((cause) => new PreviewOperationError({ operation: "clearCache", cause })),
        );
    }),
    forgetDownloadDomains: Effect.fn("PreviewManager.forgetDownloadDomains")(function* () {
      yield* Effect.sync(() => browserSession.forgetDownloadDomains());
    }),
    reconcileBrowserProfiles: browserSession.reconcileProfiles,
    getBrowserPartition: Effect.fn("PreviewManager.getBrowserPartition")(function* (scope) {
      return yield* browserSession
        .getPartition(scope)
        .pipe(
          Effect.mapError(
            (cause) => new PreviewOperationError({ operation: "getBrowserPartition", cause }),
          ),
        );
    }),
    setAnnotationTheme: operations.setAnnotationTheme,
    pickElement: operations.pickElement,
    cancelPickElement: operations.cancelPickElement,
    captureScreenshot: operations.captureScreenshot,
    revealArtifact: operations.revealArtifact,
    revealDownload: operations.revealDownload,
    answerDownloadApproval: operations.answerDownloadApproval,
    setTabController: operations.setTabController,
    copyArtifactToClipboard: operations.copyArtifactToClipboard,
    openPictureInPicture: operations.openPictureInPicture,
    closePictureInPicture: operations.closePictureInPicture,
    startRecording: operations.startRecording,
    getTabAudioSource: operations.getTabAudioSource,
    getTabVideoSource: operations.getTabVideoSource,
    startRemoteFrames: operations.startRemoteFrames,
    stopRemoteFrames: operations.stopRemoteFrames,
    refreshRemoteFrame: operations.refreshRemoteFrame,
    stopRecording: operations.stopRecording,
    saveRecording: operations.saveRecording,
    automationStatus: operations.automationStatus,
    automationSnapshot: operations.automationSnapshot,
    automationClick: operations.automationClick,
    automationDrag: operations.automationDrag,
    automationContextMenu: operations.automationContextMenu,
    automationType: operations.automationType,
    automationFillCredential: operations.automationFillCredential,
    refreshPasskeyGuests: operations.refreshPasskeyGuests,
    fillPasswordForPerson: operations.fillPasswordForPerson,
    setAccountPrompts: operations.setAccountPrompts,
    subscribeSignInSignals: operations.subscribeSignInSignals,
    browserAccounts: browserSession.accounts,
    browserProfileKind: browserSession.profileKind,
    browserProfileCounts: browserSession.profileCounts,
    browserProfileDirectory: Effect.fn("PreviewManager.browserProfileDirectory")(function* (scope) {
      return yield* browserSession
        .directoryForScope(scope)
        .pipe(
          Effect.mapError(
            (cause) => new PreviewOperationError({ operation: "browserProfileDirectory", cause }),
          ),
        );
    }),
    subscribeAccountEvents: browserSession.onAccountEvent,
    automationUpload: operations.automationUpload,
    automationSelectOption: operations.automationSelectOption,
    automationPress: operations.automationPress,
    automationScroll: operations.automationScroll,
    automationEvaluate: operations.automationEvaluate,
    automationWaitFor: operations.automationWaitFor,
    automationWaitForDownload: operations.automationWaitForDownload,
    subscribeStateChanges: operations.subscribeStateChanges,
    subscribeVideoSourceChanges: operations.subscribeVideoSourceChanges,
    subscribePointerEvents: operations.subscribePointerEvents,
    subscribeNewTabRequests: operations.subscribeNewTabRequests,
    subscribeRecordingFrames: operations.subscribeRecordingFrames,
    subscribeRemoteFrames: operations.subscribeRemoteFrames,
  });
}).pipe(Effect.withSpan("PreviewManager.make"));

export const layer = Layer.effect(PreviewManager, make);
