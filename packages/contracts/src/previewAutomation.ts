import { PreviewAccountLinkInput, PreviewAccountSignOutInput } from "./previewAccounts.ts";
import { Schema } from "effect";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  PREVIEW_VIEWPORT_MAX_AREA,
  PreviewAgentPointer,
  PreviewContextMenuCommand,
  PreviewContextMenuTarget,
  PreviewPressKey,
  PreviewRemoteFrameDemand,
  PreviewMediaDemand,
  PreviewRenderedViewportSize,
  PreviewRemoteSavedLogins,
  PreviewTabAudioTarget,
  PreviewTabController,
  PreviewTabId,
  PreviewViewportPresetId,
  PreviewViewportSetting,
  PreviewViewportSize,
} from "./preview.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const BoundedUrl = Schema.String.check(Schema.isTrimmed())
  .check(Schema.isNonEmpty())
  .check(Schema.isMaxLength(2048));
const URL_GUIDANCE =
  "Absolute http(s) URL or a schemeless host such as t3.chat or localhost:5173. Schemeless public hosts use https; loopback hosts use http.";
const OptionalTimeoutMs = Schema.optional(
  Schema.Int.check(Schema.isGreaterThan(0))
    .check(Schema.isLessThanOrEqualTo(60_000))
    .annotate({ description: "Maximum wait in milliseconds. Defaults to 15000; maximum 60000." }),
).annotate({ description: "Maximum wait in milliseconds. Defaults to 15000; maximum 60000." });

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

const PreviewAutomationTabTargetFields = {
  tabId: Schema.optional(
    PreviewTabId.annotate({
      description:
        "Exact collaborative browser tab to target. Omit to use this agent session's current tab. Do not pass tab IDs from other custom agents; those are rejected.",
    }),
  ).annotate({
    description:
      "Exact collaborative browser tab to target. Omit to use this agent session's current tab. Do not pass tab IDs from other custom agents; those are rejected.",
  }),
};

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

const PreviewDownloadList = Schema.Array(PreviewDownload);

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
   * Filled by the server for the selected tab. "user" means the person has
   * taken it over: page actions on it are refused until `userControlUntil`
   * (status and snapshot still work). See the tab summary fields.
   */
  controller: Schema.optional(PreviewTabController),
  userControlUntil: Schema.optional(Schema.String),
});
export type PreviewAutomationStatus = typeof PreviewAutomationStatus.Type;

const PreviewAutomationOpenReuseArguments = Schema.Struct({
  tabId: PreviewTabId,
  url: BoundedUrl,
  open: Schema.optional(Schema.Boolean),
});

const PreviewAutomationOpenNewArguments = Schema.Struct({
  url: BoundedUrl,
  reuseExistingTab: Schema.Literal(false),
  open: Schema.optional(Schema.Boolean),
});

export const PreviewAutomationOpenTabMatch = Schema.Struct({
  tabId: PreviewTabId,
  url: BoundedUrl,
  title: Schema.String,
  loading: Schema.Boolean,
  activeForUser: Schema.Boolean,
  currentForAgent: Schema.Boolean,
  reuseCall: Schema.Struct({
    tool: Schema.Literal("preview_open"),
    arguments: PreviewAutomationOpenReuseArguments,
  }),
});
export type PreviewAutomationOpenTabMatch = typeof PreviewAutomationOpenTabMatch.Type;

const PreviewAutomationOpenSelectionRequired = Schema.Struct({
  outcome: Schema.Literal("selection-required"),
  requestedUrl: BoundedUrl,
  domain: TrimmedNonEmptyString,
  matchingTabs: Schema.Array(PreviewAutomationOpenTabMatch),
  newTabCall: Schema.Struct({
    tool: Schema.Literal("preview_open"),
    arguments: PreviewAutomationOpenNewArguments,
  }),
  message: Schema.String,
});

const PreviewAutomationOpenCreated = Schema.Struct({
  outcome: Schema.Literal("created"),
  tabId: PreviewTabId,
  status: PreviewAutomationStatus,
  message: Schema.String,
  cleanup: Schema.Struct({
    tool: Schema.Literal("preview_close"),
    arguments: Schema.Struct({ tabId: PreviewTabId }),
  }),
});

const PreviewAutomationOpenReused = Schema.Struct({
  outcome: Schema.Literal("reused"),
  tabId: PreviewTabId,
  status: PreviewAutomationStatus,
  message: Schema.String,
});

/**
 * Current hosts return an explicit lifecycle outcome. PreviewAutomationStatus
 * remains in the union so a newly updated server can still decode responses
 * from desktop hosts that predate tab lifecycle reporting.
 */
export const PreviewAutomationOpenResult = Schema.Union([
  PreviewAutomationOpenSelectionRequired,
  PreviewAutomationOpenCreated,
  PreviewAutomationOpenReused,
  PreviewAutomationStatus,
]);
export type PreviewAutomationOpenResult = typeof PreviewAutomationOpenResult.Type;

export const PreviewAutomationOpenInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  url: Schema.optional(BoundedUrl).annotate({
    description: `Optional initial page URL. ${URL_GUIDANCE} Omit to open a blank tab.`,
  }),
  open: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Whether to open the thread-bound inline preview for the human. Defaults to true; set false for background-only automation.",
    }),
  ),
  show: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Deprecated alias for open. Whether to reveal the thread-bound inline preview to the human.",
    }),
  ),
  reuseExistingTab: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Reuse tabId when supplied, otherwise this agent session's current tab. Defaults to true; set false to create a new tab.",
    }),
  ),
})
  .check(
    Schema.makeFilter(
      (input) =>
        !(input.tabId !== undefined && input.reuseExistingTab === false) ||
        "tabId cannot be combined with reuseExistingTab=false.",
    ),
  )
  .annotate({
    description:
      "Opens the collaborative browser for the current thread. Use preview_navigate afterward when readiness waiting matters.",
  });
export type PreviewAutomationOpenInput = typeof PreviewAutomationOpenInput.Type;

export const PreviewAutomationCloseInput = Schema.Struct({
  tabId: Schema.String.check(Schema.isTrimmed())
    .check(
      Schema.isNonEmpty({
        description:
          "Exact collaborative browser tab to close. It must belong to the current thread; any agent/provider in that thread may close it when it is stale or no longer needed.",
      }),
    )
    .check(Schema.isMaxLength(128)),
}).annotate({
  description: "Closes one explicitly identified collaborative browser tab.",
});
export type PreviewAutomationCloseInput = typeof PreviewAutomationCloseInput.Type;

export const PreviewAutomationCloseResult = Schema.Struct({
  closedTabId: PreviewTabId,
  /** The surviving active tab, including a blank replacement, or null. */
  tabId: Schema.NullOr(PreviewTabId),
  replacementCreated: Schema.Boolean,
  message: Schema.String,
});
export type PreviewAutomationCloseResult = typeof PreviewAutomationCloseResult.Type;

