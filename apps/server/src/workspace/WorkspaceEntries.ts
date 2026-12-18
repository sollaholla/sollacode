// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";

import type {
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { isExplicitRelativePath, isWindowsAbsolutePath } from "@t3tools/shared/path";
import { normalizeSearchQuery } from "@t3tools/shared/searchRanking";
import { expandHomePath } from "../pathExpansion.ts";

import { hasGitMetadataSegment, isGitMetadataSegment } from "@t3tools/shared/fileView";
import {
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  isUncPath,
} from "../fileView.ts";
import { resolveCanonicalSensitiveHostOptions } from "../sensitiveHostOptions.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

const MAX_BROWSE_ENTRIES = 500;

export class WorkspaceEntriesWindowsPathUnsupportedError extends Schema.TaggedErrorClass<WorkspaceEntriesWindowsPathUnsupportedError>()(
  "WorkspaceEntriesWindowsPathUnsupportedError",
  {
    cwd: Schema.optional(Schema.String),
    partialPath: Schema.String,
    platform: Schema.String,
  },
) {
  override get message(): string {
    const cwd = this.cwd ? ` from '${this.cwd}'` : "";
    return `Windows-style workspace path '${this.partialPath}' is not supported on '${this.platform}'${cwd}.`;
  }
}

export class WorkspaceEntriesCurrentProjectRequiredError extends Schema.TaggedErrorClass<WorkspaceEntriesCurrentProjectRequiredError>()(
  "WorkspaceEntriesCurrentProjectRequiredError",
  {
    partialPath: Schema.String,
  },
) {
  override get message(): string {
    return `A current project is required to browse relative workspace path '${this.partialPath}'.`;
  }
}

export class WorkspaceEntriesReadDirectoryError extends Schema.TaggedErrorClass<WorkspaceEntriesReadDirectoryError>()(
  "WorkspaceEntriesReadDirectoryError",
  {
    cwd: Schema.optional(Schema.String),
    partialPath: Schema.String,
    parentPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const cwd = this.cwd ? ` from '${this.cwd}'` : "";
    return `Failed to read workspace directory '${this.parentPath}' while browsing '${this.partialPath}'${cwd}.`;
  }
}

export const WorkspaceEntriesBrowseError = Schema.Union([
  WorkspaceEntriesWindowsPathUnsupportedError,
  WorkspaceEntriesCurrentProjectRequiredError,
  WorkspaceEntriesReadDirectoryError,
]);
export type WorkspaceEntriesBrowseError = typeof WorkspaceEntriesBrowseError.Type;

export const WorkspaceEntriesError = Schema.Union([
  WorkspacePaths.WorkspaceRootNotExistsError,
  WorkspacePaths.WorkspaceRootCreateFailedError,
  WorkspacePaths.WorkspaceRootStatFailedError,
  WorkspacePaths.WorkspaceRootNotDirectoryError,
  WorkspaceSearchIndex.WorkspaceSearchIndexCreateFailed,
  WorkspaceSearchIndex.WorkspaceSearchIndexScanTimedOut,
  WorkspaceSearchIndex.WorkspaceSearchIndexSearchFailed,
]);
export type WorkspaceEntriesError = typeof WorkspaceEntriesError.Type;

export class WorkspaceEntries extends Context.Service<
  WorkspaceEntries,
  {
    readonly browse: (
      input: FilesystemBrowseInput,
      options?: { readonly allowedRoots?: ReadonlyArray<string> | undefined },
    ) => Effect.Effect<FilesystemBrowseResult, WorkspaceEntriesBrowseError>;
    readonly list: (
      input: ProjectListEntriesInput,
    ) => Effect.Effect<ProjectListEntriesResult, WorkspaceEntriesError>;
    readonly search: (
      input: ProjectSearchEntriesInput,
    ) => Effect.Effect<ProjectSearchEntriesResult, WorkspaceEntriesError>;
    readonly searchContents: (
      input: ProjectSearchContentsInput,
    ) => Effect.Effect<ProjectSearchContentsResult, WorkspaceEntriesError>;
    /**
     * Does this workspace root still exist as a directory? A cheap stat — no
     * index, no listing — for the folder-missing overlay that offers to
     * re-point a moved project. "Exists but is a file" reads as false: either
     * way the path cannot host the project.
     */
    readonly rootExists: (cwd: string) => Effect.Effect<boolean, WorkspaceEntriesError>;
    readonly refresh: (cwd: string) => Effect.Effect<void>;
    readonly rememberDirectory: (cwd: string, relativePath: string) => Effect.Effect<void>;
    readonly remapDirectory: (
      cwd: string,
      fromRelativePath: string,
      toRelativePath: string,
    ) => Effect.Effect<void>;
    readonly forgetPath: (cwd: string, relativePath: string) => Effect.Effect<void>;
  }
>()("t3/workspace/WorkspaceEntries") {}

const resolveBrowseTarget = Effect.fn("WorkspaceEntries.resolveBrowseTarget")(function* (
  input: FilesystemBrowseInput,
  path: Path.Path,
): Effect.fn.Return<string, WorkspaceEntriesBrowseError> {
  const platform = yield* HostProcessPlatform;
  if (platform !== "win32" && isWindowsAbsolutePath(input.partialPath)) {
    return yield* new WorkspaceEntriesWindowsPathUnsupportedError({
      cwd: input.cwd,
      partialPath: input.partialPath,
      platform,
    });
  }

  if (!isExplicitRelativePath(input.partialPath)) {
    return path.resolve(expandHomePath(input.partialPath, path));
  }

  if (!input.cwd) {
    return yield* new WorkspaceEntriesCurrentProjectRequiredError({
      partialPath: input.partialPath,
    });
  }
  return path.resolve(expandHomePath(input.cwd, path), input.partialPath);
});

export const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const workspaceSearchIndexes = yield* WorkspaceSearchIndex.WorkspaceSearchIndexMap;
  const rememberedDirectoriesByCwd = new Map<string, Set<string>>();
  const MAX_REMEMBERED_CWDS = 64;
  const MAX_REMEMBERED_DIRECTORIES_PER_CWD = 256;

  const normalizeWorkspaceRoot = Effect.fn("WorkspaceEntries.normalizeWorkspaceRoot")(function* (
    cwd: string,
  ): Effect.fn.Return<string, WorkspaceEntriesError> {
    return yield* workspacePaths.normalizeWorkspaceRoot(cwd);
  });

  const addRememberedDir = (normalizedCwd: string, cleaned: string) => {
    let bucket = rememberedDirectoriesByCwd.get(normalizedCwd);
    if (!bucket) {
      if (rememberedDirectoriesByCwd.size >= MAX_REMEMBERED_CWDS) {
        const oldestCwd = rememberedDirectoriesByCwd.keys().next().value;
        if (oldestCwd !== undefined) rememberedDirectoriesByCwd.delete(oldestCwd);
      }
      bucket = new Set<string>();
      rememberedDirectoriesByCwd.set(normalizedCwd, bucket);
    }
    if (!bucket.has(cleaned) && bucket.size >= MAX_REMEMBERED_DIRECTORIES_PER_CWD) {
      const oldest = bucket.values().next().value;
      if (oldest !== undefined) bucket.delete(oldest);
    }
    bucket.add(cleaned);
  };

  const rememberDirectory: WorkspaceEntries["Service"]["rememberDirectory"] = Effect.fn(
    "WorkspaceEntries.rememberDirectory",
  )(function* (cwd, relativePath) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(cwd).pipe(Effect.orElseSucceed(() => cwd));
    const cleaned = relativePath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    if (!cleaned) return;
    addRememberedDir(normalizedCwd, cleaned);
  });

  const remapDirectory: WorkspaceEntries["Service"]["remapDirectory"] = Effect.fn(
    "WorkspaceEntries.remapDirectory",
  )(function* (cwd, fromRelativePath, toRelativePath) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(cwd).pipe(Effect.orElseSucceed(() => cwd));
    const fromCleaned = fromRelativePath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    const toCleaned = toRelativePath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    if (!fromCleaned || !toCleaned) return;
    const bucket = rememberedDirectoriesByCwd.get(normalizedCwd);
    const remapped: string[] = [];
    if (bucket) {
      const prefix = `${fromCleaned}/`;
      for (const candidate of bucket) {
        if (candidate === fromCleaned) {
          bucket.delete(candidate);
          remapped.push(toCleaned);
        } else if (candidate.startsWith(prefix)) {
          bucket.delete(candidate);
          remapped.push(`${toCleaned}/${candidate.slice(prefix.length)}`);
        }
      }
    }
    addRememberedDir(normalizedCwd, toCleaned);
    for (const nextDir of remapped) {
      addRememberedDir(normalizedCwd, nextDir);
    }
  });

  const forgetPath: WorkspaceEntries["Service"]["forgetPath"] = Effect.fn(
    "WorkspaceEntries.forgetPath",
  )(function* (cwd, relativePath) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(cwd).pipe(Effect.orElseSucceed(() => cwd));
    const bucket = rememberedDirectoriesByCwd.get(normalizedCwd);
    if (!bucket) return;
    const cleaned = relativePath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    const prefix = `${cleaned}/`;
    for (const candidate of bucket) {
      if (candidate === cleaned || candidate.startsWith(prefix)) {
        bucket.delete(candidate);
      }
    }
    if (bucket.size === 0) {
      rememberedDirectoriesByCwd.delete(normalizedCwd);
    }
  });

  const rootExists: WorkspaceEntries["Service"]["rootExists"] = Effect.fn(
    "WorkspaceEntries.rootExists",
  )(function* (cwd) {
    return yield* normalizeWorkspaceRoot(cwd).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) =>
          error._tag === "WorkspaceRootNotExistsError" ||
          error._tag === "WorkspaceRootNotDirectoryError",
        () => Effect.succeed(false),
      ),
    );
  });

  const refresh: WorkspaceEntries["Service"]["refresh"] = Effect.fn("WorkspaceEntries.refresh")(
    function* (cwd) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(cwd).pipe(
        Effect.orElseSucceed(() => cwd),
      );
      for (const variant of WorkspaceSearchIndex.WORKSPACE_SEARCH_INDEX_VARIANTS) {
        const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, variant);
        if (!(yield* RcMap.has(workspaceSearchIndexes.rcMap, indexKey))) {
          continue;
        }
        const recoverRefreshFailure = (
          cause:
            | WorkspaceSearchIndex.WorkspaceSearchIndexCreateFailed
            | WorkspaceSearchIndex.WorkspaceSearchIndexScanTimedOut
            | WorkspaceSearchIndex.WorkspaceSearchIndexRefreshFailed,
        ) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Failed to refresh workspace search index", {
              cwd,
              variant,
              cause,
            });
            yield* workspaceSearchIndexes.invalidate(indexKey);
          });
        yield* Effect.gen(function* () {
          const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
          yield* searchIndex.refresh();
        }).pipe(
          Effect.provide(workspaceSearchIndexes.get(indexKey)),
          Effect.catchTags({
            WorkspaceSearchIndexCreateFailed: recoverRefreshFailure,
            WorkspaceSearchIndexScanTimedOut: recoverRefreshFailure,
            WorkspaceSearchIndexRefreshFailed: recoverRefreshFailure,
          }),
        );
      }
    },
  );

  const browse: WorkspaceEntries["Service"]["browse"] = Effect.fn("WorkspaceEntries.browse")(
    function* (input, options) {
      if (isUncPath(input.partialPath) || (input.cwd !== undefined && isUncPath(input.cwd))) {
        return { parentPath: input.partialPath, entries: [] };
      }
      const resolvedInputPath = yield* resolveBrowseTarget(input, path);
      const endsWithSeparator = /[\\/]$/.test(input.partialPath) || input.partialPath === "~";
      const parentPath = endsWithSeparator ? resolvedInputPath : path.dirname(resolvedInputPath);
      const prefix = endsWithSeparator ? "" : path.basename(resolvedInputPath);
      if (
        isUncPath(resolvedInputPath) ||
        isUncPath(parentPath) ||
        hasGitMetadataSegment(resolvedInputPath) ||
        hasGitMetadataSegment(parentPath)
      ) {
        return { parentPath, entries: [] };
      }

      const sensitiveOptions = yield* resolveCanonicalSensitiveHostOptions();
      if (isHardDeniedSensitiveHostPath(parentPath, sensitiveOptions)) {
        return { parentPath, entries: [] };
      }
      const canonicalParent = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(parentPath),
        catch: () => parentPath,
      }).pipe(Effect.orElseSucceed(() => parentPath));
      if (
        isUncPath(canonicalParent) ||
        hasGitMetadataSegment(canonicalParent) ||
        isHardDeniedSensitiveHostPath(canonicalParent, sensitiveOptions)
      ) {
        return { parentPath, entries: [] };
      }
      const allowedRoots = options?.allowedRoots;
      if (
        allowedRoots !== undefined &&
        !allowedRoots.some((root) => isPathWithinCanonicalRoot(canonicalParent, root))
      ) {
        return { parentPath, entries: [] };
      }

      const dirents = yield* Effect.tryPromise({
        try: () => NodeFSP.readdir(parentPath, { withFileTypes: true }),
        catch: (cause) =>
          new WorkspaceEntriesReadDirectoryError({
            cwd: input.cwd,
            partialPath: input.partialPath,
            parentPath,
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) => {
            const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
            return code === "EACCES" || code === "EPERM";
          },
          () => Effect.succeed([]),
        ),
      );

      const showHidden = endsWithSeparator || prefix.startsWith(".");
      const lowerPrefix = prefix.toLowerCase();
      const entries: Array<{ readonly name: string; readonly fullPath: string }> = [];
      for (const dirent of dirents) {
        if (
          dirent.isDirectory() &&
          dirent.name.toLowerCase().startsWith(lowerPrefix) &&
          (showHidden || !dirent.name.startsWith("."))
        ) {
          const fullPath = path.join(parentPath, dirent.name);
          const candidatePath = path.join(canonicalParent, dirent.name);
          if (
            isGitMetadataSegment(dirent.name) ||
            hasGitMetadataSegment(candidatePath) ||
            isHardDeniedSensitiveHostPath(candidatePath, sensitiveOptions)
          ) {
            continue;
          }
          if (
            allowedRoots !== undefined &&
            !allowedRoots.some((root) => isPathWithinCanonicalRoot(candidatePath, root))
          ) {
            continue;
          }
          entries.push({
            name: dirent.name,
            fullPath,
          });
        }
      }

      return {
        parentPath,
        entries: entries
          .toSorted((left, right) => left.name.localeCompare(right.name))
          .slice(0, MAX_BROWSE_ENTRIES),
      };
    },
  );

  const search: WorkspaceEntries["Service"]["search"] = Effect.fn("WorkspaceEntries.search")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
      const normalizedQuery = normalizeSearchQuery(input.query, {
        trimLeadingPattern: /^[@./]+/,
      });
      return yield* Effect.gen(function* () {
        const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
        return yield* searchIndex.search(normalizedQuery, input.limit, input.kind);
      }).pipe(
        Effect.provide(
          workspaceSearchIndexes.get(
            WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "paths"),
          ),
        ),
      );
    },
  );

  const searchContents: WorkspaceEntries["Service"]["searchContents"] = Effect.fn(
    "WorkspaceEntries.searchContents",
  )(function* (input) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
    return yield* Effect.gen(function* () {
      const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
      return yield* searchIndex.searchContents(input);
    }).pipe(
      Effect.provide(
        workspaceSearchIndexes.get(
          WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "content"),
        ),
      ),
    );
  });

  const list: WorkspaceEntries["Service"]["list"] = Effect.fn("WorkspaceEntries.list")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
      const indexed = yield* Effect.gen(function* () {
        const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
        return yield* searchIndex.list();
      }).pipe(
        Effect.provide(
          workspaceSearchIndexes.get(
            WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "paths"),
          ),
        ),
      );
      const remembered = rememberedDirectoriesByCwd.get(normalizedCwd);
      if (!remembered || remembered.size === 0) {
        return indexed;
      }

      const byPath = new Map(indexed.entries.map((entry) => [entry.path, entry] as const));
      let added = false;
      for (const relativeDir of remembered) {
        const absoluteDir = path.join(normalizedCwd, relativeDir);
        const isDir = yield* Effect.tryPromise({
          try: async () => (await NodeFSP.lstat(absoluteDir)).isDirectory(),
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false));
        if (!isDir) {
          remembered.delete(relativeDir);
          continue;
        }
        // Once the file index already contains this directory, no need to remember it.
        if (byPath.has(relativeDir)) {
          remembered.delete(relativeDir);
          continue;
        }
        const segments = relativeDir.split("/");
        let current = "";
        for (const segment of segments) {
          current = current ? `${current}/${segment}` : segment;
          if (!byPath.has(current)) {
            byPath.set(current, { path: current, kind: "directory" });
            added = true;
          }
        }
      }
      if (remembered.size === 0) {
        rememberedDirectoriesByCwd.delete(normalizedCwd);
      }
      if (!added) {
        return indexed;
      }
      return {
        entries: [...byPath.values()].toSorted((left, right) =>
          left.path.localeCompare(right.path),
        ),
        truncated: indexed.truncated,
      };
    },
  );

  return WorkspaceEntries.of({
    browse,
    list,
    refresh,
    rememberDirectory,
    remapDirectory,
    forgetPath,
    rootExists,
    search,
    searchContents,
  });
});

export const layer = Layer.effect(WorkspaceEntries, make).pipe(
  Layer.provide(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer),
);
