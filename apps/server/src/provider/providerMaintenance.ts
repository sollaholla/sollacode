import {
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderVersionAdvisory,
} from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/unstable/http";

const LATEST_VERSION_CACHE_TTL_MS = 60 * 60 * 1_000;
const LATEST_VERSION_TIMEOUT_MS = 4_000;
const PROVIDER_UPDATE_ACTION_TOAST_MESSAGE = "Install the update now or review provider settings.";

const compactEnv = (input: Record<string, Option.Option<string>>): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(input).flatMap(([key, value]) =>
      Option.match(value, {
        onNone: () => [],
        onSome: (resolved) => [[key, resolved]],
      }),
    ),
  );

const CommandLookupEnvConfig = Config.all({
  PATH: Config.string("PATH").pipe(Config.option),
  Path: Config.string("Path").pipe(Config.option),
  path: Config.string("path").pipe(Config.option),
  PATHEXT: Config.string("PATHEXT").pipe(Config.option),
}).pipe(Config.map(compactEnv));

const readCommandLookupEnv = CommandLookupEnvConfig.pipe(Effect.orElseSucceed(() => ({})));

export interface ProviderMaintenanceCapabilities {
  readonly provider: ProviderDriverKind;
  readonly packageName: string | null;
  readonly update: ProviderMaintenanceCommandAction | null;
  /**
   * Command that installs the CLI on a host that does not have it yet.
   * Distinct from `update`: a self-updating binary (`claude update`,
   * `cursor-agent update`) cannot install itself, so drivers that update
   * natively still install through their package manager or vendor script.
   */
  readonly install: ProviderMaintenanceCommandAction | null;
  /**
   * How the CLI found on this host would be removed, or null when none was
   * found. Unlike `update` this never falls back to a default channel:
   * removing through the wrong package manager does nothing, and removing
   * files Solla only guesses at is not something to do to someone's machine.
   */
  readonly uninstall: ProviderUninstallPlan | null;
  /**
   * Works the same answer out again from the host as it is now. A provider
   * instance resolves its capabilities once, when it is created, and its CLI
   * can be installed, moved or removed long after that: anything that acts on
   * where the CLI *is* reads through this rather than the value it was given.
   * Absent for capabilities that do not depend on a binary on the host.
   */
  readonly refresh?: Effect.Effect<ProviderMaintenanceCapabilities>;
}

/** One thing a vendor's own installer put on disk. */
export interface ProviderInstalledEntry {
  readonly path: string;
  /** A directory is removed with what it holds; it must hold nothing but the install. */
  readonly type: "file" | "directory";
}

export type ProviderUninstallPlan =
  /** The package manager that owns the install removes it. */
  | { readonly kind: "command"; readonly action: ProviderMaintenanceCommandAction }
  /** The vendor's installer put these there; they are removed, and nothing else. */
  | {
      readonly kind: "files";
      readonly lockKey: string;
      readonly entries: ReadonlyArray<ProviderInstalledEntry>;
    }
  /** Found, but not in a way Solla can remove without guessing. */
  | { readonly kind: "manual"; readonly path: string };

/**
 * Reads what a vendor's own installer left, from where the CLI is. Returns
 * null unless the paths match that installer's layout exactly. Each driver
 * that supplies one has had its vendor's install script read for it.
 */
export type ProviderStandaloneInstall = (paths: {
  /** The CLI as found on PATH: often a link. */
  readonly commandPath: string;
  /** The file that link leads to. */
  readonly realPath: string;
}) => ReadonlyArray<ProviderInstalledEntry> | null;

export interface ProviderMaintenanceCommandAction {
  readonly command: string;
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly lockKey: string;
}

export interface ProviderMaintenanceCapabilityResolutionOptions {
  readonly binaryPath?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly resolvedCommandPath?: string | null;
  readonly realCommandPath?: string | null;
  /** False when `resolvedCommandPath` is a configured path with nothing at it. */
  readonly resolvedCommandExists?: boolean;
  /**
   * Casks installed under the Homebrew prefix that holds the CLI, when it
   * sits in one. A cask's binary is a plain file in the prefix's `bin`, so
   * its path alone cannot say Homebrew owns it.
   */
  readonly homebrewCasks?: ReadonlyArray<string>;
}