export const BrowserNavigationTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("url").annotate({
      description: "Selects direct URL navigation.",
    }),
    url: BoundedUrl.annotate({
      description: `Direct website URL. ${URL_GUIDANCE}`,
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("environment-port").annotate({
      description: "Selects a dev-server port relative to the current execution environment.",
    }),
    port: Schema.Int.check(Schema.isGreaterThan(0))
      .check(Schema.isLessThan(65_536))
      .annotate({ description: "Dev-server TCP port inside the current environment." }),
    protocol: Schema.optional(
      Schema.Literals(["http", "https"]).annotate({
        description: "Dev-server protocol. Defaults to http.",
      }),
    ),
    path: Schema.optional(
      Schema.String.annotate({
        description: "Optional path, query, and fragment, for example /settings?tab=account.",
      }),
    ),
  }),
]);
export type BrowserNavigationTarget = typeof BrowserNavigationTarget.Type;

export const PreviewAutomationNavigateInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  url: Schema.optional(BoundedUrl).annotate({
    description: `Website URL. ${URL_GUIDANCE} Use this for public pages and directly reachable URLs.`,
  }),
  target: Schema.optional(
    BrowserNavigationTarget.annotate({
      description:
        "Environment-relative target. Prefer {kind:'environment-port',port:5173} for a dev server in the current environment.",
    }),
  ).annotate({
    description:
      "Environment-relative target. Prefer {kind:'environment-port',port:5173} for a dev server in the current environment.",
  }),
  readiness: Schema.optional(
    Schema.Literals(["load", "domContentLoaded", "none"]).annotate({
      description:
        "Readiness milestone before returning. 'load' waits for loading to stop (default), 'domContentLoaded' waits for an interactive document, and 'none' returns immediately.",
    }),
  ).annotate({
    description:
      "Readiness milestone before returning. 'load' is the default; use 'none' only when a later wait call will verify the page.",
  }),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter(
      (input) =>
        Number(input.url !== undefined) + Number(input.target !== undefined) === 1 ||
        "Provide exactly one of url or target.",
    ),
  )
  .annotate({
    description:
      "Navigates the active browser tab. Provide exactly one of url or target; for most public pages use url.",
  });
export type PreviewAutomationNavigateInput = typeof PreviewAutomationNavigateInput.Type;

export const PreviewAutomationResizeInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  mode: Schema.Literals(["fill", "freeform", "preset"]).annotate({
    description:
      "Viewport mode: fill follows the preview panel, freeform uses exact independently resizable dimensions, and preset uses a named device size.",
  }),
  preset: Schema.optional(
    PreviewViewportPresetId.annotate({
      description: "Named viewport from Chrome DevTools' standard device catalog.",
    }),
  ).annotate({
    description: "Named device size. Required only when mode is preset.",
  }),
  width: Schema.optional(
    PreviewViewportSize.fields.width.annotate({
      description: "Freeform viewport width in CSS pixels. Required only in freeform mode.",
    }),
  ).annotate({
    description: "Freeform viewport width in CSS pixels. Required only in freeform mode.",
  }),
  height: Schema.optional(
    PreviewViewportSize.fields.height.annotate({
      description: "Freeform viewport height in CSS pixels. Required only in freeform mode.",
    }),
  ).annotate({
    description: "Freeform viewport height in CSS pixels. Required only in freeform mode.",
  }),
  orientation: Schema.optional(
    Schema.Literals(["portrait", "landscape"]).annotate({
      description:
        "Orientation for a fixed device preset. Defaults to the preset's native orientation.",
    }),
  ).annotate({
    description:
      "Orientation for a named device preset. It is not accepted in fill or freeform mode.",
  }),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter((input) => {
      const hasPreset = input.preset !== undefined;
      const hasWidth = input.width !== undefined;
      const hasHeight = input.height !== undefined;
      if (hasWidth !== hasHeight) return "Custom dimensions require both width and height.";
      if (input.mode === "fill") {
        return !hasPreset && !hasWidth && input.orientation === undefined
          ? true
          : "Fill mode does not accept a preset, dimensions, or orientation.";
      }
      if (input.mode === "freeform") {
        if (!hasWidth || !hasHeight || hasPreset || input.orientation !== undefined) {
          return "Freeform mode requires width and height and does not accept a preset or orientation.";
        }
      } else if (!hasPreset || hasWidth || hasHeight) {
        return "Preset mode requires a preset and does not accept custom dimensions.";
      }
      if (hasWidth && hasHeight && input.width! * input.height! > PREVIEW_VIEWPORT_MAX_AREA) {
        return `Custom viewport area must not exceed ${PREVIEW_VIEWPORT_MAX_AREA} pixels.`;
      }
      return true;
    }),
  )
  .annotate({
    description:
      "Sets the active browser tab to fill-panel, independently resizable freeform, or named device-preset sizing.",
  });
export type PreviewAutomationResizeInput = typeof PreviewAutomationResizeInput.Type;

export const PreviewAutomationResizeResult = Schema.Struct({
  tabId: PreviewTabId,
  setting: PreviewViewportSetting,
  viewport: PreviewRenderedViewportSize,
});
export type PreviewAutomationResizeResult = typeof PreviewAutomationResizeResult.Type;

/** Mirrors DesktopPreviewColorScheme; declared here to keep this module free of ipc.ts imports. */
export const PreviewAutomationColorScheme = Schema.Literals(["system", "light", "dark"]);
export type PreviewAutomationColorScheme = typeof PreviewAutomationColorScheme.Type;

export const PreviewAutomationSetColorSchemeInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  colorScheme: PreviewAutomationColorScheme.annotate({
    description:
      "Emulated prefers-color-scheme for the page: light, dark, or system to follow the OS appearance.",
  }),
}).annotate({
  description:
    "Emulates prefers-color-scheme in the active browser tab without changing the OS or app theme.",
});
export type PreviewAutomationSetColorSchemeInput = typeof PreviewAutomationSetColorSchemeInput.Type;

export const PreviewAutomationSetColorSchemeResult = Schema.Struct({
  tabId: PreviewTabId,
  colorScheme: PreviewAutomationColorScheme,
});
export type PreviewAutomationSetColorSchemeResult =
  typeof PreviewAutomationSetColorSchemeResult.Type;

const Locator = TrimmedNonEmptyString.annotate({
  description:
    "Playwright selector, preferably role/text based, for example role=button[name='Send'] or text=Continue. Use snapshot first to inspect the page.",
});

const LegacySelector = TrimmedNonEmptyString.annotate({
  description:
    "Legacy CSS selector such as button[type='submit']. Prefer locator for resilient role/text targeting.",
});

