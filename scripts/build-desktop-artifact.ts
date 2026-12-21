#!/usr/bin/env node

// @effect-diagnostics nodeBuiltinImport:off - Standalone electron-builder orchestration; runs under plain node, not an Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import { HostProcessArchitecture, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import rootPackageJson from "../package.json" with { type: "json" };
import desktopPackageJson from "../apps/desktop/package.json" with { type: "json" };
import serverPackageJson from "../apps/server/package.json" with { type: "json" };

import { applyWebBrandAssets } from "./apply-web-brand-assets.ts";
import {
  BRAND_ASSET_PATHS,
  resolveWebAssetBrandForChannel,
  type WebAssetBrand,
} from "./lib/brand-assets.ts";
import { getDefaultBuildArch } from "./lib/build-target-arch.ts";
import {
  computeIconsCacheKey,
  computeMacSpeechTranscriberCacheKey,
  computeResourceMonitorCacheKey,
  computeStageDepsCacheKey,
  copyTreeFast,
  populateCacheDirAtomic,
  pruneCacheEntries,
  resolveDesktopCacheDir,
  resolveGitCommonRepoRoot,
  touchCacheEntry,
} from "./lib/desktop-build-cache.ts";
import { desktopBuildLock, desktopBuildLockDir } from "./lib/desktop-build-lock.ts";
import { loadRepoEnv } from "./lib/public-config.ts";
import { resolveCatalogDependencies } from "./lib/resolve-catalog.ts";
import {
  formatWindowsPayloadManifest,
  WINDOWS_PAYLOAD_FILES,
  windowsUnpackedDirName,
} from "./lib/windows-payload-manifest.ts";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/unstable/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

const LINUX_ICON_SIZES = [16, 22, 24, 32, 48, 64, 128, 256, 512] as const;
const DESKTOP_APP_ID = "com.sollacode.app";

const BuildPlatform = Schema.Literals(["mac", "linux", "win"]);
const BuildArch = Schema.Literals(["arm64", "x64", "universal"]);
const BuildCompression = Schema.Literals(["store", "normal", "maximum"]);
export type BuildCompression = typeof BuildCompression.Type;

const WorkspaceConfig = Schema.Struct({
  catalog: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
});
type WorkspaceConfig = typeof WorkspaceConfig.Type;

const StageWorkspaceConfig = Schema.Struct({
  supportedArchitectures: Schema.Struct({
    os: Schema.Array(Schema.String),
    cpu: Schema.Array(Schema.String),
    libc: Schema.optional(Schema.Array(Schema.String)),
  }),
  // pnpm 11 only reads these from pnpm-workspace.yaml (not package.json#pnpm).
  // Without allowBuilds the staged `vp install --prod` fails with
  // ERR_PNPM_IGNORED_BUILDS for packages that have lifecycle scripts.
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
type StageWorkspaceConfig = typeof StageWorkspaceConfig.Type;

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);
const encodeJsonString = Schema.encodeEffect(Schema.UnknownFromJsonString);
const decodeWorkspaceConfig = Schema.decodeEffect(fromYaml(WorkspaceConfig));
const decodeNodePtyManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);
const encodeStageWorkspaceConfig = Schema.encodeEffect(fromYaml(StageWorkspaceConfig));

const readWorkspaceConfig = Effect.fn("readWorkspaceConfig")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const workspaceYaml = yield* fs.readFileString(path.join(repoRoot, "pnpm-workspace.yaml"));
  return yield* decodeWorkspaceConfig(workspaceYaml);
});

interface DesktopBuildIconAssets {
  readonly macIconPng: string;
  readonly linuxIconPng: string;
  readonly windowsIconIco: string;
}

interface PlatformConfig {
  readonly cliFlag: "--mac" | "--linux" | "--win";
  readonly defaultTarget: string;
  readonly archChoices: ReadonlyArray<typeof BuildArch.Type>;
}

export function resolveResourceMonitorRustTargets(
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
): ReadonlyArray<string> {
  if (platform === "mac") {
    if (arch === "universal") {
      return ["aarch64-apple-darwin", "x86_64-apple-darwin"];
    }
    return [arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin"];
  }
  if (platform === "linux") {
    return [arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu"];
  }
  return [arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc"];
}

export function resourceMonitorExecutableName(platform: typeof BuildPlatform.Type): string {
  return platform === "win" ? "t3-resource-monitor.exe" : "t3-resource-monitor";
}

const PLATFORM_CONFIG: Record<typeof BuildPlatform.Type, PlatformConfig> = {
  mac: {
    cliFlag: "--mac",
    defaultTarget: "dmg",
    archChoices: ["arm64", "x64", "universal"],
  },
  linux: {
    cliFlag: "--linux",
    defaultTarget: "AppImage",
    archChoices: ["x64", "arm64"],
  },
  win: {
    cliFlag: "--win",
    defaultTarget: "nsis",
    archChoices: ["x64", "arm64"],
  },
};

interface BuildCliInput {
  readonly platform: Option.Option<typeof BuildPlatform.Type>;
  readonly target: Option.Option<string>;
  readonly arch: Option.Option<typeof BuildArch.Type>;
  readonly buildVersion: Option.Option<string>;
  readonly outputDir: Option.Option<string>;
  readonly skipBuild: Option.Option<boolean>;
  readonly keepStage: Option.Option<boolean>;
  readonly signed: Option.Option<boolean>;
  readonly verbose: Option.Option<boolean>;
  readonly wslPrebuild: Option.Option<string>;
  readonly resourceMonitorPrebuild: Option.Option<string>;
  readonly payloadManifestOut: Option.Option<string>;
  readonly builderTimeoutMinutes: Option.Option<number>;
  readonly compression?: Option.Option<BuildCompression>;
  readonly noCache?: Option.Option<boolean>;
  readonly cacheDir?: Option.Option<string>;
}

function detectHostBuildPlatform(hostPlatform: string): typeof BuildPlatform.Type | undefined {
  if (hostPlatform === "darwin") return "mac";
  if (hostPlatform === "linux") return "linux";
  if (hostPlatform === "win32") return "win";
  return undefined;
}

const getDefaultArch = Effect.fn("getDefaultArch")(function* (platform: typeof BuildPlatform.Type) {
  const config = PLATFORM_CONFIG[platform];
  if (!config) {
    return "x64";
  }

  return yield* getDefaultBuildArch(platform, config);
});

export class UnsupportedHostBuildPlatformError extends Schema.TaggedErrorClass<UnsupportedHostBuildPlatformError>()(
  "UnsupportedHostBuildPlatformError",
  {
    hostPlatform: Schema.String,
  },
) {
  override get message(): string {
    return `Unsupported host platform '${this.hostPlatform}'.`;
  }
}

export class UnsupportedDesktopBuildArchitectureError extends Schema.TaggedErrorClass<UnsupportedDesktopBuildArchitectureError>()(
  "UnsupportedDesktopBuildArchitectureError",
  {
    platform: BuildPlatform,
    arch: BuildArch,
    supportedArchitectures: Schema.Array(BuildArch),
  },
) {
  override get message(): string {
    return `Unsupported architecture '${this.arch}' for ${this.platform}.`;
  }
}

export class PayloadManifestUnsupportedPlatformError extends Schema.TaggedErrorClass<PayloadManifestUnsupportedPlatformError>()(
  "PayloadManifestUnsupportedPlatformError",
  {
    platform: BuildPlatform,
  },
) {
  override get message(): string {
    return `--payload-manifest-out is only supported for Windows builds, not ${this.platform}.`;
  }
}

export class WindowsPayloadFileMissingError extends Schema.TaggedErrorClass<WindowsPayloadFileMissingError>()(
  "WindowsPayloadFileMissingError",
  {
    payloadPath: Schema.String,
    filePath: Schema.String,
  },
) {
  override get message(): string {
    return `The Windows build has no ${this.payloadPath} to fingerprint (looked for ${this.filePath}).`;
  }
}

export class BuildCommandFailedError extends Schema.TaggedErrorClass<BuildCommandFailedError>()(
  "BuildCommandFailedError",
  {
    command: Schema.String,
    exitCode: Schema.Int,
    stdoutTail: Schema.optionalKey(Schema.String),
    stderrTail: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    const outputSections = [
      `Command: ${this.command}`,
      formatOutputSection("stdout", this.stdoutTail ?? ""),
      formatOutputSection("stderr", this.stderrTail ?? ""),
    ].filter((section): section is string => section !== undefined);
    const outputSuffix = outputSections.length > 0 ? `\n\n${outputSections.join("\n\n")}` : "";
    return `Command exited with non-zero exit code (${this.exitCode})${outputSuffix}`;
  }
}

export class BuildCommandTimedOutError extends Schema.TaggedErrorClass<BuildCommandTimedOutError>()(
  "BuildCommandTimedOutError",
  {
    command: Schema.String,
    timeoutMinutes: Schema.Number,
  },
) {
  override get message(): string {
    return `Command did not finish within ${this.timeoutMinutes} minutes and was stopped: ${this.command}. If it legitimately needs longer, raise --builder-timeout-minutes (env: T3CODE_DESKTOP_BUILDER_TIMEOUT_MINUTES).`;
  }
}

export class NsisTemplatePathTooLongError extends Schema.TaggedErrorClass<NsisTemplatePathTooLongError>()(
  "NsisTemplatePathTooLongError",
  {
    path: Schema.String,
    length: Schema.Int,
    limit: Schema.Int,
  },
) {
  override get message(): string {
    return [
      `electron-builder's NSIS template path is ${this.length} characters, over the ${this.limit}-character Windows MAX_PATH limit:`,
      `  ${this.path}`,
      "The makensis that electron-builder runs on macOS and Linux crashes or hangs on such paths. A long checkout path (Vibe worktrees, for example) plus pnpm's long virtual-store directory names push it over.",
      "Reinstall with shorter virtual-store names, then build again:",
      "  pnpm install --frozen-lockfile --config.virtual-store-dir-max-length=40",
      "or build from a checkout with a shorter path.",
    ].join("\n");
  }
}

export class ResourceMonitorBuildOutputMissingError extends Schema.TaggedErrorClass<ResourceMonitorBuildOutputMissingError>()(
  "ResourceMonitorBuildOutputMissingError",
  {
    binaryPath: Schema.String,
    rustTarget: Schema.String,
    platform: BuildPlatform,
    arch: BuildArch,
  },
) {
  override get message(): string {
    return `Resource monitor build for ${this.rustTarget} did not produce ${this.binaryPath}.`;
  }
}

const desktopIconPlatformNames = {
  mac: "macOS",
  linux: "Linux",
  win: "Windows",
} satisfies Record<typeof BuildPlatform.Type, string>;

export class DesktopIconSourceMissingError extends Schema.TaggedErrorClass<DesktopIconSourceMissingError>()(
  "DesktopIconSourceMissingError",
  {
    platform: BuildPlatform,
    sourcePath: Schema.String,
  },
) {
  override get message(): string {
    return `Desktop ${desktopIconPlatformNames[this.platform]} icon source is missing at ${this.sourcePath}`;
  }
}

export class BundledClientAssetsMissingError extends Schema.TaggedErrorClass<BundledClientAssetsMissingError>()(
  "BundledClientAssetsMissingError",
  {
    indexPath: Schema.String,
    missingFiles: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    const preview = this.missingFiles.slice(0, 6).join(", ");
    const suffix = this.missingFiles.length > 6 ? ` (+${this.missingFiles.length - 6} more)` : "";
    return `Bundled client references missing files in ${this.indexPath}: ${preview}${suffix}. Rebuild web/server artifacts.`;
  }
}

export class UnsupportedDesktopBuildPlatformError extends Schema.TaggedErrorClass<UnsupportedDesktopBuildPlatformError>()(
  "UnsupportedDesktopBuildPlatformError",
  {
    platform: Schema.String,
  },
) {
  override get message(): string {
    return `Unsupported platform '${this.platform}'.`;
  }
}

const dependencyResolutionDescriptions = {
  "server-production": "production dependencies",
  "workspace-overrides": "overrides",
  "desktop-runtime": "desktop runtime dependencies",
} as const;
const DependencyResolutionKind = Schema.Literals([
  "server-production",
  "workspace-overrides",
  "desktop-runtime",
]);

export class DesktopBuildDependencyResolutionError extends Schema.TaggedErrorClass<DesktopBuildDependencyResolutionError>()(
  "DesktopBuildDependencyResolutionError",
  {
    kind: DependencyResolutionKind,
    manifestPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not resolve ${dependencyResolutionDescriptions[this.kind]} from ${this.manifestPath}.`;
  }
}

export class MissingServerProductionDependenciesError extends Schema.TaggedErrorClass<MissingServerProductionDependenciesError>()(
  "MissingServerProductionDependenciesError",
  {
    manifestPath: Schema.String,
  },
) {
  override get message(): string {
    return `Could not resolve production dependencies from ${this.manifestPath}.`;
  }
}

const DesktopBuildInputArtifact = Schema.Literals([
  "desktop-dist",
  "desktop-resources",
  "server-dist",
  "bundled-server-client",
]);
type DesktopBuildInputArtifact = typeof DesktopBuildInputArtifact.Type;
const desktopBuildInputArtifactNames = {
  "desktop-dist": "desktopDist",
  "desktop-resources": "desktopResources",
  "server-dist": "serverDist",
  "bundled-server-client": "bundled server client",
} satisfies Record<DesktopBuildInputArtifact, string>;

export class MissingDesktopBuildInputError extends Schema.TaggedErrorClass<MissingDesktopBuildInputError>()(
  "MissingDesktopBuildInputError",
  {
    artifact: DesktopBuildInputArtifact,
    artifactPath: Schema.String,
    buildCommand: Schema.Literal("vp run build:desktop"),
  },
) {
  override get message(): string {
    return `Missing ${desktopBuildInputArtifactNames[this.artifact]} at ${this.artifactPath}. Run '${this.buildCommand}' first.`;
  }
}

export class DesktopBuildDistDirectoryMissingError extends Schema.TaggedErrorClass<DesktopBuildDistDirectoryMissingError>()(
  "DesktopBuildDistDirectoryMissingError",
  {
    distPath: Schema.String,
    platform: BuildPlatform,
    arch: BuildArch,
  },
) {
  override get message(): string {
    return `Build completed but dist directory was not found at ${this.distPath}`;
  }
}

export class DesktopBuildNoArtifactsProducedError extends Schema.TaggedErrorClass<DesktopBuildNoArtifactsProducedError>()(
  "DesktopBuildNoArtifactsProducedError",
  {
    distPath: Schema.String,
    platform: BuildPlatform,
    arch: BuildArch,
  },
) {
  override get message(): string {
    return `Build completed but no files were produced in ${this.distPath}`;
  }
}

export class WslNodePtyPrebuildMissingError extends Schema.TaggedErrorClass<WslNodePtyPrebuildMissingError>()(
  "WslNodePtyPrebuildMissingError",
  {
    prebuildPath: Schema.String,
  },
) {
  override get message(): string {
    return `WSL node-pty prebuild not found at ${this.prebuildPath}.`;
  }
}

export class WslNodePtyManifestReadError extends Schema.TaggedErrorClass<WslNodePtyManifestReadError>()(
  "WslNodePtyManifestReadError",
  {
    manifestPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not read node-pty version from ${this.manifestPath}.`;
  }
}

export class LinuxIconResizeError extends Schema.TaggedErrorClass<LinuxIconResizeError>()(
  "LinuxIconResizeError",
  {
    operation: Schema.Literal("resize"),
    iconSize: Schema.Int,
    primaryTool: Schema.Literal("magick"),
    fallbackTool: Schema.Literal("convert"),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} the Linux desktop icon to ${this.iconSize}x${this.iconSize} with \`${this.primaryTool}\` or \`${this.fallbackTool}\`. Install ImageMagick so either tool is available.`;
  }
}

const collectStreamAsString = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const COMMAND_OUTPUT_TAIL_LENGTH = 20_000;

function appendOutputTail(acc: string, chunk: string): string {
  const next = acc + chunk;
  return next.length > COMMAND_OUTPUT_TAIL_LENGTH ? next.slice(-COMMAND_OUTPUT_TAIL_LENGTH) : next;
}

function formatOutputSection(label: string, output: string): string | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  return `${label} tail:\n${trimmed}`;
}

const collectCommandStream = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  output: NodeJS.WriteStream,
  verbose: boolean,
): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFoldEffect(
      () => "",
      (acc, chunk) =>
        Effect.as(
          verbose ? Effect.sync(() => output.write(chunk)) : Effect.void,
          appendOutputTail(acc, chunk),
        ),
    ),
  );

