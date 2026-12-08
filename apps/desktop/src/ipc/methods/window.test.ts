import { EXECUTABLE_HEADER_SNIFF_BYTES } from "@t3tools/shared/fileView";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import type * as Electron from "electron";

import * as DesktopAssets from "../../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopBackendManager from "../../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import {
  getLocalEnvironmentBootstraps,
  getWindowFullscreenState,
  openPath,
  revealFile,
  startFileDrag,
  writeComposerClipboard,
} from "./window.ts";

const readyWslConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  executablePath: "wsl.exe",
  args: ["-d", "Ubuntu", "--", "node", "/app/bin.mjs"],
  entryPath: "/app/bin.mjs",
  cwd: "/app",
  env: {},
  extendEnv: false,
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3774,
    host: "0.0.0.0",
    desktopBootstrapToken: "bootstrap-token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  bootstrapDelivery: "stdin",
  httpBaseUrl: new URL("http://127.0.0.1:3774"),
  captureOutput: true,
  preflightFailure: Option.none(),
  runningDistro: "Ubuntu",
};

const defaultWslInstance: DesktopBackendManager.DesktopBackendInstance = {
  id: DesktopBackendManager.BackendInstanceId("wsl:default"),
  label: Effect.succeed("WSL (default distro)"),
  start: Effect.void,
  stop: () => Effect.void,
  currentConfig: Effect.succeed(Option.some(readyWslConfig)),
  snapshot: Effect.succeed({
    desiredRunning: true,
    ready: true,
    activePid: Option.some(123),
    restartAttempt: 0,
    restartScheduled: false,
  }),
  waitForReady: () => Effect.succeed(true),
};

describe("getLocalEnvironmentBootstraps", () => {
  it.effect("publishes the concrete running distro without replacing the stable instance id", () =>
    Effect.gen(function* () {
      const result = yield* getLocalEnvironmentBootstraps.handler();

      assert.deepEqual(result, [
        {
          id: "wsl:default",
          label: "WSL (Ubuntu)",
          runningDistro: "Ubuntu",
          httpBaseUrl: "http://127.0.0.1:3774/",
          wsBaseUrl: "ws://127.0.0.1:3774/",
          bootstrapToken: "bootstrap-token",
        },
      ]);
    }).pipe(Effect.provide(DesktopBackendPool.layerTest([defaultWslInstance]))),
  );

  it.effect("publishes a pending bootstrap only while a transient retry is scheduled", () => {
    const retryingConfig: DesktopBackendManager.DesktopBackendStartConfig = {
      ...readyWslConfig,
      preflightFailure: Option.some({
        reason: "WSL probe timed out",
        fatal: false,
        retryLimit: 12,
      }),
    };
    const retryingInstance: DesktopBackendManager.DesktopBackendInstance = {
      ...defaultWslInstance,
      currentConfig: Effect.succeed(Option.some(retryingConfig)),
      snapshot: Effect.succeed({
        desiredRunning: true,
        ready: false,
        activePid: Option.none(),
        restartAttempt: 2,
        restartScheduled: true,
      }),
    };

    return Effect.gen(function* () {
      const result = yield* getLocalEnvironmentBootstraps.handler();
      assert.deepEqual(result, [
        {
          id: "wsl:default",
          label: "WSL (default distro)",
          runningDistro: null,
          httpBaseUrl: null,
          wsBaseUrl: null,
        },
      ]);
    }).pipe(Effect.provide(DesktopBackendPool.layerTest([retryingInstance])));
  });

  it.effect("omits a bounded transient bootstrap after retries stop", () => {
    const stoppedInstance: DesktopBackendManager.DesktopBackendInstance = {
      ...defaultWslInstance,
      currentConfig: Effect.succeed(
        Option.some({
          ...readyWslConfig,
          preflightFailure: Option.some({
            reason: "WSL probe timed out",
            fatal: false,
            retryLimit: 12,
          }),
        }),
      ),
      snapshot: Effect.succeed({
        desiredRunning: false,
        ready: false,
        activePid: Option.none(),
        restartAttempt: 12,
        restartScheduled: false,
      }),
    };

    return Effect.gen(function* () {
      const result = yield* getLocalEnvironmentBootstraps.handler();
      assert.deepEqual(result, []);
    }).pipe(Effect.provide(DesktopBackendPool.layerTest([stoppedInstance])));
  });
});

