import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { classifyHostPaths } from "./hostPathExistence.ts";

describe("classifyHostPaths", () => {
  it.effect("reports files, directories, and everything else as missing", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const file = path.join(directory, "report.png");
      yield* fileSystem.writeFileString(file, "png");

      const entries = yield* classifyHostPaths([
        file,
        directory,
        path.join(directory, "nope.png"),
        "relative/report.png",
        `${file}\0`,
      ]);
      expect(entries).toEqual([
        { path: file, kind: "file" },
        { path: directory, kind: "directory" },
        { path: path.join(directory, "nope.png"), kind: "missing" },
        { path: "relative/report.png", kind: "missing" },
        { path: `${file}\0`, kind: "missing" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("treats existing files outside allowedRoots as missing for read-only callers", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fileSystem.makeTempDirectoryScoped();
      const outsideDir = yield* fileSystem.makeTempDirectoryScoped();
      const insideFile = path.join(workspaceDir, "inside.ts");
      const outsideFile = path.join(outsideDir, "private.txt");
      yield* fileSystem.writeFileString(insideFile, "export {};\n");
      yield* fileSystem.writeFileString(outsideFile, "secret");

      const canonicalWorkspace = yield* fileSystem.realPath(workspaceDir);
      const gitDir = path.join(workspaceDir, ".git");
      const gitConfig = path.join(gitDir, "config");
      const gitLink = path.join(workspaceDir, "git-config-link");
      yield* fileSystem.makeDirectory(gitDir, { recursive: true });
      yield* fileSystem.writeFileString(gitConfig, "[core]\n");
      yield* fileSystem.symlink(gitConfig, gitLink);

      const entries = yield* classifyHostPaths(
        [insideFile, outsideFile, outsideDir, gitConfig, gitLink],
        {
          allowedRoots: [canonicalWorkspace],
        },
      );
      expect(entries).toEqual([
        { path: insideFile, kind: "file" },
        { path: outsideFile, kind: "missing" },
        { path: outsideDir, kind: "missing" },
        { path: gitConfig, kind: "missing" },
        { path: gitLink, kind: "missing" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects UNC paths without invoking realPath or stat, and blocks UNC symlink targets",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const realPathCalls: Array<string> = [];
        const statCalls: Array<string> = [];
        const uncInputs = [
          "\\\\attacker.example\\share\\report.png",
          "//attacker.example/share/report.png",
          "\\/attacker.example\\share\\report.png",
          "/\\attacker.example/share/report.png",
        ];
        const symlinkPath = "/tmp/local-link-to-unc.png";

        const entries = yield* classifyHostPaths([...uncInputs, symlinkPath]).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...baseFs,
            realPath: (target) => {
              if (target === symlinkPath) {
                return Effect.succeed("\\\\attacker.example\\share\\secret.png");
              }
              if (uncInputs.includes(target)) {
                realPathCalls.push(target);
              }
              return baseFs.realPath(target);
            },
            stat: (target) => {
              statCalls.push(target);
              return baseFs.stat(target);
            },
          }),
        );

        expect(entries).toEqual(
          [...uncInputs, symlinkPath].map((entry) => ({ path: entry, kind: "missing" })),
        );
        expect(realPathCalls).toEqual([]);
        expect(statCalls).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