const spawnAndCollectOutput = Effect.fn("spawnAndCollectOutput")(function* (
  command: ChildProcess.Command,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(command);

  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );

  return { stdout, stderr, exitCode } as const;
});

const resolveGitCommitHash = Effect.fn("resolveGitCommitHash")(function* (repoRoot: string) {
  const result = yield* spawnAndCollectOutput(
    ChildProcess.make("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: repoRoot,
    }),
  ).pipe(
    Effect.orElseSucceed(() => ({
      stdout: "",
      stderr: "",
      exitCode: 1,
    })),
  );

  if (result.exitCode !== 0) {
    return "unknown";
  }
  const hash = result.stdout.trim();
  if (!/^[0-9a-f]{7,40}$/i.test(hash)) {
    return "unknown";
  }
  return hash.toLowerCase();
});

const resolvePythonForNodeGyp = Effect.fn("resolvePythonForNodeGyp")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostPlatform = yield* HostProcessPlatform;
  const env = yield* Config.all({
    configuredPython: Config.string("npm_config_python").pipe(
      Config.orElse(() => Config.string("PYTHON")),
      Config.option,
    ),
    localAppData: Config.string("LOCALAPPDATA").pipe(Config.option),
  });
  const configured = Option.getOrUndefined(env.configuredPython);
  if (configured && (yield* fs.exists(configured))) {
    return configured;
  }

  if (hostPlatform === "win32") {
    const localAppData = Option.getOrUndefined(env.localAppData);
    if (localAppData) {
      for (const version of ["Python313", "Python312", "Python311", "Python310"]) {
        const candidate = path.join(localAppData, "Programs", "Python", version, "python.exe");
        if (yield* fs.exists(candidate)) {
          return candidate;
        }
      }
    }
  }

  const probe = yield* spawnAndCollectOutput(
    ChildProcess.make("python", ["-c", "import sys;print(sys.executable)"]),
  ).pipe(
    Effect.orElseSucceed(() => ({
      stdout: "",
      stderr: "",
      exitCode: 1,
    })),
  );

  if (probe.exitCode !== 0) {
    return undefined;
  }

  const executable = probe.stdout.trim();
  if (!executable || !(yield* fs.exists(executable))) {
    return undefined;
  }

  return executable;
});

interface ResolvedBuildOptions {
  readonly platform: typeof BuildPlatform.Type;
  readonly target: string;
  readonly arch: typeof BuildArch.Type;
  readonly version: string | undefined;
  readonly outputDir: string;
  readonly skipBuild: boolean;
  readonly keepStage: boolean;
  readonly signed: boolean;
  readonly verbose: boolean;
  readonly wslPrebuild: string | undefined;
  readonly resourceMonitorPrebuild: string | undefined;
  readonly payloadManifestOut: string | undefined;
  readonly builderTimeoutMinutes: number;
  readonly compression: BuildCompression | undefined;
  readonly cacheDir: string | undefined;
}

interface StagePackageJson {
  readonly name: string;
  readonly license: "MIT";
  readonly version: string;
  readonly buildVersion: string;
  readonly t3codeCommitHash: string;
  readonly private: true;
  readonly packageManager: string;
  readonly description: string;
  readonly author: string;
  readonly main: string;
  readonly build: Record<string, unknown>;
  readonly dependencies: Record<string, unknown>;
  readonly devDependencies: {
    readonly electron: string;
  };
}

export const STAGE_INSTALL_ARGS = ["install", "--prod"] as const;
export const DESKTOP_ELECTRON_LANGUAGES = ["en-US"] as const;
export const DESKTOP_FILE_EXCLUSIONS = [
  // Source maps account for roughly half of the built server/client output
  // (about 52MB in a representative release tree) and are never loaded during
  // normal operation. Keep them in local dist directories for maintainers,
  // but do not make every user download and install that debugging payload.
  "!**/*.map",
  // T3 Code always passes the user's installed Claude executable to the SDK,
  // so the SDK's optional platform packages (each a ~200MB bundled executable)
  // are dead weight. The trailing dash keeps the SDK's own JS package.
  "!**/node_modules/@anthropic-ai/claude-agent-sdk-*/**/*",
  // transformers.js bundles the web runtime it needs into its Node build and
  // loads onnxruntime-node; the onnxruntime-web package (118MB of browser
  // wasm) is never read on the desktop.
  "!**/node_modules/onnxruntime-web/**/*",
  // gpt-tokenizer's browser bundles, TypeScript sources and codegen data
  // (31MB). The proxy imports its esm build.
  "!**/node_modules/gpt-tokenizer/{dist,src,data}/**/*",
] as const;

/** Native library folders, named the way onnxruntime-node and sharp name them. */
const NATIVE_OS = ["darwin", "linux", "win32"] as const;
const NATIVE_ARCHES = ["arm64", "x64"] as const;
type NativeTarget = readonly [os: (typeof NATIVE_OS)[number], arch: (typeof NATIVE_ARCHES)[number]];

/**
 * The native builds a desktop package can load. Windows keeps Linux x64 as
 * for the same CPU: its WSL backend runs the server, and the voice fallback with it,
 * under Linux Node from the same unpacked files.
 */
export function resolveDesktopNativeTargets(
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
): ReadonlyArray<NativeTarget> {
  const arches = arch === "universal" ? NATIVE_ARCHES : [arch];
  const os = platform === "mac" ? "darwin" : platform === "win" ? "win32" : "linux";
  return [
    ...arches.map((architecture) => [os, architecture] as const),
    ...(platform === "win" ? arches.map((architecture) => ["linux", architecture] as const) : []),
  ];
}

/**
 * Every package ships the native builds for all platforms of onnxruntime-node
 * (each 25-45MB, with DirectML for both Windows architectures) and of sharp's
 * libvips; a package needs only its own. On Windows, where node_modules is
 * unpacked file by file, this was 300MB of the install.
 */
export function resolveDesktopFileExclusions(
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
): ReadonlyArray<string> {
  const keep = resolveDesktopNativeTargets(platform, arch);
  const kept = (os: string, architecture: string) =>
    keep.some(([keptOs, keptArch]) => keptOs === os && keptArch === architecture);
  const native: Array<string> = [];
  for (const os of NATIVE_OS) {
    for (const architecture of NATIVE_ARCHES) {
      if (kept(os, architecture)) continue;
      native.push(`!**/node_modules/onnxruntime-node/bin/napi-v6/${os}/${architecture}/**/*`);
      native.push(`!**/node_modules/@img/sharp-${os}-${architecture}/**/*`);
      native.push(`!**/node_modules/@img/sharp-libvips-${os}-${architecture}/**/*`);
    }
  }
  // The macOS binding loads libonnxruntime.1.dylib. The package's
  // versioned name for the same library is packed as a second 42MB copy.
  native.push("!**/node_modules/onnxruntime-node/bin/napi-v6/darwin/*/libonnxruntime.*.*.*.dylib");
  // musl and other CPUs never run a desktop package.
  native.push(
    "!**/node_modules/@img/sharp-linuxmusl-*/**/*",
    "!**/node_modules/@img/sharp-libvips-linuxmusl-*/**/*",
    "!**/node_modules/@img/sharp-wasm32/**/*",
  );
  return [...DESKTOP_FILE_EXCLUSIONS, ...native];
}
// The WSL backend launches the server with plain `wsl.exe -- node`, which
// cannot read inside an asar archive — and the server bundle externalizes its
// runtime deps, so the whole node_modules tree must be unpacked, not just the
// bundle (otherwise ERR_MODULE_NOT_FOUND: "Cannot find package 'effect'").
// The Windows primary backend reads the same files through the asar redirect,
// so nothing is duplicated.
export const WINDOWS_ASAR_UNPACK = ["apps/server/dist/**", "**/node_modules/**"] as const;
// NSIS script customizations in apps/desktop/resources (see that file).
const WINDOWS_NSIS_INCLUDE = "installer.nsh";
export const DESKTOP_EXTRA_RESOURCES = [
  {
    from: "apps/desktop/prod-resources/resource-monitor",
    to: "resource-monitor",
  },
  {
    from: "apps/desktop/prod-resources/app-update",
    to: "app-update",
  },
] as const;
export const MACOS_SPEECH_TRANSCRIBER_EXTRA_RESOURCE = {
  from: "apps/desktop/prod-resources/macos-speech-transcriber",
  to: "macos-speech-transcriber",
} as const;
export const WINDOWS_ELEVATION_SERVICE_EXTRA_RESOURCE = {
  from: "apps/desktop/prod-resources/windows-elevation-service",
  to: "windows-elevation-service",
} as const;

export function resolveDesktopExtraResources(platform: typeof BuildPlatform.Type) {
  return [
    ...DESKTOP_EXTRA_RESOURCES,
    ...(platform === "mac" ? [MACOS_SPEECH_TRANSCRIBER_EXTRA_RESOURCE] : []),
    ...(platform === "win" ? [WINDOWS_ELEVATION_SERVICE_EXTRA_RESOURCE] : []),
  ];
}

export function resolveFffNativeDependencies(
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
  version: string,
): Record<string, string> {
  const architectures = arch === "universal" ? (["arm64", "x64"] as const) : [arch];

  if (platform === "mac") {
    return Object.fromEntries(
      architectures.map((architecture) => [`@ff-labs/fff-bin-darwin-${architecture}`, version]),
    );
  }

  if (platform === "win") {
    return Object.fromEntries(
      architectures.map((architecture) => [`@ff-labs/fff-bin-win32-${architecture}`, version]),
    );
  }

  return Object.fromEntries(
    architectures.flatMap((architecture) =>
      ["gnu", "musl"].map((libc) => [`@ff-labs/fff-bin-linux-${architecture}-${libc}`, version]),
    ),
  );
}

export function createStageWorkspaceConfig(input: {
  readonly platform: typeof BuildPlatform.Type;
  readonly arch: typeof BuildArch.Type;
  readonly allowBuilds?: Record<string, boolean>;
  readonly patchedDependencies?: Record<string, string>;
  readonly overrides?: Record<string, string>;
}): StageWorkspaceConfig {
  const { platform, arch, allowBuilds, patchedDependencies, overrides } = input;
  const hostOs = platform === "mac" ? "darwin" : platform === "win" ? "win32" : "linux";
  const hostCpu = arch === "universal" ? ["arm64", "x64"] : [arch];
  // Linux AppImages and Windows WSL backends both execute a Linux/glibc Node
  // process that loads Linux-native optional deps at runtime (e.g.
  // @yuuang/ffi-rs-linux-x64-gnu). Keep libc explicit so pnpm includes those
  // optional packages in the staged production install.
  const supportedArchitectures =
    platform === "linux"
      ? {
          os: [hostOs],
          cpu: hostCpu,
          libc: ["glibc"],
        }
      : platform === "win"
        ? {
            os: Array.from(new Set([hostOs, "linux"])),
            cpu: hostCpu,
            libc: ["glibc"],
          }
        : {
            os: [hostOs],
            cpu: hostCpu,
          };

  return {
    supportedArchitectures,
    ...(allowBuilds && Object.keys(allowBuilds).length > 0 ? { allowBuilds } : {}),
    ...(patchedDependencies && Object.keys(patchedDependencies).length > 0
      ? { patchedDependencies }
      : {}),
    ...(overrides && Object.keys(overrides).length > 0 ? { overrides } : {}),
  };
}

