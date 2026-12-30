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

export const WebPageCheckpoint = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/u)),
  startedAt: Schema.Int.check(Schema.isGreaterThan(0)),
  navigationApi: Schema.optionalKey(Schema.Boolean),
  /** Last observed state, even after the transition leaves the recent events. */
  lastPageState: Schema.optionalKey(Schema.Literals(["visible", "hidden", "pagehide", "cached"])),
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
  phase: Schema.optionalKey(Schema.Literals(["startup", "departure", "cache-restore"])),
  navigation: Schema.Literals(["navigate", "reload", "back_forward", "prerender", "unknown"]),
  standalone: Schema.Boolean,
  discarded: Schema.NullOr(Schema.Boolean),
  recoveryMarker: Schema.Boolean,
});
export type WebPageLifecycleReport = typeof WebPageLifecycleReport.Type;
