// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as ServerConfig from "./config.ts";
import type { isHardDeniedSensitiveHostPath } from "./fileView.ts";

export type CanonicalSensitiveHostOptions = Parameters<typeof isHardDeniedSensitiveHostPath>[1];

const canonicalizePath = Effect.fn("sensitiveHostOptions.canonicalizePath")(function* (
  targetPath: string,
  fileSystem: FileSystem.FileSystem | null,
) {
  const realPathOnce = (candidate: string): Effect.Effect<string | null> =>
    fileSystem !== null
      ? fileSystem.realPath(candidate).pipe(Effect.orElseSucceed(() => null))
      : Effect.tryPromise({
          try: () => NodeFSP.realpath(candidate),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));

  const resolved = NodePath.resolve(targetPath);
  const direct = yield* realPathOnce(resolved);
  if (direct !== null) return direct;

  // Walk up to the nearest existing ancestor so symlinked prefixes (e.g.
  // `/var` -> `/private/var`) are still canonicalized before a leaf exists.
  const missingSegments: string[] = [];
  let cursor = resolved;
  while (true) {
    const parent = NodePath.dirname(cursor);
    if (parent === cursor) return resolved;
    missingSegments.unshift(NodePath.basename(cursor));
    cursor = parent;
    const ancestorReal = yield* realPathOnce(cursor);
    if (ancestorReal !== null) {
      return NodePath.join(ancestorReal, ...missingSegments);
    }
  }
});

/**
 * Resolves canonical `homeDir`, `stateDir`, and `baseDir` so sensitive-path
 * hard-deny checks stay accurate even when configured roots traverse symlinks.
 */
export const resolveCanonicalSensitiveHostOptions = Effect.fn("sensitiveHostOptions.resolve")(
  function* (overrides?: {
    readonly stateDir?: string;
    readonly baseDir?: string;
    readonly homeDir?: string;
  }) {
    const fileSystem = Option.getOrNull(yield* Effect.serviceOption(FileSystem.FileSystem));
    const serverConfig = Option.getOrNull(yield* Effect.serviceOption(ServerConfig.ServerConfig));
    const rawHomeDir = overrides?.homeDir ?? NodeOS.homedir();
    const rawStateDir = overrides?.stateDir ?? serverConfig?.stateDir;
    const rawBaseDir = overrides?.baseDir ?? serverConfig?.baseDir;

    const [homeDir, stateDir, baseDir] = yield* Effect.all([
      canonicalizePath(rawHomeDir, fileSystem),
      rawStateDir !== undefined
        ? canonicalizePath(rawStateDir, fileSystem)
        : Effect.succeed(undefined),
      rawBaseDir !== undefined
        ? canonicalizePath(rawBaseDir, fileSystem)
        : Effect.succeed(undefined),
    ]);

    return {
      homeDir,
      ...(stateDir !== undefined ? { stateDir } : {}),
      ...(baseDir !== undefined ? { baseDir } : {}),
    } satisfies CanonicalSensitiveHostOptions;
  },
);