export function createStagePatchedDependencies(
  patchedDependencies: Record<string, string>,
  dependencies: Record<string, unknown>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(patchedDependencies).filter(([patchKey]) =>
      Object.hasOwn(dependencies, getPatchedDependencyPackageName(patchKey)),
    ),
  );
}

function getPatchedDependencyPackageName(patchKey: string): string {
  const versionSeparator = patchKey.lastIndexOf("@");
  return versionSeparator > 0 ? patchKey.slice(0, versionSeparator) : patchKey;
}

const AzureTrustedSigningOptionsConfig = Config.all({
  publisherName: Config.string("AZURE_TRUSTED_SIGNING_PUBLISHER_NAME"),
  endpoint: Config.string("AZURE_TRUSTED_SIGNING_ENDPOINT"),
  certificateProfileName: Config.string("AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME"),
  codeSigningAccountName: Config.string("AZURE_TRUSTED_SIGNING_ACCOUNT_NAME"),
  fileDigest: Config.string("AZURE_TRUSTED_SIGNING_FILE_DIGEST").pipe(Config.withDefault("SHA256")),
  timestampDigest: Config.string("AZURE_TRUSTED_SIGNING_TIMESTAMP_DIGEST").pipe(
    Config.withDefault("SHA256"),
  ),
  timestampRfc3161: Config.string("AZURE_TRUSTED_SIGNING_TIMESTAMP_RFC3161").pipe(
    Config.withDefault("http://timestamp.acs.microsoft.com"),
  ),
});

// Bounds the electron-builder step so a wedged packager (makensis has hung in an
// unkillable state) fails the build instead of blocking it forever. Signed mac
// builds notarize inside this step, so the default leaves plenty of room.
export const DEFAULT_BUILDER_TIMEOUT_MINUTES = 90;
const BuilderTimeoutMinutes = Schema.Finite.check(Schema.isGreaterThan(0));

const BuildEnvConfig = Config.all({
  platform: Config.schema(BuildPlatform, "T3CODE_DESKTOP_PLATFORM").pipe(Config.option),
  target: Config.string("T3CODE_DESKTOP_TARGET").pipe(Config.option),
  arch: Config.schema(BuildArch, "T3CODE_DESKTOP_ARCH").pipe(Config.option),
  version: Config.string("T3CODE_DESKTOP_VERSION").pipe(Config.option),
  outputDir: Config.string("T3CODE_DESKTOP_OUTPUT_DIR").pipe(Config.option),
  skipBuild: Config.boolean("T3CODE_DESKTOP_SKIP_BUILD").pipe(Config.withDefault(false)),
  keepStage: Config.boolean("T3CODE_DESKTOP_KEEP_STAGE").pipe(Config.withDefault(false)),
  signed: Config.boolean("T3CODE_DESKTOP_SIGNED").pipe(Config.withDefault(false)),
  verbose: Config.boolean("T3CODE_DESKTOP_VERBOSE").pipe(Config.withDefault(false)),
  // Path to a prebuilt Linux node-pty binary (pty.node) for the target arch,
  // produced by the Linux CI job and handed to the Windows packaging job. Placed
  // into the staged node-pty so the WSL backend ships a ready binary and never
  // compiles on the user's machine.
  wslPrebuild: Config.string("T3CODE_DESKTOP_WSL_PREBUILD").pipe(Config.option),
  // Cross-platform packaging can reuse a target-native monitor built by that
  // platform's CI/toolchain instead of requiring (for example) MSVC link.exe
  // on a macOS packaging host.
  resourceMonitorPrebuild: Config.string("T3CODE_DESKTOP_RESOURCE_MONITOR_PREBUILD").pipe(
    Config.option,
  ),
  builderTimeoutMinutes: Config.schema(
    BuilderTimeoutMinutes,
    "T3CODE_DESKTOP_BUILDER_TIMEOUT_MINUTES",
  ).pipe(Config.option),
  compression: Config.schema(BuildCompression, "T3CODE_DESKTOP_COMPRESSION").pipe(Config.option),
  noCache: Config.boolean("T3CODE_DESKTOP_NO_CACHE").pipe(Config.withDefault(false)),
  cacheDir: Config.string("T3CODE_DESKTOP_CACHE_DIR").pipe(Config.option),
});

const resolveBooleanFlag = (flag: Option.Option<boolean>, envValue: boolean) =>
  Option.getOrElse(flag, () => envValue);
const mergeOptions = <A>(a: Option.Option<A>, b: Option.Option<A>, defaultValue: A) =>
  Option.getOrElse(a, () => Option.getOrElse(b, () => defaultValue));

export const resolveBuildOptions = Effect.fn("resolveBuildOptions")(function* (
  input: BuildCliInput,
) {
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const env = yield* BuildEnvConfig;
  const hostPlatform = yield* HostProcessPlatform;

  const platform = mergeOptions(
    input.platform,
    env.platform,
    detectHostBuildPlatform(hostPlatform),
  );

  if (!platform) {
    return yield* new UnsupportedHostBuildPlatformError({ hostPlatform });
  }

  const target = mergeOptions(input.target, env.target, PLATFORM_CONFIG[platform].defaultTarget);
  const defaultArch = yield* getDefaultArch(platform);
  const arch = mergeOptions(input.arch, env.arch, defaultArch);
  const supportedArchitectures = PLATFORM_CONFIG[platform].archChoices;
  if (!supportedArchitectures.includes(arch)) {
    return yield* new UnsupportedDesktopBuildArchitectureError({
      platform,
      arch,
      supportedArchitectures: [...supportedArchitectures],
    });
  }
  const version = mergeOptions(input.buildVersion, env.version, undefined);
  const outputDir = path.resolve(repoRoot, mergeOptions(input.outputDir, env.outputDir, "release"));

  const skipBuild = resolveBooleanFlag(input.skipBuild, env.skipBuild);
  const keepStage = resolveBooleanFlag(input.keepStage, env.keepStage);
  const signed = resolveBooleanFlag(input.signed, env.signed);
  const verbose = resolveBooleanFlag(input.verbose, env.verbose);

  const wslPrebuild =
    Option.getOrUndefined(input.wslPrebuild) ?? Option.getOrUndefined(env.wslPrebuild);
  const resourceMonitorPrebuild =
    Option.getOrUndefined(input.resourceMonitorPrebuild) ??
    Option.getOrUndefined(env.resourceMonitorPrebuild);
  // Flag only: the release reuses its build environment for the Mac build.
  const payloadManifestOut = Option.getOrUndefined(input.payloadManifestOut);
  if (payloadManifestOut !== undefined && platform !== "win") {
    return yield* new PayloadManifestUnsupportedPlatformError({ platform });
  }
  const builderTimeoutMinutes = mergeOptions(
    input.builderTimeoutMinutes,
    env.builderTimeoutMinutes,
    DEFAULT_BUILDER_TIMEOUT_MINUTES,
  );
  const compression =
    Option.getOrUndefined(input.compression ?? Option.none()) ??
    Option.getOrUndefined(env.compression);
  const noCache = resolveBooleanFlag(input.noCache ?? Option.none(), env.noCache);
  const configuredCacheDir =
    Option.getOrUndefined(input.cacheDir ?? Option.none()) ?? Option.getOrUndefined(env.cacheDir);
  const cacheDir = resolveDesktopCacheDir({
    repoRoot,
    noCache,
    ...(configuredCacheDir !== undefined ? { cacheDir: configuredCacheDir } : {}),
    ...(!noCache && configuredCacheDir === undefined
      ? (() => {
          const commonRepoRoot = resolveGitCommonRepoRoot(repoRoot);
          return commonRepoRoot !== undefined ? { commonRepoRoot } : {};
        })()
      : {}),
  });

  return {
    platform,
    target,
    arch,
    version,
    outputDir,
    skipBuild,
    keepStage,
    signed,
    verbose,
    wslPrebuild,
    resourceMonitorPrebuild,
    payloadManifestOut:
      payloadManifestOut === undefined ? undefined : path.resolve(repoRoot, payloadManifestOut),
    builderTimeoutMinutes,
    compression,
    cacheDir,
  } satisfies ResolvedBuildOptions;
});

export function localVpCommand(repoRoot: string, args: ReadonlyArray<string>) {
  return {
    command: process.execPath,
    args: [NodePath.join(repoRoot, "node_modules/vite-plus/bin/vp"), ...args],
    shell: false,
  } as const;
}

const runCommandUnbounded = Effect.fn("runCommand")(function* (
  command: ChildProcess.Command,
  options: {
    readonly label: string;
    readonly verbose: boolean;
  },
) {
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* commandSpawner.spawn(command);
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectCommandStream(child.stdout, process.stdout, options.verbose),
      collectCommandStream(child.stderr, process.stderr, options.verbose),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );

  if (exitCode !== 0) {
    return yield* new BuildCommandFailedError({
      command: options.label,
      exitCode,
      ...(stdout.trim() ? { stdoutTail: stdout } : {}),
      ...(stderr.trim() ? { stderrTail: stderr } : {}),
    });
  }
});

// How long stopping a timed-out command may take. Longer than the command's own
// `forceKillAfter`, so a killable process is always reaped before we give up.
const COMMAND_STOP_GRACE = Duration.seconds(30);

/**
 * Runs a build command. With `timeoutMinutes`, the command is stopped and the
 * build fails with BuildCommandTimedOutError once that time passes. Give such a
 * command `forceKillAfter` so SIGTERM escalates to SIGKILL.
 *
 * The command runs on a detached fiber in its own scope. Stopping it waits for
 * the process to exit, and a process wedged in the kernel (as makensis has been)
 * never does, so that wait is bounded and the failure is reported regardless.
 */
export const runCommand = (
  command: ChildProcess.Command,
  options: {
    readonly label: string;
    readonly verbose: boolean;
    readonly timeoutMinutes?: number;
  },
) => {
  const run = Effect.scoped(runCommandUnbounded(command, options));
  const timeoutMinutes = options.timeoutMinutes;
  if (timeoutMinutes === undefined) return run;
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkDetach(run);
    const stop = Fiber.interrupt(fiber).pipe(Effect.timeout(COMMAND_STOP_GRACE), Effect.ignore);
    // Decide the timeout before stopping anything: stopping makes the joined
    // fiber end as interrupted, which must not be what the build reports.
    const finished = yield* Fiber.join(fiber).pipe(
      Effect.timeoutOption(Duration.minutes(timeoutMinutes)),
      Effect.onInterrupt(() => stop),
    );
    if (Option.isSome(finished)) return finished.value;
    yield* stop;
    return yield* new BuildCommandTimedOutError({ command: options.label, timeoutMinutes });
  });
};

export const MAC_DMG_DETACH_RETRY_MAX_ATTEMPTS = 3;

export function isRetryableMacDmgDetachFailure(error: BuildCommandFailedError): boolean {
  const output = `${error.stderrTail ?? ""}\n${error.stdoutTail ?? ""}`.toLowerCase();
  if (output.includes("unable to detach device cleanly")) {
    return true;
  }
  if (
    output.includes("hdiutil") &&
    output.includes("couldn't eject") &&
    output.includes("resource busy")
  ) {
    return true;
  }
  return output.includes("dmgbuild") && output.includes("resource busy");
}

const cleanupMountedMacDmgVolumes = Effect.fn("cleanupMountedMacDmgVolumes")(function* (
  productName: string,
  verbose: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const volumesDir = "/Volumes";
  const entries = yield* fs
    .readDirectory(volumesDir)
    .pipe(Effect.orElseSucceed(() => [] as string[]));
  const matching = entries.filter(
    (entry) => entry === productName || entry.startsWith(`${productName} `),
  );
  for (const volume of matching) {
    const volumePath = NodePath.join(volumesDir, volume);
    yield* Effect.logWarning(
      `[desktop-artifact] Force-detaching lingering macOS DMG volume '${volumePath}' before retry...`,
    );
    yield* runCommand(ChildProcess.make("hdiutil", ["detach", "-force", volumePath]), {
      label: `hdiutil detach -force ${volumePath}`,
      verbose,
    }).pipe(Effect.ignore);
  }
});

export const runElectronBuilderWithMacDmgRetry = Effect.fn("runElectronBuilderWithMacDmgRetry")(
  function* (options: {
    readonly platform: typeof BuildPlatform.Type;
    readonly productName: string;
    readonly makeCommand: () => ChildProcess.Command;
    readonly label: string;
    readonly verbose: boolean;
    readonly timeoutMinutes?: number;
    readonly maxAttempts?: number;
    readonly retryDelaySeconds?: (attempt: number) => number;
    readonly cleanupVolumes?: (productName: string) => Effect.Effect<void, never, never>;
  }) {
    const maxAttempts =
      options.platform === "mac"
        ? Math.max(1, options.maxAttempts ?? MAC_DMG_DETACH_RETRY_MAX_ATTEMPTS)
        : 1;
    const retryDelaySeconds = options.retryDelaySeconds ?? ((attempt) => attempt * 3);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const outcome = yield* Effect.result(
        runCommand(options.makeCommand(), {
          label: options.label,
          verbose: options.verbose,
          ...(options.timeoutMinutes !== undefined
            ? { timeoutMinutes: options.timeoutMinutes }
            : {}),
        }),
      );
      if (outcome._tag === "Success") {
        return;
      }
      const error = outcome.failure;
      const canRetry =
        options.platform === "mac" &&
        attempt < maxAttempts &&
        error._tag === "BuildCommandFailedError" &&
        isRetryableMacDmgDetachFailure(error);
      if (!canRetry) {
        return yield* error;
      }
      const waitSeconds = retryDelaySeconds(attempt);
      yield* Effect.logWarning(
        `[desktop-artifact] electron-builder hit transient macOS DMG detach contention (attempt ${attempt}/${maxAttempts}); cleaning up mounted volumes and retrying in ${waitSeconds}s...`,
      );
      if (options.cleanupVolumes !== undefined) {
        yield* options.cleanupVolumes(options.productName);
      } else {
        yield* cleanupMountedMacDmgVolumes(options.productName, options.verbose);
      }
      if (waitSeconds > 0) {
        yield* Effect.sleep(Duration.seconds(waitSeconds));
      }
    }
  },
);

