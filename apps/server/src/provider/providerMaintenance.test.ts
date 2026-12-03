// @effect-diagnostics nodeBuiltinImport:off
import { expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/unstable/http";
import {
  createProviderVersionAdvisory,
  enrichProviderSnapshotWithVersionAdvisory,
  makePackageManagedProviderMaintenanceResolver,
  makeProviderMaintenanceCapabilities,
  makeScriptInstalledProviderMaintenanceResolver,
  makeStaticProviderMaintenanceResolver,
  normalizeCommandPath,
  ProviderVersionCache,
  resolveLatestProviderVersion,
  resolveProviderInstallScript,
  resolveProviderMaintenanceCapabilitiesEffect,
  resolveProviderUninstallPlan,
} from "./providerMaintenance.ts";

const driver = (value: string) => ProviderDriverKind.make(value);
const makeTempDir = (name: string) =>
  Crypto.Crypto.pipe(
    Effect.flatMap((crypto) => crypto.randomUUIDv4),
    Effect.map((id) => NodePath.join(NodeOS.tmpdir(), `${name}-${id}`)),
  );
const isNativeTestCommandPath =
  (expectedPathSegment: string) =>
  (commandPath: string): boolean =>
    normalizeCommandPath(commandPath).includes(expectedPathSegment);
const packageToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("packageTool"),
  npmPackageName: "@example/package-tool",
  homebrewFormula: "package-tool",
  nativeUpdate: null,
});
const nativePackageToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("nativePackageTool"),
  npmPackageName: "@example/native-package-tool",
  homebrewFormula: "native-package-tool",
  nativeUpdate: {
    executable: "native-package-tool",
    args: ["update"],
    lockKey: "native-package-tool-native",
    isCommandPath: isNativeTestCommandPath("/.local/bin/native-package-tool"),
  },
});
const scopedPackageToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("scopedPackageTool"),
  npmPackageName: "@example/scoped-package-tool",
  homebrewFormula: "example/tap/scoped-package-tool",
  nativeUpdate: {
    executable: "scoped-package-tool",
    args: ["upgrade"],
    lockKey: "scoped-package-tool-native",
    isCommandPath: isNativeTestCommandPath("/.scoped-package-tool/bin/scoped-package-tool"),
  },
});
const staticToolUpdate = makeStaticProviderMaintenanceResolver(
  makeProviderMaintenanceCapabilities({
    provider: driver("staticTool"),
    packageName: null,
    updateExecutable: "static-tool",
    updateArgs: ["update"],
    updateLockKey: "static-tool",
  }),
);
const installedPackageToolProvider: ServerProvider = {
  instanceId: ProviderInstanceId.make("packageTool"),
  driver: driver("packageTool"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

it.layer(NodeServices.layer)("providerMaintenance", (it) => {
  it.effect("reads cached versions through the injectable cache reference", () =>
    resolveLatestProviderVersion(packageToolUpdate.resolve()).pipe(
      Effect.provideService(
        ProviderVersionCache,
        new Map([
          [
            "@example/package-tool",
            {
              expiresAt: Number.MAX_SAFE_INTEGER,
              version: "9.9.9",
            },
          ],
        ]),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() =>
          Effect.die("cached provider version should not make an HTTP request"),
        ),
      ),
      Effect.map((version) => {
        expect(version).toBe("9.9.9");
      }),
    ),
  );

  it.effect("does not fetch latest provider versions when update checks are disabled", () =>
    enrichProviderSnapshotWithVersionAdvisory(
      installedPackageToolProvider,
      packageToolUpdate.resolve(),
      {
        enableProviderUpdateChecks: false,
      },
    ).pipe(
      Effect.provideService(ProviderVersionCache, new Map()),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() =>
          Effect.die("disabled provider update checks should not make an HTTP request"),
        ),
      ),
      Effect.map((provider) => {
        expect(provider.versionAdvisory).toMatchObject({
          status: "unknown",
          currentVersion: "1.0.0",
          latestVersion: null,
          checkedAt: "2026-04-10T00:00:00.000Z",
        });
      }),
    ),
  );

  it("marks providers with unknown current versions as unknown", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: null,
        latestVersion: "9.9.9",
      }),
    ).toMatchObject({
      status: "unknown",
      currentVersion: null,
      latestVersion: "9.9.9",
    });
  });

  it("marks providers with unknown latest versions as unknown", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: "1.0.0",
        latestVersion: null,
      }),
    ).toMatchObject({
      status: "unknown",
      currentVersion: "1.0.0",
      latestVersion: null,
      message: null,
    });
  });

  it("marks installed providers behind latest when a newer provider version is available", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("nativePackageTool"),
        currentVersion: "2.1.110",
        latestVersion: "2.1.117",
        maintenanceCapabilities: nativePackageToolUpdate.resolve(),
      }),
    ).toMatchObject({
      status: "behind_latest",
      currentVersion: "2.1.110",
      latestVersion: "2.1.117",
      updateCommand:
        "npm install -g --allow-scripts=@example/native-package-tool @example/native-package-tool@latest",
      canUpdate: true,
      message: "Install the update now or review provider settings.",
    });
  });

  it("keeps update commands owned by provider maintenance capabilities", () => {
    expect(staticToolUpdate.resolve()).toMatchObject({
      provider: driver("staticTool"),
      packageName: null,
      update: {
        command: "static-tool update",

        executable: "static-tool",

        args: ["update"],

        lockKey: "static-tool",
      },
      install: null,
    });
  });

  it.effect(
    "switches package-managed providers to vite-plus updates when the resolved binary lives in vite-plus global bin",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-vite-plus-capabilities");
        const vitePlusBinDir = NodePath.join(tempDir, ".vite-plus", "bin");
        NodeFS.mkdirSync(vitePlusBinDir, { recursive: true });
        const packageToolPath = NodePath.join(vitePlusBinDir, "package-tool");
        NodeFS.writeFileSync(packageToolPath, "#!/bin/sh\n");
        NodeFS.chmodSync(packageToolPath, 0o755);

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          packageToolUpdate,
          {
            binaryPath: "package-tool",
            env: {
              PATH: vitePlusBinDir,
            },
          },
        ).pipe(Effect.provideService(HostProcessPlatform, "darwin"));

        expect(capabilities).toMatchObject({
          provider: driver("packageTool"),
          packageName: "@example/package-tool",
          update: {
            command: "vp i -g @example/package-tool",

            executable: "vp",

            args: ["i", "-g", "@example/package-tool"],

            lockKey: "vite-plus-global",
          },
          install: {
            command: "vp i -g @example/package-tool",

            executable: "vp",

            args: ["i", "-g", "@example/package-tool"],

            lockKey: "vite-plus-global",
          },
        });
      }),
  );

  it.effect(
    "switches package-managed providers to bun updates when the resolved binary lives in bun's global bin",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-bun-capabilities");
        const bunBinDir = NodePath.join(tempDir, ".bun", "bin");
        NodeFS.mkdirSync(bunBinDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(bunBinDir, "native-package-tool.exe"), "MZ");

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          nativePackageToolUpdate,
          {
            binaryPath: "native-package-tool",
            env: {
              PATH: bunBinDir,
              PATHEXT: ".COM;.EXE;.BAT;.CMD",
            },
          },
        ).pipe(Effect.provideService(HostProcessPlatform, "win32"));

        expect(capabilities).toMatchObject({
          provider: driver("nativePackageTool"),
          packageName: "@example/native-package-tool",
          update: {
            command: "bun i -g @example/native-package-tool@latest",

            executable: "bun",

            args: ["i", "-g", "@example/native-package-tool@latest"],

            lockKey: "bun-global",
          },
          install: {
            command: "bun i -g @example/native-package-tool@latest",

            executable: "bun",

            args: ["i", "-g", "@example/native-package-tool@latest"],

            lockKey: "bun-global",
          },
        });
      }),
  );

  it.effect(
    "switches package-managed providers to pnpm updates when the resolved binary lives in pnpm's global bin",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-pnpm-capabilities");
        const pnpmHomeDir = NodePath.join(tempDir, ".local", "share", "pnpm");
        NodeFS.mkdirSync(pnpmHomeDir, { recursive: true });
        const scopedPackageToolPath = NodePath.join(pnpmHomeDir, "scoped-package-tool");
        NodeFS.writeFileSync(scopedPackageToolPath, "#!/bin/sh\n");
        NodeFS.chmodSync(scopedPackageToolPath, 0o755);

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          scopedPackageToolUpdate,
          {
            binaryPath: "scoped-package-tool",
            env: {
              PATH: pnpmHomeDir,
            },
          },
        ).pipe(Effect.provideService(HostProcessPlatform, "darwin"));

        expect(capabilities).toMatchObject({
          provider: driver("scopedPackageTool"),
          packageName: "@example/scoped-package-tool",
          update: {
            command: "pnpm add -g @example/scoped-package-tool@latest",

            executable: "pnpm",

            args: ["add", "-g", "@example/scoped-package-tool@latest"],

            lockKey: "pnpm-global",
          },
          install: {
            command: "pnpm add -g @example/scoped-package-tool@latest",

            executable: "pnpm",

            args: ["add", "-g", "@example/scoped-package-tool@latest"],

            lockKey: "pnpm-global",
          },
        });
      }),
  );

  it("switches package-tool to Homebrew updates when the binary resolves through Homebrew", () => {
    expect(
      packageToolUpdate.resolve({
        binaryPath: "/opt/homebrew/bin/package-tool",
        env: {
          PATH: "",
        },
      }),
    ).toMatchObject({
      provider: driver("packageTool"),
      packageName: "@example/package-tool",
      update: {
        command: "brew upgrade package-tool",

        executable: "brew",

        args: ["upgrade", "package-tool"],

        lockKey: "homebrew",
      },
      install: {
        command: "brew install package-tool",
        executable: "brew",
        args: ["install", "package-tool"],
        lockKey: "homebrew",
      },
    });
  });

  it.effect(
    "switches native-package-tool to native updates when the binary resolves through the native installer",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-native-package-tool-native-capabilities");
        const nativeBinDir = NodePath.join(tempDir, ".local", "bin");
        NodeFS.mkdirSync(nativeBinDir, { recursive: true });
        const nativePackageToolPath = NodePath.join(nativeBinDir, "native-package-tool");
        NodeFS.writeFileSync(nativePackageToolPath, "#!/bin/sh\n");
        NodeFS.chmodSync(nativePackageToolPath, 0o755);

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          nativePackageToolUpdate,
          {
            binaryPath: "native-package-tool",
            env: {
              PATH: nativeBinDir,
            },
          },
        ).pipe(Effect.provideService(HostProcessPlatform, "darwin"));

        expect(capabilities).toMatchObject({
          provider: driver("nativePackageTool"),
          packageName: "@example/native-package-tool",
          update: {
            command: "native-package-tool update",

            executable: "native-package-tool",

            args: ["update"],

            lockKey: "native-package-tool-native",
          },
          install: {
            command: "npm install -g @example/native-package-tool@latest",
            executable: "npm",
            args: ["install", "-g", "@example/native-package-tool@latest"],
            lockKey: "npm-global",
          },
        });
      }),
  );

  it.effect(
    "switches scoped-package-tool to native upgrades when the binary resolves through the standalone installer",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-scoped-package-tool-native-capabilities");
        const nativeBinDir = NodePath.join(tempDir, ".scoped-package-tool", "bin");
        NodeFS.mkdirSync(nativeBinDir, { recursive: true });
        const scopedPackageToolPath = NodePath.join(nativeBinDir, "scoped-package-tool");
        NodeFS.writeFileSync(scopedPackageToolPath, "#!/bin/sh\n");
        NodeFS.chmodSync(scopedPackageToolPath, 0o755);

        const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
          scopedPackageToolUpdate,
          {
            binaryPath: "scoped-package-tool",
            env: {
              PATH: nativeBinDir,
            },
          },
        ).pipe(Effect.provideService(HostProcessPlatform, "darwin"));

        expect(capabilities).toMatchObject({
          provider: driver("scopedPackageTool"),
          packageName: "@example/scoped-package-tool",
          update: {
            command: "scoped-package-tool upgrade",

            executable: "scoped-package-tool",

            args: ["upgrade"],

            lockKey: "scoped-package-tool-native",
          },
          install: {
            command: "npm install -g @example/scoped-package-tool@latest",
            executable: "npm",
            args: ["install", "-g", "@example/scoped-package-tool@latest"],
            lockKey: "npm-global",
          },
        });
      }),
  );

  it("switches native-package-tool to Homebrew updates when the binary resolves through Homebrew", () => {
    expect(
      nativePackageToolUpdate.resolve({
        binaryPath: "/opt/homebrew/bin/native-package-tool",
        env: {
          PATH: "",
        },
      }),
    ).toMatchObject({
      provider: driver("nativePackageTool"),
      packageName: "@example/native-package-tool",
      update: {
        command: "brew upgrade native-package-tool",

        executable: "brew",

        args: ["upgrade", "native-package-tool"],

        lockKey: "homebrew",
      },
      install: {
        command: "brew install native-package-tool",
        executable: "brew",
        args: ["install", "native-package-tool"],
        lockKey: "homebrew",
      },
    });
  });

  it("switches scoped-package-tool to Homebrew updates when the binary resolves through Homebrew", () => {
    expect(
      scopedPackageToolUpdate.resolve({
        binaryPath: "/opt/homebrew/bin/scoped-package-tool",
        env: {
          PATH: "",
        },
      }),
    ).toMatchObject({
      provider: driver("scopedPackageTool"),
      packageName: "@example/scoped-package-tool",
      update: {
        command: "brew upgrade example/tap/scoped-package-tool",

        executable: "brew",

        args: ["upgrade", "example/tap/scoped-package-tool"],

        lockKey: "homebrew",
      },
      install: {
        command: "brew install example/tap/scoped-package-tool",
        executable: "brew",
        args: ["install", "example/tap/scoped-package-tool"],
        lockKey: "homebrew",
      },
    });
  });

  it.effect("keeps npm updates for binaries symlinked into npm's global node_modules tree", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-npm-capabilities");
      const binDir = NodePath.join(tempDir, "bin");
      const packageBinDir = NodePath.join(
        tempDir,
        "lib",
        "node_modules",
        "@example",
        "package-tool",
        "bin",
      );
      NodeFS.mkdirSync(binDir, { recursive: true });
      NodeFS.mkdirSync(packageBinDir, { recursive: true });
      const packageBinPath = NodePath.join(packageBinDir, "package-tool.js");
      const symlinkPath = NodePath.join(binDir, "package-tool");
      NodeFS.writeFileSync(packageBinPath, "#!/usr/bin/env node\n");
      NodeFS.chmodSync(packageBinPath, 0o755);
      NodeFS.symlinkSync(packageBinPath, symlinkPath);

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: symlinkPath,
        env: {
          PATH: "",
        },
      });

      expect(capabilities).toMatchObject({
        provider: driver("packageTool"),
        packageName: "@example/package-tool",
        update: {
          command:
            "npm install -g --allow-scripts=@example/package-tool @example/package-tool@latest",

          executable: "npm",

          args: [
            "install",
            "-g",
            "--allow-scripts=@example/package-tool",
            "@example/package-tool@latest",
          ],

          lockKey: "npm-global",
        },
        install: {
          command: "npm install -g @example/package-tool@latest",

          executable: "npm",

          args: ["install", "-g", "@example/package-tool@latest"],

          lockKey: "npm-global",
        },
      });
    }),
  );

  it.effect("uses Effect FileSystem realPath when detecting pnpm global symlinks", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-pnpm-realpath-capabilities");
      const binDir = NodePath.join(tempDir, "bin");
      const packageBinDir = NodePath.join(
        tempDir,
        ".local",
        "share",
        "pnpm",
        "global",
        "5",
        "node_modules",
        "@example",
        "package-tool",
        "bin",
      );
      NodeFS.mkdirSync(binDir, { recursive: true });
      NodeFS.mkdirSync(packageBinDir, { recursive: true });
      const packageBinPath = NodePath.join(packageBinDir, "package-tool.js");
      const symlinkPath = NodePath.join(binDir, "package-tool");
      NodeFS.writeFileSync(packageBinPath, "#!/usr/bin/env node\n");
      NodeFS.chmodSync(packageBinPath, 0o755);
      NodeFS.symlinkSync(packageBinPath, symlinkPath);

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: symlinkPath,
        env: {
          PATH: "",
        },
      });

      expect(capabilities).toMatchObject({
        provider: driver("packageTool"),
        packageName: "@example/package-tool",
        update: {
          command: "pnpm add -g @example/package-tool@latest",

          executable: "pnpm",

          args: ["add", "-g", "@example/package-tool@latest"],

          lockKey: "pnpm-global",
        },
        install: {
          command: "pnpm add -g @example/package-tool@latest",

          executable: "pnpm",

          args: ["add", "-g", "@example/package-tool@latest"],

          lockKey: "pnpm-global",
        },
      });
    }),
  );

  it("allows the package's own install scripts in npm global updates", () => {
    const claudeUpdate = makePackageManagedProviderMaintenanceResolver({
      provider: driver("claudeAgent"),
      npmPackageName: "@anthropic-ai/claude-code",
      homebrewFormula: "claude-code",
      nativeUpdate: {
        executable: "claude",
        args: ["update"],
        lockKey: "claude-native",
        isCommandPath: isNativeTestCommandPath("/.local/bin/claude"),
      },
    });

    // The install command is a Solla addition; this asserts the update half.
    expect(claudeUpdate.resolve()).toMatchObject({
      provider: driver("claudeAgent"),
      packageName: "@anthropic-ai/claude-code",
      update: {
        command:
          "npm install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@latest",

        executable: "npm",

        args: [
          "install",
          "-g",
          "--allow-scripts=@anthropic-ai/claude-code",
          "@anthropic-ai/claude-code@latest",
        ],

        lockKey: "npm-global",
      },
    });
  });

  it("disables one-click updates for explicit custom binary paths it cannot safely map", () => {
    expect(
      packageToolUpdate.resolve({
        binaryPath: "C:\\Tools\\package-tool\\package-tool.exe",
        env: {
          PATH: "",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
      }),
    ).toMatchObject({
      provider: driver("packageTool"),
      packageName: "@example/package-tool",
      update: null,
      install: null,
    });
  });
});

