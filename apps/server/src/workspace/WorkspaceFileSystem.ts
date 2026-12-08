// @effect-diagnostics nodeBuiltinImport:off
/**
 * WorkspaceFileSystem - Effect service contract for workspace file mutations.
 *
 * Owns workspace-root-relative file read/write/CRUD operations and their
 * associated safety checks and cache invalidation hooks.
 *
 * @module WorkspaceFileSystem
 */
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import { FILE_VIEW_TEXT_MAX_BYTES } from "@t3tools/shared/fileView";
import { isBinaryExecutableFile } from "../process/executableFile.ts";
import * as ServerConfig from "../config.ts";
import { isHardDeniedSensitiveHostPath, isUncPath } from "../fileView.ts";
import {
  canonicalizePathBestEffort,
  hasGitMetadataSegment,
  isPathWithinCanonicalRoot,
} from "../pathSecurity.ts";

import {
  PROJECT_WRITE_FILE_MAX_BYTES,
  type ProjectCreateDirectoryInput,
  type ProjectCreateDirectoryResult,
  type ProjectDeleteEntryInput,
  type ProjectDeleteEntryResult,
  type ProjectReadFileInput,
  type ProjectReadFileResult,
  type ProjectRenameEntryInput,
  type ProjectRenameEntryResult,
  type ProjectWriteFileInput,
  type ProjectWriteFileResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const MTIME_CONFLICT_TOLERANCE_MS = 1;

export class WorkspaceFileSystemOperationError extends Schema.TaggedErrorClass<WorkspaceFileSystemOperationError>()(
  "WorkspaceFileSystemOperationError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    operationPath: Schema.String,
    operation: Schema.Literals([
      "realpath-workspace-root",
      "realpath-target",
      "open",
      "stat",
      "lstat",
      "read",
      "close",
      "make-directory",
      "write-file",
      "rename",
      "remove",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Workspace file operation '${this.operation}' failed at '${this.operationPath}' for resolved path '${this.resolvedPath}' (requested as '${this.relativePath}' in '${this.workspaceRoot}').`;
  }
}

export class WorkspaceFilePathEscapeError extends Schema.TaggedErrorClass<WorkspaceFilePathEscapeError>()(
  "WorkspaceFilePathEscapeError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedWorkspaceRoot: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' resolves outside workspace root '${this.workspaceRoot}': ${this.resolvedPath}`;
  }
}

export class WorkspacePathNotFileError extends Schema.TaggedErrorClass<WorkspacePathNotFileError>()(
  "WorkspacePathNotFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' is not a file: ${this.resolvedPath}`;
  }
}

export class WorkspaceBinaryFileError extends Schema.TaggedErrorClass<WorkspaceBinaryFileError>()(
  "WorkspaceBinaryFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' is binary and cannot be previewed as text.`;
  }
}

export class WorkspaceFileConflictError extends Schema.TaggedErrorClass<WorkspaceFileConflictError>()(
  "WorkspaceFileConflictError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    expectedMtimeMs: Schema.Number,
    diskMtimeMs: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' changed on disk since it was loaded.`;
  }
}

export class WorkspaceProtectedPathError extends Schema.TaggedErrorClass<WorkspaceProtectedPathError>()(
  "WorkspaceProtectedPathError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' is protected and cannot be modified.`;
  }
}

export class WorkspaceTargetExistsError extends Schema.TaggedErrorClass<WorkspaceTargetExistsError>()(
  "WorkspaceTargetExistsError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' already exists.`;
  }
}

export class WorkspaceEntryNotFoundError extends Schema.TaggedErrorClass<WorkspaceEntryNotFoundError>()(
  "WorkspaceEntryNotFoundError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' does not exist.`;
  }
}

export class WorkspaceDirectoryNotEmptyError extends Schema.TaggedErrorClass<WorkspaceDirectoryNotEmptyError>()(
  "WorkspaceDirectoryNotEmptyError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace directory '${this.relativePath}' in '${this.workspaceRoot}' is not empty.`;
  }
}

export const WorkspaceFileSystemError = Schema.Union([
  WorkspaceFileSystemOperationError,
  WorkspaceFilePathEscapeError,
  WorkspacePathNotFileError,
  WorkspaceBinaryFileError,
  WorkspaceFileConflictError,
  WorkspaceProtectedPathError,
  WorkspaceTargetExistsError,
  WorkspaceEntryNotFoundError,
  WorkspaceDirectoryNotEmptyError,
]);
export type WorkspaceFileSystemError = typeof WorkspaceFileSystemError.Type;