describe("getWindowFullscreenState", () => {
  it.effect("reads the current native window state", () => {
    const window = { isFullScreen: () => true } as Electron.BrowserWindow;

    return Effect.gen(function* () {
      assert.isTrue(yield* getWindowFullscreenState.handler());
    }).pipe(
      Effect.provide(
        Layer.mock(ElectronWindow.ElectronWindow)({
          currentMainOrFirst: Effect.succeed(Option.some(window)),
          // Plain function rather than an Effect, so `Layer.mock` cannot stub it.
          isAuxiliaryWindowId: () => false,
          isMainWindowId: () => false,
        }),
      ),
    );
  });
});

describe("writeComposerClipboard", () => {
  it.effect("validates the IPC payload and delegates the atomic native write", () => {
    let received:
      | Parameters<ElectronShell.ElectronShell["Service"]["writeComposerClipboard"]>[0]
      | null = null;

    return Effect.gen(function* () {
      const result = yield* writeComposerClipboard.handler({
        text: "move this",
        html: '<div data-solla-composer-transfer="solla-token">move this</div>',
        imagePng: new Uint8Array([1, 2, 3]),
      });

      assert.isTrue(result);
      assert.deepEqual(received, {
        text: "move this",
        html: '<div data-solla-composer-transfer="solla-token">move this</div>',
        imagePng: new Uint8Array([1, 2, 3]),
      });
    }).pipe(
      Effect.provide(
        Layer.mock(ElectronShell.ElectronShell)({
          writeComposerClipboard: (input) =>
            Effect.sync(() => {
              received = input;
              return true;
            }),
        }),
      ),
    );
  });
});

describe("revealFile", () => {
  const provideRevealFile = (input: {
    readonly exists: boolean;
    readonly revealedPaths: Array<string>;
    readonly realPathMap?: Readonly<Record<string, string>>;
  }) =>
    Layer.mergeAll(
      FileSystem.layerNoop({
        exists: () => Effect.succeed(input.exists),
        realPath: (target) => Effect.succeed(input.realPathMap?.[target] ?? target),
      }),
      Path.layer,
      Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        homeDirectory: "/Users/me",
        baseDir: "/Users/me/.solla-code",
        stateDir: "/Users/me/.solla-code/userdata",
        browserArtifactsDir: "/Users/me/.solla-code/userdata/browser-artifacts",
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
      Layer.mock(ElectronShell.ElectronShell)({
        revealFile: (path) =>
          Effect.sync(() => {
            input.revealedPaths.push(path);
          }),
      }),
    );

  it.effect("reveals an existing absolute path and reports success", () => {
    const revealedPaths: Array<string> = [];

    return Effect.gen(function* () {
      assert.isTrue(yield* revealFile.handler("/tmp/clip.mp4"));
      assert.deepEqual(revealedPaths, ["/tmp/clip.mp4"]);
    }).pipe(Effect.provide(provideRevealFile({ exists: true, revealedPaths })));
  });

  it.effect("reports a missing file without invoking the shell", () => {
    const revealedPaths: Array<string> = [];

    return Effect.gen(function* () {
      assert.isFalse(yield* revealFile.handler("/tmp/missing.mp4"));
      assert.deepEqual(revealedPaths, []);
    }).pipe(Effect.provide(provideRevealFile({ exists: false, revealedPaths })));
  });

  it.effect("rejects a relative path or UNC path before invoking the shell", () => {
    const revealedPaths: Array<string> = [];

    return Effect.gen(function* () {
      assert.isFalse(yield* revealFile.handler("relative/clip.mp4"));
      assert.isFalse(yield* revealFile.handler("\\\\attacker.example\\share\\clip.mp4"));
      assert.isFalse(yield* revealFile.handler("//attacker.example/share/clip.mp4"));
      assert.isFalse(yield* revealFile.handler("\\/attacker.example\\share\\clip.mp4"));
      assert.isFalse(yield* revealFile.handler("/\\attacker.example/share/clip.mp4"));
      assert.isFalse(yield* revealFile.handler("/Users/me/proj/symlink-to-unc.mp4"));
      assert.deepEqual(revealedPaths, []);
    }).pipe(
      Effect.provide(
        provideRevealFile({
          exists: true,
          revealedPaths,
          realPathMap: {
            "/Users/me/proj/symlink-to-unc.mp4": "\\\\attacker.example\\share\\clip.mp4",
          },
        }),
      ),
    );
  });

  it.effect(
    "rejects sensitive host and state files while still allowing fallback browser downloads",
    () => {
      const revealedPaths: Array<string> = [];

      return Effect.gen(function* () {
        assert.isFalse(yield* revealFile.handler("/Users/me/.SSH/id_ed25519"));
        assert.isFalse(yield* revealFile.handler("/Users/me/.solla-code/userdata/mcp-tools/t.cjs"));
        assert.isTrue(
          yield* revealFile.handler(
            "/Users/me/.solla-code/userdata/browser-artifacts/downloads/report.pdf",
          ),
        );
        assert.deepEqual(revealedPaths, [
          "/Users/me/.solla-code/userdata/browser-artifacts/downloads/report.pdf",
        ]);
      }).pipe(Effect.provide(provideRevealFile({ exists: true, revealedPaths })));
    },
  );
});

