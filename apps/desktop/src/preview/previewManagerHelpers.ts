import type {
  DesktopPreviewColorScheme,
  PreviewAccountPrompt,
  PreviewAutomationConsoleEntry,
  PreviewAutomationNetworkEntry,
  PreviewAutomationSnapshot,
  PreviewCredentialKind,
  PreviewDownload,
  PreviewDownloadApproval,
} from "@t3tools/contracts";
import { DesktopPreviewVideoSourceSchema } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type {
  PreviewOperationError,
  PreviewTabNotFoundError,
  PreviewWebContentsNotFoundError,
} from "./PreviewErrors.ts";

export const isDesktopPreviewVideoSource = Schema.is(DesktopPreviewVideoSourceSchema);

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
export const ZOOM_LEVELS: ReadonlyArray<number> = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0, 5.0,
];

/**
 * A short, actionable reason a screenshot could not be produced.
 */
export function describeScreenshotFailure(cause: unknown): string {
  void cause;
  return "The screenshot could not be captured; the rest of this snapshot is complete.";
}

export interface AutomationSnapshotPage {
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

export interface NavigationAttempt {
  readonly sequence: number;
  readonly url: string;
  readonly webContentsId: number | null;
  readonly mainFrameStarted: boolean;
  readonly mainFrameCommitted: boolean;
}

export type StageSnapshotSurface = <A, E, R>(
  capture: Effect.Effect<A, E, R>,
) => Effect.Effect<
  A,
  E | PreviewOperationError | PreviewTabNotFoundError | PreviewWebContentsNotFoundError,
  R
>;

export function describeNavigationLoadFailure(cause: unknown): {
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
 * a sibling preview tab.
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
  if (url === "" || url.toLowerCase() === "about:blank") return "blank-handoff";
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
 * Where a hidden blank window goes once its page sends it somewhere.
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
 * Verify that two semantic snapshots describe the same settled page state.
 */
export function isSameAutomationSnapshotPage(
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

export const FILLED_SECRET_MASK = "••••••••";

/**
 * Masks every saved password filled into a tab wherever it appears in a value
 * read back from that tab: raw, JSON-escaped, or percent/form-encoded.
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

export const DEFAULT_ZOOM_FACTOR = 1.0;
export const ZOOM_EPSILON = 0.001;
export const MAX_EVALUATION_BYTES = 64_000;
export const MAX_VISIBLE_TEXT_LENGTH = 20_000;
export const MAX_INTERACTIVE_ELEMENTS = 200;
export const MAX_SELECT_OPTIONS = 200;
export const MAX_AUTOMATION_SCREENSHOT_WIDTH = 1024;
export const AUTOMATION_SNAPSHOT_JPEG_QUALITY = 78;
export const RECORDING_FRAME_INTERVAL_MS = Math.ceil(1_000 / 12);
export const RECORDING_JPEG_QUALITY = 80;
export const PICTURE_IN_PICTURE_INITIAL_WIDTH = 480;
export const PICTURE_IN_PICTURE_INITIAL_HEIGHT = 320;
export const PICTURE_IN_PICTURE_MIN_WIDTH = 240;
export const PICTURE_IN_PICTURE_MIN_HEIGHT = 160;
export const PICTURE_IN_PICTURE_ASPECT_RATIO_EPSILON = 0.002;
export const DIAGNOSTIC_BUFFER_LIMIT = 200;
export const MAX_ARTIFACT_SITE_SLUG_LENGTH = 80;

/** Caller-side deadline for focus-taking input; the wait for the user must end before it. */
export interface AutomationInputOptions {
  readonly expiresAt?: number | undefined;
  readonly remoteUserInput?: true | undefined;
}

export const USER_INPUT_DEFERRAL_POLL_MS = 200;
export const APP_FOCUS_MARKER_ATTRIBUTE = "data-t3-last-user-focus";
export const AGENT_INPUT_WINDOW_MS = 1_500;
export const HELD_FILE_CHOOSER_TTL_MS = 5 * 60_000;
export const GUEST_CLICK_SURFACE_SETTLE_MS = 1_000;
export const AUTOMATION_FOREGROUND_IDLE_MS = 60_000;
export const AUTOMATION_FOREGROUND_LEASE_ID = "automation:foreground";
export const passkeyLeaseId = (webContentsId: number) => `passkeys:${webContentsId}`;

/** Playwright's frameLocator form split per frame. */
export const splitFrameLocator = (locator: string): string[] =>
  locator.split(/\s*>>\s*(?:internal:)?control=enter-frame\s*>>\s*/);

/** Input types a PIN or code may fill. */
export const CODE_CREDENTIAL_INPUT_TYPES = ["password", "text", "tel", "number", "search"] as const;
/** Where a protected username may go. */
export const USERNAME_CREDENTIAL_INPUT_TYPES = ["text", "email"] as const;

export type EditTargetRule = "any" | PreviewCredentialKind;

export const AGENT_CURSOR_MOVE_MS = 160;
export const AGENT_CURSOR_CLICK_LEAD_MS = 40;
export const AGENT_DRAG_STEP_MS = 16;
export const AGENT_DRAG_DEFAULT_STEPS = 8;

export const DRAG_BUTTON_CODE: Record<"left" | "middle" | "right", number> = {
  left: 0,
  middle: 1,
  right: 2,
};

export const DRAG_BUTTON_MASK: Record<"left" | "middle" | "right", number> = {
  left: 1,
  right: 2,
  middle: 4,
};

/**
 * Expand ordered path vertices into interpolated drag move coordinates.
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

export const AUTOMATION_SNAPSHOT_RETRY_MS = 50;
export const AUTOMATION_SNAPSHOT_RETRIES = 2;
export const AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS = 1_000;
export const AUTOMATION_SNAPSHOT_STAGE_TIMEOUT = "1 second";
export const AUTOMATION_SNAPSHOT_PRESENTATION_TIMEOUT = "1 second";
export const AUTOMATION_SNAPSHOT_SCREENCAST_TIMEOUT = "2 seconds";