export interface ProviderMaintenanceCapabilitiesResolver {
  readonly resolve: (
    options?: ProviderMaintenanceCapabilityResolutionOptions,
  ) => ProviderMaintenanceCapabilities;
}

/** A vendor's documented install command, per host platform. */
export interface ProviderInstallScriptDefinition {
  readonly lockKey: string;
  readonly posix: { readonly executable: string; readonly args: ReadonlyArray<string> };
  readonly windows: { readonly executable: string; readonly args: ReadonlyArray<string> };
}

export function resolveProviderInstallScript(
  definition: ProviderInstallScriptDefinition,
  // eslint-disable-next-line t3code/no-global-process-runtime -- Capability tables are built synchronously for the host they run on; tests pass the platform.
  platform: NodeJS.Platform = process.platform,
): ProviderMaintenanceCommandAction {
  const target = platform === "win32" ? definition.windows : definition.posix;
  return {
    command: [target.executable, ...target.args].join(" "),
    executable: target.executable,
    args: target.args,
    lockKey: definition.lockKey,
  };
}

export interface PackageManagedProviderMaintenanceDefinition {
  readonly provider: ProviderDriverKind;
  readonly npmPackageName: string;
  readonly homebrewFormula: string | null;
  /** Vendor install script, for CLIs whose native build is not on npm. */
  readonly installScript?: ProviderInstallScriptDefinition | null;
  /** What the vendor's own installer leaves on disk, for removing it. */
  readonly standaloneInstall?: ProviderStandaloneInstall | null;
  readonly nativeUpdate: {
    readonly executable: string;
    readonly args: ReadonlyArray<string>;
    readonly lockKey: string;
    readonly isCommandPath: (commandPath: string) => boolean;
  } | null;
}

export interface ProviderVersionCacheEntry {
  readonly expiresAt: number;
  readonly version: string | null;
}

export const ProviderVersionCache = Context.Reference<Map<string, ProviderVersionCacheEntry>>(
  "@t3tools/server/providerMaintenance/ProviderVersionCache",
  {
    defaultValue: () => new Map(),
  },
);
const NpmLatestVersionResponse = Schema.Struct({
  version: Schema.optional(Schema.String),
});

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function makeProviderMaintenanceCapabilities(input: {
  readonly provider: ProviderDriverKind;
  readonly packageName: string | null;
  readonly updateExecutable: string | null;
  readonly updateArgs: ReadonlyArray<string>;
  readonly updateLockKey: string | null;
  readonly install?: ProviderMaintenanceCommandAction | null;
  readonly uninstall?: ProviderUninstallPlan | null;
}): ProviderMaintenanceCapabilities {
  const update =
    input.updateExecutable === null || input.updateLockKey === null
      ? null
      : {
          command: [input.updateExecutable, ...input.updateArgs].join(" "),
          executable: input.updateExecutable,
          args: input.updateArgs,
          lockKey: input.updateLockKey,
        };
  return {
    provider: input.provider,
    packageName: input.packageName,
    update,
    install: input.install ?? null,
    uninstall: input.uninstall ?? null,
  };
}

function makeCommandAction(
  executable: string,
  args: ReadonlyArray<string>,
  lockKey: string,
): ProviderMaintenanceCommandAction {
  return { command: [executable, ...args].join(" "), executable, args, lockKey };
}

/**
 * The npm global install is the fallback install channel for every
 * package-managed driver: the host may update through Homebrew or a native
 * `<cli> update`, but neither can bootstrap a CLI that is not there yet.
 */
function npmGlobalInstallAction(
  definition: PackageManagedProviderMaintenanceDefinition,
): ProviderMaintenanceCommandAction {
  return makeCommandAction(
    "npm",
    ["install", "-g", `${definition.npmPackageName}@latest`],
    "npm-global",
  );
}

export function makeManualOnlyProviderMaintenanceCapabilities(input: {
  readonly provider: ProviderDriverKind;
  readonly packageName: string | null;
  readonly install?: ProviderMaintenanceCommandAction | null;
}): ProviderMaintenanceCapabilities {
  return makeProviderMaintenanceCapabilities({
    provider: input.provider,
    packageName: input.packageName,
    updateExecutable: null,
    updateArgs: [],
    updateLockKey: null,
    install: input.install ?? null,
  });
}

function makeNpmGlobalProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
): ProviderMaintenanceCapabilities {
  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable: "npm",
    // npm 12 blocks install scripts by default (empty allow-scripts allowlist)
    // and still exits 0, so a package whose postinstall finishes the install
    // (claude copies its native binary over a placeholder stub) is left broken
    // while the update reports success. Allow this one package's scripts.
    // Older npm warns about the unknown config and continues.
    updateArgs: [
      "install",
      "-g",
      `--allow-scripts=${definition.npmPackageName}`,
      `${definition.npmPackageName}@latest`,
    ],
    updateLockKey: "npm-global",
    install: npmGlobalInstallAction(definition),
  });
}

function makeBunGlobalProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
): ProviderMaintenanceCapabilities {
  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable: "bun",
    updateArgs: ["i", "-g", `${definition.npmPackageName}@latest`],
    updateLockKey: "bun-global",
    install: makeCommandAction(
      "bun",
      ["i", "-g", `${definition.npmPackageName}@latest`],
      "bun-global",
    ),
  });
}

function makePnpmGlobalProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
): ProviderMaintenanceCapabilities {
  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable: "pnpm",
    updateArgs: ["add", "-g", `${definition.npmPackageName}@latest`],
    updateLockKey: "pnpm-global",
    install: makeCommandAction(
      "pnpm",
      ["add", "-g", `${definition.npmPackageName}@latest`],
      "pnpm-global",
    ),
  });
}

function makeVitePlusGlobalProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
): ProviderMaintenanceCapabilities {
  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable: "vp",
    updateArgs: ["i", "-g", definition.npmPackageName],
    updateLockKey: "vite-plus-global",
    install: makeCommandAction("vp", ["i", "-g", definition.npmPackageName], "vite-plus-global"),
  });
}

function makeHomebrewProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
): ProviderMaintenanceCapabilities {
  if (!definition.homebrewFormula) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName: definition.npmPackageName,
      install: npmGlobalInstallAction(definition),
    });
  }

  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable: "brew",
    updateArgs: ["upgrade", definition.homebrewFormula],
    updateLockKey: "homebrew",
    install: makeCommandAction("brew", ["install", definition.homebrewFormula], "homebrew"),
  });
}

function makeNativeProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
): ProviderMaintenanceCapabilities | null {
  if (!definition.nativeUpdate) {
    return null;
  }

  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable: definition.nativeUpdate.executable,
    updateArgs: definition.nativeUpdate.args,
    updateLockKey: definition.nativeUpdate.lockKey,
    install: definition.installScript
      ? resolveProviderInstallScript(definition.installScript)
      : npmGlobalInstallAction(definition),
  });
}

export function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

export function normalizeCommandPath(commandPath: string): string {
  return commandPath.replaceAll("\\", "/").toLowerCase();
}

function isBunGlobalCommandPath(commandPath: string): boolean {
  return normalizeCommandPath(commandPath).includes("/.bun/bin/");
}

function isVitePlusGlobalCommandPath(commandPath: string): boolean {
  return normalizeCommandPath(commandPath).includes("/.vite-plus/bin/");
}

function isPnpmGlobalCommandPath(commandPath: string): boolean {
  const normalized = normalizeCommandPath(commandPath);
  return (
    normalized.includes("/.local/share/pnpm/") ||
    normalized.includes("/library/pnpm/") ||
    normalized.includes("/local/share/pnpm/") ||
    normalized.includes("/appdata/local/pnpm/") ||
    normalized.includes("/pnpm/global/")
  );
}

function isNpmGlobalCommandPath(commandPath: string): boolean {
  const normalized = normalizeCommandPath(commandPath);
  return (
    normalized.includes("/node_modules/.bin/") ||
    normalized.includes("/lib/node_modules/") ||
    normalized.includes("/npm/node_modules/")
  );
}

function isHomebrewCommandPath(commandPath: string): boolean {
  const normalized = normalizeCommandPath(commandPath);
  return (
    normalized.includes("/opt/homebrew/cellar/") ||
    normalized.includes("/usr/local/cellar/") ||
    normalized.includes("/homebrew/cellar/") ||
    normalized.includes("/opt/homebrew/caskroom/") ||
    normalized.includes("/usr/local/caskroom/") ||
    normalized.includes("/homebrew/caskroom/") ||
    normalized.startsWith("/opt/homebrew/bin/") ||
    normalized.startsWith("/usr/local/bin/")
  );
}

