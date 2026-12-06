// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import type { FilesystemPathExistence } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { isHardDeniedSensitiveHostPath } from "../fileView.ts";

/**
 * Which of these absolute paths exist on this host, and as what.
 *
 * This backs bare-path detection in chat prose: the client finds things that
 * look like `/Users/me/project/report.png` in plain text and asks here before
 * drawing a clickable reference, so a path the assistant merely guessed at
 * never becomes a dead chip. One `stat` per path, a bounded batch, nothing
 * read. A relative path, an embedded NUL, a hard-denied sensitive path, or
 * anything `stat` refuses is simply `missing`; the caller's cache remembers
 * that answer too.
 */
export const classifyHostPaths = Effect.fn("hostPathExistence.classify")(function* (
  paths: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const canonicalHomeDir = yield* fileSystem
    .realPath(NodeOS.homedir())
    .pipe(Effect.orElseSucceed(() => NodeOS.homedir()));
  const sensitiveOptions = {
    homeDir: canonicalHomeDir,
    ...(Option.isSome(serverConfigOption)
      ? {
          stateDir: serverConfigOption.value.stateDir,
          baseDir: serverConfigOption.value.baseDir,
        }
      : {}),
  };

  return yield* Effect.forEach(
    paths,
    (candidate): Effect.Effect<FilesystemPathExistence> => {
      if (candidate.includes("\0") || !path.isAbsolute(candidate)) {
        return Effect.succeed({ path: candidate, kind: "missing" });
      }
      if (isHardDeniedSensitiveHostPath(path.resolve(candidate), sensitiveOptions)) {
        return Effect.succeed({ path: candidate, kind: "missing" });
      }
      return Effect.gen(function* () {
        const canonical = yield* fileSystem.realPath(candidate);
        if (isHardDeniedSensitiveHostPath(canonical, sensitiveOptions)) {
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