describe("openPath", () => {
  const provideOpenPath = (input: {
    readonly openedPaths: Array<string>;
    readonly requestedReadSizes?: Array<number>;
    readonly realPathMap?: Readonly<Record<string, string>>;
    readonly fileBytes?: Readonly<Record<string, Uint8Array>>;
    readonly fileModes?: Readonly<Record<string, number>>;
  }) =>
    Layer.mergeAll(
      FileSystem.layerNoop({
        exists: () => Effect.succeed(true),
        realPath: (target) => Effect.succeed(input.realPathMap?.[target] ?? target),
        stat: (target) =>
          Effect.succeed({
            type: "File",
            mode: input.fileModes?.[target] ?? 0o644,
          } as FileSystem.File.Info),
        open: (target) =>
          Effect.succeed({
            readAlloc: (size: FileSystem.SizeInput) => {
              const limit = Number(size);
              input.requestedReadSizes?.push(limit);
              const bytes = input.fileBytes?.[target] ?? new Uint8Array();
              return Effect.succeed(Option.some(bytes.subarray(0, limit)));
            },
          } as unknown as FileSystem.File),
      }),
      Path.layer,
      Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        homeDirectory: "/Users/me",
        baseDir: "/Users/me/.solla-code",
        stateDir: "/Users/me/.solla-code/userdata",
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
      Layer.mock(ElectronShell.ElectronShell)({
        openPath: (target) =>
          Effect.sync(() => {
            input.openedPaths.push(target);
            return "";
          }),
      }),
    );

  it.effect("allows ordinary non-executable documents and media", () => {
    const openedPaths: Array<string> = [];
    return Effect.gen(function* () {
      assert.equal(yield* openPath.handler("/Users/me/proj/report.docx"), "");
      assert.equal(yield* openPath.handler("/Users/me/proj/design.psd"), "");
      assert.equal(yield* openPath.handler("/Users/me/proj/demo.mov"), "");
      assert.deepEqual(openedPaths, [
        "/Users/me/proj/report.docx",
        "/Users/me/proj/design.psd",
        "/Users/me/proj/demo.mov",
      ]);
    }).pipe(Effect.provide(provideOpenPath({ openedPaths })));
  });

  it.effect(
    "blocks shell-executable extensions, native binary headers, and sensitive host paths",
    () => {
      const openedPaths: Array<string> = [];
      const requestedReadSizes: Array<number> = [];
      const peBytes = new Uint8Array(256).fill(0x20);
      peBytes[0] = 0x4d;
      peBytes[1] = 0x5a;
      new DataView(peBytes.buffer).setUint32(60, 0x80, true);
      peBytes.set([0x50, 0x45, 0x00, 0x00], 0x80);
      return Effect.gen(function* () {
        for (const blocked of [
          "/Users/me/proj/run.command",
          "/Users/me/proj/Tool.app",
          "/Users/me/proj/setup.exe",
          "/Users/me/proj/build.bat",
        ]) {
          const message = yield* openPath.handler(blocked);
          assert.include(message, "reviewed execution prompt");
        }

        const elfMessage = yield* openPath.handler("/Users/me/proj/disguised.dat");
        assert.include(elfMessage, "reviewed execution prompt");

        const peMessage = yield* openPath.handler("/Users/me/proj/disguised-pe.dat");
        assert.include(peMessage, "reviewed execution prompt");

        const plainMzResult = yield* openPath.handler("/Users/me/proj/mz-notes.txt");
        assert.equal(plainMzResult, "");

        const sensitiveMessage = yield* openPath.handler("/Users/me/.ssh/id_ed25519");
        assert.include(sensitiveMessage, "sensitive");

        const symlinkMessage = yield* openPath.handler("/Users/me/proj/innocent.txt");
        assert.include(symlinkMessage, "sensitive");

        const uncBackslashMessage = yield* openPath.handler("\\\\attacker.example\\share\\doc.pdf");
        assert.include(uncBackslashMessage, "UNC");

        const uncSlashMessage = yield* openPath.handler("//attacker.example/share/doc.pdf");
        assert.include(uncSlashMessage, "UNC");

        const uncMixed1Message = yield* openPath.handler("\\/attacker.example\\share\\doc.pdf");
        assert.include(uncMixed1Message, "UNC");

        const uncMixed2Message = yield* openPath.handler("/\\attacker.example/share/doc.pdf");
        assert.include(uncMixed2Message, "UNC");

        const uncSymlinkMessage = yield* openPath.handler("/Users/me/proj/symlink-to-unc.pdf");
        assert.include(uncSymlinkMessage, "UNC");

        assert.deepEqual(openedPaths, ["/Users/me/proj/mz-notes.txt"]);
        assert.isAbove(requestedReadSizes.length, 0);
        for (const size of requestedReadSizes) {
          assert.equal(size, EXECUTABLE_HEADER_SNIFF_BYTES);
        }
      }).pipe(
        Effect.provide(
          provideOpenPath({
            openedPaths,
            requestedReadSizes,
            realPathMap: {
              "/Users/me/proj/innocent.txt": "/Users/me/.solla-code/userdata/secrets/auth",
              "/Users/me/proj/symlink-to-unc.pdf": "\\\\attacker.example\\share\\doc.pdf",
            },
            fileBytes: {
              "/Users/me/proj/disguised.dat": new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]),
              "/Users/me/proj/disguised-pe.dat": peBytes,
              "/Users/me/proj/mz-notes.txt": new TextEncoder().encode(
                "MZ-100 release notes\nPlain UTF-8 text.\n",
              ),
            },
          }),
        ),
      );
    },
  );

  it.effect("fails closed when realPath or binary-header inspection fails", () => {
    const openedPaths: Array<string> = [];
    const eacces = PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "open",
      syscall: "open",
      pathOrDescriptor: "/Users/me/proj/exec-only.dat",
    });
    return Effect.gen(function* () {
      const realPathFail = yield* openPath.handler("/Users/me/proj/broken-link.txt");
      assert.include(realPathFail, "resolve");

      const readFail = yield* openPath.handler("/Users/me/proj/exec-only.dat");
      assert.include(readFail, "header");

      assert.isFalse(yield* revealFile.handler("/Users/me/proj/broken-link.txt"));
      assert.deepEqual(openedPaths, []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            exists: () => Effect.succeed(true),
            realPath: (target) =>
              target === "/Users/me/proj/broken-link.txt"
                ? Effect.fail(eacces)
                : Effect.succeed(target),
            stat: () =>
              Effect.succeed({
                type: "File",
                mode: 0o111,
              } as FileSystem.File.Info),
            open: () => Effect.fail(eacces),
          }),
          Path.layer,
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            homeDirectory: "/Users/me",
            baseDir: "/Users/me/.solla-code",
            stateDir: "/Users/me/.solla-code/userdata",
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          Layer.mock(ElectronShell.ElectronShell)({
            openPath: (target) =>
              Effect.sync(() => {
                openedPaths.push(target);
                return "";
              }),
            revealFile: () => Effect.void,
          }),
        ),
      ),
    );
  });
});