/** More casks than anyone installs; a bound on what one directory read keeps. */
const MAX_HOMEBREW_CASKS_READ = 2_000;

const HOMEBREW_PREFIXES = ["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"];

/** The Homebrew prefix whose `bin` holds this command, if it is in one. */
export function homebrewPrefixOfCommand(commandPath: string): string | null {
  const path = commandPath.replaceAll("\\", "/");
  return HOMEBREW_PREFIXES.find((prefix) => path.startsWith(`${prefix}/bin/`)) ?? null;
}

/**
 * The npm prefix a global package lives under, read from the CLI's real
 * path: `<prefix>/lib/node_modules/<package>/…`, or `<prefix>/node_modules/…`
 * for npm's own folder on Windows. Null for any other layout, including a
 * project's `node_modules`, which a global uninstall would not touch.
 */
function npmGlobalPrefix(realPath: string, packageName: string): string | null {
  const path = realPath.replaceAll("\\", "/");
  const at = path.toLowerCase().indexOf(`/node_modules/${packageName.toLowerCase()}/`);
  if (at < 0) return null;
  const holder = path.slice(0, at);
  if (holder.toLowerCase().endsWith("/lib")) return holder.slice(0, -"/lib".length) || null;
  return /\/npm$/i.test(holder) ? holder : null;
}

/**
 * How the CLI at these paths would be removed. Every branch needs positive
 * evidence in the real path (or Homebrew's own record, for a cask): a
 * launcher merely sitting in `/opt/homebrew/bin` proves nothing, since npm,
 * casks and vendor scripts all put files there.
 */
export function resolveProviderUninstallPlan(
  definition: {
    readonly packageName: string | null;
    readonly homebrewFormula?: string | null;
    readonly homebrewCask?: string | null;
    readonly standaloneInstall?: ProviderStandaloneInstall | null;
  },
  options?: ProviderMaintenanceCapabilityResolutionOptions,
): ProviderUninstallPlan | null {
  const commandPath = nonEmptyString(options?.resolvedCommandPath);
  if (!commandPath || options?.resolvedCommandExists === false) return null;
  const realPath = nonEmptyString(options?.realCommandPath) ?? commandPath;
  const real = normalizeCommandPath(realPath);

  const entries = definition.standaloneInstall?.({ commandPath, realPath });
  if (entries && entries.length > 0) {
    return { kind: "files", lockKey: `standalone:${realPath}`, entries };
  }

  const packageName = definition.packageName;
  if (packageName) {
    const inPackage = `/node_modules/${packageName.toLowerCase()}/`;
    const npmPrefix = npmGlobalPrefix(realPath, packageName);
    if (npmPrefix) {
      return {
        kind: "command",
        action: makeCommandAction(
          "npm",
          ["uninstall", "-g", "--prefix", npmPrefix, packageName],
          "npm-global",
        ),
      };
    }
    if (real.includes("/.bun/install/global/") && real.includes(inPackage)) {
      return {
        kind: "command",
        action: makeCommandAction("bun", ["remove", "-g", packageName], "bun-global"),
      };
    }
    if (isPnpmGlobalCommandPath(realPath) && real.includes(inPackage)) {
      return {
        kind: "command",
        action: makeCommandAction("pnpm", ["remove", "-g", packageName], "pnpm-global"),
      };
    }
  }

  const formula = definition.homebrewFormula ?? null;
  // A tapped formula is installed under its short name.
  const formulaName = formula?.split("/").at(-1)?.toLowerCase();
  if (formula && formulaName && real.includes(`/cellar/${formulaName}/`)) {
    return {
      kind: "command",
      action: makeCommandAction("brew", ["uninstall", formula], "homebrew"),
    };
  }
  const cask = definition.homebrewCask ?? null;
  if (cask && homebrewPrefixOfCommand(commandPath) && options?.homebrewCasks?.includes(cask)) {
    return {
      kind: "command",
      action: makeCommandAction("brew", ["uninstall", "--cask", cask], "homebrew"),
    };
  }

  return { kind: "manual", path: realPath };
}

/** `capabilities` with the uninstall plan for the CLI these options found. */
function withUninstallPlan(
  capabilities: ProviderMaintenanceCapabilities,
  definition: Parameters<typeof resolveProviderUninstallPlan>[0],
  options: ProviderMaintenanceCapabilityResolutionOptions | undefined,
): ProviderMaintenanceCapabilities {
  return { ...capabilities, uninstall: resolveProviderUninstallPlan(definition, options) };
}

