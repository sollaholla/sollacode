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

export const WebPageCheckpoint = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/u)),
  startedAt: Schema.Int.check(Schema.isGreaterThan(0)),
  navigationApi: Schema.optionalKey(Schema.Boolean),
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