export function resolveMacSpeechTranscriberTargets(
  arch: typeof BuildArch.Type,
): ReadonlyArray<string> {
  if (arch === "universal") {
    return ["arm64-apple-macosx26.0", "x86_64-apple-macosx26.0"];
  }
  return [arch === "arm64" ? "arm64-apple-macosx26.0" : "x86_64-apple-macosx26.0"];
}

const probeToolVersion = Effect.fn("probeToolVersion")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  const result = yield* spawnAndCollectOutput(ChildProcess.make(command, args, { cwd })).pipe(
    Effect.orElseSucceed(() => ({ stdout: "", stderr: "", exitCode: 1 })),
  );
  if (result.exitCode !== 0) return undefined;
  const firstLine = (result.stdout || result.stderr).trim().split(/\r?\n/)[0]?.trim();
  return firstLine || undefined;
});

const stageMacSpeechTranscriber = Effect.fn("stageMacSpeechTranscriber")(function* (input: {
  readonly repoRoot: string;
  readonly stageResourcesDir: string;
  readonly platform: typeof BuildPlatform.Type;
  readonly arch: typeof BuildArch.Type;
  readonly verbose: boolean;
  readonly cacheDir: string | undefined;
}) {
  if (input.platform !== "mac") return { cached: false };
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourcePath = path.join(
    input.repoRoot,
    "apps/desktop/resources/native/MacSpeechTranscriber.swift",
  );
  const outputPath = path.join(input.stageResourcesDir, "macos-speech-transcriber");
  const targets = resolveMacSpeechTranscriberTargets(input.arch);

  let cacheEntryDir: string | undefined;
  let cacheBucketDir: string | undefined;
  if (input.cacheDir !== undefined) {
    const swiftcVersion = yield* probeToolVersion(
      "/usr/bin/xcrun",
      ["swiftc", "--version"],
      input.repoRoot,
    );
    if (swiftcVersion !== undefined) {
      const cacheKey = computeMacSpeechTranscriberCacheKey({
        repoRoot: input.repoRoot,
        arch: input.arch,
        targets,
        swiftcVersion,
      });
      cacheBucketDir = path.join(input.cacheDir, "macos-speech-transcriber");
      cacheEntryDir = path.join(cacheBucketDir, cacheKey);
      const cachedBinary = path.join(cacheEntryDir, "macos-speech-transcriber");
      if (yield* fs.exists(cachedBinary)) {
        yield* fs.copyFile(cachedBinary, outputPath);
        yield* fs.chmod(outputPath, 0o755);
        touchCacheEntry(cacheEntryDir);
        yield* Effect.log(
          `[desktop-artifact] Reused cached Apple native speech helper (${input.arch}).`,
        );
        return { cached: true };
      }
    }
  }

  const targetOutputs = yield* Effect.forEach(
    targets,
    (target) =>
      Effect.gen(function* () {
        const targetOutput =
          targets.length === 1
            ? outputPath
            : `${outputPath}.${target.startsWith("arm64") ? "arm64" : "x64"}`;
        yield* runCommand(
          ChildProcess.make(
            "/usr/bin/xcrun",
            [
              "swiftc",
              "-parse-as-library",
              sourcePath,
              "-o",
              targetOutput,
              "-framework",
              "Speech",
              "-framework",
              "AVFoundation",
              "-target",
              target,
            ],
            { cwd: input.repoRoot },
          ),
          { label: `swiftc MacSpeechTranscriber (${target})`, verbose: input.verbose },
        );
        return targetOutput;
      }),
    { concurrency: "unbounded" },
  );

  if (targetOutputs.length > 1) {
    yield* runCommand(
      ChildProcess.make("/usr/bin/lipo", ["-create", ...targetOutputs, "-output", outputPath]),
      { label: "lipo MacSpeechTranscriber", verbose: input.verbose },
    );
    yield* Effect.forEach(
      targetOutputs,
      (file) => fs.remove(file, { force: true }).pipe(Effect.ignore),
      { concurrency: "unbounded" },
    );
  }

  if (cacheEntryDir && cacheBucketDir) {
    const entryDir = cacheEntryDir;
    const bucketDir = cacheBucketDir;
    yield* Effect.tryPromise(() =>
      populateCacheDirAtomic(entryDir, (tempDir) => {
        const targetFile = path.join(tempDir, "macos-speech-transcriber");
        NodeFS.copyFileSync(outputPath, targetFile);
        NodeFS.chmodSync(targetFile, 0o755);
      }),
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() =>
          pruneCacheEntries(bucketDir, { prefix: `mac-${input.arch}-`, maxEntries: 4 }),
        ),
      ),
      Effect.ignore,
    );
  }

  yield* Effect.log(`[desktop-artifact] Staged Apple native speech helper (${input.arch}).`);
  return { cached: false };
});

const stageWindowsElevationService = Effect.fn("stageWindowsElevationService")(function* (input: {
  readonly repoRoot: string;
  readonly stageResourcesDir: string;
  readonly platform: typeof BuildPlatform.Type;
}) {
  if (input.platform !== "win") return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourceDirectory = path.join(
    input.repoRoot,
    "apps/desktop/native/windows-elevation-service",
  );
  const destinationDirectory = path.join(input.stageResourcesDir, "windows-elevation-service");
  yield* fs.remove(destinationDirectory, { recursive: true, force: true }).pipe(Effect.ignore);
  yield* fs.copy(sourceDirectory, destinationDirectory);
  yield* Effect.log("[desktop-artifact] Staged Windows elevation service sources.");
});

const stageResourceMonitor = Effect.fn("stageResourceMonitor")(function* (input: {
  readonly repoRoot: string;
  readonly stageResourcesDir: string;
  readonly platform: typeof BuildPlatform.Type;
  readonly arch: typeof BuildArch.Type;
  readonly verbose: boolean;
  readonly prebuildPath: string | undefined;
  readonly cacheDir: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestPath = path.join(input.repoRoot, "native/resource-monitor/Cargo.toml");
  const executableName = resourceMonitorExecutableName(input.platform);
  const rustTargets = resolveResourceMonitorRustTargets(input.platform, input.arch);
  const destinationDirectory = path.join(input.stageResourcesDir, "resource-monitor");
  const destinationPath = path.join(destinationDirectory, executableName);

  yield* fs.remove(destinationDirectory, { recursive: true, force: true }).pipe(Effect.ignore);
  yield* fs.makeDirectory(destinationDirectory, { recursive: true });

  if (input.prebuildPath !== undefined) {
    if (!(yield* fs.exists(input.prebuildPath))) {
      return yield* new ResourceMonitorBuildOutputMissingError({
        binaryPath: input.prebuildPath,
        rustTarget: "prebuilt",
        platform: input.platform,
        arch: input.arch,
      });
    }
    yield* fs.copyFile(input.prebuildPath, destinationPath);
    if (input.platform !== "win") {
      yield* fs.chmod(destinationPath, 0o755);
    }
    yield* Effect.log(
      `[desktop-artifact] Reusing resource-monitor prebuild: ${input.prebuildPath}`,
    );
    return { cached: true };
  }

  let cacheEntryDir: string | undefined;
  let cacheBucketDir: string | undefined;
  if (input.cacheDir !== undefined) {
    const rustcCommand = yield* resolveSpawnCommand("rustc", ["--version"]);
    const rustcVersion = yield* probeToolVersion(
      rustcCommand.command,
      rustcCommand.args,
      input.repoRoot,
    );
    if (rustcVersion !== undefined) {
      const cacheKey = computeResourceMonitorCacheKey({
        repoRoot: input.repoRoot,
        platform: input.platform,
        arch: input.arch,
        rustTargets,
        rustcVersion,
      });
      cacheBucketDir = path.join(input.cacheDir, "resource-monitor");
      cacheEntryDir = path.join(cacheBucketDir, cacheKey);
      const cachedBinary = path.join(cacheEntryDir, executableName);
      if (yield* fs.exists(cachedBinary)) {
        yield* fs.copyFile(cachedBinary, destinationPath);
        if (input.platform !== "win") {
          yield* fs.chmod(destinationPath, 0o755);
        }
        // Keep cargo's conventional output path populated when single-target so
        // CI steps collecting native/resource-monitor/target/... always find it.
        if (rustTargets.length === 1) {
          const targetBinaryPath = path.join(
            input.repoRoot,
            "native/resource-monitor/target",
            rustTargets[0]!,
            "release",
            executableName,
          );
          if (!(yield* fs.exists(targetBinaryPath))) {
            yield* fs.makeDirectory(path.dirname(targetBinaryPath), { recursive: true });
            yield* fs.copyFile(cachedBinary, targetBinaryPath);
            if (input.platform !== "win") {
              yield* fs.chmod(targetBinaryPath, 0o755);
            }
          }
        }
        touchCacheEntry(cacheEntryDir);
        yield* Effect.log(
          `[desktop-artifact] Reused cached resource-monitor binary (${input.platform}/${input.arch}).`,
        );
        return { cached: true };
      }
    }
  }

  const builtBinaries: string[] = [];
  for (const rustTarget of rustTargets) {
    const spawnCommand = yield* resolveSpawnCommand("cargo", [
      "build",
      "--locked",
      "--release",
      "--manifest-path",
      manifestPath,
      "--target",
      rustTarget,
    ]);
    yield* runCommand(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: input.repoRoot,
        shell: spawnCommand.shell,
      }),
      {
        label: `cargo build resource monitor (${rustTarget})`,
        verbose: input.verbose,
      },
    );

    const binaryPath = path.join(
      input.repoRoot,
      "native/resource-monitor/target",
      rustTarget,
      "release",
      executableName,
    );
    if (!(yield* fs.exists(binaryPath))) {
      return yield* new ResourceMonitorBuildOutputMissingError({
        binaryPath,
        rustTarget,
        platform: input.platform,
        arch: input.arch,
      });
    }
    builtBinaries.push(binaryPath);
  }

  if (builtBinaries.length === 1) {
    yield* fs.copyFile(builtBinaries[0]!, destinationPath);
  } else {
    yield* runCommand(
      ChildProcess.make("lipo", ["-create", ...builtBinaries, "-output", destinationPath]),
      {
        label: "lipo resource monitor universal binary",
        verbose: input.verbose,
      },
    );
  }

  if (input.platform !== "win") {
    yield* fs.chmod(destinationPath, 0o755);
  }

  if (cacheEntryDir && cacheBucketDir) {
    const entryDir = cacheEntryDir;
    const bucketDir = cacheBucketDir;
    yield* Effect.tryPromise(() =>
      populateCacheDirAtomic(entryDir, (tempDir) => {
        const targetFile = path.join(tempDir, executableName);
        NodeFS.copyFileSync(destinationPath, targetFile);
        if (input.platform !== "win") {
          NodeFS.chmodSync(targetFile, 0o755);
        }
      }),
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() =>
          pruneCacheEntries(bucketDir, {
            prefix: `${input.platform}-${input.arch}-`,
            maxEntries: 4,
          }),
        ),
      ),
      Effect.ignore,
    );
  }

  return { cached: false };
});

function generateMacIconSet(
  sourcePng: string,
  targetIcns: string,
  tmpRoot: string,
  path: Path.Path,
  verbose: boolean,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const iconsetDir = path.join(tmpRoot, "icon.iconset");
    yield* fs.makeDirectory(iconsetDir, { recursive: true });

    const iconSizes = [16, 32, 128, 256, 512] as const;
    const resizeTasks = iconSizes.flatMap((size) => [
      {
        dimension: size,
        outPath: path.join(iconsetDir, `icon_${size}x${size}.png`),
        label: `sips icon ${size}x${size}`,
      },
      {
        dimension: size * 2,
        outPath: path.join(iconsetDir, `icon_${size}x${size}@2x.png`),
        label: `sips icon ${size}x${size}@2x`,
      },
    ]);
    yield* Effect.forEach(
      resizeTasks,
      (task) =>
        runCommand(
          ChildProcess.make(
            {},
          )`sips -z ${task.dimension} ${task.dimension} ${sourcePng} --out ${task.outPath}`,
          { label: task.label, verbose },
        ),
      { concurrency: "unbounded" },
    );

    yield* runCommand(ChildProcess.make({})`iconutil -c icns ${iconsetDir} -o ${targetIcns}`, {
      label: "iconutil icns",
      verbose,
    });
  });
}

