// @effect-diagnostics nodeBuiltinImport:off
// node:crypto is intentional: the digest is computed as the download streams.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import type { AppUpdateCommandInput, AppUpdateStatus } from "@t3tools/contracts";
import {
  HostProcessArchitecture,
  HostProcessEnvironment,
  HostProcessPlatform,
} from "@t3tools/shared/hostProcess";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdater from "../mcp/toolkits/appUpdate/DesktopAppUpdater.ts";

const LATEST_RELEASE_URL = "https://api.github.com/repos/sollaholla/sollacode/releases/latest";
const RELEASE_DOWNLOAD_PREFIX = "https://github.com/sollaholla/sollacode/releases/download/";
const USER_AGENT = "Solla-Code-Desktop";

/** Long enough to stay out of the way of a cold start. */
const FIRST_CHECK_DELAY = Duration.seconds(30);
/** The unauthenticated GitHub API allows 60 requests an hour per address. */
const CHECK_INTERVAL = Duration.hours(1);
const CHECK_TIMEOUT = Duration.seconds(20);
const DOWNLOAD_STALL_TIMEOUT = Duration.seconds(60);
/** The installer closes this process well before this; still running means it gave up. */
const INSTALL_WATCHDOG = Duration.minutes(5);
const MIN_PROGRESS_STEP_BYTES = 1024 * 1024;

const GitHubAsset = Schema.Struct({
  name: Schema.String,
  size: Schema.Number,
  browser_download_url: Schema.String,
  digest: Schema.optional(Schema.NullOr(Schema.String)),
});
type GitHubAsset = typeof GitHubAsset.Type;

const GitHubRelease = Schema.Struct({
  tag_name: Schema.String,
  html_url: Schema.String,
  assets: Schema.Array(GitHubAsset),
});

class AppUpdateFailure extends Data.TaggedError("AppUpdateFailure")<{
  readonly reason: string;
}> {}

/** The file a platform installs from, by the names the release workflow publishes. */
export function releaseAssetName(
  platform: NodeJS.Platform,
  arch: string,
  version: string,
): string | null {
  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) {
    return `Solla-Code-${version}-${arch}.zip`;
  }
  if (platform === "win32" && arch === "x64") return `Solla-Code-${version}-x64.exe`;
  return null;
}

/** The asset to install, or null when the release has none we can download and verify. */
export function selectReleaseAsset(input: {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly version: string;
  readonly assets: ReadonlyArray<GitHubAsset>;
}): GitHubAsset | null {
  const name = releaseAssetName(input.platform, input.arch, input.version);
  if (name === null) return null;
  const asset = input.assets.find((candidate) => candidate.name === name);
  if (asset === undefined) return null;
  if (!asset.browser_download_url.startsWith(RELEASE_DOWNLOAD_PREFIX)) return null;
  return expectedSha256(asset) === null ? null : asset;
}

function expectedSha256(asset: GitHubAsset): string | null {
  return /^sha256:([0-9a-f]{64})$/u.exec(asset.digest ?? "")?.[1] ?? null;
}

/** A tag's version when it is newer than the running one. */
export function newerReleaseVersion(tag: string, currentVersion: string): string | null {
  const version = tag.replace(/^v/u, "");
  if (parseSemver(version) === null || parseSemver(currentVersion) === null) return null;
  return compareSemverVersions(version, currentVersion) > 0 ? version : null;
}

export class AppUpdateService extends Context.Service<
  AppUpdateService,
  {
    /** The current status, then every change for as long as it is consumed. */
    readonly stream: Stream.Stream<AppUpdateStatus>;
    readonly command: (input: AppUpdateCommandInput) => Effect.Effect<AppUpdateStatus>;
  }
>()("t3/appUpdate/AppUpdateService") {}