it("offers a from-scratch install even where the update command cannot bootstrap one", () => {
  // `claude update` / `cursor-agent update` need the binary that is missing,
  // and Homebrew's `upgrade` is not `install`. Each channel therefore carries
  // its own install command rather than reusing the update one.
  const npm = packageToolUpdate.resolve({ binaryPath: "package-tool" });
  expect(npm.install?.command).toBe("npm install -g @example/package-tool@latest");

  const homebrew = packageToolUpdate.resolve({
    binaryPath: "package-tool",
    resolvedCommandPath: "/opt/homebrew/Cellar/package-tool/1.0.0/bin/package-tool",
  });
  expect(homebrew.update?.command).toBe("brew upgrade package-tool");
  expect(homebrew.install?.command).toBe("brew install package-tool");

  const native = nativePackageToolUpdate.resolve({
    binaryPath: "native-package-tool",
    resolvedCommandPath: "/home/example/.local/bin/native-package-tool",
  });
  expect(native.update?.command).toBe("native-package-tool update");
  expect(native.install?.command).toBe("npm install -g @example/native-package-tool@latest");
});

it("installs a registry-less CLI through its vendor script, per platform", () => {
  const resolver = makeScriptInstalledProviderMaintenanceResolver({
    provider: driver("scriptTool"),
    installScript: {
      lockKey: "script-tool-install",
      posix: { executable: "bash", args: ["-lc", "curl -fsSL https://example.test/i.sh | bash"] },
      windows: {
        executable: "powershell",
        args: ["-NoProfile", "-Command", "irm https://example.test/i.ps1 | iex"],
      },
    },
  });
  expect(resolver.resolve().install?.lockKey).toBe("script-tool-install");
  expect(
    resolveProviderInstallScript(
      {
        lockKey: "script-tool-install",
        posix: { executable: "bash", args: ["-lc", "curl -fsSL https://example.test/i.sh | bash"] },
        windows: {
          executable: "powershell",
          args: ["-NoProfile", "-Command", "irm https://example.test/i.ps1 | iex"],
        },
      },
      "win32",
    ).executable,
  ).toBe("powershell");
});