/** Service tag for workspace file operations. */
export class WorkspaceFileSystem extends Context.Service<
  WorkspaceFileSystem,
  {
    /** Read a UTF-8 text file relative to the workspace root. */
    readonly readFile: (
      input: ProjectReadFileInput,
    ) => Effect.Effect<
      ProjectReadFileResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    /**
     * Write a file relative to the workspace root.
     *
     * Creates parent directories as needed, rejects paths that escape the
     * workspace root or touch protected metadata, and enforces optimistic
     * concurrency when `expectedMtimeMs` is provided.
     */
    readonly writeFile: (
      input: ProjectWriteFileInput,
    ) => Effect.Effect<
      ProjectWriteFileResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    /** Create a directory relative to the workspace root. */
    readonly createDirectory: (
      input: ProjectCreateDirectoryInput,
    ) => Effect.Effect<
      ProjectCreateDirectoryResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    /** Rename or move an entry within the workspace root. */
    readonly renameEntry: (
      input: ProjectRenameEntryInput,
    ) => Effect.Effect<
      ProjectRenameEntryResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    /** Delete a file, symlink, or directory within the workspace root. */
    readonly deleteEntry: (
      input: ProjectDeleteEntryInput,
    ) => Effect.Effect<
      ProjectDeleteEntryResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
  }
>()("t3/workspace/WorkspaceFileSystem") {}

