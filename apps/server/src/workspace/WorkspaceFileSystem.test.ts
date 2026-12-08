// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const ProjectLayer = WorkspaceFileSystem.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
);

const TestLayer = Layer.empty.pipe(
  Layer.provideMerge(ProjectLayer),
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provide(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-files-test-",
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-workspace-files-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

it.layer(TestLayer, { excludeTestServices: true })("WorkspaceFileSystemLive", (it) => {
  describe("readFile", () => {
    it.effect("reads UTF-8 files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/index.ts", "export const answer = 42;\n");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "src/index.ts",
        });

        expect(result).toEqual({
          relativePath: "src/index.ts",
          contents: "export const answer = 42;\n",
          byteLength: 26,
          truncated: false,
          mtimeMs: expect.any(Number),
        });
      }),
    );

    it.effect("rejects reads outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "../escape.md" })
          .pipe(Effect.flip);

        expect(error.message).toContain(
          "Workspace file path must be relative to the project root: ../escape.md",
        );
      }),
    );

    it.effect("rejects symlinks that resolve outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(outsideDir, "secret.txt", "outside\n");
        yield* fileSystem.symlink(
          path.join(outsideDir, "secret.txt"),
          path.join(cwd, "linked-secret.txt"),
        );

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "linked-secret.txt" })
          .pipe(Effect.flip);
        const resolvedWorkspaceRoot = yield* fileSystem.realPath(cwd);
        const resolvedPath = yield* fileSystem.realPath(path.join(outsideDir, "secret.txt"));

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "linked-secret.txt",
          resolvedWorkspaceRoot,
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
      }),
    );

    it.effect("rejects directories without manufacturing an I/O cause", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* fileSystem.makeDirectory(path.join(cwd, "src"));

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "src" })
          .pipe(Effect.flip);
        const resolvedPath = yield* fileSystem.realPath(path.join(cwd, "src"));

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFileError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "src",
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
      }),
    );

    it.effect("rejects binary files without leaking their contents into the error", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const absolutePath = path.join(cwd, "asset.bin");
        yield* fileSystem.writeFile(absolutePath, Uint8Array.from([0x61, 0, 0x62]));

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "asset.bin" })
          .pipe(Effect.flip);
        const resolvedPath = yield* fileSystem.realPath(absolutePath);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "asset.bin",
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
        expect("contents" in error).toBe(false);
      }),
    );

    it.effect(
      "allows reading executable UTF-8 scripts and batch files while still rejecting native binaries",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;

          const scriptPath = path.join(cwd, "deploy.sh");
          const scriptText = "#!/bin/zsh\necho hello\n";
          yield* fileSystem.writeFileString(scriptPath, scriptText);
          yield* fileSystem.chmod(scriptPath, 0o755);

          const batchPath = path.join(cwd, "build.bat");
          const batchText = "@echo off\r\necho ok\r\n";
          yield* fileSystem.writeFileString(batchPath, batchText);

          const mzNotesPath = path.join(cwd, "MZ-notes.md");
          const mzNotesText = "MZ-100 release notes\nPlain UTF-8 markdown text.\n";
          yield* fileSystem.writeFileString(mzNotesPath, mzNotesText);

          const elfPath = path.join(cwd, "tool");
          yield* fileSystem.writeFile(
            elfPath,
            Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x01]),
          );
          yield* fileSystem.chmod(elfPath, 0o755);

          const readScript = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "deploy.sh",
          });
          expect(readScript.contents).toBe(scriptText);

          const readBatch = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "build.bat",
          });
          expect(readBatch.contents).toBe(batchText);

          const readMzNotes = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "MZ-notes.md",
          });
          expect(readMzNotes.contents).toBe(mzNotesText);

          const elfError = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: "tool" })
            .pipe(Effect.flip);
          expect(elfError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
        }),
    );

    it.effect("preserves the real cause and path for I/O failures", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const resolvedPath = path.join(cwd, "missing.txt");

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "missing.txt" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileSystemOperationError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "missing.txt",
          resolvedPath,
          operationPath: resolvedPath,
          operation: "realpath-target",
        });
        expect(error.cause).toBeInstanceOf(Error);
        expect((error.cause as NodeJS.ErrnoException).code).toBe("ENOENT");
      }),
    );
  });

  describe("writeFile", () => {
    it.effect("writes files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const result = yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "plans/effect-rpc.md",
          contents: "# Plan\n",
        });
        const saved = yield* fileSystem
          .readFileString(path.join(cwd, "plans/effect-rpc.md"))
          .pipe(Effect.orDie);

        expect(result).toEqual({
          relativePath: "plans/effect-rpc.md",
          mtimeMs: expect.any(Number),
        });
        expect(saved).toBe("# Plan\n");
      }),
    );

    it.effect("invalidates workspace entry search cache after writes", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/existing.ts", "export {};\n");

        const beforeWrite = yield* workspaceEntries.list({ cwd });
        expect(beforeWrite.entries.some((entry) => entry.path === "plans/effect-rpc.md")).toBe(
          false,
        );

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "plans/effect-rpc.md",
          contents: "# Plan\n",
        });

        const afterWrite = yield* workspaceEntries.list({ cwd });
        expect(afterWrite.entries).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: "plans/effect-rpc.md" })]),
        );
        expect(afterWrite.truncated).toBe(false);
      }),
    );

    it.effect("rejects writes outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        const error = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "../escape.md",
            contents: "# nope\n",
          })
          .pipe(Effect.flip);

        expect(error.message).toContain(
          "Workspace file path must be relative to the project root: ../escape.md",
        );

        const escapedPath = path.resolve(cwd, "..", "escape.md");
        const escapedStat = yield* fileSystem
          .stat(escapedPath)
          .pipe(Effect.orElseSucceed(() => null));
        expect(escapedStat).toBeNull();
      }),
    );

    it.effect("enforces expectedMtimeMs optimistic concurrency and reports conflicts", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/app.ts", "export const v = 1;\n");

        const initial = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "src/app.ts",
        });
        expect(initial.mtimeMs).toEqual(expect.any(Number));

        // Matching mtime succeeds and returns updated mtime.
        const updated = yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "src/app.ts",
          contents: "export const v = 2;\n",
          expectedMtimeMs: initial.mtimeMs!,
        });
        expect(updated.mtimeMs).toEqual(expect.any(Number));

        // Simulate external modification advancing disk mtime.
        const absPath = path.join(cwd, "src/app.ts");
        yield* Effect.tryPromise(() => NodeFSP.utimes(absPath, 1_700_000_050, 1_700_000_050));

        const conflict = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "src/app.ts",
            contents: "export const v = 3;\n",
            expectedMtimeMs: updated.mtimeMs!,
          })
          .pipe(Effect.flip);
        expect(conflict).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileConflictError);

        // External deletion also causes a conflict instead of silently recreating.
        yield* Effect.tryPromise(() => NodeFSP.unlink(absPath));
        const deletedConflict = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "src/app.ts",
            contents: "export const v = 4;\n",
            expectedMtimeMs: updated.mtimeMs!,
          })
          .pipe(Effect.flip);
        expect(deletedConflict).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileConflictError);
      }),
    );

    it.effect("rejects createOnly on existing files, .git paths, and symlink escapes", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/existing.ts", "keep\n");

        const existsError = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "src/existing.ts",
            contents: "overwrite\n",
            createOnly: true,
          })
          .pipe(Effect.flip);
        expect(existsError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceTargetExistsError);

        const gitError = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: ".git/config",
            contents: "bad",
          })
          .pipe(Effect.flip);
        expect(gitError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);

        // Symlink parent directory pointing outside root
        yield* fileSystem.symlink(outsideDir, path.join(cwd, "linked-dir"));
        const escapeParentError = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "linked-dir/nested/pwn.txt",
            contents: "nope",
          })
          .pipe(Effect.flip);
        expect(escapeParentError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);

        // Dangling symlink pointing outside root
        yield* fileSystem.symlink(
          path.join(outsideDir, "dangling.txt"),
          path.join(cwd, "dangling.txt"),
        );
        const danglingError = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "dangling.txt",
            contents: "nope",
          })
          .pipe(Effect.flip);
        expect(danglingError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);

        // Dangling symlink ancestor fails closed as escape error
        yield* fileSystem.symlink(
          path.join(outsideDir, "missing-dir"),
          path.join(cwd, "dangling-dir"),
        );
        const danglingAncestorError = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "dangling-dir/child.txt",
            contents: "nope",
          })
          .pipe(Effect.flip);
        expect(danglingAncestorError).toBeInstanceOf(
          WorkspaceFileSystem.WorkspaceFilePathEscapeError,
        );

        // Symlink pointing to an in-root directory fails as path_not_file
        yield* fileSystem.makeDirectory(path.join(cwd, "real-dir"));
        yield* fileSystem.symlink(path.join(cwd, "real-dir"), path.join(cwd, "dir-link"));
        const symlinkDirError = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "dir-link",
            contents: "nope",
          })
          .pipe(Effect.flip);
        expect(symlinkDirError).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFileError);

        // Symlinks targeting .git internals are rejected across all mutating operations
        yield* writeTextFile(cwd, ".git/config", "[core]\n");
        yield* writeTextFile(cwd, ".git/HEAD", "ref: refs/heads/main\n");
        yield* fileSystem.makeDirectory(path.join(cwd, ".git/hooks"), { recursive: true });
        yield* fileSystem.symlink(path.join(cwd, ".git"), path.join(cwd, "git-link"));
        yield* fileSystem.symlink(path.join(cwd, ".git/config"), path.join(cwd, "git-cfg-link"));
        yield* fileSystem.symlink(path.join(cwd, ".git/hooks"), path.join(cwd, "git-hooks-link"));

        const writeGitLinkError = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: "git-cfg-link", contents: "pwn" })
          .pipe(Effect.flip);
        expect(writeGitLinkError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);

        const writeGitHookError = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: "git-hooks-link/post-checkout", contents: "pwn" })
          .pipe(Effect.flip);
        expect(writeGitHookError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);

        const mkdirGitLinkError = yield* workspaceFileSystem
          .createDirectory({ cwd, relativePath: "git-link/pwn" })
          .pipe(Effect.flip);
        expect(mkdirGitLinkError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);

        const renameIntoGitError = yield* workspaceFileSystem
          .renameEntry({
            cwd,
            fromRelativePath: "src/existing.ts",
            toRelativePath: "git-hooks-link/post-checkout",
          })
          .pipe(Effect.flip);
        expect(renameIntoGitError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);

        const deleteInsideGitLinkError = yield* workspaceFileSystem
          .deleteEntry({ cwd, relativePath: "git-link/HEAD" })
          .pipe(Effect.flip);
        expect(deleteInsideGitLinkError).toBeInstanceOf(
          WorkspaceFileSystem.WorkspaceProtectedPathError,
        );
      }),
    );
  });

  describe("createDirectory, renameEntry, deleteEntry", () => {
    it.effect(
      "creates directories, rejects duplicates and protected paths, and refreshes entries",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          const cwd = yield* makeTempDir;

          const created = yield* workspaceFileSystem.createDirectory({
            cwd,
            relativePath: "src/features/editor",
          });
          expect(created).toEqual({ relativePath: "src/features/editor" });

          const listing = yield* workspaceEntries.list({ cwd });
          expect(listing.entries).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ path: "src/features/editor", kind: "directory" }),
            ]),
          );

          const dupError = yield* workspaceFileSystem
            .createDirectory({ cwd, relativePath: "src/features/editor" })
            .pipe(Effect.flip);
          expect(dupError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceTargetExistsError);

          const gitError = yield* workspaceFileSystem
            .createDirectory({ cwd, relativePath: ".git/hooks" })
            .pipe(Effect.flip);
          expect(gitError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);
        }),
    );

    it.effect("renames files and folders while preventing collisions and self-nesting", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/old.ts", "hello\n");
        yield* writeTextFile(cwd, "src/taken.ts", "existing\n");

        const collision = yield* workspaceFileSystem
          .renameEntry({
            cwd,
            fromRelativePath: "src/old.ts",
            toRelativePath: "src/taken.ts",
          })
          .pipe(Effect.flip);
        expect(collision).toBeInstanceOf(WorkspaceFileSystem.WorkspaceTargetExistsError);

        const renamed = yield* workspaceFileSystem.renameEntry({
          cwd,
          fromRelativePath: "src/old.ts",
          toRelativePath: "src/nested/new.ts",
        });
        expect(renamed).toEqual({
          fromRelativePath: "src/old.ts",
          toRelativePath: "src/nested/new.ts",
        });
        const movedContents = yield* fileSystem
          .readFileString(path.join(cwd, "src/nested/new.ts"))
          .pipe(Effect.orDie);
        expect(movedContents).toBe("hello\n");

        const selfNest = yield* workspaceFileSystem
          .renameEntry({
            cwd,
            fromRelativePath: "src",
            toRelativePath: "src/sub",
          })
          .pipe(Effect.flip);
        expect(selfNest).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileSystemOperationError);
      }),
    );

    it.effect("deletes files, folders, and symlinks safely without touching external targets", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(outsideDir, "precious.txt", "do not delete\n");
        yield* writeTextFile(cwd, "dir/child.txt", "child\n");
        yield* fileSystem.symlink(outsideDir, path.join(cwd, "link-to-outside"));

        // Non-empty directory without recursive fails cleanly.
        const notEmpty = yield* workspaceFileSystem
          .deleteEntry({ cwd, relativePath: "dir" })
          .pipe(Effect.flip);
        expect(notEmpty).toBeInstanceOf(WorkspaceFileSystem.WorkspaceDirectoryNotEmptyError);

        // Recursive delete removes directory and child.
        const deletedDir = yield* workspaceFileSystem.deleteEntry({
          cwd,
          relativePath: "dir",
          recursive: true,
        });
        expect(deletedDir).toEqual({ relativePath: "dir" });

        // Deleting a symlink pointing outside root removes ONLY the symlink, never the target!
        const deletedLink = yield* workspaceFileSystem.deleteEntry({
          cwd,
          relativePath: "link-to-outside",
          recursive: true,
        });
        expect(deletedLink).toEqual({ relativePath: "link-to-outside" });
        const outsideStillExists = yield* fileSystem
          .readFileString(path.join(outsideDir, "precious.txt"))
          .pipe(Effect.orDie);
        expect(outsideStillExists).toBe("do not delete\n");

        // Workspace root and .git cannot be deleted.
        const rootDelete = yield* workspaceFileSystem
          .deleteEntry({ cwd, relativePath: "." })
          .pipe(Effect.flip);
        expect(rootDelete).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);

        const gitDelete = yield* workspaceFileSystem
          .deleteEntry({ cwd, relativePath: ".git" })
          .pipe(Effect.flip);
        expect(gitDelete).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);
      }),
    );

    it.effect("rejects writes exceeding the maximum file size ceiling", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const oversized = "a".repeat(10 * 1024 * 1024 + 1);
        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: "huge.txt", contents: oversized })
          .pipe(Effect.flip);
        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileSystemOperationError);
        expect(error.message).toContain("write-file");
      }),
    );

    it.effect(
      "blocks reading or writing sensitive Solla state/secret paths inside a workspace",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, ".solla-code/userdata/secrets/api-key.bin", "top-secret\n");

          const readErr = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: ".solla-code/userdata/secrets/api-key.bin" })
            .pipe(Effect.flip);
          expect(readErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);

          const writeErr = yield* workspaceFileSystem
            .writeFile({
              cwd,
              relativePath: ".solla-code/userdata/secrets/api-key.bin",
              contents: "overwritten",
            })
            .pipe(Effect.flip);
          expect(writeErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        }),
    );

    it("trims incomplete trailing multi-byte UTF-8 sequences at byte truncation boundaries", () => {
      const emojiBytes = new TextEncoder().encode("hi😀");
      // Complete buffer stays intact.
      expect(
        new TextDecoder("utf-8").decode(WorkspaceFileSystem.trimIncompleteTrailingUtf8(emojiBytes)),
      ).toBe("hi😀");
      // Slicing mid-emoji drops the trailing incomplete bytes rather than emitting U+FFFD.
      const truncatedMidEmoji = emojiBytes.subarray(0, emojiBytes.byteLength - 1);
      expect(
        new TextDecoder("utf-8").decode(
          WorkspaceFileSystem.trimIncompleteTrailingUtf8(truncatedMidEmoji),
        ),
      ).toBe("hi");
      const twoByteSplit = new TextEncoder().encode("café").subarray(0, 4);
      expect(
        new TextDecoder("utf-8").decode(
          WorkspaceFileSystem.trimIncompleteTrailingUtf8(twoByteSplit),
        ),
      ).toBe("caf");
    });

    it.effect(
      "rejects Windows/NTFS trailing dot, space, and ADS aliases of .git across mutations",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "src/ok.ts", "export const ok = true;\n");

          for (const suspiciousPath of [
            ".git.",
            ".git ",
            ".git./config",
            ".git /hooks/post-checkout",
            ".git::$DATA",
            ".git.:$DATA",
            "nested/.GIT./HEAD",
          ]) {
            const writeErr = yield* workspaceFileSystem
              .writeFile({ cwd, relativePath: suspiciousPath, contents: "pwn" })
              .pipe(Effect.flip);
            expect(writeErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);

            const mkdirErr = yield* workspaceFileSystem
              .createDirectory({ cwd, relativePath: suspiciousPath })
              .pipe(Effect.flip);
            expect(mkdirErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);

            const renameErr = yield* workspaceFileSystem
              .renameEntry({
                cwd,
                fromRelativePath: "src/ok.ts",
                toRelativePath: suspiciousPath,
              })
              .pipe(Effect.flip);
            expect(renameErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);

            const deleteErr = yield* workspaceFileSystem
              .deleteEntry({ cwd, relativePath: suspiciousPath })
              .pipe(Effect.flip);
            expect(deleteErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);
          }
        }),
    );

    it.effect("blocks reading .git metadata files via readFile", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(
          cwd,
          ".git/config",
          '[remote "origin"]\n\turl = https://user:secret@example.com/repo.git\n',
        );

        for (const protectedPath of [".git/config", ".git/HEAD", ".git./config"]) {
          const readErr = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: protectedPath })
            .pipe(Effect.flip);
          expect(readErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);
        }

        // Passing `<repo>/.git` or `<repo>/.git/hooks` (or a symlink to `.git`) as cwd must also
        // fail closed across all read and mutation operations.
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const gitDir = path.join(cwd, ".git");
        const gitHooks = path.join(gitDir, "hooks");
        const symlinkToGit = path.join(cwd, "git-alias");
        yield* fileSystem.makeDirectory(gitHooks, { recursive: true });
        yield* fileSystem.symlink(gitDir, symlinkToGit);

        for (const gitCwd of [gitDir, gitHooks, symlinkToGit]) {
          const readErr = yield* workspaceFileSystem
            .readFile({ cwd: gitCwd, relativePath: "config" })
            .pipe(Effect.flip);
          expect(readErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);

          const writeErr = yield* workspaceFileSystem
            .writeFile({ cwd: gitCwd, relativePath: "post-checkout", contents: "#!/bin/sh\n" })
            .pipe(Effect.flip);
          expect(writeErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);

          const mkdirErr = yield* workspaceFileSystem
            .createDirectory({ cwd: gitCwd, relativePath: "sub" })
            .pipe(Effect.flip);
          expect(mkdirErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);

          const deleteErr = yield* workspaceFileSystem
            .deleteEntry({ cwd: gitCwd, relativePath: "config" })
            .pipe(Effect.flip);
          expect(deleteErr).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedPathError);
        }
      }),
    );
  });
});