export const make = Effect.fn("AppUpdateService.make")(function* (options?: {
  readonly currentVersion?: string;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const httpClient = yield* HttpClient.HttpClient;
  const updater = yield* DesktopAppUpdater.DesktopAppUpdater;
  const platform = yield* HostProcessPlatform;
  const environment = yield* HostProcessEnvironment;
  const arch = yield* HostProcessArchitecture;
  const scope = yield* Scope.Scope;

  const supported = config.mode === "desktop";
  // Only a packaged app is handed these, so a dev build links out instead of installing.
  const canInstall =
    (platform === "darwin" || platform === "win32") &&
    Boolean(environment.T3CODE_DESKTOP_UPDATER_DIR) &&
    Boolean(environment.T3CODE_DESKTOP_APP_PATH);
  const downloadDir = NodePath.join(config.stateDir, "app-updates");

  const state = yield* SubscriptionRef.make<AppUpdateStatus>({
    supported,
    currentVersion: options?.currentVersion ?? packageJson.version,
    checking: false,
    checkedAt: null,
    checkFailed: false,
    release: null,
    phase: "idle",
    downloadedBytes: 0,
    failure: null,
  });
  const selectedAsset = yield* Ref.make<GitHubAsset | null>(null);
  const inspection = yield* Ref.make<DesktopAppUpdater.DesktopAppUpdateInspection | null>(null);
  // A cancelled version is not fetched again until someone asks for it.
  const skippedVersion = yield* Ref.make<string | null>(null);
  const activeWork = yield* Ref.make<Fiber.Fiber<void> | null>(null);

  const patch = (changes: Partial<AppUpdateStatus>) =>
    SubscriptionRef.update(state, (current) => ({ ...current, ...changes }));

  const fetchLatestRelease = httpClient
    .execute(
      HttpClientRequest.get(LATEST_RELEASE_URL).pipe(
        HttpClientRequest.setHeader("accept", "application/vnd.github+json"),
        HttpClientRequest.setHeader("user-agent", USER_AGENT),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(GitHubRelease)),
      Effect.timeout(CHECK_TIMEOUT),
    );

  /** Bounds the folder to the one file still worth keeping. */
  const pruneDownloads = (keepName: string | null) =>
    fileSystem.readDirectory(downloadDir).pipe(
      Effect.flatMap((names) =>
        Effect.forEach(
          names.filter((name) => name !== keepName),
          (name) => fileSystem.remove(NodePath.join(downloadDir, name), { force: true }),
          { discard: true },
        ),
      ),
      Effect.ignore,
    );

  /** A file from an earlier run counts only if it still matches the published checksum. */
  const alreadyDownloaded = (asset: GitHubAsset, path: string) =>
    Effect.gen(function* () {
      if (!(yield* fileSystem.exists(path))) return false;
      const hash = NodeCrypto.createHash("sha256");
      yield* fileSystem.stream(path).pipe(
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            hash.update(chunk);
          }),
        ),
      );
      return hash.digest("hex") === expectedSha256(asset);
    }).pipe(Effect.orElseSucceed(() => false));

  const check: Effect.Effect<void> = Effect.gen(function* () {
    const claimed = yield* SubscriptionRef.modify(state, (current) =>
      current.checking
        ? ([false, current] as const)
        : ([true, { ...current, checking: true }] as const),
    );
    if (!claimed) return;

    const found = yield* Effect.exit(fetchLatestRelease);
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (found._tag === "Failure") {
      yield* Effect.logDebug("App update check failed", found.cause);
      yield* patch({ checking: false, checkedAt, checkFailed: true });
      return;
    }

    const current = yield* SubscriptionRef.get(state);
    const version = newerReleaseVersion(found.value.tag_name, current.currentVersion);
    const asset =
      version === null
        ? null
        : selectReleaseAsset({ platform, arch, version, assets: found.value.assets });
    const release =
      version === null
        ? null
        : {
            version,
            releaseUrl: found.value.html_url,
            installable: canInstall && asset !== null,
            sizeBytes: asset?.size ?? null,
          };
    const busy = current.phase === "downloading" || current.phase === "installing";
    if (busy) {
      // The work in progress finishes against the release it started from.
      yield* patch({ checking: false, checkedAt, checkFailed: false });
      return;
    }
    yield* Ref.set(selectedAsset, asset);
    yield* pruneDownloads(asset?.name ?? null);
    if (current.release?.version === release?.version) {
      yield* patch({ checking: false, checkedAt, checkFailed: false, release });
    } else {
      yield* Ref.set(inspection, null);
      yield* patch({
        checking: false,
        checkedAt,
        checkFailed: false,
        release,
        phase: "idle",
        downloadedBytes: 0,
        failure: null,
      });
    }
    yield* startDownload({ requested: false });
  });

  const fetchArtifact = Effect.fn("AppUpdateService.fetchArtifact")(function* (asset: GitHubAsset) {
    yield* fileSystem.makeDirectory(downloadDir, { recursive: true });
    const partialPath = NodePath.join(downloadDir, `${asset.name}.partial`);
    const finalPath = NodePath.join(downloadDir, asset.name);
    if (yield* alreadyDownloaded(asset, finalPath)) return finalPath;
    const hash = NodeCrypto.createHash("sha256");
    const progressStep = Math.max(Math.ceil(asset.size / 100), MIN_PROGRESS_STEP_BYTES);
    let received = 0;
    let reported = 0;

    const response = yield* httpClient
      .execute(
        HttpClientRequest.get(asset.browser_download_url).pipe(
          HttpClientRequest.setHeader("user-agent", USER_AGENT),
        ),
      )
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));

    yield* response.stream.pipe(
      Stream.timeout(DOWNLOAD_STALL_TIMEOUT),
      Stream.tap((chunk) =>
        Effect.suspend(() => {
          hash.update(chunk);
          received += chunk.byteLength;
          if (received - reported < progressStep) return Effect.void;
          reported = received;
          return patch({ downloadedBytes: received });
        }),
      ),
      Stream.run(fileSystem.sink(partialPath)),
    );

    if (received !== asset.size) {
      return yield* new AppUpdateFailure({
        reason: "The download stopped before it finished.",
      });
    }
    if (hash.digest("hex") !== expectedSha256(asset)) {
      return yield* new AppUpdateFailure({
        reason: "The download did not match its published checksum.",
      });
    }
    yield* fileSystem.rename(partialPath, finalPath);
    return finalPath;
  });

  const describeFailure = (error: unknown, fallback: string): string =>
    error instanceof AppUpdateFailure ? error.reason : fallback;

  /** Runs work outside the request so a client that disconnects cannot stop it. */
  const startWork = (work: Effect.Effect<void>) =>
    Effect.gen(function* () {
      const fiber = yield* work.pipe(
        Effect.ensuring(Ref.set(activeWork, null)),
        Effect.forkIn(scope),
      );
      yield* Ref.set(activeWork, fiber);
    });

  /** Fetches and fully vets the release, so restarting has nothing left to wait for. */
  const prepareUpdate = Effect.fn("AppUpdateService.prepareUpdate")(function* (
    asset: GitHubAsset,
    version: string,
  ) {
    const path = yield* fetchArtifact(asset);
    const inspected = yield* updater.inspect(path);
    if (inspected.version !== version) {
      return yield* new AppUpdateFailure({
        reason: `The download is version ${inspected.version}, not ${version}.`,
      });
    }
    yield* Ref.set(inspection, inspected);
    yield* patch({ phase: "ready", downloadedBytes: asset.size });
  });

  /** Background checks start this on their own; a cancelled version waits for a request. */
  const startDownload = Effect.fn("AppUpdateService.startDownload")(function* (input: {
    readonly requested: boolean;
  }) {
    const asset = yield* Ref.get(selectedAsset);
    if (asset === null || !canInstall) return;
    const skipped = yield* Ref.get(skippedVersion);
    if (input.requested) yield* Ref.set(skippedVersion, null);
    const version = yield* SubscriptionRef.modify(state, (current) => {
      const claimable =
        current.release !== null &&
        (current.phase === "idle" || current.phase === "failed") &&
        (input.requested || current.release.version !== skipped);
      return claimable && current.release !== null
        ? ([
            current.release.version,
            { ...current, phase: "downloading", downloadedBytes: 0, failure: null },
          ] as const)
        : ([null, current] as const);
    });
    if (version === null) return;

    yield* startWork(
      prepareUpdate(asset, version).pipe(
        Effect.catch((error) =>
          Effect.logWarning("App update download failed", error).pipe(
            Effect.andThen(pruneDownloads(null)),
            Effect.andThen(
              patch({
                phase: "failed",
                downloadedBytes: 0,
                failure: describeFailure(error, "The update could not be downloaded."),
              }),
            ),
          ),
        ),
      ),
    );
  });

  const cancel = Effect.gen(function* () {
    const current = yield* SubscriptionRef.get(state);
    if (current.phase !== "downloading") return;
    yield* Ref.set(skippedVersion, current.release?.version ?? null);
    const fiber = yield* Ref.get(activeWork);
    if (fiber !== null) yield* Fiber.interrupt(fiber);
    yield* pruneDownloads(null);
    yield* patch({ phase: "idle", downloadedBytes: 0 });
  });

  const install = Effect.gen(function* () {
    const vetted = yield* Ref.get(inspection);
    if (vetted === null) return;
    const claimed = yield* SubscriptionRef.modify(state, (current) =>
      current.phase === "ready" || current.phase === "install-failed"
        ? ([true, { ...current, phase: "installing", failure: null }] as const)
        : ([false, current] as const),
    );
    if (!claimed) return;

    yield* startWork(
      updater.schedule(vetted).pipe(
        Effect.andThen(Effect.sleep(INSTALL_WATCHDOG)),
        Effect.andThen(
          new AppUpdateFailure({
            reason: "The installer did not finish. Details are in desktop-app-update.log.",
          }),
        ),
        Effect.catch((error) =>
          Effect.logWarning("App update install failed", error).pipe(
            Effect.andThen(
              patch({
                phase: "install-failed",
                failure: describeFailure(error, "The update could not be installed."),
              }),
            ),
          ),
        ),
      ),
    );
  });

  if (supported) {
    yield* Effect.sleep(FIRST_CHECK_DELAY).pipe(
      Effect.andThen(check.pipe(Effect.repeat(Schedule.spaced(CHECK_INTERVAL)))),
      Effect.forkIn(scope),
    );
  }

  const actions = {
    check,
    download: startDownload({ requested: true }),
    cancel,
    install,
  };

  return AppUpdateService.of({
    stream: SubscriptionRef.changes(state),
    command: (input) =>
      (supported ? actions[input.action] : Effect.void).pipe(
        Effect.andThen(SubscriptionRef.get(state)),
      ),
  });
});

export const layer = Layer.effect(AppUpdateService, make());
