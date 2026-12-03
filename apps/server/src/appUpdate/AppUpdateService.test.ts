// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AppUpdatePhase, AppUpdateStatus } from "@t3tools/contracts";
import {
  HostProcessArchitecture,
  HostProcessEnvironment,
  HostProcessPlatform,
} from "@t3tools/shared/hostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdater from "../mcp/toolkits/appUpdate/DesktopAppUpdater.ts";
import { AppUpdateScheduleError } from "../mcp/toolkits/appUpdate/types.ts";
import {
  make,
  newerReleaseVersion,
  releaseAssetName,
  selectReleaseAsset,
} from "./AppUpdateService.ts";

const ASSET_BYTES = new TextEncoder().encode("a verified update");
const ASSET_DIGEST = `sha256:${NodeCrypto.createHash("sha256").update(ASSET_BYTES).digest("hex")}`;
const DOWNLOAD_URL =
  "https://github.com/sollaholla/sollacode/releases/download/v9.0.0/Solla-Code-9.0.0-arm64.zip";

const asset = (
  overrides: {
    readonly name?: string;
    readonly browser_download_url?: string;
    readonly digest?: string | null;
  } = {},
) => ({
  name: "Solla-Code-9.0.0-arm64.zip",
  size: ASSET_BYTES.byteLength,
  browser_download_url: DOWNLOAD_URL,
  digest: ASSET_DIGEST,
  ...overrides,
});

describe("release selection", () => {
  it("names the installer file for each platform", () => {
    expect(releaseAssetName("darwin", "arm64", "1.2.3")).toBe("Solla-Code-1.2.3-arm64.zip");
    expect(releaseAssetName("darwin", "x64", "1.2.3")).toBe("Solla-Code-1.2.3-x64.zip");
    expect(releaseAssetName("win32", "x64", "1.2.3")).toBe("Solla-Code-1.2.3-x64.exe");
    expect(releaseAssetName("win32", "arm64", "1.2.3")).toBeNull();
    expect(releaseAssetName("linux", "x64", "1.2.3")).toBeNull();
  });

  it("only offers a tag newer than the running version", () => {
    expect(newerReleaseVersion("v0.1.100", "0.1.99")).toBe("0.1.100");
    expect(newerReleaseVersion("v0.1.99", "0.1.99")).toBeNull();
    expect(newerReleaseVersion("v0.1.98", "0.1.99")).toBeNull();
    expect(newerReleaseVersion("nightly", "0.1.99")).toBeNull();
  });

  it("refuses assets it could not verify or that come from elsewhere", () => {
    const select = (candidate: ReturnType<typeof asset>) =>
      selectReleaseAsset({
        platform: "darwin",
        arch: "arm64",
        version: "9.0.0",
        assets: [candidate],
      });
    expect(select(asset())).not.toBeNull();
    expect(select(asset({ digest: null }))).toBeNull();
    expect(select(asset({ browser_download_url: "https://example.com/update.zip" }))).toBeNull();
    expect(select(asset({ name: "Solla-Code-9.0.0-x64.zip" }))).toBeNull();
  });
});

const makeHarness = Effect.fn("makeHarness")(function* (input?: {
  readonly tag?: string;
  readonly digest?: string;
  readonly installedVersion?: string;
  readonly hangDownload?: boolean;
  readonly keepDownloads?: boolean;
}) {
  const baseConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const downloadDir = NodePath.join(baseConfig.stateDir, "app-updates");
  if (!input?.keepDownloads)
    yield* fileSystem.remove(downloadDir, { recursive: true, force: true });
  const scheduled = yield* Ref.make(0);
  const downloads = yield* Ref.make(0);

  const assetResponse = () =>
    input?.hangDownload
      ? new Response(new ReadableStream({ start: (stream) => stream.enqueue(ASSET_BYTES) }))
      : new Response(ASSET_BYTES);
  const httpClient = HttpClient.make((request) =>
    request.url.includes("api.github.com")
      ? Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              tag_name: input?.tag ?? "v9.0.0",
              html_url: "https://github.com/sollaholla/sollacode/releases/tag/v9.0.0",
              assets: [asset({ digest: input?.digest ?? ASSET_DIGEST })],
            }),
          ),
        )
      : Ref.update(downloads, (count) => count + 1).pipe(
          Effect.as(HttpClientResponse.fromWeb(request, assetResponse())),
        ),
  );
  const updater = DesktopAppUpdater.DesktopAppUpdater.of({
    inspect: (artifactPath) =>
      Effect.succeed({
        platform: "darwin",
        artifactKind: "zip",
        version: input?.installedVersion ?? "9.0.0",
        productName: "Solla Code",
        artifactPath,
        targetPath: "/Applications/Solla Code.app",
        updaterScriptPath: "/updater.sh",
        desktopPid: 2,
        backendPid: 3,
        healthUrl: "http://127.0.0.1:1/",
        logPath: "/update.log",
      }),
    schedule: () =>
      Ref.update(scheduled, (count) => count + 1).pipe(
        Effect.andThen(new AppUpdateScheduleError({ reason: "scheduled in test" })),
      ),
  });

  const service = yield* make({ currentVersion: "1.0.0" }).pipe(
    Effect.provideService(ServerConfig.ServerConfig, { ...baseConfig, mode: "desktop" }),
    Effect.provideService(HttpClient.HttpClient, httpClient),
    Effect.provideService(DesktopAppUpdater.DesktopAppUpdater, updater),
    Effect.provideService(HostProcessPlatform, "darwin"),
    Effect.provideService(HostProcessArchitecture, "arm64"),
    Effect.provideService(HostProcessEnvironment, {
      T3CODE_DESKTOP_UPDATER_DIR: "/updater",
      T3CODE_DESKTOP_APP_PATH: "/Applications/Solla Code.app",
    }),
  );

  /** The first status in a phase, read from the stream the clients watch. */
  const untilPhase = (phase: AppUpdatePhase): Effect.Effect<AppUpdateStatus> =>
    service.stream.pipe(
      Stream.filter((status) => status.phase === phase),
      Stream.take(1),
      Stream.runHead,
      Effect.map((status) => {
        if (status._tag === "None") throw new Error(`never reached ${phase}`);
        return status.value;
      }),
    );

  return { service, untilPhase, scheduled, downloads, fileSystem, downloadDir };
});

