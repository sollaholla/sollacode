import type { FilesystemPathExistence } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  hasGitMetadataSegment,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  isUncPath,
} from "../fileView.ts";
import { resolveCanonicalSensitiveHostOptions } from "../sensitiveHostOptions.ts";

/**
 * Which of these absolute paths exist on this host, and as what.
 *
 * This backs bare-path detection in chat prose: the client finds things that
 * look like `/Users/me/project/report.png` in plain text and asks here before
 * drawing a clickable reference, so a path the assistant merely guessed at
 * never becomes a dead chip. One `stat` per path, a bounded batch, nothing
 * read. A relative path, an embedded NUL, a hard-denied sensitive path, a path
 * outside `options.allowedRoots` (when restricted), or anything `stat` refuses
 * is simply `missing`; the caller's cache remembers that answer too.
 */
export const classifyHostPaths = Effect.fn("hostPathExistence.classify")(function* (
  paths: ReadonlyArray<string>,
  options?: { readonly allowedRoots?: ReadonlyArray<string> | undefined },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sensitiveOptions = yield* resolveCanonicalSensitiveHostOptions();
  const allowedRoots = options?.allowedRoots;

  return yield* Effect.forEach(
    paths,
    (candidate): Effect.Effect<FilesystemPathExistence> => {
      if (
        candidate.includes("\0") ||
        isUncPath(candidate) ||
        hasGitMetadataSegment(candidate) ||
        !path.isAbsolute(candidate)
      ) {
        return Effect.succeed({ path: candidate, kind: "missing" });
      }
      const resolvedCandidate = path.resolve(candidate);
      if (
        isUncPath(resolvedCandidate) ||
        isHardDeniedSensitiveHostPath(resolvedCandidate, sensitiveOptions)
      ) {
        return Effect.succeed({ path: candidate, kind: "missing" });
      }
      return Effect.gen(function* () {
        const canonical = yield* fileSystem.realPath(candidate);
        if (isUncPath(canonical) || isHardDeniedSensitiveHostPath(canonical, sensitiveOptions)) {
          return { path: candidate, kind: "missing" } satisfies FilesystemPathExistence;
        }
        if (
          allowedRoots !== undefined &&
          !allowedRoots.some((root) => isPathWithinCanonicalRoot(canonical, root))
        ) {
          return { path: candidate, kind: "missing" } satisfies FilesystemPathExistence;
        }
        const info = yield* fileSystem.stat(canonical);
        return {
          path: candidate,
          kind: info.type === "Directory" ? "directory" : info.type === "File" ? "file" : "missing",
        } satisfies FilesystemPathExistence;
      }).pipe(
        Effect.orElseSucceed((): FilesystemPathExistence => ({ path: candidate, kind: "missing" })),
      );
    },
    { concurrency: 8 },
  );
});