it("carries the install offer to clients on the version advisory", () => {
  // The advisory is the only maintenance channel a snapshot already has, and
  // its update half is silent exactly when the CLI is missing: no current
  // version means status "unknown". The install half must not be.
  const advisory = createProviderVersionAdvisory({
    driver: driver("packageTool"),
    currentVersion: null,
    maintenanceCapabilities: packageToolUpdate.resolve({ binaryPath: "package-tool" }),
  });
  expect(advisory.status).toBe("unknown");
  expect(advisory.canInstall).toBe(true);
  expect(advisory.installCommand).toBe("npm install -g @example/package-tool@latest");
});

const uninstallOf = (
  real: string,
  options: { readonly command?: string; readonly casks?: ReadonlyArray<string> } = {},
  definition: Parameters<typeof resolveProviderUninstallPlan>[0] = {
    packageName: "@example/package-tool",
    homebrewFormula: "example/tap/package-tool",
  },
) =>
  resolveProviderUninstallPlan(definition, {
    resolvedCommandPath: options.command ?? real,
    realCommandPath: real,
    ...(options.casks ? { homebrewCasks: options.casks } : {}),
  });

it("removes a CLI through the package manager its real path proves owns it", () => {
  // npm, with the prefix the package is actually under rather than whatever
  // npm happens to be first on PATH.
  expect(
    uninstallOf("/opt/homebrew/lib/node_modules/@example/package-tool/bin/tool.js", {
      command: "/opt/homebrew/bin/package-tool",
    }),
  ).toMatchObject({
    kind: "command",
    action: {
      command: "npm uninstall -g --prefix /opt/homebrew @example/package-tool",
      lockKey: "npm-global",
    },
  });
  expect(
    uninstallOf(
      "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@example\\package-tool\\cli.js",
    ),
  ).toMatchObject({
    kind: "command",
    action: {
      args: [
        "uninstall",
        "-g",
        "--prefix",
        "C:/Users/me/AppData/Roaming/npm",
        "@example/package-tool",
      ],
    },
  });
  expect(
    uninstallOf("/Users/me/.bun/install/global/node_modules/@example/package-tool/cli.js"),
  ).toMatchObject({ kind: "command", action: { command: "bun remove -g @example/package-tool" } });
  expect(
    uninstallOf("/Users/me/Library/pnpm/global/5/node_modules/@example/package-tool/cli.js"),
  ).toMatchObject({ kind: "command", action: { command: "pnpm remove -g @example/package-tool" } });
  expect(uninstallOf("/opt/homebrew/Cellar/package-tool/1.2.3/bin/package-tool")).toMatchObject({
    kind: "command",
    action: { command: "brew uninstall example/tap/package-tool", lockKey: "homebrew" },
  });
});

