import * as Schema from "effect/Schema";

export const WEB_PAGE_LIFECYCLE_PATH = "/api/observability/web-page-lifecycle";
export const WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES = 4_096;
export const WEB_PAGE_LIFECYCLE_MAX_EVENTS = 12;

export const WebPageLifecycleEvent = Schema.Literals([
  "splash-dismissed",
  "visible",
  "hidden",
  "pagehide",
  "cached",
  "restored",
  "history-popstate",
  "history-edge-blocked",
  "history-edge-uncancelable",
  "history-edge-touchcancel",
  "history-back-image",
  "image-open",
  "image-gallery-open",
  "image-gallery-close",
  "sidebar-open",
  "thread-open",
  "thread-ready",
  "history-back-call",
  "history-back-settings",
  "offline",
  "online",
  "module-error",
  "script-error",
  "unhandled-rejection",
  "route-error",
  "reload-module-recovery",
  "reload-update-accepted",
  "reload-error-screen",
]);
export type WebPageLifecycleEvent = typeof WebPageLifecycleEvent.Type;

const EventElapsedMs = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * What the page held in memory at one moment. iOS WebKit exposes no heap size, so
 * this counts what usually decides a WebContent kill on a phone: decoded image
 * pixels (4 bytes each) and DOM size. Counts only: no URLs or text.
 */
export const WebPageMemorySample = Schema.Struct({
  elapsedMs: EventElapsedMs,
  images: Count,
  /** Width × height of every loaded image in the document, in millions of pixels. */
  decodedMegapixels: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  domNodes: Count,
  /**
   * The chat on screen when it last finished loading: messages and activity
   * records held for it. A long chat's data lives in script memory, which the
   * image and DOM counts above cannot see.
   */
  threadMessages: Schema.optionalKey(Count),
  threadActivities: Schema.optionalKey(Count),
});
export type WebPageMemorySample = typeof WebPageMemorySample.Type;

export const WebPageErrorKind = WebPageLifecycleEvent.pick([
  "route-error",
  "module-error",
  "script-error",
  "unhandled-rejection",
]);

// Use the same closed vocabulary for fresh errors, recovered storage and server traces.
export const WebPageErrorName = Schema.Literals([
  "Error",
  "TypeError",
  "ReferenceError",
  "RangeError",
  "SyntaxError",
  "URIError",
  "AggregateError",
  "DOMException",
  "QuotaExceededError",
  "SecurityError",
  "InvalidStateError",
  "DataCloneError",
  "AbortError",
  "TimeoutError",
  "NetworkError",
  "NotAllowedError",
  "NotFoundError",
  "ChunkLoadError",
  "PrimaryEnvironmentRequestError",
]);

export const WebPageErrorBundle = Schema.Literals([
  "index.js",
  "main.js",
  "app.js",
  "vendor-react.js",
  "vendor-effect.js",
  "vendor-router.js",
  "vendor-ui.js",
  "other",
]);
const SourcePosition = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999_999_999 }));

const WebPageRoute = Schema.Literals([
  "/",
  "/pair",
  "/settings",
  "/orchestrator",
  "/draft/$draftId",
  "/$environmentId/$threadId",
  "/agents/$agentId",
  "/agents/$environmentId/$agentId",
  "/vibe",
  "/vibe/$environmentId/$projectId",
  "/call/$environmentId/$callId",
  "other",
]);

export const WebPageErrorDiagnostic = Schema.Struct({
  kind: WebPageErrorKind,
  elapsedMs: EventElapsedMs,
  name: WebPageErrorName,
  message: Schema.Literals([
    "Storage quota exceeded",
    "Module load failed",
    "Script load failed",
    "Network request failed",
    "Maximum call stack size exceeded",
    "Maximum update depth exceeded",
    "Too many re-renders",
    "Cannot read properties of undefined",
    "Cannot read properties of null",
    "Not a function",
    "Undefined variable",
    "Unexpected token",
    "Script error",
    "Unknown error",
  ]),
  route: WebPageRoute,
  frame: Schema.optionalKey(
    Schema.Struct({
      bundle: WebPageErrorBundle,
      line: Schema.optionalKey(SourcePosition),
      column: Schema.optionalKey(SourcePosition),
    }),
  ),
});
export type WebPageErrorDiagnostic = typeof WebPageErrorDiagnostic.Type;

export const WEB_PAGE_MAX_VISIBLE_MODALS = 99;
export const WEB_PAGE_MAX_STALLS = 9_999;
export const WEB_PAGE_MAX_STALL_MS = 600_000;

const WebPageInteraction = Schema.Struct({
  route: WebPageRoute,
  rootInert: Schema.Boolean,
  rootAriaHidden: Schema.Boolean,
  visibleModals: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: WEB_PAGE_MAX_VISIBLE_MODALS }),
  ),
  htmlScrollLocked: Schema.Boolean,
  bodyScrollLocked: Schema.Boolean,
  htmlPointerBlocked: Schema.Boolean,
  bodyPointerBlocked: Schema.Boolean,
});
const StallDuration = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: WEB_PAGE_MAX_STALL_MS }),
);

export const WebPageCheckpoint = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/u)),
  startedAt: Schema.Int.check(Schema.isGreaterThan(0)),
  navigationApi: Schema.optionalKey(Schema.Boolean),
  /** Last observed state, even after the transition leaves the recent events. */
  lastPageState: Schema.optionalKey(Schema.Literals(["visible", "hidden", "pagehide", "cached"])),
  lastError: Schema.optionalKey(WebPageErrorDiagnostic),
  /** Keep the most recent stall separate from the state at departure. */
  stalls: Schema.optionalKey(
    Schema.Struct({
      count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: WEB_PAGE_MAX_STALLS })),
      worstMs: StallDuration,
      recentMs: StallDuration,
      elapsedMs: EventElapsedMs,
      interaction: WebPageInteraction,
    }),
  ),
  departureInteraction: Schema.optionalKey(WebPageInteraction),
  events: Schema.Array(
    Schema.Union([
      Schema.Struct({ kind: WebPageLifecycleEvent, elapsedMs: EventElapsedMs }),
      Schema.Struct({
        kind: Schema.Literal("history-traverse"),
        elapsedMs: EventElapsedMs,
        userInitiated: Schema.Boolean,
        sameDocument: Schema.Boolean,
        direction: Schema.Literals(["back", "forward", "unknown"]),
      }),
    ]),
  ).check(Schema.isMaxLength(WEB_PAGE_LIFECYCLE_MAX_EVENTS)),
  /** The latest and the largest sample this page took. */
  memory: Schema.optionalKey(
    Schema.Struct({ last: WebPageMemorySample, peak: WebPageMemorySample }),
  ),
});
export type WebPageCheckpoint = typeof WebPageCheckpoint.Type;

export const WebPageLifecycleReport = Schema.Struct({
  page: WebPageCheckpoint,
  previous: Schema.NullOr(WebPageCheckpoint),
  previousStorage: Schema.Literals(["session", "standalone", "none"]),
  phase: Schema.optionalKey(
    Schema.Literals(["startup", "departure", "cache-restore", "error", "stall"]),
  ),
  navigation: Schema.Literals(["navigate", "reload", "back_forward", "prerender", "unknown"]),
  standalone: Schema.Boolean,
  discarded: Schema.NullOr(Schema.Boolean),
  recoveryMarker: Schema.Boolean,
});
export type WebPageLifecycleReport = typeof WebPageLifecycleReport.Type;
