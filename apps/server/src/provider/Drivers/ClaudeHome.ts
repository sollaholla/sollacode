// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ClaudeSettings, ServerProviderSeparateAccountFile } from "@t3tools/contracts";
import { claudeConfigDirEnvironment } from "@t3tools/shared/claudeEnvironment";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandHomePath } from "../../pathExpansion.ts";
import { syncAccountFileCopies } from "./ClaudeAccountFileCopies.ts";

export const resolveClaudeHomePath = Effect.fn("resolveClaudeHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const homePath = config.homePath.trim();
  return path.resolve(homePath.length > 0 ? expandHomePath(homePath) : NodeOS.homedir());
});

export const makeClaudeEnvironment = Effect.fn("makeClaudeEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  baseEnv?: NodeJS.ProcessEnv,
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const sourceEnv = baseEnv ?? process.env;
  const resolvedBaseEnv = scrubServerProcessEnv(sourceEnv);
  const homePath = config.homePath.trim();
  if (homePath.length === 0) return resolvedBaseEnv;
  const resolvedHomePath = yield* resolveClaudeHomePath(config);
  return {
    ...resolvedBaseEnv,
    // Isolate this instance's config via CLAUDE_CONFIG_DIR rather than HOME.
    // Overriding HOME also relocates the macOS login keychain lookup
    // ($HOME/Library/Keychains), so the spawned CLI can't find its stored
    // OAuth credentials and reports "Not logged in". CLAUDE_CONFIG_DIR points
    // Claude Code at its config dir directly while leaving HOME (and the
    // keychain) intact. The tag beside it lets a Solla launched from this
    // session restore the app's own folder.
    ...claudeConfigDirEnvironment(sourceEnv, resolvedHomePath),
  };
});

export const makeClaudeContinuationGroupKey = Effect.fn("makeClaudeContinuationGroupKey")(
  function* (config: Pick<ClaudeSettings, "homePath">): Effect.fn.Return<string, never, Path.Path> {
    const resolvedHomePath = yield* resolveClaudeHomePath(config);
    return `claude:home:${resolvedHomePath}`;
  },
);

export const makeClaudeCapabilitiesCacheKey = Effect.fn("makeClaudeCapabilitiesCacheKey")(
  function* (
    config: Pick<ClaudeSettings, "binaryPath" | "homePath">,
    cwd?: string,
  ): Effect.fn.Return<string, never, Path.Path> {
    const resolvedHomePath = yield* resolveClaudeHomePath(config);
    return `${config.binaryPath}\0${resolvedHomePath}\0${cwd ?? ""}`;
  },
);

export interface ClaudeHomeLayout {
  readonly sharedConfigPath: string;
  /** The folder holding this account's own login, when the instance has one. */
  readonly shadowConfigPath: string | undefined;
}

// What a login must not take with it: conversations, so a thread can continue
// on another account, and the person's own settings and skills. Everything
// else in the folder, above all `.credentials.json` and `.claude.json`, stays
// with the account.
const SHARED_DIRECTORIES = [
  "projects",
  "sessions",
  "session-env",
  "shell-snapshots",
  "file-history",
  "todos",
  "tasks",
  "plans",
  "skills",
  "commands",
  "agents",
  "plugins",
  "hooks",
  "paste-cache",
  "ide",
] as const;
const SHARED_FILES = ["settings.json", "settings.local.json", "CLAUDE.md", "keybindings.json"];

export class ClaudeShadowHomeError extends Schema.TaggedErrorClass<ClaudeShadowHomeError>()(
  "ClaudeShadowHomeError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * Resolve where this instance's account lives. The shared folder follows the
 * precedence the CLI itself uses: `homePath`, an ambient `CLAUDE_CONFIG_DIR`,
 * then `~/.claude`.
 */
export const resolveClaudeHomeLayout = Effect.fn("resolveClaudeHomeLayout")(function* (
  config: Pick<ClaudeSettings, "homePath" | "shadowHomePath">,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ClaudeHomeLayout, never, Path.Path> {
  const path = yield* Path.Path;
  const homePath = config.homePath.trim();
  const ambientConfigPath = environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
  const sharedConfigPath =
    homePath.length > 0
      ? path.resolve(expandHomePath(homePath))
      : ambientConfigPath.length > 0
        ? path.resolve(ambientConfigPath)
        : path.join(NodeOS.homedir(), ".claude");
  const shadowHomePath = config.shadowHomePath.trim();
  return {
    sharedConfigPath,
    shadowConfigPath:
      shadowHomePath.length > 0 ? path.resolve(expandHomePath(shadowHomePath)) : undefined,
  };
});

interface ResolvedShadowLayout {
  readonly sharedConfigPath: string;
  readonly shadowConfigPath: string;
  readonly isWindows: boolean;
}

const lstatOrUndefined = (target: string) =>
  NodeFSP.lstat(target).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return undefined;
    throw cause;
  });

const isLinkedTo = async (link: string, target: string) =>
  NodePath.resolve(NodePath.dirname(link), await NodeFSP.readlink(link)) === target;

const createLink = (target: string, link: string, type: "dir" | "file" | "junction") =>
  NodeFSP.symlink(target, link, type).catch((cause: NodeJS.ErrnoException) => {
    // Another driver build for this instance linked it first.
    if (cause.code !== "EEXIST") throw cause;
  });