it("never guesses how a CLI was installed", () => {
  // Sitting in Homebrew's bin proves nothing: npm, casks and vendor scripts
  // all put files there.
  expect(uninstallOf("/opt/homebrew/bin/package-tool")).toEqual({
    kind: "manual",
    path: "/opt/homebrew/bin/package-tool",
  });
  // A project's own node_modules is not a global install.
  expect(uninstallOf("/Users/me/site/node_modules/@example/package-tool/cli.js")).toMatchObject({
    kind: "manual",
  });
  // Another package's folder that merely resembles it.
  expect(
    uninstallOf("/opt/homebrew/lib/node_modules/@example/package-tool-extra/cli.js"),
  ).toMatchObject({ kind: "manual" });
  expect(uninstallOf("/Users/me/tools/package-tool")).toMatchObject({ kind: "manual" });
  // Nothing found: nothing to plan.
  expect(resolveProviderUninstallPlan({ packageName: "@example/package-tool" }, {})).toBeNull();
  expect(
    resolveProviderUninstallPlan({ packageName: "@example/package-tool" }, { binaryPath: "tool" }),
  ).toBeNull();
});

it("removes a cask-installed CLI only on Homebrew's own record of the cask", () => {
  const definition = { packageName: null, homebrewCask: "script-tool" };
  expect(
    uninstallOf("/opt/homebrew/bin/tool", { casks: ["script-tool"] }, definition),
  ).toMatchObject({ kind: "command", action: { command: "brew uninstall --cask script-tool" } });
  expect(uninstallOf("/opt/homebrew/bin/tool", { casks: ["other"] }, definition)).toMatchObject({
    kind: "manual",
  });
  // The cask is installed, but this copy is not the one Homebrew put there.
  expect(
    uninstallOf("/Users/me/.local/bin/tool", { casks: ["script-tool"] }, definition),
  ).toMatchObject({ kind: "manual" });
});