function stageMacIcons(
  stageResourcesDir: string,
  sourcePng: string,
  verbose: boolean,
  cacheDir: string | undefined,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!(yield* fs.exists(sourcePng))) {
      return yield* new DesktopIconSourceMissingError({
        platform: "mac",
        sourcePath: sourcePng,
      });
    }

    const iconPngPath = path.join(stageResourcesDir, "icon.png");
    const iconIcnsPath = path.join(stageResourcesDir, "icon.icns");

    let cacheEntryDir: string | undefined;
    let cacheBucketDir: string | undefined;
    if (cacheDir !== undefined) {
      const cacheKey = computeIconsCacheKey({ platform: "mac", sourcePath: sourcePng });
      cacheBucketDir = path.join(cacheDir, "icons");
      cacheEntryDir = path.join(cacheBucketDir, cacheKey);
      const cachedPng = path.join(cacheEntryDir, "icon.png");
      const cachedIcns = path.join(cacheEntryDir, "icon.icns");
      if ((yield* fs.exists(cachedPng)) && (yield* fs.exists(cachedIcns))) {
        yield* Effect.all(
          [fs.copyFile(cachedPng, iconPngPath), fs.copyFile(cachedIcns, iconIcnsPath)],
          { concurrency: "unbounded" },
        );
        touchCacheEntry(cacheEntryDir);
        yield* Effect.log("[desktop-artifact] Reused cached macOS icon set.");
        return { cached: true };
      }
    }

    const tmpRoot = yield* fs.makeTempDirectoryScoped({
      prefix: "t3code-icon-build-",
    });

    yield* Effect.all(
      [
        runCommand(ChildProcess.make({})`sips -z 512 512 ${sourcePng} --out ${iconPngPath}`, {
          label: "sips mac icon",
          verbose,
        }),
        generateMacIconSet(sourcePng, iconIcnsPath, tmpRoot, path, verbose),
      ],
      { concurrency: "unbounded" },
    );

    if (cacheEntryDir && cacheBucketDir) {
      const entryDir = cacheEntryDir;
      const bucketDir = cacheBucketDir;
      yield* Effect.tryPromise(() =>
        populateCacheDirAtomic(entryDir, (tempDir) => {
          NodeFS.copyFileSync(iconPngPath, path.join(tempDir, "icon.png"));
          NodeFS.copyFileSync(iconIcnsPath, path.join(tempDir, "icon.icns"));
        }),
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => pruneCacheEntries(bucketDir, { prefix: "mac-", maxEntries: 6 })),
        ),
        Effect.ignore,
      );
    }

    return { cached: false };
  });
}

function stageLinuxIcons(
  stageResourcesDir: string,
  sourcePng: string,
  verbose: boolean,
  cacheDir: string | undefined,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!(yield* fs.exists(sourcePng))) {
      return yield* new DesktopIconSourceMissingError({
        platform: "linux",
        sourcePath: sourcePng,
      });
    }

    const iconPath = path.join(stageResourcesDir, "icon.png");
    const iconsDir = path.join(stageResourcesDir, "icons");

    let cacheEntryDir: string | undefined;
    let cacheBucketDir: string | undefined;
    if (cacheDir !== undefined) {
      const cacheKey = computeIconsCacheKey({
        platform: "linux",
        sourcePath: sourcePng,
        sizes: LINUX_ICON_SIZES,
      });
      cacheBucketDir = path.join(cacheDir, "icons");
      cacheEntryDir = path.join(cacheBucketDir, cacheKey);
      const cachedIcon = path.join(cacheEntryDir, "icon.png");
      const cachedIconsDir = path.join(cacheEntryDir, "icons");
      if ((yield* fs.exists(cachedIcon)) && (yield* fs.exists(cachedIconsDir))) {
        yield* fs.copyFile(cachedIcon, iconPath);
        yield* Effect.sync(() => copyTreeFast(cachedIconsDir, iconsDir));
        touchCacheEntry(cacheEntryDir);
        yield* Effect.log("[desktop-artifact] Reused cached Linux icon set.");
        return { cached: true };
      }
    }

    yield* fs.copyFile(sourcePng, iconPath);
    yield* fs.makeDirectory(iconsDir, { recursive: true });
    yield* Effect.forEach(
      LINUX_ICON_SIZES,
      (iconSize) =>
        stageLinuxIconSize(
          sourcePng,
          path.join(iconsDir, `${iconSize}x${iconSize}.png`),
          iconSize,
          verbose,
        ),
      { concurrency: "unbounded" },
    );

    if (cacheEntryDir && cacheBucketDir) {
      const entryDir = cacheEntryDir;
      const bucketDir = cacheBucketDir;
      yield* Effect.tryPromise(() =>
        populateCacheDirAtomic(entryDir, (tempDir) => {
          NodeFS.copyFileSync(iconPath, path.join(tempDir, "icon.png"));
          copyTreeFast(iconsDir, path.join(tempDir, "icons"));
        }),
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => pruneCacheEntries(bucketDir, { prefix: "linux-", maxEntries: 6 })),
        ),
        Effect.ignore,
      );
    }

    return { cached: false };
  });
}

export function stageLinuxIconSize(
  sourcePng: string,
  targetPng: string,
  iconSize: number,
  verbose: boolean,
) {
  const resize = (command: string) =>
    runCommand(
      ChildProcess.make(command, [sourcePng, "-resize", `${iconSize}x${iconSize}`, targetPng]),
      { label: `${command} linux icon ${iconSize}x${iconSize}`, verbose },
    );

  return resize("magick").pipe(
    Effect.catch((primaryCause) =>
      resize("convert").pipe(
        Effect.mapError(
          (fallbackCause) =>
            new LinuxIconResizeError({
              operation: "resize",
              iconSize,
              primaryTool: "magick",
              fallbackTool: "convert",
              cause: new AggregateError(
                [primaryCause, fallbackCause],
                "Both Linux icon resize tool attempts failed.",
                { cause: primaryCause },
              ),
            }),
        ),
      ),
    ),
  );
}

function stageWindowsIcons(stageResourcesDir: string, sourceIco: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!(yield* fs.exists(sourceIco))) {
      return yield* new DesktopIconSourceMissingError({
        platform: "win",
        sourcePath: sourceIco,
      });
    }

    const iconPath = path.join(stageResourcesDir, "icon.ico");
    yield* fs.copyFile(sourceIco, iconPath);
  });
}

function validateBundledClientAssets(clientDir: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const indexPath = path.join(clientDir, "index.html");
    const indexHtml = yield* fs.readFileString(indexPath);
    const refs = [...indexHtml.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)]
      .map((match) => match[1])
      .filter((value): value is string => value !== undefined);
    const missing: string[] = [];

    for (const ref of refs) {
      const normalizedRef = ref.split("#")[0]?.split("?")[0] ?? "";
      if (!normalizedRef) continue;
      if (normalizedRef.startsWith("http://") || normalizedRef.startsWith("https://")) continue;
      if (normalizedRef.startsWith("data:") || normalizedRef.startsWith("mailto:")) continue;

      const ext = path.extname(normalizedRef);
      if (!ext) continue;

      const relativePath = normalizedRef.replace(/^\/+/, "");
      const assetPath = path.join(clientDir, relativePath);
      if (!(yield* fs.exists(assetPath))) {
        missing.push(normalizedRef);
      }
    }

    if (missing.length > 0) {
      return yield* new BundledClientAssetsMissingError({
        indexPath,
        missingFiles: missing,
      });
    }
  });
}

export function resolveDesktopRuntimeDependencies(
  dependencies: Record<string, string> | undefined,
  catalog: Record<string, string>,
): Record<string, string> {
  if (!dependencies || Object.keys(dependencies).length === 0) {
    return {};
  }

  const runtimeDependencies = Object.fromEntries(
    Object.entries(dependencies).filter(
      ([dependencyName, dependencySpec]) =>
        dependencyName !== "electron" && !dependencySpec.startsWith("workspace:"),
    ),
  );

  return resolveCatalogDependencies(runtimeDependencies, catalog, "apps/desktop");
}

export function resolveDesktopReleaseChannel(version: string): "latest" | "nightly" {
  return /-nightly\.\d{8}\.\d+$/.test(version) ? "nightly" : "latest";
}

export function resolveDesktopWebAssetBrand(version: string): WebAssetBrand {
  return resolveWebAssetBrandForChannel(resolveDesktopReleaseChannel(version));
}

export function resolveDesktopBuildIconAssets(version: string): DesktopBuildIconAssets {
  if (resolveDesktopReleaseChannel(version) === "nightly") {
    return {
      macIconPng: BRAND_ASSET_PATHS.nightlyMacIconPng,
      linuxIconPng: BRAND_ASSET_PATHS.nightlyLinuxIconPng,
      windowsIconIco: BRAND_ASSET_PATHS.nightlyWindowsIconIco,
    };
  }

  return {
    macIconPng: BRAND_ASSET_PATHS.productionMacIconPng,
    linuxIconPng: BRAND_ASSET_PATHS.productionLinuxIconPng,
    windowsIconIco: BRAND_ASSET_PATHS.productionWindowsIconIco,
  };
}

// Electron Builder detects pnpm from npm_config_user_agent, whose value uses
// user-agent syntax (pnpm/11.10.0) rather than packageManager syntax
// (pnpm@11.10.0).
export function resolvePackageManagerUserAgent(packageManager: string): string {
  const trimmed = packageManager.trim();
  const versionSeparator = trimmed.lastIndexOf("@");
  if (versionSeparator <= 0 || versionSeparator === trimmed.length - 1) {
    return trimmed;
  }

  return `${trimmed.slice(0, versionSeparator)}/${trimmed.slice(versionSeparator + 1)}`;
}

export function resolveDesktopProductName(_version: string): string {
  return desktopPackageJson.productName ?? "Solla Code";
}

export const LOCAL_MAC_ADHOC_IDENTITY = "-";

const MAC_CODE_SIGNING_IDENTITY_PATTERN = /^\s*\d+\)\s+[0-9A-F]+\s+"([^"]+)"(?:\s|$)/gimu;
const LOCAL_MAC_IDENTITY_PREFERENCE = [
  "Apple Development:",
  "Developer ID Application:",
  "Apple Distribution:",
  "Mac Developer:",
] as const;

/**
 * Select a stable certificate identity from `security find-identity` output.
 * Ad-hoc signatures have a CDHash-only designated requirement, so every local
 * rebuild otherwise looks like a different app to macOS privacy controls.
 */
export function selectLocalMacSigningIdentity(output: string): string | undefined {
  const identities = Array.from(output.matchAll(MAC_CODE_SIGNING_IDENTITY_PATTERN), (match) =>
    match[1]?.trim(),
  ).filter((identity): identity is string => identity !== undefined && identity.length > 0);

  for (const prefix of LOCAL_MAC_IDENTITY_PREFERENCE) {
    const identity = identities.find((candidate) => candidate.startsWith(prefix));
    if (identity !== undefined) return identity;
  }
  return identities[0];
}