export const PreviewAutomationClickInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  selector: Schema.optional(LegacySelector).annotate({
    description:
      "Legacy CSS selector such as button[type='submit']. Prefer locator for resilient role/text targeting.",
  }),
  locator: Schema.optional(Locator).annotate({
    description:
      "Playwright selector, preferably role/text based, for example role=button[name='Send'] or text=Continue. Use snapshot first to inspect the page.",
  }),
  x: Schema.optional(
    Schema.Finite.annotate({
      description: "Viewport-relative X coordinate in CSS pixels. Must be paired with y.",
    }),
  ),
  y: Schema.optional(
    Schema.Finite.annotate({
      description: "Viewport-relative Y coordinate in CSS pixels. Must be paired with x.",
    }),
  ),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter((input) => {
      const selectorModes =
        Number(input.selector !== undefined) + Number(input.locator !== undefined);
      const hasX = input.x !== undefined;
      const hasY = input.y !== undefined;
      if (hasX !== hasY) return "Coordinates require both x and y.";
      const coordinateModes = hasX && hasY ? 1 : 0;
      return selectorModes + coordinateModes === 1 || "Provide exactly one click target.";
    }),
  )
  .annotate({
    description:
      "Clicks one target. Provide exactly one of locator, selector, or the x/y coordinate pair.",
  });
export type PreviewAutomationClickInput = typeof PreviewAutomationClickInput.Type;

/** One viewport CSS-pixel coordinate along a drag path. */
export const PreviewAutomationDragPoint = Schema.Struct({
  x: Schema.Finite.annotate({
    description: "Viewport-relative X coordinate in CSS pixels.",
  }),
  y: Schema.Finite.annotate({
    description: "Viewport-relative Y coordinate in CSS pixels.",
  }),
});
export type PreviewAutomationDragPoint = typeof PreviewAutomationDragPoint.Type;

/** Default interpolation steps inserted between consecutive path vertices. */
export const PREVIEW_AUTOMATION_DRAG_DEFAULT_STEPS = 8;

export const PreviewAutomationDragInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  from: Schema.optional(PreviewAutomationDragPoint).annotate({
    description:
      "Start point in viewport CSS pixels. Provide with to for a straight click-and-drag; omit when using path.",
  }),
  to: Schema.optional(PreviewAutomationDragPoint).annotate({
    description:
      "End point in viewport CSS pixels. Provide with from for a straight click-and-drag; omit when using path.",
  }),
  path: Schema.optional(
    Schema.Array(PreviewAutomationDragPoint).check(Schema.isMinLength(2)),
  ).annotate({
    description:
      "Ordered viewport CSS-pixel points for a freeform stroke, at least two. The button is pressed at the first point, dragged through the rest, and released at the last. Use instead of from/to.",
  }),
  steps: Schema.optional(
    Schema.Int.check(Schema.isGreaterThan(0)).check(Schema.isLessThanOrEqualTo(64)).annotate({
      description:
        "Interpolated moves inserted between each pair of path vertices so canvases sample a continuous stroke. Defaults to 8; maximum 64.",
    }),
  ).annotate({
    description:
      "Interpolated moves inserted between each pair of path vertices so canvases sample a continuous stroke. Defaults to 8; maximum 64.",
  }),
  holdMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
      .check(Schema.isLessThanOrEqualTo(5_000))
      .annotate({
        description:
          "Pause in milliseconds to hold the button down at the final point before release. Defaults to 0; maximum 5000.",
      }),
  ).annotate({
    description:
      "Pause in milliseconds to hold the button down at the final point before release. Defaults to 0; maximum 5000.",
  }),
  button: Schema.optional(
    Schema.Literals(["left", "middle", "right"]).annotate({
      description: "Mouse button held during the drag. Defaults to left.",
    }),
  ).annotate({
    description: "Mouse button held during the drag. Defaults to left.",
  }),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter((input) => {
      const hasFrom = input.from !== undefined;
      const hasTo = input.to !== undefined;
      const hasPath = input.path !== undefined;
      if (hasPath) {
        if (hasFrom || hasTo) return "Provide either from/to or path, not both.";
        return input.path!.length >= 2 || "path must contain at least two points.";
      }
      if (hasFrom !== hasTo) return "from and to must be provided together.";
      if (!hasFrom) return "Provide from and to, or a multi-point path.";
      return true;
    }),
  )
  .annotate({
    description:
      "Drags trusted pointer events across a path. Provide from and to for a straight drag, or path for a freeform stroke.",
  });
export type PreviewAutomationDragInput = typeof PreviewAutomationDragInput.Type;

/**
 * Remote-viewer context menu. With `x`/`y` it right-clicks the guest and
 * returns what Chromium would have put in its menu instead of popping a
 * native menu on the host, where nobody watching the mirror could see it.
 * With `command` it runs one of the menu's editing commands.
 */
export const PreviewAutomationContextMenuInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  x: Schema.optional(Schema.Finite),
  y: Schema.optional(Schema.Finite),
  command: Schema.optional(PreviewContextMenuCommand),
}).check(
  Schema.makeFilter((input) => {
    const hasPoint = input.x !== undefined && input.y !== undefined;
    if (input.command !== undefined) return !hasPoint || "Provide a point or a command, not both.";
    return hasPoint || "Provide x and y, or a command.";
  }),
);
export type PreviewAutomationContextMenuInput = typeof PreviewAutomationContextMenuInput.Type;

/** `menu` is null when the page handled the right-click itself (its own menu is in the frame). */
export const PreviewAutomationContextMenuResult = Schema.Struct({
  menu: Schema.NullOr(PreviewContextMenuTarget),
});
export type PreviewAutomationContextMenuResult = typeof PreviewAutomationContextMenuResult.Type;

export const PreviewAutomationTypeInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  text: Schema.String.annotate({ description: "Literal text to insert." }),
  selector: Schema.optional(LegacySelector).annotate({
    description: "Legacy CSS selector for the input. Prefer locator.",
  }),
  locator: Schema.optional(Locator).annotate({
    description:
      "Playwright selector for the input, for example role=textbox[name='Message'] or textarea[placeholder*='Message'].",
  }),
  x: Schema.optional(
    Schema.Finite.annotate({
      description: "Viewport-relative X coordinate in CSS pixels. Must be paired with y.",
    }),
  ),
  y: Schema.optional(
    Schema.Finite.annotate({
      description: "Viewport-relative Y coordinate in CSS pixels. Must be paired with x.",
    }),
  ),
  clear: Schema.optional(
    Schema.Boolean.annotate({
      description: "Clear the existing input value before inserting text. Defaults to false.",
    }),
  ),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter((input) => {
      const selectorModes =
        Number(input.selector !== undefined) + Number(input.locator !== undefined);
      const hasX = input.x !== undefined;
      const hasY = input.y !== undefined;
      if (hasX !== hasY) return "Coordinates require both x and y.";
      const coordinateModes = hasX && hasY ? 1 : 0;
      return selectorModes + coordinateModes <= 1 || "Provide at most one type target.";
    }),
  )
  .annotate({
    description:
      "Types into locator/selector, a coordinate-selected field, or the currently focused element when no target is provided.",
  });
