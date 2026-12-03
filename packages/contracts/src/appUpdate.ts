import * as Schema from "effect/Schema";

/** Where the download and install of `release` stands. */
export const AppUpdatePhase = Schema.Literals([
  "idle",
  "downloading",
  "ready",
  "installing",
  /** The background download or its verification failed; the next check tries again. */
  "failed",
  /** The verified file is still good; only restarting into it failed. */
  "install-failed",
]);
export type AppUpdatePhase = typeof AppUpdatePhase.Type;

/** A published release newer than the running app. */
export const AppUpdateRelease = Schema.Struct({
  version: Schema.String,
  releaseUrl: Schema.String,
  /** False when this platform has no installer to run; the release page is the way to get it. */
  installable: Schema.Boolean,
  sizeBytes: Schema.NullOr(Schema.Number),
});
export type AppUpdateRelease = typeof AppUpdateRelease.Type;

export const AppUpdateStatus = Schema.Struct({
  /** False unless this server belongs to a desktop app. */
  supported: Schema.Boolean,
  currentVersion: Schema.String,
  checking: Schema.Boolean,
  checkedAt: Schema.NullOr(Schema.String),
  /** The last check could not reach or read the releases page. */
  checkFailed: Schema.Boolean,
  release: Schema.NullOr(AppUpdateRelease),
  phase: AppUpdatePhase,
  downloadedBytes: Schema.Number,
  failure: Schema.NullOr(Schema.String),
});
export type AppUpdateStatus = typeof AppUpdateStatus.Type;

export const AppUpdateCommandInput = Schema.Struct({
  action: Schema.Literals(["check", "download", "cancel", "install"]),
});
export type AppUpdateCommandInput = typeof AppUpdateCommandInput.Type;