const resolveLocalMacSigningIdentity = Effect.fn("resolveLocalMacSigningIdentity")(function* (
  configuredIdentity: string | undefined,
) {
  const configured = configuredIdentity?.trim();
  if (configured) return configured;

  const probe = yield* spawnAndCollectOutput(
    ChildProcess.make("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]),
  ).pipe(
    Effect.orElseSucceed(() => ({
      stdout: "",
      stderr: "",
      exitCode: 1,
    })),
  );
  if (probe.exitCode !== 0) return LOCAL_MAC_ADHOC_IDENTITY;
  return selectLocalMacSigningIdentity(probe.stdout) ?? LOCAL_MAC_ADHOC_IDENTITY;
});

export const MACOS_PRIVACY_USAGE_DESCRIPTIONS = {
  NSAppDataUsageDescription:
    "Solla Code accesses data owned by another app only when an agent command you start reaches those files.",
  NSMicrophoneUsageDescription:
    "Solla Code uses the microphone while you hold the push-to-talk shortcut, and for the duration of a voice orchestrator conversation that you start.",
  NSDesktopFolderUsageDescription:
    "Solla Code accesses Desktop files only when an agent works in a project located there.",
  NSDocumentsFolderUsageDescription:
    "Solla Code accesses Documents files only when an agent works in a project located there.",
  NSDownloadsFolderUsageDescription:
    "Solla Code accesses Downloads files only when an agent works in a project located there.",
  NSNetworkVolumesUsageDescription:
    "Solla Code accesses a network volume only when an agent works in a project located there.",
  NSRemovableVolumesUsageDescription:
    "Solla Code accesses a removable volume only when an agent works in a project located there.",
} as const;

export const MAC_ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>com.apple.security.cs.allow-jit</key>
    <true/>
    <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
    <true/>
    <key>com.apple.security.cs.disable-library-validation</key>
    <true/>
    <key>com.apple.security.device.audio-input</key>
    <true/>
  </dict>
</plist>
`;

export const createBuildConfig = Effect.fn("createBuildConfig")(function* (
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
  target: string,
  version: string,
  signed: boolean,
  macSigning:
    | {
        readonly entitlementsPath: string;
        readonly identity?: string;
      }
    | undefined,
  options?: {
    readonly compression?: BuildCompression;
    readonly skipNpmRebuild?: boolean;
  },
) {
  const buildConfig: Record<string, unknown> = {
    appId: DESKTOP_APP_ID,
    productName: resolveDesktopProductName(version),
    artifactName: "Solla-Code-${version}-${arch}.${ext}",
    electronLanguages: [...DESKTOP_ELECTRON_LANGUAGES],
    files: [...resolveDesktopFileExclusions(platform, arch)],
    directories: {
      buildResources: "apps/desktop/resources",
    },
    ...(options?.compression !== undefined ? { compression: options.compression } : {}),
    ...(options?.skipNpmRebuild ? { npmRebuild: false } : {}),
    // Only the Windows WSL backend needs files outside the asar (see
    // WINDOWS_ASAR_UNPACK); macOS and Linux stay packed — smart unpack
    // extracts native libraries, which fff-node finds in app.asar.unpacked.
    ...(platform === "win" ? { asarUnpack: [...WINDOWS_ASAR_UNPACK] } : {}),
    // One-way: once on, a build without it can no longer read stored cookies.
    electronFuses: { enableCookieEncryption: true },
    extraResources: resolveDesktopExtraResources(platform),
  };
  if (platform === "mac") {
    buildConfig.mac = {
      target: target === "dmg" ? [target, "zip"] : [target],
      icon: "icon.icns",
      category: "public.app-category.developer-tools",
      // Purpose strings cover both deliberate feature grants and the fallback
      // folder prompt if someone skips Full Disk Access. No personal-data keys
      // are declared because Solla Code does not use those APIs.
      extendInfo: MACOS_PRIVACY_USAGE_DESCRIPTIONS,
      protocols: [
        {
          name: "Solla Code",
          schemes: ["sollacode"],
        },
      ],
      // Local builds prefer a stable Apple Development identity so TCC grants
      // survive rebuilds, then fall back to ad-hoc signing. Either route keeps
      // Electron's entitlements and sealed resources intact; `codesign --deep`
      // after the fact breaks them. Skip remote Apple timestamp requests on
      // unsigned local builds (`--timestamp=none`) to avoid ~15s of sequential
      // network round trips per build; signed/notarized builds keep default timestamps.
      ...(!signed
        ? {
            identity: macSigning?.identity ?? LOCAL_MAC_ADHOC_IDENTITY,
            hardenedRuntime: true,
            gatekeeperAssess: false,
            timestamp: "none",
          }
        : {}),
      ...(macSigning?.entitlementsPath
        ? {
            entitlements: macSigning.entitlementsPath,
          }
        : {}),
    };
  }

  if (platform === "linux") {
    buildConfig.linux = {
      target: [target],
      executableName: "solla-code",
      icon: "icons",
      category: "Development",
      desktop: {
        entry: {
          StartupWMClass: "solla-code",
        },
      },
    };
  }

  if (platform === "win") {
    buildConfig.npmRebuild = false;
    buildConfig.nsis = {
      differentialPackage: false,
      // Resolved inside buildResources; a missing file fails the build.
      include: WINDOWS_NSIS_INCLUDE,
    };
    const winConfig: Record<string, unknown> = {
      target: [target],
      icon: "icon.ico",
      // Resource editing applies the product metadata and icon independently
      // of code signing. Disabling it for local unsigned builds leaves the
      // packaged executable with Electron's stock icon.
      signAndEditExecutable: true,
    };
    if (signed) {
      winConfig.azureSignOptions = yield* AzureTrustedSigningOptionsConfig;
    }
    buildConfig.win = winConfig;
  }

  return buildConfig;
});

// Windows MAX_PATH is 260 characters including the terminating NUL.
export const NSIS_TEMPLATE_PATH_LIMIT = 259;

/**
 * The real directory of the electron-builder NSIS templates this checkout
 * builds with, resolved the way electron-builder itself loads them (through
 * pnpm's symlinks to the virtual store). Undefined when it cannot be resolved,
 * in which case electron-builder reports the missing install itself.
 */
const resolveNsisTemplatesDir = Effect.fn("resolveNsisTemplatesDir")(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const appBuilderLibManifest = Option.getOrUndefined(
    yield* Effect.option(
      Effect.try(() => {
        const requireFromDesktop = NodeModule.createRequire(
          path.join(repoRoot, "apps/desktop/package.json"),
        );
        const electronBuilderManifest = requireFromDesktop.resolve("electron-builder/package.json");
        return NodeModule.createRequire(electronBuilderManifest).resolve(
          "app-builder-lib/package.json",
        );
      }),
    ),
  );
  if (appBuilderLibManifest === undefined) return undefined;
  const appBuilderLibDir = yield* fs.realPath(path.dirname(appBuilderLibManifest));
  return path.join(appBuilderLibDir, "templates", "nsis");
});

/** The longest path among the files and folders below `templatesDir`. */
export const findLongestNsisTemplatePath = Effect.fn("findLongestNsisTemplatePath")(function* (
  templatesDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(templatesDir, { recursive: true });
  let longest = templatesDir;
  for (const entry of entries) {
    const entryPath = path.join(templatesDir, entry);
    if (entryPath.length > longest.length) longest = entryPath;
  }
  return longest;
});

/**
 * electron-builder's makensis for macOS and Linux crashes or hangs on include
 * paths past MAX_PATH, so refuse up front rather than after the whole build.
 */
export const assertNsisTemplatePathsFit = Effect.fn("assertNsisTemplatePathsFit")(function* (
  templatesDir: string,
) {
  const longest = yield* findLongestNsisTemplatePath(templatesDir);
  if (longest.length > NSIS_TEMPLATE_PATH_LIMIT) {
    return yield* new NsisTemplatePathTooLongError({
      path: longest,
      length: longest.length,
      limit: NSIS_TEMPLATE_PATH_LIMIT,
    });
  }
});

const assertPlatformBuildResources = Effect.fn("assertPlatformBuildResources")(function* (
  platform: typeof BuildPlatform.Type,
  stageResourcesDir: string,
  iconAssets: DesktopBuildIconAssets,
  verbose: boolean,
  cacheDir: string | undefined,
) {
  if (platform === "mac") {
    return yield* stageMacIcons(stageResourcesDir, iconAssets.macIconPng, verbose, cacheDir);
  }

  if (platform === "linux") {
    return yield* stageLinuxIcons(stageResourcesDir, iconAssets.linuxIconPng, verbose, cacheDir);
  }

  if (platform === "win") {
    yield* stageWindowsIcons(stageResourcesDir, iconAssets.windowsIconIco);
  }
  return { cached: false };
});

export interface DirTargetOutputSpec {
  readonly candidateSourcePaths: ReadonlyArray<string>;
  readonly outputName: string;
}

export function resolveDirTargetOutputSpec(
  platform: typeof BuildPlatform.Type,
  arch: typeof BuildArch.Type,
  version: string,
): DirTargetOutputSpec {
  if (platform === "mac") {
    const bundleName = `${resolveDesktopProductName(version)}.app`;
    const dirs = arch === "x64" ? ["mac", "mac-x64"] : [`mac-${arch}`, "mac"];
    return {
      candidateSourcePaths: dirs.map((dir) => NodePath.join(dir, bundleName)),
      outputName: `Solla-Code-${version}-${arch}.app`,
    };
  }
  if (platform === "win") {
    return {
      candidateSourcePaths: [windowsUnpackedDirName(arch === "arm64" ? "arm64" : "x64")],
      outputName: `Solla-Code-${version}-${arch}-unpacked`,
    };
  }
  const dirs =
    arch === "arm64"
      ? ["linux-arm64-unpacked", "linux-unpacked"]
      : ["linux-unpacked", "linux-x64-unpacked"];
  return {
    candidateSourcePaths: dirs,
    outputName: `Solla-Code-${version}-${arch}-unpacked`,
  };
}

const stageProductionDependencies = Effect.fn("stageProductionDependencies")(function* (input: {
  readonly repoRoot: string;
  readonly stageAppDir: string;
  readonly platform: typeof BuildPlatform.Type;
  readonly arch: typeof BuildArch.Type;
  readonly electronVersion: string;
  readonly packageManager: string;
  readonly dependencies: Record<string, unknown>;
  readonly stageWorkspaceConfig: StageWorkspaceConfig;
  readonly patchFiles: ReadonlyArray<string>;
  readonly verbose: boolean;
  readonly cacheDir: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostPlatform = yield* HostProcessPlatform;
  const hostArch = yield* HostProcessArchitecture;
  const stageNodeModules = path.join(input.stageAppDir, "node_modules");

  let cacheEntryDir: string | undefined;
  let cacheBucketDir: string | undefined;
  if (input.cacheDir !== undefined) {
    const cacheKey = computeStageDepsCacheKey({
      repoRoot: input.repoRoot,
      platform: input.platform,
      arch: input.arch,
      hostPlatform,
      hostArch,
      electronVersion: input.electronVersion,
      packageManager: input.packageManager,
      dependencies: input.dependencies,
      stageWorkspaceConfig: input.stageWorkspaceConfig,
      patchFiles: input.patchFiles,
    });
    cacheBucketDir = path.join(input.cacheDir, "stage-deps");
    cacheEntryDir = path.join(cacheBucketDir, cacheKey);
    const cachedNodeModules = path.join(cacheEntryDir, "node_modules");
    if (yield* fs.exists(cachedNodeModules)) {
      if (input.platform === "win") {
        // Windows stages a WSL node-pty prebuild inside node_modules/node-pty,
        // so give each stage its own independent copy instead of symlinking.
        yield* Effect.sync(() => copyTreeFast(cachedNodeModules, stageNodeModules, hostPlatform));
      } else {
        // macOS and Linux builds never mutate node_modules once native modules
        // are cached with `npmRebuild: false`, so symlinking avoids copying and
        // later deleting tens of thousands of files.
        yield* Effect.sync(() => {
          NodeFS.rmSync(stageNodeModules, { recursive: true, force: true });
          NodeFS.symlinkSync(cachedNodeModules, stageNodeModules, "dir");
        });
      }
      touchCacheEntry(cacheEntryDir);
      yield* Effect.log(
        `[desktop-artifact] Reused cached staged production dependencies (${input.platform}/${input.arch}).`,
      );
      return {
        cached: true,
        persistAfterBuilder: undefined,
      };
    }
  }

  yield* Effect.log("[desktop-artifact] Installing staged production dependencies...");
  const installCommand = localVpCommand(input.repoRoot, [...STAGE_INSTALL_ARGS]);
  yield* runCommand(
    ChildProcess.make(installCommand.command, installCommand.args, {
      cwd: input.stageAppDir,
      shell: installCommand.shell,
    }),
    { label: "vp install --prod", verbose: input.verbose },
  );

  const persistCache =
    cacheEntryDir && cacheBucketDir
      ? (() => {
          const entryDir = cacheEntryDir;
          const bucketDir = cacheBucketDir;
          return Effect.tryPromise(() =>
            populateCacheDirAtomic(entryDir, (tempDir) => {
              copyTreeFast(stageNodeModules, path.join(tempDir, "node_modules"), hostPlatform);
            }),
          ).pipe(
            Effect.tap(() =>
              Effect.sync(() =>
                pruneCacheEntries(bucketDir, {
                  prefix: `${input.platform}-${input.arch}-`,
                  maxEntries: 2,
                }),
              ),
            ),
            Effect.ignore,
          );
        })()
      : undefined;

  // On Windows, persist before stageWslNodePtyPrebuild mutates node-pty;
  // on macOS/Linux, persist after electron-builder runs @electron/rebuild so
  // cached node_modules already contains Electron-ABI-matched native binaries.
  if (input.platform === "win" && persistCache !== undefined) {
    yield* persistCache;
    return { cached: false, persistAfterBuilder: undefined };
  }

  return { cached: false, persistAfterBuilder: persistCache };
});

// Stage the prebuilt Linux node-pty binary into the packaged app so the WSL
// backend never compiles on the user's machine. node-pty publishes no Linux
// prebuilt and the WSL Linux Node can't load the Windows/Electron binary, so the
// Linux CI job builds pty.node and hands it here. We drop it into the staged
// node-pty's prebuilds/linux-<arch>/ with a t3code marker the WSL preflight
// checks (arch + node-pty version; the binary is N-API, hence ABI-stable across
// Node versions). A missing prebuild is a warning, not an error, so local and
// non-Windows builds still succeed — they just won't ship a working WSL backend.
const stageWslNodePtyPrebuild = Effect.fn("stageWslNodePtyPrebuild")(function* (input: {
  readonly stageAppDir: string;
  readonly arch: typeof BuildArch.Type;
  readonly prebuildPath: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (input.prebuildPath === undefined) {
    yield* Effect.logWarning(
      "[desktop-artifact] No WSL node-pty prebuild provided (--wsl-prebuild / T3CODE_DESKTOP_WSL_PREBUILD); the packaged WSL backend will not start until a Linux pty.node is bundled.",
    );
    return;
  }

  // WSL runs the same CPU arch as the Windows host; universal is mac-only.
  const linuxArch = input.arch === "x64" ? "x64" : input.arch === "arm64" ? "arm64" : undefined;
  if (linuxArch === undefined) {
    yield* Effect.logWarning(
      `[desktop-artifact] No WSL node-pty prebuild mapping for arch "${input.arch}"; skipping WSL backend bundling.`,
    );
    return;
  }

  const prebuildExists = yield* fs
    .exists(input.prebuildPath)
    .pipe(Effect.orElseSucceed(() => false));
  if (!prebuildExists) {
    return yield* new WslNodePtyPrebuildMissingError({
      prebuildPath: input.prebuildPath,
    });
  }

  // Resolve through the (pnpm) symlink so we write into the stage's own node-pty
  // copy, never a shared content-addressable store.
  const nodePtyLink = path.join(input.stageAppDir, "node_modules", "node-pty");
  const nodePtyDir = yield* fs.realPath(nodePtyLink).pipe(Effect.orElseSucceed(() => nodePtyLink));

  const manifestPath = path.join(nodePtyDir, "package.json");
  const pkgRaw = yield* fs.readFileString(manifestPath);
  const manifest = yield* decodeNodePtyManifest(pkgRaw).pipe(
    Effect.mapError(
      (cause) =>
        new WslNodePtyManifestReadError({
          manifestPath,
          cause,
        }),
    ),
  );
  const nodePtyVersion = manifest.version;

  const prebuildDir = path.join(nodePtyDir, "prebuilds", `linux-${linuxArch}`);
  yield* fs.makeDirectory(prebuildDir, { recursive: true });
  yield* fs.copyFile(input.prebuildPath, path.join(prebuildDir, "pty.node"));
  const markerJson = yield* encodeJsonString({ arch: linuxArch, nodePtyVersion });
  yield* fs.writeFileString(path.join(prebuildDir, "t3code-wsl-node-pty.json"), `${markerJson}\n`);

  yield* Effect.log(
    `[desktop-artifact] Staged WSL node-pty prebuild (linux-${linuxArch}, node-pty ${nodePtyVersion}).`,
  );
});

const sha256File = Effect.fn("sha256File")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const hash = NodeCrypto.createHash("sha256");
  // Streamed, so file size never decides memory use.
  yield* fs
    .stream(filePath)
    .pipe(Stream.runForEach((chunk) => Effect.sync(() => hash.update(chunk))));
  return hash.digest("hex");
});

export const writeWindowsPayloadManifest = Effect.fn("writeWindowsPayloadManifest")(
  function* (input: { readonly unpackedDir: string; readonly outputPath: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const files: Array<{ readonly path: string; readonly sha256: string }> = [];
    for (const payloadPath of WINDOWS_PAYLOAD_FILES) {
      const filePath = path.join(input.unpackedDir, ...payloadPath.split("/"));
      const stat = yield* fs.stat(filePath).pipe(Effect.orElseSucceed(() => null));
      if (!stat || stat.type !== "File") {
        return yield* new WindowsPayloadFileMissingError({ payloadPath, filePath });
      }
      files.push({ path: payloadPath, sha256: yield* sha256File(filePath) });
    }
    yield* fs.makeDirectory(path.dirname(input.outputPath), { recursive: true });
    yield* fs.writeFileString(input.outputPath, formatWindowsPayloadManifest(files));
    yield* Effect.log(
      `[desktop-artifact] Wrote Windows payload manifest to ${input.outputPath} (app.asar ${files[0]?.sha256.slice(0, 12) ?? "?"}).`,
    );
  },
);

const buildDesktopArtifact = Effect.fn("buildDesktopArtifact")(function* (
  options: ResolvedBuildOptions,
) {
  const repoRoot = yield* RepoRoot;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const hostPlatform = yield* HostProcessPlatform;
  const workspaceConfig = yield* readWorkspaceConfig();
  const workspaceCatalog = workspaceConfig.catalog ?? {};
  const workspaceOverrides = workspaceConfig.overrides ?? {};
  const workspacePatchedDependencies = workspaceConfig.patchedDependencies ?? {};
  const workspaceAllowBuilds = workspaceConfig.allowBuilds ?? {};

  const platformConfig = PLATFORM_CONFIG[options.platform];
  if (!platformConfig) {
    return yield* new UnsupportedDesktopBuildPlatformError({
      platform: options.platform,
    });
  }

  if (options.platform === "win" && hostPlatform !== "win32") {
    const nsisTemplatesDir = yield* resolveNsisTemplatesDir(repoRoot);
    if (nsisTemplatesDir !== undefined) {
      yield* assertNsisTemplatePathsFit(nsisTemplatesDir);
    }
  }

  const electronVersion = desktopPackageJson.dependencies.electron;

  const serverDependencies = serverPackageJson.dependencies;
  if (!serverDependencies || Object.keys(serverDependencies).length === 0) {
    return yield* new MissingServerProductionDependenciesError({
      manifestPath: "apps/server/package.json",
    });
  }

  const resolvedOverrides = yield* Effect.try({
    try: () => resolveCatalogDependencies(workspaceOverrides, workspaceCatalog, "apps/desktop"),
    catch: (cause) =>
      new DesktopBuildDependencyResolutionError({
        kind: "workspace-overrides",
        manifestPath: "pnpm-workspace.yaml",
        cause,
      }),
  });

  const resolvedServerDependencies = yield* Effect.try({
    try: () => resolveCatalogDependencies(serverDependencies, workspaceCatalog, "apps/server"),
    catch: (cause) =>
      new DesktopBuildDependencyResolutionError({
        kind: "server-production",
        manifestPath: "apps/server/package.json",
        cause,
      }),
  });
  const resolvedDesktopRuntimeDependencies = yield* Effect.try({
    try: () => resolveDesktopRuntimeDependencies(desktopPackageJson.dependencies, workspaceCatalog),
    catch: (cause) =>
      new DesktopBuildDependencyResolutionError({
        kind: "desktop-runtime",
        manifestPath: "apps/desktop/package.json",
        cause,
      }),
  });

  const appVersion = options.version ?? serverPackageJson.version;
  if (options.version !== undefined && options.version !== serverPackageJson.version) {
    // The server bakes its reported version in from apps/server/package.json at
    // build time (a static import in ServerEnvironment.ts), so this flag can
    // rename the artifact but cannot change what the server tells clients.
    // Overriding it therefore *creates* the version drift the banner reports.
    // Real version bumps belong in package.json.
    yield* Effect.logWarning(
      `[desktop-artifact] Requested version ${options.version} differs from apps/server/package.json (${serverPackageJson.version}). The running server will still report ${serverPackageJson.version}, which clients will read as version drift. Bump the package versions instead.`,
    );
  }
  const iconAssets = resolveDesktopBuildIconAssets(appVersion);
  const commitHash = yield* resolveGitCommitHash(repoRoot);
  const mkdir = options.keepStage ? fs.makeTempDirectory : fs.makeTempDirectoryScoped;
  const stageRoot = yield* mkdir({
    prefix: `t3code-desktop-${options.platform}-stage-`,
  });

  const stageAppDir = path.join(stageRoot, "app");
  const stageResourcesDir = path.join(stageAppDir, "apps/desktop/resources");
  const distDirs = {
    desktopDist: path.join(repoRoot, "apps/desktop/dist-electron"),
    desktopResources: path.join(repoRoot, "apps/desktop/resources"),
    serverDist: path.join(repoRoot, "apps/server/dist"),
  };
  const bundledClientEntry = path.join(distDirs.serverDist, "client/index.html");

  const totalStartMs = performance.now();
  let buildPhaseMs = 0;
  let stageCopyMs = 0;

  // Building writes the checkout's shared dist folders. Once copied into this
  // build's own stage, nothing below touches them (branding is applied inside
  // the stage so shared build outputs remain clean and cacheable). Take that
  // phase in turns so a Mac and a Windows build can otherwise run at the same
  // time (scripts/lib/desktop-build-lock.ts).
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* desktopBuildLock({
        lockDir: desktopBuildLockDir(repoRoot),
        platform: options.platform,
      });
      if (!options.skipBuild) {
        const buildStartMs = performance.now();
        yield* Effect.log("[desktop-artifact] Building desktop/server/web artifacts...");
        const spawnCommand = localVpCommand(repoRoot, [
          "run",
          ...(process.env.CI ? ["--no-cache"] : []),
          "--filter",
          "@t3tools/desktop",
          "--filter",
          "t3",
          "build",
        ]);
        yield* runCommand(
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            cwd: repoRoot,
            shell: spawnCommand.shell,
            // The web bundle bakes its version in at build time from
            // `process.env.APP_VERSION || pkg.version` (apps/web/vite.config.ts).
            // Without this it fell back to apps/web's own package version, which
            // drifted from the server's and left every build reporting a permanent
            // "Version drift: client X, server Y" banner that no rebuild could fix.
            env: { ...process.env, APP_VERSION: appVersion },
          }),
          { label: "vp run build:desktop", verbose: options.verbose },
        );
        buildPhaseMs = performance.now() - buildStartMs;
      }

      const requiredBuildInputs = [
        { artifact: "desktop-dist", artifactPath: distDirs.desktopDist },
        { artifact: "desktop-resources", artifactPath: distDirs.desktopResources },
        { artifact: "server-dist", artifactPath: distDirs.serverDist },
      ] as const;
      for (const input of requiredBuildInputs) {
        if (!(yield* fs.exists(input.artifactPath))) {
          return yield* new MissingDesktopBuildInputError({
            ...input,
            buildCommand: "vp run build:desktop",
          });
        }
      }

      if (!(yield* fs.exists(bundledClientEntry))) {
        return yield* new MissingDesktopBuildInputError({
          artifact: "bundled-server-client",
          artifactPath: bundledClientEntry,
          buildCommand: "vp run build:desktop",
        });
      }

      const stageCopyStartMs = performance.now();
      yield* fs.makeDirectory(path.join(stageAppDir, "apps/desktop"), { recursive: true });
      yield* fs.makeDirectory(path.join(stageAppDir, "apps/server"), { recursive: true });

      yield* Effect.log("[desktop-artifact] Staging release app...");
      // Keep the upstream copyright and permission notice in every desktop artifact.
      yield* Effect.all(
        [
          fs.copyFile(path.join(repoRoot, "LICENSE"), path.join(stageAppDir, "LICENSE")),
          Effect.sync(() =>
            copyTreeFast(
              distDirs.desktopDist,
              path.join(stageAppDir, "apps/desktop/dist-electron"),
              hostPlatform,
            ),
          ),
          Effect.sync(() =>
            copyTreeFast(distDirs.desktopResources, stageResourcesDir, hostPlatform),
          ),
          Effect.sync(() =>
            copyTreeFast(
              distDirs.serverDist,
              path.join(stageAppDir, "apps/server/dist"),
              hostPlatform,
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );
      stageCopyMs = performance.now() - stageCopyStartMs;
      yield* Effect.log("[desktop-artifact] Build phase done; shared outputs released.");
    }),
  );

  const prepStartMs = performance.now();
  const stagedClientDir = path.join(stageAppDir, "apps/server/dist/client");
  const webAssetBrand = resolveDesktopWebAssetBrand(appVersion);

  const repoEnv = loadRepoEnv({ repoRoot });
  const macEntitlementsPath =
    options.platform === "mac" ? path.join(stageAppDir, "entitlements.mac.plist") : undefined;

  const stageDependencies = {
    ...resolvedServerDependencies,
    ...resolvedDesktopRuntimeDependencies,
    ...resolveFffNativeDependencies(
      options.platform,
      options.arch,
      serverPackageJson.dependencies["@ff-labs/fff-node"],
    ),
    // Windows artifacts also bundle the same-architecture WSL Linux backend, which loads the
    // fff native binary through ffi-rs. The platform fff binary above is the
    // host's (win32), so promote the matching Linux fff binaries too; without
    // them file-finding in WSL fails to load its Linux native package.
    ...(options.platform === "win"
      ? resolveFffNativeDependencies(
          "linux",
          options.arch,
          serverPackageJson.dependencies["@ff-labs/fff-node"],
        )
      : {}),
  };
  const stagePatchedDependencies = createStagePatchedDependencies(
    workspacePatchedDependencies,
    stageDependencies,
  );
  const stageWorkspaceConfig = createStageWorkspaceConfig({
    platform: options.platform,
    arch: options.arch,
    allowBuilds: workspaceAllowBuilds,
    patchedDependencies: stagePatchedDependencies,
    overrides: resolvedOverrides,
  });

  // Write the manifest inputs needed for `vp install --prod` first so dependency
  // installation/restoration can overlap with native helpers, icons, branding,
  // and signing identity discovery.
  const initialStagePackageJson = {
    name: "solla-code",
    license: "MIT",
    version: appVersion,
    private: true,
    packageManager: rootPackageJson.packageManager,
    dependencies: stageDependencies,
    devDependencies: {
      electron: electronVersion,
    },
  };
  const [initialPackageJsonString, stageWorkspaceConfigString] = yield* Effect.all([
    encodeJsonString(initialStagePackageJson),
    encodeStageWorkspaceConfig(stageWorkspaceConfig),
  ]);
  yield* Effect.all(
    [
      fs.writeFileString(path.join(stageAppDir, "package.json"), `${initialPackageJsonString}\n`),
      fs.writeFileString(path.join(stageAppDir, "pnpm-workspace.yaml"), stageWorkspaceConfigString),
      Object.keys(stagePatchedDependencies).length > 0
        ? Effect.sync(() =>
            copyTreeFast(
              path.join(repoRoot, "patches"),
              path.join(stageAppDir, "patches"),
              hostPlatform,
            ),
          )
        : Effect.void,
      macEntitlementsPath ? fs.writeFileString(macEntitlementsPath, MAC_ENTITLEMENTS) : Effect.void,
    ],
    { concurrency: "unbounded" },
  );

  const [
    resourceMonitorResult,
    speechResult,
    _winElevation,
    iconsResult,
    localMacSigningIdentity,
    depsResult,
  ] = yield* Effect.all(
    [
      stageResourceMonitor({
        repoRoot,
        stageResourcesDir,
        platform: options.platform,
        arch: options.arch,
        verbose: options.verbose,
        prebuildPath: options.resourceMonitorPrebuild,
        cacheDir: options.cacheDir,
      }),
      stageMacSpeechTranscriber({
        repoRoot,
        stageResourcesDir,
        platform: options.platform,
        arch: options.arch,
        verbose: options.verbose,
        cacheDir: options.cacheDir,
      }),
      stageWindowsElevationService({
        repoRoot,
        stageResourcesDir,
        platform: options.platform,
      }),
      assertPlatformBuildResources(
        options.platform,
        stageResourcesDir,
        {
          macIconPng: path.join(repoRoot, iconAssets.macIconPng),
          linuxIconPng: path.join(repoRoot, iconAssets.linuxIconPng),
          windowsIconIco: path.join(repoRoot, iconAssets.windowsIconIco),
        },
        options.verbose,
        options.cacheDir,
      ),
      options.platform === "mac" && !options.signed
        ? resolveLocalMacSigningIdentity(repoEnv.T3CODE_MACOS_LOCAL_SIGNING_IDENTITY)
        : Effect.sync((): string | undefined => undefined),
      stageProductionDependencies({
        repoRoot,
        stageAppDir,
        platform: options.platform,
        arch: options.arch,
        electronVersion,
        packageManager: rootPackageJson.packageManager,
        dependencies: stageDependencies,
        stageWorkspaceConfig,
        patchFiles: Object.values(stagePatchedDependencies),
        verbose: options.verbose,
        cacheDir: options.cacheDir,
      }),
      Effect.gen(function* () {
        yield* applyWebBrandAssets(webAssetBrand, stagedClientDir);
        yield* Effect.log(`[desktop-artifact] Applied ${webAssetBrand} web client branding.`);
        yield* validateBundledClientAssets(stagedClientDir);
      }),
    ],
    { concurrency: "unbounded" },
  );

  // electron-builder is filtering out stageResourcesDir directory in the AppImage for production
  yield* Effect.sync(() =>
    copyTreeFast(
      stageResourcesDir,
      path.join(stageAppDir, "apps/desktop/prod-resources"),
      hostPlatform,
    ),
  );

  if (localMacSigningIdentity === LOCAL_MAC_ADHOC_IDENTITY) {
    yield* Effect.logWarning(
      "[desktop-artifact] No stable macOS code-signing identity was found. Privacy grants may need to be renewed after each ad-hoc signed rebuild. Set T3CODE_MACOS_LOCAL_SIGNING_IDENTITY or install an Apple Development certificate.",
    );
  }

  const stagePackageJson: StagePackageJson = {
    name: "solla-code",
    license: "MIT",
    version: appVersion,
    buildVersion: appVersion,
    t3codeCommitHash: commitHash,
    private: true,
    packageManager: rootPackageJson.packageManager,
    description: "Solla Code desktop build",
    author: "Solla Code",
    main: "apps/desktop/dist-electron/main.cjs",
    build: yield* createBuildConfig(
      options.platform,
      options.arch,
      options.target,
      appVersion,
      options.signed,
      macEntitlementsPath
        ? {
            entitlementsPath: macEntitlementsPath,
            ...(localMacSigningIdentity ? { identity: localMacSigningIdentity } : {}),
          }
        : undefined,
      {
        ...(options.compression !== undefined ? { compression: options.compression } : {}),
        ...(depsResult.cached && options.platform !== "win" ? { skipNpmRebuild: true } : {}),
      },
    ),
    dependencies: stageDependencies,
    devDependencies: {
      electron: electronVersion,
    },
  };

  const stagePackageJsonString = yield* encodeJsonString(stagePackageJson);
  yield* fs.writeFileString(path.join(stageAppDir, "package.json"), `${stagePackageJsonString}\n`);

  // WSL is Windows-only, so only the Windows artifact carries the Linux backend
  // binary; other platforms ignore the prebuild input.
  if (options.platform === "win") {
    yield* stageWslNodePtyPrebuild({
      stageAppDir,
      arch: options.arch,
      prebuildPath: options.wslPrebuild,
    });
  }
  const prepMs = performance.now() - prepStartMs;

  // electron-builder treats several set-but-empty variables (e.g. CSC_LINK="")
  // as enabled, so copy the host env and scrub empty values instead of relying
  // on `extendEnv` merging.
  const buildEnv: NodeJS.ProcessEnv = {
    ...process.env,
  };
  buildEnv.npm_config_user_agent = resolvePackageManagerUserAgent(rootPackageJson.packageManager);
  for (const [key, value] of Object.entries(buildEnv)) {
    if (value === "") {
      delete buildEnv[key];
    }
  }
  if (!options.signed) {
    buildEnv.CSC_IDENTITY_AUTO_DISCOVERY = "false";
    delete buildEnv.CSC_LINK;
    delete buildEnv.CSC_KEY_PASSWORD;
    delete buildEnv.APPLE_API_KEY;
    delete buildEnv.APPLE_API_KEY_ID;
    delete buildEnv.APPLE_API_ISSUER;
  }

  if (hostPlatform === "win32") {
    const python = yield* resolvePythonForNodeGyp();
    if (python) {
      buildEnv.PYTHON = python;
      buildEnv.npm_config_python = python;
    }
    buildEnv.npm_config_msvs_version = buildEnv.npm_config_msvs_version ?? "2022";
    buildEnv.GYP_MSVS_VERSION = buildEnv.GYP_MSVS_VERSION ?? "2022";
  }
  if (options.verbose) {
    buildEnv.DEBUG =
      buildEnv.DEBUG === undefined
        ? "electron-builder,electron-builder:*"
        : `${buildEnv.DEBUG},electron-builder,electron-builder:*`;
  }

  const builderStartMs = performance.now();
  yield* Effect.log(
    `[desktop-artifact] Building ${options.platform}/${options.target} (arch=${options.arch}, version=${appVersion})...`,
  );
  const builderArgs = [
    "exec",
    "--filter",
    "@t3tools/desktop",
    "--",
    "electron-builder",
    "--projectDir",
    stageAppDir,
    platformConfig.cliFlag,
    `--${options.arch}`,
    "--publish",
    "never",
  ];
  // macOS zip at level 1 halves build time for a ~2% larger file (97 s and
  // 239 MB against 44 s and 243 MB). Windows NSIS otherwise defaults to 7za
  // -mx=9 (Ultra LZMA2, 64 MB dict), spending ~3 min compressing and ~1 min
  // extracting; level 5 (Normal LZMA2, 16 MB dict) cuts compression ~3x and
  // speeds up install extraction while keeping installer size close to -mx=9
  // (unlike level 1's 284 MB jump).
  if (options.platform === "mac") {
    buildEnv.ELECTRON_BUILDER_COMPRESSION_LEVEL ??= "1";
  } else if (options.platform === "win") {
    buildEnv.ELECTRON_BUILDER_COMPRESSION_LEVEL ??= "5";
  }
  const builderCommand = localVpCommand(repoRoot, builderArgs);
  yield* runElectronBuilderWithMacDmgRetry({
    platform: options.platform,
    productName: resolveDesktopProductName(appVersion),
    makeCommand: () =>
      ChildProcess.make(builderCommand.command, builderCommand.args, {
        cwd: repoRoot,
        env: buildEnv,
        shell: builderCommand.shell,
        // A packager stuck in exit ignores SIGTERM; escalate so stopping it
        // after a timeout cannot itself wait forever.
        forceKillAfter: "10 seconds",
      }),
    label: `vp exec --filter @t3tools/desktop -- electron-builder --projectDir ${stageAppDir} ${platformConfig.cliFlag} --${options.arch} --publish never`,
    verbose: options.verbose,
    timeoutMinutes: options.builderTimeoutMinutes,
  });
  const builderMs = performance.now() - builderStartMs;

  if (depsResult.persistAfterBuilder !== undefined) {
    yield* depsResult.persistAfterBuilder;
  }

  const stageDistDir = path.join(stageAppDir, "dist");
  if (!(yield* fs.exists(stageDistDir))) {
    return yield* new DesktopBuildDistDirectoryMissingError({
      distPath: stageDistDir,
      platform: options.platform,
      arch: options.arch,
    });
  }

  // The unpacked app lives in the scoped stage, so fingerprint it before the
  // stage goes away. The guarded Windows installer compares these hashes with
  // the installed files.
  if (options.payloadManifestOut !== undefined && options.platform === "win") {
    yield* writeWindowsPayloadManifest({
      unpackedDir: path.join(
        stageDistDir,
        windowsUnpackedDirName(options.arch === "arm64" ? "arm64" : "x64"),
      ),
      outputPath: options.payloadManifestOut,
    });
  }

  const copyStartMs = performance.now();
  const stageEntries = yield* fs.readDirectory(stageDistDir);
  yield* fs.makeDirectory(options.outputDir, { recursive: true });

  const copiedArtifacts: string[] = [];
  if (options.target === "dir") {
    const dirSpec = resolveDirTargetOutputSpec(options.platform, options.arch, appVersion);
    let sourceDirPath: string | undefined;
    for (const candidate of dirSpec.candidateSourcePaths) {
      const resolvedCandidate = path.join(stageDistDir, candidate);
      if (yield* fs.exists(resolvedCandidate)) {
        sourceDirPath = resolvedCandidate;
        break;
      }
    }
    if (sourceDirPath !== undefined) {
      const targetPath = path.join(options.outputDir, dirSpec.outputName);
      yield* Effect.sync(() => {
        if (!options.keepStage) {
          NodeFS.rmSync(targetPath, { recursive: true, force: true });
          try {
            NodeFS.renameSync(sourceDirPath, targetPath);
            return;
          } catch {
            // Fall through to fast copy across filesystems/volumes.
          }
        }
        copyTreeFast(sourceDirPath, targetPath, hostPlatform);
      });
      copiedArtifacts.push(targetPath);
    }
  } else {
    for (const entry of stageEntries) {
      const from = path.join(stageDistDir, entry);
      const stat = yield* fs.stat(from).pipe(Effect.orElseSucceed(() => null));
      if (!stat || stat.type !== "File") continue;

      const to = path.join(options.outputDir, entry);
      yield* fs.copyFile(from, to);
      copiedArtifacts.push(to);
    }
  }

  if (copiedArtifacts.length === 0) {
    return yield* new DesktopBuildNoArtifactsProducedError({
      distPath: stageDistDir,
      platform: options.platform,
      arch: options.arch,
    });
  }

  const copyMs = performance.now() - copyStartMs;
  const totalMs = performance.now() - totalStartMs;
  const cacheHits = [
    resourceMonitorResult.cached ? "resource-monitor" : undefined,
    speechResult.cached ? "speech-helper" : undefined,
    iconsResult.cached ? "icons" : undefined,
    depsResult.cached ? "stage-deps" : undefined,
  ].filter((entry): entry is string => entry !== undefined);
  const seconds = (ms: number) => `${(ms / 1000).toFixed(2)}s`;

  yield* Effect.log(
    `[desktop-artifact] Timings: build=${seconds(buildPhaseMs)}, stage-copy=${seconds(stageCopyMs)}, prep+deps=${seconds(prepMs)} (cache: ${cacheHits.join(",") || "none"}), electron-builder=${seconds(builderMs)}, output=${seconds(copyMs)}, total=${seconds(totalMs)}`,
  );
  yield* Effect.log("[desktop-artifact] Done. Artifacts:").pipe(
    Effect.annotateLogs({ artifacts: copiedArtifacts }),
  );
});

const buildDesktopArtifactCli = Command.make("build-desktop-artifact", {
  platform: Flag.choice("platform", BuildPlatform.literals).pipe(
    Flag.withDescription("Build platform (env: T3CODE_DESKTOP_PLATFORM)."),
    Flag.optional,
  ),
  target: Flag.string("target").pipe(
    Flag.withDescription(
      "Artifact target, for example dmg/AppImage/nsis (env: T3CODE_DESKTOP_TARGET).",
    ),
    Flag.optional,
  ),
  arch: Flag.choice("arch", BuildArch.literals).pipe(
    Flag.withDescription("Build arch, for example arm64/x64/universal (env: T3CODE_DESKTOP_ARCH)."),
    Flag.optional,
  ),
  buildVersion: Flag.string("build-version").pipe(
    Flag.withDescription("Artifact version metadata (env: T3CODE_DESKTOP_VERSION)."),
    Flag.optional,
  ),
  outputDir: Flag.string("output-dir").pipe(
    Flag.withDescription("Output directory for artifacts (env: T3CODE_DESKTOP_OUTPUT_DIR)."),
    Flag.optional,
  ),
  skipBuild: Flag.boolean("skip-build").pipe(
    Flag.withDescription(
      "Skip `vp run build:desktop` and use existing dist artifacts (env: T3CODE_DESKTOP_SKIP_BUILD).",
    ),
    Flag.optional,
  ),
  keepStage: Flag.boolean("keep-stage").pipe(
    Flag.withDescription("Keep temporary staging files (env: T3CODE_DESKTOP_KEEP_STAGE)."),
    Flag.optional,
  ),
  signed: Flag.boolean("signed").pipe(
    Flag.withDescription(
      "Enable signing/notarization discovery; Windows uses Azure Trusted Signing (env: T3CODE_DESKTOP_SIGNED).",
    ),
    Flag.optional,
  ),
  verbose: Flag.boolean("verbose").pipe(
    Flag.withDescription("Stream subprocess stdout (env: T3CODE_DESKTOP_VERBOSE)."),
    Flag.optional,
  ),
  wslPrebuild: Flag.string("wsl-prebuild").pipe(
    Flag.withDescription(
      "Path to a prebuilt Linux node-pty (pty.node) for the target arch, staged for the WSL backend (env: T3CODE_DESKTOP_WSL_PREBUILD).",
    ),
    Flag.optional,
  ),
  payloadManifestOut: Flag.string("payload-manifest-out").pipe(
    Flag.withDescription(
      "Windows only: write SHA-256 hashes of the built payload here, for the guarded installer to verify.",
    ),
    Flag.optional,
  ),
  resourceMonitorPrebuild: Flag.string("resource-monitor-prebuild").pipe(
    Flag.withDescription(
      "Path to a prebuilt target-native resource monitor (env: T3CODE_DESKTOP_RESOURCE_MONITOR_PREBUILD).",
    ),
    Flag.optional,
  ),
  builderTimeoutMinutes: Flag.float("builder-timeout-minutes").pipe(
    Flag.withSchema(BuilderTimeoutMinutes),
    Flag.withDescription(
      `Stop electron-builder and fail if it runs longer than this, default ${DEFAULT_BUILDER_TIMEOUT_MINUTES} (env: T3CODE_DESKTOP_BUILDER_TIMEOUT_MINUTES).`,
    ),
    Flag.optional,
  ),
  compression: Flag.choice("compression", BuildCompression.literals).pipe(
    Flag.withDescription(
      "Override electron-builder compression level (store/normal/maximum; env: T3CODE_DESKTOP_COMPRESSION).",
    ),
    Flag.optional,
  ),
  noCache: Flag.boolean("no-cache").pipe(
    Flag.withDescription(
      "Disable the local desktop build cache for native helpers, icons, and staged dependencies (env: T3CODE_DESKTOP_NO_CACHE).",
    ),
    Flag.optional,
  ),
  cacheDir: Flag.string("cache-dir").pipe(
    Flag.withDescription(
      "Override the local desktop build cache directory (env: T3CODE_DESKTOP_CACHE_DIR).",
    ),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Build a desktop artifact for Solla Code."),
  Command.withHandler((input) => Effect.flatMap(resolveBuildOptions(input), buildDesktopArtifact)),
);

const cliRuntimeLayer = Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer);

if (import.meta.main) {
  Command.run(buildDesktopArtifactCli, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(cliRuntimeLayer),
    NodeRuntime.runMain,
  );
}