export function resolvePackageManagedProviderMaintenance(
  definition: PackageManagedProviderMaintenanceDefinition,
  options?: ProviderMaintenanceCapabilityResolutionOptions,
): ProviderMaintenanceCapabilities {
  return withUninstallPlan(
    resolvePackageManagedProviderUpdateChannel(definition, options),
    {
      packageName: definition.npmPackageName,
      homebrewFormula: definition.homebrewFormula,
      standaloneInstall: definition.standaloneInstall ?? null,
    },
    options,
  );
}

function resolvePackageManagedProviderUpdateChannel(
  definition: PackageManagedProviderMaintenanceDefinition,
  options?: ProviderMaintenanceCapabilityResolutionOptions,
): ProviderMaintenanceCapabilities {
  const binaryPath = nonEmptyString(options?.binaryPath);
  if (!binaryPath) {
    return makeNpmGlobalProviderMaintenanceCapabilities(definition);
  }

  const resolvedCommandPath =
    options?.resolvedCommandPath ?? (hasPathSeparator(binaryPath) ? binaryPath : null);

  if (resolvedCommandPath) {
    const commandPaths = [
      resolvedCommandPath,
      ...(options?.realCommandPath ? [options.realCommandPath] : []),
    ];

    const nativeUpdate = definition.nativeUpdate;
    if (
      nativeUpdate &&
      commandPaths.some((commandPath) => nativeUpdate.isCommandPath(commandPath))
    ) {
      return (
        makeNativeProviderMaintenanceCapabilities(definition) ??
        makeNpmGlobalProviderMaintenanceCapabilities(definition)
      );
    }
    if (commandPaths.some(isVitePlusGlobalCommandPath)) {
      return makeVitePlusGlobalProviderMaintenanceCapabilities(definition);
    }
    if (commandPaths.some(isBunGlobalCommandPath)) {
      return makeBunGlobalProviderMaintenanceCapabilities(definition);
    }
    if (commandPaths.some(isPnpmGlobalCommandPath)) {
      return makePnpmGlobalProviderMaintenanceCapabilities(definition);
    }
    if (commandPaths.some(isNpmGlobalCommandPath)) {
      return makeNpmGlobalProviderMaintenanceCapabilities(definition);
    }
    if (commandPaths.some(isHomebrewCommandPath)) {
      return makeHomebrewProviderMaintenanceCapabilities(definition);
    }
  }

  if (!hasPathSeparator(binaryPath)) {
    return makeNpmGlobalProviderMaintenanceCapabilities(definition);
  }

  return makeManualOnlyProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
  });
}

export function makePackageManagedProviderMaintenanceResolver(
  definition: PackageManagedProviderMaintenanceDefinition,
): ProviderMaintenanceCapabilitiesResolver {
  return {
    resolve: (options) => resolvePackageManagedProviderMaintenance(definition, options),
  };
}

/**
 * Maintenance for a CLI whose only install channel is the vendor's script
 * (Antigravity, Cursor). The binary updates itself or not at all, so the
 * install command is the interesting half.
 */
export function makeScriptInstalledProviderMaintenanceResolver(definition: {
  readonly provider: ProviderDriverKind;
  readonly installScript: ProviderInstallScriptDefinition;
  readonly update?: {
    readonly executable: (options?: ProviderMaintenanceCapabilityResolutionOptions) => string;
    readonly args: ReadonlyArray<string>;
    readonly lockKey: string;
  };
  /** The Homebrew cask that also ships this CLI, when there is one. */
  readonly homebrewCask?: string;
  /** What the vendor's script leaves on disk, for removing it. */
  readonly standaloneInstall?: ProviderStandaloneInstall;
}): ProviderMaintenanceCapabilitiesResolver {
  return {
    resolve: (options) =>
      withUninstallPlan(
        makeProviderMaintenanceCapabilities({
          provider: definition.provider,
          packageName: null,
          updateExecutable: definition.update ? definition.update.executable(options) : null,
          updateArgs: definition.update?.args ?? [],
          updateLockKey: definition.update?.lockKey ?? null,
          install: resolveProviderInstallScript(definition.installScript),
        }),
        {
          packageName: null,
          homebrewCask: definition.homebrewCask ?? null,
          standaloneInstall: definition.standaloneInstall ?? null,
        },
        options,
      ),
  };
}

