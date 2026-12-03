import * as Schema from "effect/Schema";

export const WEB_PAGE_LIFECYCLE_PATH = "/api/observability/web-page-lifecycle";
export const WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES = 2_048;
export const WEB_PAGE_LIFECYCLE_MAX_EVENTS = 12;

export const WebPageLifecycleEvent = Schema.Literals([
  "splash-dismissed",
  "visible",
  "hidden",
  "pagehide",
  "cached",
  "restored",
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

export const WebPageCheckpoint = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/u)),
  startedAt: Schema.Int.check(Schema.isGreaterThan(0)),
  events: Schema.Array(
    Schema.Struct({
      kind: WebPageLifecycleEvent,
      elapsedMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ).check(Schema.isMaxLength(WEB_PAGE_LIFECYCLE_MAX_EVENTS)),
});
export type WebPageCheckpoint = typeof WebPageCheckpoint.Type;

export const WebPageLifecycleReport = Schema.Struct({
  page: WebPageCheckpoint,
  previous: Schema.NullOr(WebPageCheckpoint),
  previousStorage: Schema.Literals(["session", "standalone", "none"]),
  navigation: Schema.Literals(["navigate", "reload", "back_forward", "prerender", "unknown"]),
  standalone: Schema.Boolean,
  discarded: Schema.NullOr(Schema.Boolean),
  recoveryMarker: Schema.Boolean,
});
export type WebPageLifecycleReport = typeof WebPageLifecycleReport.Type;