const TestLayer = ServerConfig.layerTest(process.cwd(), { prefix: "solla-app-update-check-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

it.layer(TestLayer)("AppUpdateService", (it) => {
  it.effect("offers nothing when the running version is already the latest", () =>
    Effect.gen(function* () {
      const { service, downloads } = yield* makeHarness({ tag: "v1.0.0" });
      const status = yield* service.command({ action: "check" });
      expect(status.release).toBeNull();
      expect(status.phase).toBe("idle");
      expect(yield* Ref.get(downloads)).toBe(0);
    }),
  );

  it.effect("gets a newer release ready on its own and installs only on request", () =>
    Effect.gen(function* () {
      const { service, untilPhase, scheduled, fileSystem, downloadDir } = yield* makeHarness();
      const checked = yield* service.command({ action: "check" });
      expect(checked.release).toEqual({
        version: "9.0.0",
        releaseUrl: "https://github.com/sollaholla/sollacode/releases/tag/v9.0.0",
        installable: true,
        sizeBytes: ASSET_BYTES.byteLength,
      });
      yield* untilPhase("ready");
      expect(yield* Ref.get(scheduled)).toBe(0);
      expect(
        yield* fileSystem.exists(NodePath.join(downloadDir, "Solla-Code-9.0.0-arm64.zip")),
      ).toBe(true);

      yield* service.command({ action: "install" });
      const failed = yield* untilPhase("install-failed");
      expect(failed.failure).toBe("The update could not be installed.");

      // A failed restart keeps the verified file, so trying again is immediate.
      yield* service.command({ action: "install" });
      yield* untilPhase("install-failed");
      expect(yield* Ref.get(scheduled)).toBe(2);
    }),
  );

  it.effect("reuses a verified file from an earlier run instead of downloading it again", () =>
    Effect.gen(function* () {
      const first = yield* makeHarness();
      yield* first.service.command({ action: "check" });
      yield* first.untilPhase("ready");

      const second = yield* makeHarness({ keepDownloads: true });
      yield* second.service.command({ action: "check" });
      yield* second.untilPhase("ready");
      expect(yield* Ref.get(second.downloads)).toBe(0);
    }),
  );

  it.effect("rejects a download that does not match its published checksum", () =>
    Effect.gen(function* () {
      const { service, untilPhase, scheduled, fileSystem, downloadDir } = yield* makeHarness({
        digest: `sha256:${"0".repeat(64)}`,
      });
      yield* service.command({ action: "check" });
      const failed = yield* untilPhase("failed");
      expect(failed.failure).toBe("The download did not match its published checksum.");
      expect(yield* fileSystem.readDirectory(downloadDir)).toEqual([]);
      expect(yield* Ref.get(scheduled)).toBe(0);
    }),
  );

  it.effect("never offers a restart into a file whose version is not the release's", () =>
    Effect.gen(function* () {
      const { service, untilPhase, scheduled } = yield* makeHarness({
        installedVersion: "8.0.0",
      });
      yield* service.command({ action: "check" });
      const failed = yield* untilPhase("failed");
      expect(failed.failure).toBe("The download is version 8.0.0, not 9.0.0.");
      expect(yield* Ref.get(scheduled)).toBe(0);
    }),
  );

  it.effect("does not restart a cancelled download until someone asks for it", () =>
    Effect.gen(function* () {
      const { service, untilPhase } = yield* makeHarness({ hangDownload: true });
      yield* service.command({ action: "check" });
      yield* untilPhase("downloading");
      yield* service.command({ action: "cancel" });
      yield* untilPhase("idle");

      const rechecked = yield* service.command({ action: "check" });
      expect(rechecked.phase).toBe("idle");
      const requested = yield* service.command({ action: "download" });
      expect(requested.phase).toBe("downloading");
    }),
  );
});
