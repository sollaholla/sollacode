// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FileFinder, type GrepCursor, type GrepOptions, type GrepResult } from "@ff-labs/fff-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

it.effect("preserves unexpected FileFinder creation failures", () =>
  Effect.gen(function* () {
    const cause = new Error("native initialization failed");
    vi.spyOn(FileFinder, "create").mockImplementationOnce(() => {
      throw cause;
    });

    const error = yield* Effect.flip(
      Effect.scoped(WorkspaceSearchIndex.make("/workspace/project")),
    );

    expect(error).toMatchObject({
      _tag: "WorkspaceSearchIndexCreateFailed",
      cwd: "/workspace/project",
      reason: "FileFinder.create threw unexpectedly.",
      cause,
    });
  }),
);

it.effect("keeps returned FileFinder creation diagnostics out of the cause chain", () =>
  Effect.gen(function* () {
    vi.spyOn(FileFinder, "create").mockReturnValueOnce({
      ok: false,
      error: "native index rejected the directory",
    });

    const error = yield* Effect.flip(
      Effect.scoped(WorkspaceSearchIndex.make("/workspace/project")),
    );

    expect(error).toMatchObject({
      _tag: "WorkspaceSearchIndexCreateFailed",
      cwd: "/workspace/project",
      reason: "native index rejected the directory",
    });
    expect(error.cause).toBeUndefined();
  }),
);

it.effect("waits for the full content index warmup before returning", () =>
  Effect.gen(function* () {
    const waitForIndexReady = vi.fn(async () => ({ ok: true as const, value: true }));
    const finder = {
      destroy: vi.fn(),
      waitForIndexReady,
    } as unknown as FileFinder;
    vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

    yield* Effect.scoped(WorkspaceSearchIndex.make("/workspace/project", "content"));

    expect(waitForIndexReady).toHaveBeenCalledWith(15_000);
  }),
);

it.effect("preserves a full-index warmup timeout as a structured error", () =>
  Effect.gen(function* () {
    const finder = {
      destroy: vi.fn(),
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
    } as unknown as FileFinder;
    vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

    const error = yield* Effect.flip(
      Effect.scoped(WorkspaceSearchIndex.make("/workspace/project", "content")),
    );

    expect(error).toMatchObject({
      _tag: "WorkspaceSearchIndexScanTimedOut",
      cwd: "/workspace/project",
      timeout: "15 seconds",
    });
  }),
);

it.effect("preserves FileFinder destroy failures as structured defects", () =>
  Effect.gen(function* () {
    const cause = new Error("native destroy failed");
    const finder = {
      destroy: vi.fn(() => {
        throw cause;
      }),
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
    } as unknown as FileFinder;
    vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

    const exit = yield* Effect.scoped(WorkspaceSearchIndex.make("/workspace/project")).pipe(
      Effect.exit,
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasDies(exit.cause)).toBe(true);
      const error = Cause.squash(exit.cause);
      expect(error).toBeInstanceOf(WorkspaceSearchIndex.WorkspaceSearchIndexDestroyFailed);
      expect(error).toMatchObject({
        _tag: "WorkspaceSearchIndexDestroyFailed",
        cwd: "/workspace/project",
        cause,
      });
    }
  }),
);

it.effect("preserves search and refresh failures with operation context", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const searchCause = new Error("native search failed");
      const refreshCause = new Error("native scan failed");
      const contentSearchCause = new Error("native grep failed");
      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
        mixedSearch: vi.fn(() => {
          throw searchCause;
        }),
        grep: vi.fn(() => {
          throw contentSearchCause;
        }),
        scanFiles: vi.fn(() => {
          throw refreshCause;
        }),
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

      const searchIndex = yield* WorkspaceSearchIndex.make("/workspace/project");
      const query = "authorization: Bearer secret-token";
      const searchError = yield* Effect.flip(searchIndex.search(query, 3));
      const contentSearchError = yield* Effect.flip(
        searchIndex.searchContents({
          query,
          limit: 3,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        }),
      );
      const refreshError = yield* Effect.flip(searchIndex.refresh());

      expect(searchError).toMatchObject({
        _tag: "WorkspaceSearchIndexSearchFailed",
        cwd: "/workspace/project",
        queryLength: query.length,
        pageSize: 4,
        reason: "FileFinder.mixedSearch threw unexpectedly.",
        cause: searchCause,
      });
      expect(searchError).not.toHaveProperty("query");
      expect(searchError.message).not.toMatch(/Bearer|secret-token/);
      expect(contentSearchError).toMatchObject({
        _tag: "WorkspaceSearchIndexSearchFailed",
        cwd: "/workspace/project",
        queryLength: query.length,
        pageSize: 3,
        reason: "FileFinder.grep threw unexpectedly.",
        cause: contentSearchCause,
      });
      expect(contentSearchError).not.toHaveProperty("query");
      expect(contentSearchError.message).not.toMatch(/Bearer|secret-token/);
      expect(refreshError).toMatchObject({
        _tag: "WorkspaceSearchIndexRefreshFailed",
        cwd: "/workspace/project",
        reason: "FileFinder.scanFiles threw unexpectedly.",
        cause: refreshCause,
      });
    }),
  ),
);

