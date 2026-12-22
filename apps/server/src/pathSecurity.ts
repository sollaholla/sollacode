import { hasGitMetadataSegment, isGitMetadataSegment, isUncPath } from "@t3tools/shared/fileView";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import { isPathWithinCanonicalRoot } from "./fileView.ts";
import { expandHomePath } from "./pathExpansion.ts";

export { expandHomePath, hasGitMetadataSegment, isGitMetadataSegment, isPathWithinCanonicalRoot };

const HIDDEN_ENV_SEGMENT_RE = /^\.env(?:\.|$)/iu;

/** Whether a single path segment is a hidden `.env` or `.env.*` file. */
export function isHiddenEnvSegment(segment: string): boolean {
  const withoutAds = segment.split(":")[0] ?? segment;
  return HIDDEN_ENV_SEGMENT_RE.test(withoutAds);
}

/** Whether any segment of a slash-separated path targets a `.env` or `.env.*` file. */
export function hasHiddenEnvSegment(filePath: string): boolean {
  return filePath
    .split(/[\\/]/u)
    .some((segment) => segment.length > 0 && isHiddenEnvSegment(segment));
}

/**
 * Resolves `target` to its canonical real path, walking upward to the deepest
 * existing ancestor when the leaf does not yet exist so symlinked parent paths
 * (e.g. macOS `/var` -> `/private/var` or in-workspace symlinks) are always
 * canonicalized consistently.
 */
export function canonicalizePathBestEffort(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> {
  if (isUncPath(target)) {
    return Effect.succeed(target);
  }
  return Effect.gen(function* () {
    const resolved = path.resolve(target);
    let probe = resolved;
    const tail: string[] = [];
    while (true) {
      const real = yield* fileSystem.realPath(probe).pipe(Effect.option);
      if (Option.isSome(real)) {
        return tail.length === 0 ? real.value : path.join(real.value, ...tail.toReversed());
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        return resolved;
      }
      tail.push(path.basename(probe));
      probe = parent;
    }
  });
}

/**
 * Ancestor-walking canonicalization that walks upward only on `NotFound` and
 * surfaces unexpected `PlatformError` failures (such as invalid NUL bytes or
 * permission errors) via `mapUnexpectedError`.
 */
export function canonicalizePathStrict<E>(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
  mapUnexpectedError: (resolvedPath: string, cause: PlatformError.PlatformError) => E,
): Effect.Effect<string, E> {
  if (isUncPath(target)) {
    return Effect.succeed(target);
  }
  return Effect.gen(function* () {
    const resolved = path.resolve(target);
    let probe = resolved;
    const tail: string[] = [];
    while (true) {
      const result = yield* fileSystem.realPath(probe).pipe(
        Effect.map((real) => ({ _tag: "Found" as const, value: real })),
        Effect.catchTags({
          PlatformError: (cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.succeed({ _tag: "NotFound" as const })
              : Effect.fail(mapUnexpectedError(resolved, cause)),
        }),
      );
      if (result._tag === "Found") {
        return tail.length === 0 ? result.value : path.join(result.value, ...tail.toReversed());
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        return resolved;
      }
      tail.push(path.basename(probe));
      probe = parent;
    }
  });
}

/**
 * Whether a name could abort the Node process on Windows. libuv before 1.52
 * (the runtime Solla ships today) asserts while converting some code points
 * in a path, which kills the process past every error handler. Noncharacters
 * and the supplementary private-use planes are refused wherever a hostile
 * name could reach a filesystem call.
 */
export function abortsWindowsPath(name: string): boolean {
  for (const char of name) {
    const point = char.codePointAt(0)!;
    if (point >= 0xf0000 || (point >= 0xfdd0 && point <= 0xfdef) || (point & 0xfffe) === 0xfffe)
      return true;
  }
  return false;
}