export function makeStaticProviderMaintenanceResolver(
  capabilities: ProviderMaintenanceCapabilities,
): ProviderMaintenanceCapabilitiesResolver {
  return {
    resolve: () => capabilities,
  };
}

function makeManualProviderMaintenanceCapabilities(
  provider: ProviderDriverKind,
): ProviderMaintenanceCapabilities {
  return makeManualOnlyProviderMaintenanceCapabilities({
    provider,
    packageName: null,
  });
}

/**
 * A provider's capabilities for the CLI on this host, with a `refresh` that
 * works them out again later. It captures the services it needs now, so the
 * refresh can be run from anywhere.
 */
export const resolveProviderMaintenanceCapabilitiesEffect = Effect.fn(
  "resolveProviderMaintenanceCapabilitiesEffect",
)(function* (
  resolver: ProviderMaintenanceCapabilitiesResolver,
  options?: Omit<ProviderMaintenanceCapabilityResolutionOptions, "realCommandPath">,
) {
  const context =
    yield* Effect.context<
      Effect.Services<ReturnType<typeof resolveProviderMaintenanceCapabilitiesOnce>>
    >();
  const resolveNow = resolveProviderMaintenanceCapabilitiesOnce(resolver, options).pipe(
    Effect.provideContext(context),
  );
  const refresh: Effect.Effect<ProviderMaintenanceCapabilities> = Effect.suspend(() =>
    Effect.map(resolveNow, (capabilities) => ({ ...capabilities, refresh })),
  );
  return yield* refresh;
});

const resolveProviderMaintenanceCapabilitiesOnce = Effect.fn(
  "resolveProviderMaintenanceCapabilitiesOnce",
)(function* (
  resolver: ProviderMaintenanceCapabilitiesResolver,
  options?: Omit<ProviderMaintenanceCapabilityResolutionOptions, "realCommandPath">,
) {
  const binaryPath = nonEmptyString(options?.binaryPath);
  if (!binaryPath) {
    return resolver.resolve(options);
  }

  const env = options?.env ?? (yield* readCommandLookupEnv);
  const resolvedCommandPath =
    (yield* resolveCommandPath(binaryPath, { env }).pipe(
      Effect.catchTag("CommandResolutionError", () => Effect.succeed(null)),
    )) ?? (hasPathSeparator(binaryPath) ? binaryPath : null);
  if (!resolvedCommandPath) {
    return resolver.resolve(options);
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const realCommandPath = yield* fileSystem
    .realPath(resolvedCommandPath)
    .pipe(Effect.orElseSucceed(() => resolvedCommandPath));
  // A configured path is taken as given above; whether anything is there
  // decides if there is something to uninstall.
  const resolvedCommandExists = yield* fileSystem
    .exists(resolvedCommandPath)
    .pipe(Effect.orElseSucceed(() => false));
  // Homebrew's own record of its casks, for a CLI sitting in its `bin`.
  const homebrewPrefix = homebrewPrefixOfCommand(resolvedCommandPath);
  const homebrewCasks =
    homebrewPrefix === null
      ? []
      : yield* fileSystem.readDirectory(`${homebrewPrefix}/Caskroom`).pipe(
          Effect.map((names) => names.slice(0, MAX_HOMEBREW_CASKS_READ)),
          Effect.orElseSucceed((): Array<string> => []),
        );
  return resolver.resolve({
    ...options,
    env,
    resolvedCommandPath,
    realCommandPath,
    resolvedCommandExists,
    homebrewCasks,
  });
});

function deriveVersionAdvisory(input: {
  readonly currentVersion: string | null;
  readonly latestVersion: string | null;
}): Pick<ServerProviderVersionAdvisory, "status" | "message"> {
  if (!input.currentVersion) {
    return { status: "unknown", message: null };
  }
  if (!input.latestVersion) {
    return { status: "unknown", message: null };
  }
  if (compareSemverVersions(input.currentVersion, input.latestVersion) < 0) {
    return {
      status: "behind_latest",
      message: PROVIDER_UPDATE_ACTION_TOAST_MESSAGE,
    };
  }
  return { status: "current", message: null };
}

/** The plan as clients are shown it. */
export function describeProviderUninstallPlan(
  plan: ProviderUninstallPlan | null,
): ServerProviderVersionAdvisory["uninstall"] {
  if (plan === null) return null;
  switch (plan.kind) {
    case "command":
      return { kind: "command", command: plan.action.command, paths: [] };
    case "files":
      return { kind: "files", command: null, paths: plan.entries.map((entry) => entry.path) };
    case "manual":
      return { kind: "manual", command: null, paths: [plan.path] };
  }
}

export function createProviderVersionAdvisory(input: {
  readonly driver: ProviderDriverKind;
  readonly currentVersion: string | null;
  readonly latestVersion?: string | null;
  readonly checkedAt?: string | null;
  readonly maintenanceCapabilities?: ProviderMaintenanceCapabilities;
}): ServerProviderVersionAdvisory {
  const capabilities =
    input.maintenanceCapabilities ?? makeManualProviderMaintenanceCapabilities(input.driver);
  const latestVersion = input.latestVersion ?? null;
  const advisory = deriveVersionAdvisory({
    currentVersion: input.currentVersion,
    latestVersion,
  });

  return {
    status: advisory.status,
    currentVersion: input.currentVersion,
    latestVersion,
    updateCommand: capabilities.update?.command ?? null,
    canUpdate: capabilities.update !== null,
    installCommand: capabilities.install?.command ?? null,
    canInstall: capabilities.install !== null,
    uninstall: describeProviderUninstallPlan(capabilities.uninstall),
    checkedAt: input.checkedAt ?? null,
    message: advisory.message,
  };
}

const fetchNpmLatestVersion = Effect.fn("fetchNpmLatestVersion")(function* (packageName: string) {
  const client = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.get(
    `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`,
  ).pipe(HttpClientRequest.setHeader("accept", "application/json"));
  const response = yield* client.execute(request).pipe(
    Effect.timeoutOption(LATEST_VERSION_TIMEOUT_MS),
    Effect.orElseSucceed(() => Option.none()),
  );
  if (Option.isNone(response)) {
    return null;
  }
  const httpResponse = response.value;
  if (httpResponse.status < 200 || httpResponse.status >= 300) {
    return null;
  }
  const payload = yield* httpResponse.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(NpmLatestVersionResponse)),
    Effect.orElseSucceed(() => null),
  );
  return payload ? nonEmptyString(payload.version) : null;
});