function errnoCode(cause: unknown): string | undefined {
  if (typeof cause === "object" && cause !== null && "code" in cause) {
    const code = (cause as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isProtectedRelativePath(relativePath: string): boolean {
  return hasGitMetadataSegment(relativePath);
}

/**
 * Removes an incomplete trailing multi-byte UTF-8 sequence (at most 3 bytes)
 * when a text file was truncated at a raw byte boundary so decoding never emits
 * a trailing replacement character.
 */
export function trimIncompleteTrailingUtf8(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength === 0) return bytes;
  let index = bytes.byteLength - 1;
  let continuations = 0;
  while (index >= 0 && continuations < 3 && (bytes[index]! & 0xc0) === 0x80) {
    index -= 1;
    continuations += 1;
  }
  if (index < 0) return bytes;
  const lead = bytes[index]!;
  const expectedLength =
    (lead & 0x80) === 0
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 1;
  const availableLength = bytes.byteLength - index;
  return availableLength < expectedLength ? bytes.subarray(0, index) : bytes;
}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const canonicalizeOptionalPath = (target: string | undefined) =>
    target && target.length > 0
      ? canonicalizePathBestEffort(fileSystem, path, target)
      : Effect.succeed(undefined);
  const sensitiveHostOptions = {
    homeDir: yield* canonicalizeOptionalPath(NodeOS.homedir()),
    stateDir: yield* canonicalizeOptionalPath(
      Option.isSome(serverConfigOption) ? serverConfigOption.value.stateDir : undefined,
    ),
    baseDir: yield* canonicalizeOptionalPath(
      Option.isSome(serverConfigOption) ? serverConfigOption.value.baseDir : undefined,
    ),
  };

  const assertNotProtected = Effect.fn("WorkspaceFileSystem.assertNotProtected")(function* (
    workspaceRoot: string,
    relativePath: string,
  ) {
    if (isProtectedRelativePath(relativePath)) {
      return yield* new WorkspaceProtectedPathError({
        workspaceRoot,
        relativePath,
      });
    }
  });

  const resolveRealWorkspaceRoot = Effect.fn("WorkspaceFileSystem.resolveRealWorkspaceRoot")(
    function* (workspaceRoot: string, relativePath: string, resolvedPath: string) {
      if (isUncPath(workspaceRoot) || isUncPath(resolvedPath)) {
        return yield* new WorkspaceFilePathEscapeError({
          workspaceRoot,
          relativePath,
          resolvedWorkspaceRoot: workspaceRoot,
          resolvedPath,
        });
      }
      if (hasGitMetadataSegment(workspaceRoot)) {
        return yield* new WorkspaceProtectedPathError({
          workspaceRoot,
          relativePath,
        });
      }
      const realWorkspaceRoot = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(workspaceRoot),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot,
            relativePath,
            resolvedPath,
            operationPath: workspaceRoot,
            operation: "realpath-workspace-root",
            cause,
          }),
      });
      if (hasGitMetadataSegment(realWorkspaceRoot)) {
        return yield* new WorkspaceProtectedPathError({
          workspaceRoot,
          relativePath,
        });
      }
      if (isHardDeniedSensitiveHostPath(realWorkspaceRoot, sensitiveHostOptions)) {
        return yield* new WorkspaceFilePathEscapeError({
          workspaceRoot,
          relativePath,
          resolvedWorkspaceRoot: realWorkspaceRoot,
          resolvedPath: realWorkspaceRoot,
        });
      }
      return realWorkspaceRoot;
    },
  );

  const assertRealPathWithinRoot = Effect.fn("WorkspaceFileSystem.assertRealPathWithinRoot")(
    function* (
      workspaceRoot: string,
      relativePath: string,
      realWorkspaceRoot: string,
      realCandidatePath: string,
    ) {
      if (!isPathWithinCanonicalRoot(realCandidatePath, realWorkspaceRoot)) {
        return yield* new WorkspaceFilePathEscapeError({
          workspaceRoot,
          relativePath,
          resolvedWorkspaceRoot: realWorkspaceRoot,
          resolvedPath: realCandidatePath,
        });
      }
      const resolvedRelativePosix = path
        .relative(realWorkspaceRoot, realCandidatePath)
        .replaceAll("\\", "/");
      if (
        hasGitMetadataSegment(realCandidatePath) ||
        (resolvedRelativePosix.length > 0 && isProtectedRelativePath(resolvedRelativePosix))
      ) {
        return yield* new WorkspaceProtectedPathError({
          workspaceRoot,
          relativePath,
        });
      }
      if (isHardDeniedSensitiveHostPath(realCandidatePath, sensitiveHostOptions)) {
        return yield* new WorkspaceFilePathEscapeError({
          workspaceRoot,
          relativePath,
          resolvedWorkspaceRoot: realWorkspaceRoot,
          resolvedPath: realCandidatePath,
        });
      }
    },
  );

  const assertNearestExistingAncestorWithinRoot = Effect.fn(
    "WorkspaceFileSystem.assertNearestExistingAncestorWithinRoot",
  )(function* (
    workspaceRoot: string,
    relativePath: string,
    realWorkspaceRoot: string,
    candidatePath: string,
  ) {
    let current = path.resolve(candidatePath);
    while (true) {
      const resolved = yield* Effect.tryPromise({
        try: () =>
          NodeFSP.realpath(current).catch(async (cause: unknown) => {
            const code = errnoCode(cause);
            if (code === "ENOENT" || code === "ENOTDIR") {
              const linkStat = await NodeFSP.lstat(current).catch(() => null);
              if (linkStat?.isSymbolicLink()) {
                return { _tag: "dangling-symlink" as const, path: current };
              }
              return null;
            }
            return Promise.reject(cause);
          }),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot,
            relativePath,
            resolvedPath: candidatePath,
            operationPath: current,
            operation: "realpath-target",
            cause,
          }),
      });
      if (resolved !== null) {
        if (typeof resolved !== "string") {
          return yield* new WorkspaceFilePathEscapeError({
            workspaceRoot,
            relativePath,
            resolvedWorkspaceRoot: realWorkspaceRoot,
            resolvedPath: resolved.path,
          });
        }
        yield* assertRealPathWithinRoot(workspaceRoot, relativePath, realWorkspaceRoot, resolved);
        return resolved;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return yield* new WorkspaceFilePathEscapeError({
          workspaceRoot,
          relativePath,
          resolvedWorkspaceRoot: realWorkspaceRoot,
          resolvedPath: current,
        });
      }
      current = parent;
    }
  });

  const lstatOrNull = Effect.fn("WorkspaceFileSystem.lstatOrNull")(function* (
    workspaceRoot: string,
    relativePath: string,
    absolutePath: string,
  ) {
    return yield* Effect.tryPromise({
      try: () =>
        NodeFSP.lstat(absolutePath).catch((cause: unknown) => {
          if (errnoCode(cause) === "ENOENT") {
            return null;
          }
          return Promise.reject(cause);
        }),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot,
          relativePath,
          resolvedPath: absolutePath,
          operationPath: absolutePath,
          operation: "lstat",
          cause,
        }),
    });
  });

  const readFile: WorkspaceFileSystem["Service"]["readFile"] = Effect.fn(
    "WorkspaceFileSystem.readFile",
  )(function* (input) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });
    yield* assertNotProtected(input.cwd, target.relativePath);

    const realWorkspaceRoot = yield* resolveRealWorkspaceRoot(
      input.cwd,
      input.relativePath,
      target.absolutePath,
    );
    const realTargetPath = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(target.absolutePath),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    yield* assertRealPathWithinRoot(
      input.cwd,
      input.relativePath,
      realWorkspaceRoot,
      realTargetPath,
    );

    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => NodeFSP.open(realTargetPath, "r"),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: realTargetPath,
            operation: "open",
            cause,
          }),
      }),
      (handle) =>
        Effect.gen(function* () {
          const stat = yield* Effect.tryPromise({
            try: () => handle.stat(),
            catch: (cause) =>
              new WorkspaceFileSystemOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "stat",
                cause,
              }),
          });
          if (!stat.isFile()) {
            return yield* new WorkspacePathNotFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          }

          const bytesToRead = Math.min(stat.size, FILE_VIEW_TEXT_MAX_BYTES);
          const buffer = Buffer.alloc(bytesToRead);
          let totalRead = 0;
          while (totalRead < bytesToRead) {
            const { bytesRead } = yield* Effect.tryPromise({
              try: () => handle.read(buffer, totalRead, bytesToRead - totalRead, totalRead),
              catch: (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "read",
                  cause,
                }),
            });
            if (bytesRead === 0) break;
            totalRead += bytesRead;
          }
          const rawBytes = buffer.subarray(0, totalRead);
          const truncated = stat.size > FILE_VIEW_TEXT_MAX_BYTES;
          const fileBytes = truncated ? trimIncompleteTrailingUtf8(rawBytes) : rawBytes;
          if (
            rawBytes.includes(0) ||
            isBinaryExecutableFile(path.basename(realTargetPath), rawBytes, stat.mode)
          ) {
            return yield* new WorkspaceBinaryFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          }

          return {
            relativePath: target.relativePath,
            contents: new TextDecoder("utf-8").decode(fileBytes),
            byteLength: stat.size,
            truncated,
            mtimeMs: stat.mtimeMs,
          };
        }),
      (handle) =>
        Effect.tryPromise({
          try: () => handle.close(),
          catch: (cause) =>
            new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              operationPath: realTargetPath,
              operation: "close",
              cause,
            }),
        }),
    );
  });

  const writeFile: WorkspaceFileSystem["Service"]["writeFile"] = Effect.fn(
    "WorkspaceFileSystem.writeFile",
  )(function* (input) {
    const contentByteLength = Buffer.byteLength(input.contents, "utf8");
    if (contentByteLength > PROJECT_WRITE_FILE_MAX_BYTES) {
      return yield* new WorkspaceFileSystemOperationError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: input.relativePath,
        operationPath: input.relativePath,
        operation: "write-file",
        cause: new Error(
          `Workspace file write exceeds maximum size of ${PROJECT_WRITE_FILE_MAX_BYTES} bytes.`,
        ),
      });
    }
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });
    yield* assertNotProtected(input.cwd, target.relativePath);

    const realWorkspaceRoot = yield* resolveRealWorkspaceRoot(
      input.cwd,
      input.relativePath,
      target.absolutePath,
    );
    yield* assertNearestExistingAncestorWithinRoot(
      input.cwd,
      input.relativePath,
      realWorkspaceRoot,
      path.dirname(target.absolutePath),
    );

    const existingStat = yield* lstatOrNull(input.cwd, input.relativePath, target.absolutePath);
    if (existingStat !== null) {
      if (input.createOnly) {
        return yield* new WorkspaceTargetExistsError({
          workspaceRoot: input.cwd,
          relativePath: target.relativePath,
          resolvedPath: target.absolutePath,
        });
      }
      if (existingStat.isDirectory()) {
        return yield* new WorkspacePathNotFileError({
          workspaceRoot: input.cwd,
          relativePath: target.relativePath,
          resolvedPath: target.absolutePath,
        });
      }
      const realTarget = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(target.absolutePath),
        catch: () =>
          new WorkspaceFilePathEscapeError({
            workspaceRoot: input.cwd,
            relativePath: target.relativePath,
            resolvedWorkspaceRoot: realWorkspaceRoot,
            resolvedPath: target.absolutePath,
          }),
      });
      yield* assertRealPathWithinRoot(
        input.cwd,
        target.relativePath,
        realWorkspaceRoot,
        realTarget,
      );
      if (existingStat.isSymbolicLink()) {
        const resolvedStat = yield* Effect.tryPromise({
          try: () => NodeFSP.stat(realTarget),
          catch: (cause) =>
            new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTarget,
              operationPath: realTarget,
              operation: "stat",
              cause,
            }),
        });
        if (resolvedStat.isDirectory()) {
          return yield* new WorkspacePathNotFileError({
            workspaceRoot: input.cwd,
            relativePath: target.relativePath,
            resolvedPath: realTarget,
          });
        }
      }
      if (input.expectedMtimeMs !== undefined) {
        const diskStat = existingStat.isSymbolicLink()
          ? yield* Effect.tryPromise({
              try: () => NodeFSP.stat(target.absolutePath),
              catch: (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: target.absolutePath,
                  operationPath: target.absolutePath,
                  operation: "stat",
                  cause,
                }),
            })
          : existingStat;
        if (Math.abs(diskStat.mtimeMs - input.expectedMtimeMs) > MTIME_CONFLICT_TOLERANCE_MS) {
          return yield* new WorkspaceFileConflictError({
            workspaceRoot: input.cwd,
            relativePath: target.relativePath,
            resolvedPath: target.absolutePath,
            expectedMtimeMs: input.expectedMtimeMs,
            diskMtimeMs: diskStat.mtimeMs,
          });
        }
      }
    } else if (input.expectedMtimeMs !== undefined) {
      return yield* new WorkspaceFileConflictError({
        workspaceRoot: input.cwd,
        relativePath: target.relativePath,
        resolvedPath: target.absolutePath,
        expectedMtimeMs: input.expectedMtimeMs,
      });
    }

    yield* fileSystem.makeDirectory(path.dirname(target.absolutePath), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: target.absolutePath,
            operationPath: path.dirname(target.absolutePath),
            operation: "make-directory",
            cause,
          }),
      ),
    );
    if (input.createOnly) {
      yield* Effect.tryPromise({
        try: () =>
          NodeFSP.writeFile(target.absolutePath, input.contents, {
            encoding: "utf8",
            flag: "wx",
          }),
        catch: (cause) =>
          errnoCode(cause) === "EEXIST"
            ? new WorkspaceTargetExistsError({
                workspaceRoot: input.cwd,
                relativePath: target.relativePath,
                resolvedPath: target.absolutePath,
              })
            : new WorkspaceFileSystemOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedPath: target.absolutePath,
                operationPath: target.absolutePath,
                operation: "write-file",
                cause,
              }),
      });
    } else {
      yield* fileSystem.writeFileString(target.absolutePath, input.contents).pipe(
        Effect.mapError(
          (cause) =>
            new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: target.absolutePath,
              operationPath: target.absolutePath,
              operation: "write-file",
              cause,
            }),
        ),
      );
    }
    const writtenStat = yield* Effect.tryPromise({
      try: () => NodeFSP.stat(target.absolutePath),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "stat",
          cause,
        }),
    });
    yield* workspaceEntries.refresh(input.cwd);
    return { relativePath: target.relativePath, mtimeMs: writtenStat.mtimeMs };
  });

  const createDirectory: WorkspaceFileSystem["Service"]["createDirectory"] = Effect.fn(
    "WorkspaceFileSystem.createDirectory",
  )(function* (input) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });
    yield* assertNotProtected(input.cwd, target.relativePath);

    const realWorkspaceRoot = yield* resolveRealWorkspaceRoot(
      input.cwd,
      input.relativePath,
      target.absolutePath,
    );
    yield* assertNearestExistingAncestorWithinRoot(
      input.cwd,
      input.relativePath,
      realWorkspaceRoot,
      path.dirname(target.absolutePath),
    );

    const existing = yield* lstatOrNull(input.cwd, target.relativePath, target.absolutePath);
    if (existing !== null) {
      return yield* new WorkspaceTargetExistsError({
        workspaceRoot: input.cwd,
        relativePath: target.relativePath,
        resolvedPath: target.absolutePath,
      });
    }

    yield* fileSystem.makeDirectory(target.absolutePath, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: target.absolutePath,
            operationPath: target.absolutePath,
            operation: "make-directory",
            cause,
          }),
      ),
    );
    yield* workspaceEntries.rememberDirectory(input.cwd, target.relativePath);
    yield* workspaceEntries.refresh(input.cwd);
    return { relativePath: target.relativePath };
  });

  const renameEntry: WorkspaceFileSystem["Service"]["renameEntry"] = Effect.fn(
    "WorkspaceFileSystem.renameEntry",
  )(function* (input) {
    const fromTarget = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.fromRelativePath,
    });
    const toTarget = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.toRelativePath,
    });
    yield* assertNotProtected(input.cwd, fromTarget.relativePath);
    yield* assertNotProtected(input.cwd, toTarget.relativePath);

    const realWorkspaceRoot = yield* resolveRealWorkspaceRoot(
      input.cwd,
      fromTarget.relativePath,
      fromTarget.absolutePath,
    );
    yield* assertNearestExistingAncestorWithinRoot(
      input.cwd,
      fromTarget.relativePath,
      realWorkspaceRoot,
      path.dirname(fromTarget.absolutePath),
    );
    yield* assertNearestExistingAncestorWithinRoot(
      input.cwd,
      toTarget.relativePath,
      realWorkspaceRoot,
      path.dirname(toTarget.absolutePath),
    );

    const fromStat = yield* lstatOrNull(
      input.cwd,
      fromTarget.relativePath,
      fromTarget.absolutePath,
    );
    if (fromStat === null) {
      return yield* new WorkspaceEntryNotFoundError({
        workspaceRoot: input.cwd,
        relativePath: fromTarget.relativePath,
        resolvedPath: fromTarget.absolutePath,
      });
    }
    if (!fromStat.isSymbolicLink()) {
      const realFrom = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(fromTarget.absolutePath),
        catch: () =>
          new WorkspaceFilePathEscapeError({
            workspaceRoot: input.cwd,
            relativePath: fromTarget.relativePath,
            resolvedWorkspaceRoot: realWorkspaceRoot,
            resolvedPath: fromTarget.absolutePath,
          }),
      });
      yield* assertRealPathWithinRoot(
        input.cwd,
        fromTarget.relativePath,
        realWorkspaceRoot,
        realFrom,
      );
    }

    if (fromTarget.relativePath === toTarget.relativePath) {
      return {
        fromRelativePath: fromTarget.relativePath,
        toRelativePath: toTarget.relativePath,
      };
    }

    if (toTarget.relativePath.startsWith(`${fromTarget.relativePath}/`)) {
      return yield* new WorkspaceFileSystemOperationError({
        workspaceRoot: input.cwd,
        relativePath: toTarget.relativePath,
        resolvedPath: toTarget.absolutePath,
        operationPath: toTarget.absolutePath,
        operation: "rename",
        cause: new Error("Cannot move a directory into itself."),
      });
    }

    const destStat = yield* lstatOrNull(input.cwd, toTarget.relativePath, toTarget.absolutePath);
    if (destStat !== null) {
      if (!destStat.isSymbolicLink()) {
        const realDest = yield* Effect.tryPromise({
          try: () => NodeFSP.realpath(toTarget.absolutePath),
          catch: () =>
            new WorkspaceFilePathEscapeError({
              workspaceRoot: input.cwd,
              relativePath: toTarget.relativePath,
              resolvedWorkspaceRoot: realWorkspaceRoot,
              resolvedPath: toTarget.absolutePath,
            }),
        });
        yield* assertRealPathWithinRoot(
          input.cwd,
          toTarget.relativePath,
          realWorkspaceRoot,
          realDest,
        );
      }
      const isCaseOnlySameEntry =
        fromStat.dev === destStat.dev &&
        fromStat.ino === destStat.ino &&
        fromTarget.relativePath.toLowerCase() === toTarget.relativePath.toLowerCase();
      if (!isCaseOnlySameEntry) {
        return yield* new WorkspaceTargetExistsError({
          workspaceRoot: input.cwd,
          relativePath: toTarget.relativePath,
          resolvedPath: toTarget.absolutePath,
        });
      }
    }

    yield* fileSystem.makeDirectory(path.dirname(toTarget.absolutePath), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: toTarget.relativePath,
            resolvedPath: toTarget.absolutePath,
            operationPath: path.dirname(toTarget.absolutePath),
            operation: "make-directory",
            cause,
          }),
      ),
    );
    yield* Effect.tryPromise({
      try: () => NodeFSP.rename(fromTarget.absolutePath, toTarget.absolutePath),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: fromTarget.relativePath,
          resolvedPath: toTarget.absolutePath,
          operationPath: fromTarget.absolutePath,
          operation: "rename",
          cause,
        }),
    });
    if (fromStat.isDirectory()) {
      yield* workspaceEntries.remapDirectory(
        input.cwd,
        fromTarget.relativePath,
        toTarget.relativePath,
      );
    } else {
      yield* workspaceEntries.forgetPath(input.cwd, fromTarget.relativePath);
    }
    yield* workspaceEntries.refresh(input.cwd);
    return {
      fromRelativePath: fromTarget.relativePath,
      toRelativePath: toTarget.relativePath,
    };
  });

  const deleteEntry: WorkspaceFileSystem["Service"]["deleteEntry"] = Effect.fn(
    "WorkspaceFileSystem.deleteEntry",
  )(function* (input) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });
    yield* assertNotProtected(input.cwd, target.relativePath);

    const realWorkspaceRoot = yield* resolveRealWorkspaceRoot(
      input.cwd,
      target.relativePath,
      target.absolutePath,
    );
    const parentRealPath = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(path.dirname(target.absolutePath)),
      catch: (cause) =>
        errnoCode(cause) === "ENOENT"
          ? new WorkspaceEntryNotFoundError({
              workspaceRoot: input.cwd,
              relativePath: target.relativePath,
              resolvedPath: target.absolutePath,
            })
          : new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: target.relativePath,
              resolvedPath: target.absolutePath,
              operationPath: path.dirname(target.absolutePath),
              operation: "realpath-target",
              cause,
            }),
    });
    yield* assertRealPathWithinRoot(
      input.cwd,
      target.relativePath,
      realWorkspaceRoot,
      parentRealPath,
    );

    const stat = yield* lstatOrNull(input.cwd, target.relativePath, target.absolutePath);
    if (stat === null) {
      return yield* new WorkspaceEntryNotFoundError({
        workspaceRoot: input.cwd,
        relativePath: target.relativePath,
        resolvedPath: target.absolutePath,
      });
    }
    if (!stat.isSymbolicLink()) {
      const realTarget = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(target.absolutePath),
        catch: () =>
          new WorkspaceFilePathEscapeError({
            workspaceRoot: input.cwd,
            relativePath: target.relativePath,
            resolvedWorkspaceRoot: realWorkspaceRoot,
            resolvedPath: target.absolutePath,
          }),
      });
      yield* assertRealPathWithinRoot(
        input.cwd,
        target.relativePath,
        realWorkspaceRoot,
        realTarget,
      );
    }

    // Never follow symlinks when deleting: remove only the symlink entry itself.
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      yield* Effect.tryPromise({
        try: () => NodeFSP.unlink(target.absolutePath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: target.relativePath,
            resolvedPath: target.absolutePath,
            operationPath: target.absolutePath,
            operation: "remove",
            cause,
          }),
      });
    } else if (input.recursive) {
      yield* Effect.tryPromise({
        try: () => NodeFSP.rm(target.absolutePath, { recursive: true, force: false }),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: target.relativePath,
            resolvedPath: target.absolutePath,
            operationPath: target.absolutePath,
            operation: "remove",
            cause,
          }),
      });
    } else {
      yield* Effect.tryPromise({
        try: () => NodeFSP.rmdir(target.absolutePath),
        catch: (cause) => {
          const code = errnoCode(cause);
          if (code === "ENOTEMPTY" || code === "EEXIST") {
            return new WorkspaceDirectoryNotEmptyError({
              workspaceRoot: input.cwd,
              relativePath: target.relativePath,
              resolvedPath: target.absolutePath,
            });
          }
          return new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: target.relativePath,
            resolvedPath: target.absolutePath,
            operationPath: target.absolutePath,
            operation: "remove",
            cause,
          });
        },
      });
    }

    yield* workspaceEntries.forgetPath(input.cwd, target.relativePath);
    yield* workspaceEntries.refresh(input.cwd);
    return { relativePath: target.relativePath };
  });

  return WorkspaceFileSystem.of({
    readFile,
    writeFile,
    createDirectory,
    renameEntry,
    deleteEntry,
  });
});

export const layer = Layer.effect(WorkspaceFileSystem, make);