it.effect("keeps returned search diagnostics out of the cause chain", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
        mixedSearch: vi.fn(() => ({ ok: false, error: "native query rejected" })),
        scanFiles: vi.fn(() => ({ ok: false, error: "native refresh rejected" })),
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

      const searchIndex = yield* WorkspaceSearchIndex.make("/workspace/project");
      const query = "authorization: Bearer secret-token";
      const searchError = yield* Effect.flip(searchIndex.search(query, 3));
      const refreshError = yield* Effect.flip(searchIndex.refresh());

      expect(searchError).toMatchObject({
        _tag: "WorkspaceSearchIndexSearchFailed",
        cwd: "/workspace/project",
        queryLength: query.length,
        pageSize: 4,
        reason: "native query rejected",
      });
      expect(searchError).not.toHaveProperty("query");
      expect(searchError.message).not.toMatch(/Bearer|secret-token/);
      expect(searchError.cause).toBeUndefined();
      expect(refreshError).toMatchObject({
        _tag: "WorkspaceSearchIndexRefreshFailed",
        cwd: "/workspace/project",
        reason: "native refresh rejected",
      });
      expect(refreshError.cause).toBeUndefined();
    }),
  ),
);

it.effect("continues whole-word searches after a filtered grep page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const nextCursor = {
        __brand: "GrepCursor",
        _offset: 1,
      } as GrepCursor;
      const grepResult = (
        lineContent: string,
        matchRanges: Array<[number, number]>,
        cursor: GrepCursor | null,
      ): GrepResult => ({
        items: [
          {
            relativePath: "src/words.ts",
            fileName: "words.ts",
            gitStatus: "unmodified",
            size: lineContent.length,
            modified: 0,
            isBinary: false,
            totalFrecencyScore: 0,
            accessFrecencyScore: 0,
            modificationFrecencyScore: 0,
            lineNumber: 1,
            col: 0,
            byteOffset: 0,
            lineContent,
            matchRanges,
          },
        ],
        totalMatched: 1,
        totalFilesSearched: 1,
        totalFiles: 1,
        filteredFileCount: 1,
        nextCursor: cursor,
      });
      const grep = vi.fn((_query: string, options?: GrepOptions) =>
        options?.cursor
          ? { ok: true as const, value: grepResult("needle", [[0, 6]], null) }
          : {
              ok: true as const,
              value: grepResult("needleSuffix", [[0, 6]], nextCursor),
            },
      );
      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
        grep,
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

      const searchIndex = yield* WorkspaceSearchIndex.make("/workspace/project", "content");
      const result = yield* searchIndex.searchContents({
        query: "needle",
        limit: 1,
        caseSensitive: true,
        wholeWord: true,
        useRegex: false,
      });

      expect(result).toEqual({
        matches: [
          {
            path: "src/words.ts",
            lineNumber: 1,
            lineContent: "needle",
            matchRanges: [{ start: 0, end: 6 }],
          },
        ],
        truncated: false,
      });
      expect(grep).toHaveBeenCalledTimes(2);
      expect(grep.mock.calls[1]?.[1]?.cursor).toBe(nextCursor);
    }),
  ),
);