export type PreviewAutomationTypeInput = typeof PreviewAutomationTypeInput.Type;

export const PreviewCredentialId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).annotate({
  description: "Opaque ID returned by preview_credentials for the active website origin.",
});
export type PreviewCredentialId = typeof PreviewCredentialId.Type;

/**
 * `password` fills only `<input type="password">`. `code` is a PIN or similar
 * short secret, which sites also collect in plain text, tel, number, or search
 * boxes, so it may fill those too. `username` is an account name the person
 * chose to protect: it fills text and email boxes, and the agent never sees it.
 * Entries saved without a kind are passwords.
 */
export const PreviewCredentialKind = Schema.Literals(["password", "code", "username"]).annotate({
  description:
    "password fills only password inputs; code (a PIN or similar) also fills text, tel, number, and search inputs; username (an account name the person protected) fills text and email inputs. Absent means password.",
});
export type PreviewCredentialKind = typeof PreviewCredentialKind.Type;

export const PreviewCredentialSummary = Schema.Struct({
  id: PreviewCredentialId,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  origin: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  kind: Schema.optionalKey(PreviewCredentialKind),
  username: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
  /** Held in memory for one sign-in: never written to disk, gone within the hour. */
  ephemeral: Schema.optionalKey(Schema.Boolean),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type PreviewCredentialSummary = typeof PreviewCredentialSummary.Type;

/** Adds a saved password, or edits one when `id` is set. */
export const PreviewCredentialSaveInput = Schema.Struct({
  id: Schema.optionalKey(PreviewCredentialId),
  label: Schema.String.check(Schema.isTrimmed())
    .check(Schema.isNonEmpty())
    .check(Schema.isMaxLength(128)),
  origin: Schema.String.check(Schema.isTrimmed())
    .check(Schema.isNonEmpty())
    .check(Schema.isMaxLength(2048)),
  /** Omitted keeps an edited entry's kind; a new entry defaults to `password`. */
  kind: Schema.optionalKey(PreviewCredentialKind),
  username: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  /** Omitted when editing an existing entry keeps its saved password. */
  secret: Schema.optionalKey(
    Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(4096)),
  ),
  /** Use for one sign-in without saving: never written to disk. */
  ephemeral: Schema.optionalKey(Schema.Boolean),
});
export type PreviewCredentialSaveInput = typeof PreviewCredentialSaveInput.Type;

/** A passkey Solla holds, without its key: that never leaves the desktop. */
export const PreviewPasskeySummary = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  /** The domain it was made for, such as `example.com`. */
  rpId: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  userName: Schema.optionalKey(Schema.String),
  userDisplayName: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
});
export type PreviewPasskeySummary = typeof PreviewPasskeySummary.Type;

export const PreviewPasskeysSnapshot = Schema.Struct({
  /** Sites where the browser may create and use passkeys Solla holds. */
  sites: Schema.Array(Schema.String),
  passkeys: Schema.Array(PreviewPasskeySummary),
});
export type PreviewPasskeysSnapshot = typeof PreviewPasskeysSnapshot.Type;

export const PreviewPasskeySiteInput = Schema.Struct({
  site: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  enabled: Schema.Boolean,
});
export type PreviewPasskeySiteInput = typeof PreviewPasskeySiteInput.Type;

export const PreviewPasskeyRemoveInput = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
});
export type PreviewPasskeyRemoveInput = typeof PreviewPasskeyRemoveInput.Type;

export const PreviewCredentialRemoveInput = Schema.Struct({
  id: PreviewCredentialId,
});
export type PreviewCredentialRemoveInput = typeof PreviewCredentialRemoveInput.Type;

export const PreviewAutomationCredentialRequestInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  kind: Schema.optional(
    Schema.Literals(["password", "code", "username", "person", "passkey"]),
  ).annotate({
    description:
      "password (the default) asks for a username and password; username asks only for the account name, for a site that asks for it on a page of its own before the password; code asks for a PIN or one-time code; passkey asks to turn on passkeys Solla holds for this site, when it wants a passkey; person asks them to finish on the page themselves, for single sign-on, a phone approval, or anything with nothing to type. Google sign-in pages always use person.",
  }),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)).annotate({
    description:
      "One sentence the person reads on the card: what you are signing in to and why. Never include a secret.",
  }),
  usernameHint: Schema.optional(Schema.String.check(Schema.isMaxLength(512))).annotate({
    description: "Username to prefill when you already know which account is wanted.",
  }),
  retryAfterFailure: Schema.optional(Schema.Boolean).annotate({
    description:
      "Set when the site rejected a saved credential, so the person is asked again instead of being told one is already saved.",
  }),
});
export type PreviewAutomationCredentialRequestInput =
  typeof PreviewAutomationCredentialRequestInput.Type;

export const PreviewAutomationCredentialListInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
}).annotate({
  description:
    "Lists saved credential labels that exactly match the active tab origin. Secrets are never returned.",
});
export type PreviewAutomationCredentialListInput = typeof PreviewAutomationCredentialListInput.Type;

export const PreviewAutomationCredentialListResult = Schema.Struct({
  credentials: Schema.Array(PreviewCredentialSummary),
});
export type PreviewAutomationCredentialListResult =
  typeof PreviewAutomationCredentialListResult.Type;

export const PreviewAutomationCredentialFillInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  credentialId: Schema.String.annotate({
    description: "Opaque ID returned by preview_credentials for the active website origin.",
  })
    .check(Schema.isTrimmed())
    .check(Schema.isNonEmpty())
    .check(Schema.isMaxLength(128)),
  selector: Schema.optional(LegacySelector).annotate({
    description: "Legacy CSS selector for the field. Prefer locator.",
  }),
  locator: Schema.optional(Locator).annotate({
    description:
      "Playwright selector for the field, for example role=textbox[name='Password']. Fields inside a same-origin iframe are found too, or address one with iframe#pay >> internal:control=enter-frame >> #pin.",
  }),
  x: Schema.optional(
    Schema.Finite.annotate({
      description: "Viewport-relative X coordinate in CSS pixels. Must be paired with y.",
    }),
  ),
  y: Schema.optional(
    Schema.Finite.annotate({
      description: "Viewport-relative Y coordinate in CSS pixels. Must be paired with x.",
    }),
  ),
  clear: Schema.optional(
    Schema.Boolean.annotate({
      description: "Replace the existing field value. Defaults to true.",
    }),
  ),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter((input) => {
      const selectorModes =
        Number(input.selector !== undefined) + Number(input.locator !== undefined);
      const hasX = input.x !== undefined;
      const hasY = input.y !== undefined;
      if (hasX !== hasY) return "Coordinates require both x and y.";
      return selectorModes + (hasX && hasY ? 1 : 0) <= 1 || "Provide at most one fill target.";
    }),
  )
  .annotate({
    description:
      "Fills one field from OS-encrypted desktop storage without sending its secret through the server or tool call: a password input for a password entry, a single-line text, tel, number, search, or password input for a PIN or code entry, or a text or email input for a protected username.",
  });