it("removes exactly what a vendor's own installer is known to leave", () => {
  const definition = {
    packageName: null,
    standaloneInstall: ({ commandPath, realPath }: { commandPath: string; realPath: string }) =>
      realPath.endsWith("/.tool/bin/tool")
        ? [
            { path: commandPath, type: "file" as const },
            { path: realPath, type: "file" as const },
          ]
        : null,
  };
  expect(
    uninstallOf("/Users/me/.tool/bin/tool", { command: "/Users/me/.local/bin/tool" }, definition),
  ).toEqual({
    kind: "files",
    lockKey: "standalone:/Users/me/.tool/bin/tool",
    entries: [
      { path: "/Users/me/.local/bin/tool", type: "file" },
      { path: "/Users/me/.tool/bin/tool", type: "file" },
    ],
  });
  expect(uninstallOf("/Users/me/elsewhere/tool", {}, definition)).toMatchObject({ kind: "manual" });
});

it("tells clients the plan on the version advisory, and nothing when the CLI is missing", () => {
  const plan = (real: string | null) =>
    createProviderVersionAdvisory({
      driver: driver("packageTool"),
      currentVersion: real ? "1.0.0" : null,
      maintenanceCapabilities: packageToolUpdate.resolve(
        real
          ? { binaryPath: real, resolvedCommandPath: real, realCommandPath: real }
          : { binaryPath: "package-tool" },
      ),
    }).uninstall;
  expect(plan("/opt/homebrew/lib/node_modules/@example/package-tool/cli.js")).toEqual({
    kind: "command",
    command: "npm uninstall -g --prefix /opt/homebrew @example/package-tool",
    paths: [],
  });
  expect(plan("/Users/me/tools/package-tool")).toEqual({
    kind: "manual",
    command: null,
    paths: ["/Users/me/tools/package-tool"],
  });
  expect(plan(null)).toBeNull();
});

it.effect("reads the host again on refresh, and plans nothing for a path with no file at it", () =>
  Effect.gen(function* () {
    const dir = yield* makeTempDir("t3-uninstall-refresh");
    NodeFS.mkdirSync(dir, { recursive: true });
    const binaryPath = NodePath.join(NodeFS.realpathSync(dir), "package-tool");

    // Resolved while the CLI is missing, as an instance created before an install is.
    const created = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
      binaryPath,
      env: { PATH: "" },
    });
    expect(created.uninstall).toBeNull();

    NodeFS.writeFileSync(binaryPath, "#!/bin/sh\n", { mode: 0o755 });
    const installed = yield* created.refresh ?? Effect.die("capabilities cannot be refreshed");
    expect(installed.uninstall).toEqual({ kind: "manual", path: binaryPath });

    NodeFS.rmSync(binaryPath);
    const removed = yield* installed.refresh ?? Effect.die("capabilities cannot be refreshed");
    expect(removed.uninstall).toBeNull();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeServices.layer), Effect.provideService(HostProcessPlatform, "darwin")),
);