export const resolveLatestProviderVersion = Effect.fn("resolveLatestProviderVersion")(function* (
  maintenanceCapabilities: ProviderMaintenanceCapabilities,
) {
  const packageName = maintenanceCapabilities.packageName;
  if (!packageName) {
    return null;
  }

  const latestVersionCache = yield* ProviderVersionCache;
  const cached = latestVersionCache.get(packageName);
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  if (cached && cached.expiresAt > now) {
    return cached.version;
  }

  const version = yield* fetchNpmLatestVersion(packageName);
  latestVersionCache.set(packageName, {
    expiresAt: now + LATEST_VERSION_CACHE_TTL_MS,
    version,
  });
  return version;
});

export const enrichProviderSnapshotWithVersionAdvisory = Effect.fn(
  "enrichProviderSnapshotWithVersionAdvisory",
)(function* (
  snapshot: ServerProvider,
  maintenanceCapabilities?: ProviderMaintenanceCapabilities,
  options?: {
    readonly enableProviderUpdateChecks: boolean | undefined;
  },
) {
  const capabilities =
    maintenanceCapabilities ?? makeManualProviderMaintenanceCapabilities(snapshot.driver);
  const shouldResolveLatestVersion =
    options?.enableProviderUpdateChecks !== false &&
    snapshot.enabled &&
    snapshot.installed &&
    Boolean(snapshot.version);
  if (!shouldResolveLatestVersion) {
    return {
      ...snapshot,
      versionAdvisory: createProviderVersionAdvisory({
        driver: snapshot.driver,
        currentVersion: snapshot.version,
        checkedAt: snapshot.checkedAt,
        maintenanceCapabilities: capabilities,
      }),
    };
  }

  const latestVersion = yield* resolveLatestProviderVersion(capabilities);
  return {
    ...snapshot,
    versionAdvisory: createProviderVersionAdvisory({
      driver: snapshot.driver,
      currentVersion: snapshot.version,
      latestVersion,
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      maintenanceCapabilities: capabilities,
    }),
  };
});