export type PreviewAutomationCredentialFillInput = typeof PreviewAutomationCredentialFillInput.Type;

export const PreviewAutomationCredentialFillResult = Schema.Struct({
  credentialId: PreviewCredentialId,
  label: TrimmedNonEmptyString,
  origin: TrimmedNonEmptyString,
});
export type PreviewAutomationCredentialFillResult =
  typeof PreviewAutomationCredentialFillResult.Type;

const LocalUploadPath = Schema.String.check(Schema.isTrimmed())
  .check(Schema.isNonEmpty({ description: "Absolute local path to an existing file." }))
  .check(Schema.isMaxLength(4096))
  .annotate({
    description:
      "Absolute path to a file on the browser host. The desktop validates that each path exists and is a regular file before exposing it to the page.",
  });

export const PreviewAutomationUploadInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  paths: Schema.Array(LocalUploadPath)
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(20))
    .annotate({
      description: "One to twenty absolute local file paths to attach to the page file input.",
    }),
  selector: Schema.optional(LegacySelector).annotate({
    description:
      "Legacy CSS selector for an input[type=file]. Omit both selector and locator to use the first file input in the page.",
  }),
  locator: Schema.optional(Locator).annotate({
    description:
      "Playwright locator for an input[type=file]. Omit both selector and locator to use the first file input in the page.",
  }),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter(
      (input) =>
        !(input.selector !== undefined && input.locator !== undefined) ||
        "Provide at most one of selector or locator.",
    ),
  )
  .annotate({
    description:
      "Assigns local files directly to a page file input without opening the operating-system picker.",
  });
export type PreviewAutomationUploadInput = typeof PreviewAutomationUploadInput.Type;

export const PreviewAutomationUploadResult = Schema.Struct({
  fileCount: Schema.Int.check(Schema.isGreaterThan(0)),
  fileNames: Schema.Array(Schema.String),
});
export type PreviewAutomationUploadResult = typeof PreviewAutomationUploadResult.Type;

/**
 * Choosing from a `<select>`.
 *
 * Choosing by value/label/index sets the selection and fires the page's own
 * `input` and `change` handlers in one step, without opening the list.
 */
export const PreviewAutomationSelectOptionInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  selector: Schema.optional(LegacySelector).annotate({
    description: "Legacy CSS selector for the <select>. Prefer locator.",
  }),
  locator: Schema.optional(Locator).annotate({
    description:
      "Playwright selector for the <select>, for example role=combobox[name='Fruit'] or #country.",
  }),
  value: Schema.optional(
    Schema.String.check(Schema.isMaxLength(1024)).annotate({
      description: "Choose the option whose value attribute equals this.",
    }),
  ),
  label: Schema.optional(
    Schema.String.check(Schema.isMaxLength(1024)).annotate({
      description: "Choose the option whose visible text equals this.",
    }),
  ),
  index: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Choose the option at this zero-based position.",
    }),
  ),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter(
      (input) =>
        !(input.selector !== undefined && input.locator !== undefined) ||
        "Provide at most one of selector or locator.",
    ),
  )
  .check(
    Schema.makeFilter(
      (input) =>
        [input.value, input.label, input.index].filter((choice) => choice !== undefined).length ===
          1 || "Provide exactly one of value, label, or index.",
    ),
  )
  .annotate({
    description:
      "Selects an option in a <select> and fires the page's change handlers, without opening the native dropdown.",
  });
export type PreviewAutomationSelectOptionInput = typeof PreviewAutomationSelectOptionInput.Type;

export const PreviewAutomationSelectOptionResult = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  index: Schema.Int,
});
export type PreviewAutomationSelectOptionResult = typeof PreviewAutomationSelectOptionResult.Type;

export const PreviewAutomationPressInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  key: PreviewPressKey.annotateKey({
    description:
      "Keyboard key name such as Enter, Escape, Tab, ArrowDown, Backspace, Space, or a single character.",
  }),
  modifiers: Schema.optional(
    Schema.Array(Schema.Literals(["Alt", "Control", "Meta", "Shift"])).annotate({
      description: "Modifier keys held while pressing key.",
    }),
  ),
}).annotate({ description: "Presses one keyboard key in the active browser tab." });
export type PreviewAutomationPressInput = typeof PreviewAutomationPressInput.Type;

export const PreviewAutomationScrollInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  deltaX: Schema.optional(
    Schema.Finite.annotate({
      description: "Horizontal scroll delta in CSS pixels. Positive scrolls right. Defaults to 0.",
    }),
  ),
  deltaY: Schema.optional(
    Schema.Finite.annotate({
      description: "Vertical scroll delta in CSS pixels. Positive scrolls down. Defaults to 0.",
    }),
  ),
  selector: Schema.optional(LegacySelector).annotate({
    description: "Legacy CSS selector for a scrollable container. Omit to scroll the viewport.",
  }),
  locator: Schema.optional(Locator).annotate({
    description: "Playwright selector for a scrollable container. Omit to scroll the viewport.",
  }),
  x: Schema.optional(
    Schema.Finite.annotate({
      description:
        "Viewport-relative X coordinate in CSS pixels. Scrolls whatever sits under the point, as a mouse wheel would. Must be paired with y.",
    }),
  ),
  y: Schema.optional(
    Schema.Finite.annotate({
      description:
        "Viewport-relative Y coordinate in CSS pixels. Scrolls whatever sits under the point, as a mouse wheel would. Must be paired with x.",
    }),
  ),
})
  .check(
    Schema.makeFilter((input) => {
      const targets =
        Number(input.selector !== undefined) +
        Number(input.locator !== undefined) +
        Number(input.x !== undefined || input.y !== undefined);
      if (targets > 1) return "Provide at most one of selector, locator, or the x/y pair.";
      if ((input.x === undefined) !== (input.y === undefined)) {
        return "Coordinates require both x and y.";
      }
      return (
        input.deltaX !== undefined || input.deltaY !== undefined || "Provide deltaX or deltaY."
      );
    }),
  )
  .annotate({
    description:
      "Scrolls the viewport, a locator/selector container, or whatever sits under the x/y point. Provide deltaX, deltaY, or both.",
  });
export type PreviewAutomationScrollInput = typeof PreviewAutomationScrollInput.Type;

export const PreviewAutomationEvaluateInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  expression: Schema.String.check(Schema.isTrimmed())
    .check(
      Schema.isNonEmpty({
        description:
          "JavaScript expression evaluated in the page's main frame, for example document.title or (() => ({href: location.href}))().",
      }),
    )
    .check(Schema.isMaxLength(64_000))
    .annotateKey({
      description:
        "JavaScript expression evaluated in the page's main frame, for example document.title or (() => ({href: location.href}))().",
    }),
  awaitPromise: Schema.optional(
    Schema.Boolean.annotate({ description: "Await a returned Promise. Defaults to true." }),
  ),
  returnByValue: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Serialize and return the value instead of a remote object reference. Defaults to true.",
    }),
  ),
  saveTo: Schema.optional(
    Schema.String.check(Schema.isTrimmed())
      .check(Schema.isNonEmpty())
      .check(Schema.isMaxLength(4_096))
      .annotate({
        description:
          "Absolute path of a file to write the result to, instead of returning it. A data: URL (canvas.toDataURL(), or a Blob read with FileReader) is written as its decoded bytes, any other string as text, anything else as JSON. Up to 32 MB, in the chat's project folder, its agent folder, or the temp folder; missing folders are created and an existing file is replaced.",
      }),
  ),
}).annotate({
  description:
    "Evaluates JavaScript in the page. Prefer snapshot and semantic actions; use evaluate for inspection or unsupported interactions.",
});

/** The largest result `preview_evaluate` writes to a file with `saveTo`. */
export const PREVIEW_EVALUATE_SAVE_MAX_BYTES = 32 * 1024 * 1024;
export type PreviewAutomationEvaluateInput = typeof PreviewAutomationEvaluateInput.Type;

export const PreviewAutomationWaitForInput = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  selector: Schema.optional(LegacySelector).annotate({
    description: "Legacy CSS selector that must match an element. Prefer locator.",
  }),
  locator: Schema.optional(Locator).annotate({
    description:
      "Playwright selector that must match an element, for example role=button[name='Send'].",
  }),
  text: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Case-sensitive substring that must appear in visible document text.",
    }),
  ).annotate({
    description: "Case-sensitive substring that must appear in visible document text.",
  }),
  urlIncludes: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Substring that must appear in the current absolute URL.",
    }),
  ).annotate({ description: "Substring that must appear in the current absolute URL." }),
  timeoutMs: OptionalTimeoutMs,
})
  .check(
    Schema.makeFilter((input) => {
      if (input.selector !== undefined && input.locator !== undefined) {
        return "Provide at most one of selector or locator.";
      }
      return (
        input.selector !== undefined ||
        input.locator !== undefined ||
        input.text !== undefined ||
        input.urlIncludes !== undefined ||
        "Provide at least one wait condition."
      );
    }),
  )
  .annotate({
    description:
      "Waits until all provided conditions match. Use after click/type when the page changes asynchronously.",
  });
export type PreviewAutomationWaitForInput = typeof PreviewAutomationWaitForInput.Type;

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

/** One change to the desktop's saved passwords, asked for by a settings screen. */
export const PreviewCredentialVaultCommand = Schema.Union([
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({ action: Schema.Literal("save"), credential: PreviewCredentialSaveInput }),
  Schema.Struct({ action: Schema.Literal("remove"), id: PreviewCredentialId }),
  Schema.Struct({
    action: Schema.Literal("accountsSnapshot"),
    refresh: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("accountsSignOut"),
    signOut: PreviewAccountSignOutInput,
  }),
  Schema.Struct({ action: Schema.Literal("accountsLink"), link: PreviewAccountLinkInput }),
  Schema.Struct({ action: Schema.Literal("passkeysSnapshot") }),
  Schema.Struct({ action: Schema.Literal("passkeysSetSite"), input: PreviewPasskeySiteInput }),
  Schema.Struct({ action: Schema.Literal("passkeysRemove"), input: PreviewPasskeyRemoveInput }),
]);
export type PreviewCredentialVaultCommand = typeof PreviewCredentialVaultCommand.Type;

export const PreviewCredentialVaultRequest = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  command: PreviewCredentialVaultCommand,
  /** Absolute server deadline; hosts must discard work after this time. */
  expiresAt: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type PreviewCredentialVaultRequest = typeof PreviewCredentialVaultRequest.Type;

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

/**
 * A settings screen could not reach or change the desktop's saved passwords.
 * `message` is written for the person looking at that screen.
 */
export class PreviewCredentialVaultError extends Schema.TaggedErrorClass<PreviewCredentialVaultError>()(
  "PreviewCredentialVaultError",
  {
    reason: Schema.Literals(["desktopUnavailable", "desktopDisconnected", "timeout", "rejected"]),
    message: Schema.String,
  },
) {}

export class PreviewAutomationUnavailableError extends Schema.TaggedErrorClass<PreviewAutomationUnavailableError>()(
  "PreviewAutomationUnavailableError",
  {
    capability: Schema.Literal("preview"),
    environmentId: EnvironmentId,
    threadId: ThreadId,
    providerSessionId: TrimmedNonEmptyString,
    providerInstanceId: ProviderInstanceId,
  },
) {
  override get message(): string {
    return `MCP credential does not grant the ${this.capability} capability.`;
  }
}

const PreviewAutomationScopeErrorFields = {
  operation: PreviewAutomationOperation,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  providerSessionId: TrimmedNonEmptyString,
  providerInstanceId: ProviderInstanceId,
};

const PreviewAutomationRequestErrorFields = {
  ...PreviewAutomationScopeErrorFields,
  clientId: TrimmedNonEmptyString,
  connectionId: PreviewAutomationConnectionId,
  requestId: TrimmedNonEmptyString,
  tabId: Schema.optional(PreviewTabId),
  timeoutMs: Schema.Int.check(Schema.isGreaterThan(0)),
};

export const PREVIEW_AUTOMATION_REASON_MAX_LENGTH = 500;

const PreviewAutomationRemoteDiagnosticFields = {
  remoteTag: TrimmedNonEmptyString,
  remoteMessageLength: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  remoteDetailKind: Schema.optional(
    Schema.Literals(["null", "array", "object", "string", "number", "boolean"]),
  ),
  cause: Schema.Defect(),
};

const PreviewAutomationOptionalRemoteDiagnosticFields = {
  remoteTag: Schema.optional(TrimmedNonEmptyString),
  remoteMessageLength: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  remoteDetailKind: Schema.optional(
    Schema.Literals(["null", "array", "object", "string", "number", "boolean"]),
  ),
  cause: Schema.optional(Schema.Defect()),
};

export class PreviewAutomationNoAvailableHostError extends Schema.TaggedErrorClass<PreviewAutomationNoAvailableHostError>()(
  "PreviewAutomationNoAvailableHostError",
  {
    ...PreviewAutomationScopeErrorFields,
    clientId: Schema.optional(TrimmedNonEmptyString),
    connectionId: Schema.optional(PreviewAutomationConnectionId),
    requestId: Schema.optional(TrimmedNonEmptyString),
    tabId: Schema.optional(PreviewTabId),
    timeoutMs: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    ...PreviewAutomationOptionalRemoteDiagnosticFields,
  },
) {
  override get message(): string {
    const summary = `No preview automation host is available for ${this.operation} in environment ${this.environmentId}.`;
    return summary;
  }
}

