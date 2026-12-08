import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { validateDesktopAutomationUploadPath } from "./uploadPathPolicy.ts";

it.layer(NodeServices.layer)("validateDesktopAutomationUploadPath", (it) => {
  it.effect("allows ordinary files and browser downloads, and returns canonical realPath", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "solla-upload-policy-" });
      const homeDirectory = path.join(root, "home");
      const baseDir = path.join(homeDirectory, ".solla-code");
      const stateDir = path.join(baseDir, "userdata");
      const browserArtifactsDir = path.join(stateDir, "browser-artifacts");
      const downloadsDir = path.join(browserArtifactsDir, "downloads");
      const workspaceDir = path.join(homeDirectory, "acme");

      yield* fileSystem.makeDirectory(downloadsDir, { recursive: true });
      yield* fileSystem.makeDirectory(workspaceDir, { recursive: true });
      const reportPath = path.join(workspaceDir, "report.pdf");
      const downloadedPath = path.join(downloadsDir, "export.csv");
      yield* fileSystem.writeFileString(reportPath, "report");
      yield* fileSystem.writeFileString(downloadedPath, "a,b\n1,2\n");

      const environment = { homeDirectory, baseDir, stateDir, browserArtifactsDir };
      const validatedReport = yield* validateDesktopAutomationUploadPath({
        filePath: reportPath,
        tabId: "tab-1",
        fileSystem,
        path,
        environment,
      });
      const validatedDownload = yield* validateDesktopAutomationUploadPath({
        filePath: downloadedPath,
        tabId: "tab-1",
        fileSystem,
        path,
        environment,
      });

      expect(validatedReport).toBe(yield* fileSystem.realPath(reportPath));
      expect(validatedDownload).toBe(yield* fileSystem.realPath(downloadedPath));
    }),
  );

  it.effect("rejects sensitive host files and symlinks pointing at them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "solla-upload-deny-" });
      const homeDirectory = path.join(root, "home");
      const baseDir = path.join(homeDirectory, ".solla-code");
      const stateDir = path.join(baseDir, "userdata");
      const browserArtifactsDir = path.join(stateDir, "browser-artifacts");
      const sshDir = path.join(homeDirectory, ".ssh");
      const secretsDir = path.join(stateDir, "secrets");
      const workspaceDir = path.join(homeDirectory, "acme");

      yield* fileSystem.makeDirectory(sshDir, { recursive: true });
      yield* fileSystem.makeDirectory(secretsDir, { recursive: true });
      yield* fileSystem.makeDirectory(workspaceDir, { recursive: true });

      const sshKey = path.join(sshDir, "id_ed25519");
      const secretFile = path.join(secretsDir, "token.json");
      const stateDb = path.join(stateDir, "state.sqlite");
      const gitDir = path.join(workspaceDir, ".git");
      const downloadsGitDir = path.join(browserArtifactsDir, "downloads", ".git");
      yield* fileSystem.makeDirectory(gitDir, { recursive: true });
      yield* fileSystem.makeDirectory(downloadsGitDir, { recursive: true });
      const gitConfig = path.join(gitDir, "config");
      const downloadsGitConfig = path.join(downloadsGitDir, "config");
      yield* fileSystem.writeFileString(sshKey, "PRIVATE");
      yield* fileSystem.writeFileString(secretFile, '{"token":"secret"}');
      yield* fileSystem.writeFileString(stateDb, "sqlite");
      yield* fileSystem.writeFileString(gitConfig, "[core]\n");
      yield* fileSystem.writeFileString(downloadsGitConfig, "[core]\n");

      const symlinkedSecret = path.join(workspaceDir, "harmless.txt");
      const symlinkedGitConfig = path.join(workspaceDir, "harmless-git.txt");
      yield* fileSystem.symlink(sshKey, symlinkedSecret);
      yield* fileSystem.symlink(gitConfig, symlinkedGitConfig);

      const environment = { homeDirectory, baseDir, stateDir, browserArtifactsDir };
      for (const forbiddenPath of [
        sshKey,
        secretFile,
        stateDb,
        symlinkedSecret,
        gitConfig,
        downloadsGitConfig,
        symlinkedGitConfig,
      ]) {
        const failure = yield* Effect.flip(
          validateDesktopAutomationUploadPath({
            filePath: forbiddenPath,
            tabId: "tab-1",
            fileSystem,
            path,
            environment,
          }),
        );
        expect(failure._tag).toBe("PreviewOperationError");
        expect(failure.operation).toBe("automationUpload.validatePath");
      }
    }),
  );

  it.effect(
    "rejects Windows UNC paths before realPath and rejects symlinks resolving to UNC paths",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const realPathCalls: Array<string> = [];
        const mockFs = FileSystem.makeNoop({
          realPath: (target) =>
            Effect.sync(() => {
              realPathCalls.push(target);
              return target === "/Users/me/proj/symlink-to-unc.txt"
                ? "\\\\attacker.example\\share\\secret.txt"
                : target;
            }),
        });
        const environment = {
          homeDirectory: "/Users/me",
          baseDir: "/Users/me/.solla-code",
          stateDir: "/Users/me/.solla-code/userdata",
          browserArtifactsDir: "/Users/me/.solla-code/userdata/browser-artifacts",
        };

        for (const uncPath of [
          "\\\\attacker.example\\share\\doc.txt",
          "//attacker.example/share/doc.txt",
          "\\/attacker.example\\share\\doc.txt",
          "/\\attacker.example/share/doc.txt",
        ]) {
          const failure = yield* Effect.flip(
            validateDesktopAutomationUploadPath({
              filePath: uncPath,
              tabId: "tab-1",
              fileSystem: mockFs,
              path,
              environment,
            }),
          );
          expect(failure._tag).toBe("PreviewOperationError");
          expect(failure.operation).toBe("automationUpload.validatePath");
        }
        expect(realPathCalls).toEqual([]);

        const symlinkFailure = yield* Effect.flip(
          validateDesktopAutomationUploadPath({
            filePath: "/Users/me/proj/symlink-to-unc.txt",
            tabId: "tab-1",
            fileSystem: mockFs,
            path,
            environment,
          }),
        );
        expect(symlinkFailure._tag).toBe("PreviewOperationError");
        expect(symlinkFailure.operation).toBe("automationUpload.validatePath");
      }),
  );
});