describe("startFileDrag", () => {
  it.effect(
    "blocks relative paths and sensitive host paths before touching Electron drag APIs",
    () =>
      Effect.gen(function* () {
        assert.isFalse(yield* startFileDrag.handler("relative/report.txt"));
        assert.isFalse(yield* startFileDrag.handler("\\\\attacker.example\\share\\report.txt"));
        assert.isFalse(yield* startFileDrag.handler("//attacker.example/share/report.txt"));
        assert.isFalse(yield* startFileDrag.handler("\\/attacker.example\\share\\report.txt"));
        assert.isFalse(yield* startFileDrag.handler("/\\attacker.example/share/report.txt"));
        assert.isFalse(yield* startFileDrag.handler("/Users/me/proj/symlink-to-unc.pdf"));
        assert.isFalse(yield* startFileDrag.handler("/Users/me/.ssh/id_ed25519"));
        assert.isFalse(yield* startFileDrag.handler("/Users/me/proj/symlink-to-secret.txt"));
        assert.isFalse(yield* startFileDrag.handler("/Users/me/proj/.git/config"));
        assert.isFalse(yield* startFileDrag.handler("/Users/me/proj/.git/link-to-readme.txt"));
        assert.isFalse(yield* startFileDrag.handler("/Users/me/proj/symlink-to-git.txt"));
        assert.isFalse(yield* revealFile.handler("/Users/me/proj/.git/config"));
        assert.isFalse(yield* revealFile.handler("/Users/me/proj/.git/link-to-readme.txt"));
        assert.isFalse(yield* revealFile.handler("/Users/me/proj/symlink-to-git.txt"));
        assert.include(
          yield* openPath.handler("/Users/me/proj/.git/config"),
          "sensitive system or credential files",
        );
        assert.include(
          yield* openPath.handler("/Users/me/proj/.git/link-to-readme.txt"),
          "sensitive system or credential files",
        );
        assert.include(
          yield* openPath.handler("/Users/me/proj/symlink-to-git.txt"),
          "sensitive system or credential files",
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Path.layer,
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              homeDirectory: "/Users/me",
              baseDir: "/Users/me/.solla-code",
              stateDir: "/Users/me/.solla-code/userdata",
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
            FileSystem.layerNoop({
              exists: () => Effect.succeed(true),
              realPath: (target) =>
                Effect.succeed(
                  target === "/Users/me/proj/symlink-to-secret.txt"
                    ? "/Users/me/.solla-code/userdata/secrets/auth"
                    : target === "/Users/me/proj/symlink-to-git.txt"
                      ? "/Users/me/proj/.git/config"
                      : target === "/Users/me/proj/.git/link-to-readme.txt"
                        ? "/Users/me/proj/README.md"
                        : target === "/Users/me/proj/symlink-to-unc.pdf"
                          ? "\\\\?\\UNC\\attacker.example\\share\\report.pdf"
                          : target,
                ),
            }),
            Layer.succeed(DesktopAssets.DesktopAssets, {
              iconPaths: Effect.succeed({ png: Option.none() }),
            } as unknown as DesktopAssets.DesktopAssets["Service"]),
            Layer.mock(ElectronWindow.ElectronWindow)({
              focusedMainOrFirst: Effect.succeed(Option.none()),
              isAuxiliaryWindowId: () => false,
              isMainWindowId: () => false,
            }),
            Layer.mock(ElectronShell.ElectronShell)({
              openPath: () => Effect.succeed(""),
              revealFile: () => Effect.void,
            }),
          ),
        ),
      ),
  );
});