export class PreviewAutomationUnsupportedClientError extends Schema.TaggedErrorClass<PreviewAutomationUnsupportedClientError>()(
  "PreviewAutomationUnsupportedClientError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
  },
) {
  override get message(): string {
    return `Preview automation client ${this.clientId} does not support ${this.operation}.`;
  }
}

export class PreviewAutomationTabNotFoundError extends Schema.TaggedErrorClass<PreviewAutomationTabNotFoundError>()(
  "PreviewAutomationTabNotFoundError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
  },
) {
  override get message(): string {
    const summary = this.tabId
      ? `Preview tab ${this.tabId} was not found for ${this.operation}.`
      : `No active preview tab was found for ${this.operation}.`;
    return summary;
  }
}

export class PreviewAutomationForeignAgentTabError extends Schema.TaggedErrorClass<PreviewAutomationForeignAgentTabError>()(
  "PreviewAutomationForeignAgentTabError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
  },
) {
  override get message(): string {
    return this.tabId
      ? `Tab ${this.tabId} belongs to another thread and cannot be used for ${this.operation}. Use only tabs listed by preview_status for the current thread. Omit tabId to use this thread's current tab, or call preview_open without that tabId to create or reuse a tab inside this thread.`
      : `That tab belongs to another thread and cannot be used for ${this.operation}. Use only tabs listed by preview_status for the current thread.`;
  }
}

export class PreviewAutomationTimeoutError extends Schema.TaggedErrorClass<PreviewAutomationTimeoutError>()(
  "PreviewAutomationTimeoutError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationOptionalRemoteDiagnosticFields,
  },
) {
  override get message(): string {
    const summary = `Preview automation ${this.operation} timed out after ${this.timeoutMs}ms.`;
    return summary;
  }
}

export class PreviewAutomationControlInterruptedError extends Schema.TaggedErrorClass<PreviewAutomationControlInterruptedError>()(
  "PreviewAutomationControlInterruptedError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
  },
) {
  override get message(): string {
    return `Preview automation ${this.operation} was interrupted on client ${this.clientId}.`;
  }
}

/**
 * How long an agent's refused page action waits for the person to hand the tab
 * back before it answers. Under the 50-second preview_wait_for bound, so no
 * provider's tool-call timeout cuts it short.
 */
export const PREVIEW_USER_CONTROL_WAIT_MS = 40_000;

/**
 * `controlReturned` is what the broker's wait found: true once the person
 * handed the tab back, false when they still held it after the wait, and
 * undefined where no wait ran (the desktop's own refusal, before the broker).
 */
function formatPreviewUserInControlMessage(
  tabId: string | undefined,
  operation: string,
  userControlUntil: string | undefined,
  interrupted = false,
  controlReturned?: boolean,
): string {
  const tab = tabId ? `tab ${tabId}` : "this tab";
  const what = interrupted
    ? `The person took control of ${tab} while ${operation} was queued or running, so it was stopped; part of it may already have reached the page.`
    : `The person has taken control of ${tab}, so ${operation} was not run and nothing on the page changed.`;
  if (controlReturned === true) {
    return `${what} They have handed it back now, so carry on in this tab: take a preview_snapshot first, since they may have changed the page, then retry.`;
  }
  const seconds = PREVIEW_USER_CONTROL_WAIT_MS / 1000;
  const stillUsing =
    controlReturned === false ? ` They were still using it after a ${seconds}-second wait.` : "";
  const until = userControlUntil
    ? ` Control returns to agents at ${userControlUntil} if they stop using the page, or sooner if they give it back.`
    : " Control returns when they give it back.";
  const retry = interrupted
    ? "Keep waiting for this tab: once control returns, take a preview_snapshot before retrying, since part of it may have run. Calling a page action again waits up to"
    : "Keep waiting for this tab: call the same action again, and it waits up to";
  return `${what}${stillUsing}${until} ${retry} ${seconds} seconds for the tab to come back. Do not open a new tab (preview_open) or reach this page another way to redo this work, and do not give up, end your turn or reply AGENT_STOP while the person has the tab: they expect you to carry on in it once they hand it back. The one exception is a page waiting on them because you asked (a sign-in, verification or download answer): then end your turn as that request said. A new tab for unrelated work, or one you were going to open anyway, is fine. preview_status and preview_snapshot keep working meanwhile.`;
}

/**
 * The person took the tab over. Raised before anything reaches the page, so
 * it is safe to retry the identical call once control returns.
 */
export class PreviewAutomationUserInControlError extends Schema.TaggedErrorClass<PreviewAutomationUserInControlError>()(
  "PreviewAutomationUserInControlError",
  {
    ...PreviewAutomationScopeErrorFields,
    tabId: Schema.optional(PreviewTabId),
    userControlUntil: Schema.optional(Schema.String),
    /** Stopped mid-way by the takeover, rather than refused before it started. */
    interrupted: Schema.optional(Schema.Boolean),
    /** What the broker's wait for the tab found; see previewUserInControlErrorMessage. */
    controlReturned: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    return formatPreviewUserInControlMessage(
      this.tabId,
      this.operation,
      this.userControlUntil,
      this.interrupted ?? false,
      this.controlReturned,
    );
  }
}

export class PreviewAutomationHumanVerificationRequiredError extends Schema.TaggedErrorClass<PreviewAutomationHumanVerificationRequiredError>()(
  "PreviewAutomationHumanVerificationRequiredError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
    verification: PreviewHumanVerification,
  },
) {
  override get message(): string {
    return `Preview automation ${this.operation} is paused because tab ${this.tabId ?? "unassigned"} requires human verification.`;
  }
}

export class PreviewAutomationExecutionError extends Schema.TaggedErrorClass<PreviewAutomationExecutionError>()(
  "PreviewAutomationExecutionError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
    /**
     * The precise, page-content-free reason the client reported (composed by
     * the client from its error's structured fields). This is what the model
     * reads, so it says what failed and what to do next.
     */
    reason: Schema.optional(
      Schema.String.check(Schema.isMaxLength(PREVIEW_AUTOMATION_REASON_MAX_LENGTH)),
    ),
  },
) {
  override get message(): string {
    const where = this.tabId === undefined ? "" : ` on tab ${this.tabId}`;
    if (this.reason !== undefined) {
      return `Preview automation ${this.operation} failed${where}: ${this.reason}`;
    }
    const remote =
      this.remoteTag === "PreviewAutomationExecutionError" ? "" : ` (${this.remoteTag})`;
    return `Preview automation ${this.operation} failed${where} and the client reported no reason${remote}. Call preview_status, then preview_snapshot, before retrying.`;
  }
}