async function linkSharedDirectory(name: string, layout: ResolvedShadowLayout) {
  const target = NodePath.join(layout.sharedConfigPath, name);
  const link = NodePath.join(layout.shadowConfigPath, name);
  await NodeFSP.mkdir(target, { recursive: true });
  const existing = await lstatOrUndefined(link);
  if (existing?.isSymbolicLink()) {
    if (await isLinkedTo(link, target)) return;
    await NodeFSP.unlink(link);
  } else if (existing !== undefined) {
    const isEmptyDirectory = existing.isDirectory() && (await NodeFSP.readdir(link)).length === 0;
    if (isEmptyDirectory) {
      await NodeFSP.rmdir(link);
    } else if (name === "projects") {
      // Conversations stored here would be invisible to every other account.
      throw new Error(`'${link}' already holds Claude conversations of its own.`);
    } else {
      return;
    }
  }
  // Junctions need no special privilege on Windows; directory symlinks do.
  await createLink(target, link, layout.isWindows ? "junction" : "dir");
}

async function linkSharedFile(name: string, layout: ResolvedShadowLayout) {
  const target = NodePath.join(layout.sharedConfigPath, name);
  const link = NodePath.join(layout.shadowConfigPath, name);
  if ((await lstatOrUndefined(target)) === undefined) return;
  const existing = await lstatOrUndefined(link);
  if (existing?.isSymbolicLink()) {
    if (await isLinkedTo(link, target)) return;
    await NodeFSP.unlink(link);
  } else if (existing !== undefined) {
    return;
  }
  await createLink(target, link, "file");
}

// The folder an account folder links its shared entries into, or undefined
// when `folder` is not one. Two entries must agree: a person's own shared
// folder may link `projects` alone somewhere else, such as another disk.
async function linkedSharedParent(folder: string): Promise<string | undefined> {
  const parents = await Promise.all(
    ["projects", "todos"].map(async (name) => {
      const link = NodePath.join(folder, name);
      if (!(await lstatOrUndefined(link))?.isSymbolicLink()) return undefined;
      return NodePath.dirname(NodePath.resolve(folder, await NodeFSP.readlink(link)));
    }),
  );
  return parents[0] !== undefined && parents[0] === parents[1] ? parents[0] : undefined;
}

/**
 * The folder that really holds the shared files. The configured one can be
 * an account's own folder, reached through a CLAUDE_CONFIG_DIR the app
 * inherited from an agent running on that account. Linking the other
 * accounts into it looped them through each other, and the account itself
 * failed to load (2026-12-08). Its links lead to the real folder; a loop or
 * a chain that never ends falls back to `~/.claude`, the CLI's default.
 */
async function resolveSharedConfigRoot(sharedConfigPath: string): Promise<string> {
  const visited = new Set([sharedConfigPath]);
  let current = sharedConfigPath;
  for (;;) {
    const parent = await linkedSharedParent(current).catch(() => undefined);
    if (parent === undefined) return current;
    if (visited.has(parent) || visited.size >= 4) {
      return NodePath.join(NodeOS.homedir(), ".claude");
    }
    visited.add(parent);
    current = parent;
  }
}

const copySharedFiles = Effect.fn("copySharedFiles")(function* (folders: {
  readonly sharedConfigPath: string;
  readonly shadowConfigPath: string;
}): Effect.fn.Return<ReadonlyArray<ServerProviderSeparateAccountFile>> {
  const { separate, failures } = yield* Effect.promise(() =>
    syncAccountFileCopies(SHARED_FILES, folders),
  );
  for (const failure of failures) {
    // Name and code only: a path names the person, and contents are theirs.
    yield* Effect.logWarning("Could not sync a shared Claude file with an account folder", failure);
  }
  return separate;
});

/**
 * On Windows, bring the account's copies of the shared files up to date and
 * list the ones it keeps for itself because they were edited there. Empty on
 * other systems, where the files are links.
 */
export const syncClaudeAccountFiles = Effect.fn("syncClaudeAccountFiles")(function* (
  layout: ClaudeHomeLayout,
): Effect.fn.Return<ReadonlyArray<ServerProviderSeparateAccountFile>> {
  const { shadowConfigPath } = layout;
  if (shadowConfigPath === undefined || (yield* HostProcessPlatform) !== "win32") return [];
  const sharedConfigPath = yield* Effect.promise(() =>
    resolveSharedConfigRoot(layout.sharedConfigPath),
  );
  if (shadowConfigPath === sharedConfigPath) return [];
  return yield* copySharedFiles({ sharedConfigPath, shadowConfigPath });
});

/**
 * Create the account folder and link what its login shares with the others.
 * Returns the shared files the account keeps its own version of.
 */
export const materializeClaudeShadowHome = Effect.fn("materializeClaudeShadowHome")(function* (
  layout: ClaudeHomeLayout,
): Effect.fn.Return<ReadonlyArray<ServerProviderSeparateAccountFile>, ClaudeShadowHomeError> {
  const { shadowConfigPath } = layout;
  if (shadowConfigPath === undefined) return [];
  const sharedConfigPath = yield* Effect.promise(() =>
    resolveSharedConfigRoot(layout.sharedConfigPath),
  );
  if (shadowConfigPath === sharedConfigPath) {
    return yield* new ClaudeShadowHomeError({
      detail: `Claude account folder '${shadowConfigPath}' must be different from the shared config folder.`,
    });
  }
  const isWindows = (yield* HostProcessPlatform) === "win32";
  const resolved = { sharedConfigPath, shadowConfigPath, isWindows };
  yield* Effect.tryPromise({
    try: async () => {
      await NodeFSP.mkdir(shadowConfigPath, { recursive: true, mode: 0o700 });
      for (const name of SHARED_DIRECTORIES) await linkSharedDirectory(name, resolved);
      // File symlinks need a privilege on Windows, so the account gets copies.
      if (!isWindows) for (const name of SHARED_FILES) await linkSharedFile(name, resolved);
    },
    catch: (cause) =>
      new ClaudeShadowHomeError({
        detail: `Could not prepare Claude account folder '${shadowConfigPath}': ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        cause,
      }),
  });
  return isWindows ? yield* copySharedFiles(resolved) : [];
});