it.effect("filters custom ServerConfig stateDir entries even when cwd traverses a symlink", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ws-index-"))),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const realWorkspace = NodePath.join(root, "real-workspace");
      const customBaseDir = NodePath.join(realWorkspace, "custom-solla-home");
      const linkedWorkspace = NodePath.join(root, "linked-workspace");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.join(customBaseDir, "userdata"), { recursive: true });
        await NodeFSP.symlink(realWorkspace, linkedWorkspace);
      });

      const makeItem = (relativePath: string) => ({
        relativePath,
        fileName: NodePath.basename(relativePath),
        gitStatus: "unmodified",
        size: 10,
        modified: 0,
        isBinary: false,
        totalFrecencyScore: 0,
        accessFrecencyScore: 0,
        modificationFrecencyScore: 0,
      });
      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
        mixedSearch: vi.fn(() => ({
          ok: true as const,
          value: {
            items: [
              { type: "file" as const, item: makeItem("src/app.ts") },
              { type: "file" as const, item: makeItem("custom-solla-home/userdata/state.sqlite") },
            ],
            totalMatched: 2,
            totalFiles: 2,
          },
        })),
        fileSearch: vi.fn(() => ({
          ok: true as const,
          value: {
            items: [
              makeItem("src/app.ts"),
              makeItem("custom-solla-home/userdata/secrets/auth.json"),
            ],
            totalMatched: 2,
            totalFiles: 2,
          },
        })),
        grep: vi.fn(() => ({
          ok: true as const,
          value: {
            items: [
              {
                ...makeItem("src/app.ts"),
                lineNumber: 1,
                col: 0,
                byteOffset: 0,
                lineContent: "token = 'public'",
                matchRanges: [[0, 5] as [number, number]],
              },
              {
                ...makeItem("custom-solla-home/userdata/state.sqlite"),
                lineNumber: 1,
                col: 0,
                byteOffset: 0,
                lineContent: "token = 'secret'",
                matchRanges: [[0, 5] as [number, number]],
              },
            ],
            totalMatched: 2,
            totalFilesSearched: 2,
            totalFiles: 2,
            filteredFileCount: 0,
            nextCursor: null,
          },
        })),
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

      const searchIndex = yield* WorkspaceSearchIndex.make(linkedWorkspace, "content").pipe(
        Effect.provide(
          ServerConfig.layerTest(realWorkspace, customBaseDir).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );

      const listed = yield* searchIndex.list();
      expect(listed.entries.map((entry) => entry.path)).toEqual(["src", "src/app.ts"]);

      const searched = yield* searchIndex.search("app", 10, "file");
      expect(searched.entries.map((entry) => entry.path)).toEqual(["src/app.ts"]);

      const contents = yield* searchIndex.searchContents({
        query: "token",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      });
      expect(contents.matches.map((match) => match.path)).toEqual(["src/app.ts"]);
    }),
  ),
);

it.effect(
  "rejects UNC and sensitive host roots (directly or via symlink) before FileFinder.create and passes canonicalCwd",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sandbox = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-search-index-guard-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(sandbox, { recursive: true, force: true })),
        );
        const realWorkspace = NodePath.join(sandbox, "real-workspace");
        const linkedWorkspace = NodePath.join(sandbox, "linked-workspace");
        const customBaseDir = NodePath.join(sandbox, "solla-home");
        const secretsDir = NodePath.join(customBaseDir, "userdata", "secrets");
        const linkedSecrets = NodePath.join(sandbox, "linked-secrets");
        const gitDir = NodePath.join(realWorkspace, ".git");
        const linkedGit = NodePath.join(sandbox, "linked-git");
        yield* Effect.promise(() => NodeFSP.mkdir(realWorkspace, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(secretsDir, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(gitDir, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.symlink(realWorkspace, linkedWorkspace));
        yield* Effect.promise(() => NodeFSP.symlink(secretsDir, linkedSecrets));
        yield* Effect.promise(() => NodeFSP.symlink(gitDir, linkedGit));

        const createSpy = vi.spyOn(FileFinder, "create");
        const configLayer = ServerConfig.layerTest(realWorkspace, customBaseDir).pipe(
          Layer.provideMerge(NodeServices.layer),
        );

        for (const forbidden of [
          "\\\\attacker.example\\share\\repo",
          "//attacker.example/share/repo",
          secretsDir,
          linkedSecrets,
          gitDir,
          linkedGit,
        ]) {
          const error = yield* Effect.flip(
            WorkspaceSearchIndex.make(forbidden, "paths").pipe(Effect.provide(configLayer)),
          );
          expect(error._tag).toBe("WorkspaceSearchIndexCreateFailed");
        }
        expect(createSpy).not.toHaveBeenCalled();

        const canonicalWorkspace = yield* Effect.promise(() => NodeFSP.realpath(realWorkspace));
        const finder = {
          destroy: vi.fn(),
          waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
        } as unknown as FileFinder;
        createSpy.mockReturnValueOnce({ ok: true, value: finder });
        yield* WorkspaceSearchIndex.make(linkedWorkspace, "paths").pipe(
          Effect.provide(configLayer),
        );
        expect(createSpy).toHaveBeenCalledWith(
          expect.objectContaining({ basePath: canonicalWorkspace }),
        );
      }),
    ),
);