export class PreviewAutomationInvalidSelectorError extends Schema.TaggedErrorClass<PreviewAutomationInvalidSelectorError>()(
  "PreviewAutomationInvalidSelectorError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
    selectorKind: Schema.optional(Schema.Literals(["locator", "selector"])),
    selectorLength: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  },
) {
  override get message(): string {
    if (this.selectorKind !== undefined && this.selectorLength !== undefined) {
      return `Preview automation ${this.operation} received an invalid ${this.selectorKind} (${this.selectorLength} characters).`;
    }
    return `Preview automation ${this.operation} received an invalid selector.`;
  }
}

export class PreviewAutomationTargetNotEditableError extends Schema.TaggedErrorClass<PreviewAutomationTargetNotEditableError>()(
  "PreviewAutomationTargetNotEditableError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
    selectorKind: Schema.optional(Schema.Literals(["focused-element", "locator", "selector"])),
    selectorLength: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    /** The target is a dropdown, which selectOption handles. */
    nativeMenu: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    if (this.nativeMenu === true) {
      // Say what to call instead: told only "not editable", an agent retries.
      return `Preview automation ${this.operation} cannot drive a <select>. Use selectOption instead.`;
    }
    if (this.selectorKind === "focused-element") {
      return `Preview automation ${this.operation} requires an editable focused element.`;
    }
    if (this.selectorKind !== undefined && this.selectorLength !== undefined) {
      return `Preview automation ${this.operation} requires an editable ${this.selectorKind} (${this.selectorLength} characters).`;
    }
    return `Preview automation ${this.operation} requires an editable target.`;
  }
}

export class PreviewAutomationResultTooLargeError extends Schema.TaggedErrorClass<PreviewAutomationResultTooLargeError>()(
  "PreviewAutomationResultTooLargeError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
    maximumBytes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  },
) {
  override get message(): string {
    const summary =
      this.maximumBytes === undefined
        ? `Preview automation ${this.operation} produced a result that is too large.`
        : `Preview automation ${this.operation} produced a result larger than ${this.maximumBytes} bytes.`;
    return summary;
  }
}

export class PreviewAutomationClientDisconnectedError extends Schema.TaggedErrorClass<PreviewAutomationClientDisconnectedError>()(
  "PreviewAutomationClientDisconnectedError",
  PreviewAutomationRequestErrorFields,
) {
  override get message(): string {
    return `Preview automation client ${this.clientId} disconnected during ${this.operation}.`;
  }
}

export class PreviewAutomationRequestQueueClosedError extends Schema.TaggedErrorClass<PreviewAutomationRequestQueueClosedError>()(
  "PreviewAutomationRequestQueueClosedError",
  PreviewAutomationRequestErrorFields,
) {
  override get message(): string {
    return `Preview automation client ${this.clientId} stopped accepting ${this.operation} requests.`;
  }
}

export class PreviewAutomationRemoteUnavailableError extends Schema.TaggedErrorClass<PreviewAutomationRemoteUnavailableError>()(
  "PreviewAutomationRemoteUnavailableError",
  {
    ...PreviewAutomationRequestErrorFields,
    ...PreviewAutomationRemoteDiagnosticFields,
  },
) {
  override get message(): string {
    return `Preview automation ${this.operation} is unavailable on client ${this.clientId}.`;
  }
}

export class PreviewAutomationMalformedResponseError extends Schema.TaggedErrorClass<PreviewAutomationMalformedResponseError>()(
  "PreviewAutomationMalformedResponseError",
  PreviewAutomationRequestErrorFields,
) {
  override get message(): string {
    return `Preview automation client ${this.clientId} returned a malformed response for ${this.operation}.`;
  }
}

/**
 * A snapshot was produced but carries no picture.
 *
 * Only the mobile frame feed treats this as a failure — it exists to show the
 * tab, so a frame with no image is nothing to show, and the phone keeps its
 * last good frame rather than going blank. Agents get the snapshot itself,
 * with `screenshotError` explaining the gap.
 */
export class PreviewAutomationScreenshotUnavailableError extends Schema.TaggedErrorClass<PreviewAutomationScreenshotUnavailableError>()(
  "PreviewAutomationScreenshotUnavailableError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
    tabId: PreviewTabId,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `The desktop browser could not render a frame for this tab. ${this.reason}`;
  }
}

/**
 * Remote input arrives as frame fractions and must be converted against the
 * host's measured guest viewport. A host that has not measured one yet (page
 * still attaching, or a build predating viewport sizing) cannot place the
 * gesture, and silently guessing coordinates would click the wrong element.
 */
export class PreviewAutomationViewportUnavailableError extends Schema.TaggedErrorClass<PreviewAutomationViewportUnavailableError>()(
  "PreviewAutomationViewportUnavailableError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
    tabId: PreviewTabId,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `The desktop browser did not report a measured viewport for this tab. ${this.reason}`;
  }
}

/** `preview_evaluate` with `saveTo` could not write its result to that path. */
export class PreviewAutomationSaveRefusedError extends Schema.TaggedErrorClass<PreviewAutomationSaveRefusedError>()(
  "PreviewAutomationSaveRefusedError",
  {
    path: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Couldn't save the result to ${this.path}: ${this.reason}`;
  }
}

/** `preview_upload` refused a path outside authorized roots or pointing at sensitive host files. */
export class PreviewAutomationUploadRefusedError extends Schema.TaggedErrorClass<PreviewAutomationUploadRefusedError>()(
  "PreviewAutomationUploadRefusedError",
  {
    path: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Couldn't upload ${this.path}: ${this.reason}`;
  }
}

export const PreviewAutomationError = Schema.Union([
  PreviewAutomationUnavailableError,
  PreviewAutomationNoAvailableHostError,
  PreviewAutomationUnsupportedClientError,
  PreviewAutomationTabNotFoundError,
  PreviewAutomationForeignAgentTabError,
  PreviewAutomationTimeoutError,
  PreviewAutomationControlInterruptedError,
  PreviewAutomationHumanVerificationRequiredError,
  PreviewAutomationUserInControlError,
  PreviewAutomationExecutionError,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationTargetNotEditableError,
  PreviewAutomationResultTooLargeError,
  PreviewAutomationClientDisconnectedError,
  PreviewAutomationRequestQueueClosedError,
  PreviewAutomationRemoteUnavailableError,
  PreviewAutomationMalformedResponseError,
  PreviewAutomationScreenshotUnavailableError,
  PreviewAutomationViewportUnavailableError,
  PreviewAutomationSaveRefusedError,
  PreviewAutomationUploadRefusedError,
]);
export type PreviewAutomationError = typeof PreviewAutomationError.Type;

export const PreviewUrlResolution = Schema.Struct({
  requestedUrl: Schema.String,
  resolvedUrl: Schema.String,
  resolutionKind: Schema.Literals(["direct", "direct-private-network"]),
  environmentId: EnvironmentId,
});
export type PreviewUrlResolution = typeof PreviewUrlResolution.Type;
