// @effect-diagnostics nodeBuiltinImport:off - Directory listings use lstat so symlink targets outside the workspace are never followed.
import * as NodeFSP from "node:fs/promises";

import Mime from "@effect/platform-node/Mime";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import {
  decodeFileViewPath,
  FILE_VIEW_ROUTE_PREFIX,
  FILE_VIEW_TEXT_MAX_BYTES,
} from "@t3tools/shared/fileView";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http";

import {
  activityAuthorizesExternalFilePath,
  messageAuthorizesExternalFilePath,
  threadFileMentionTerms,
} from "../assets/ThreadAssetAuthorization.ts";
import * as ServerConfig from "../config.ts";
import {
  FILE_VIEW_PAGE_HEADERS,
  FILE_VIEW_TEXT_CONTENT_TYPE,
  fileViewContentDisposition,
  fileViewContentType,
  fileViewResponseHeaders,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  isUncPath,
  renderFileViewDirectoryPage,
  renderFileViewSignInPage,
  resolveByteRange,
  type FileViewDirectoryEntry,
} from "../fileView.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { isExecutablePreviewFile } from "../process/executableFile.ts";
import {
  hasGitMetadataSegment,
  hasHiddenEnvSegment,
  isGitMetadataSegment,
  isHiddenEnvSegment,
} from "../pathSecurity.ts";
import { resolveCanonicalSensitiveHostOptions } from "../sensitiveHostOptions.ts";
import {
  canonicalizePathBestEffort,
  makeDynamicWorkspaceRootsLoader,
} from "../ws/workspaceAuthorization.ts";
import { authenticateRawRouteWithScope } from "./auth.ts";

const FILE_VIEW_SNIFF_BYTES = 8192;
const FILE_VIEW_DIRECTORY_MAX_ENTRIES = 2_000;

/**
 * One file under the viewer's rules: text is never a document, media keeps its type,
 * and the sandbox holds if a content type slips. Shared by the cookie-authenticated
 * viewer route and the signed `thread-file` link.
 */
export const fileViewDirectoryResponse = Effect.fn("fileViewDirectoryResponse")(function* (input: {
  readonly targetPath: string;
  readonly linkForPath?: (absolutePath: string) => string | null;
  readonly allowedRoots?: ReadonlyArray<string>;
  readonly omitHiddenEnv?: boolean;
  readonly sensitiveOptions?: {
    readonly stateDir?: string | undefined;
    readonly baseDir?: string | undefined;
    readonly homeDir?: string | undefined;
  };
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fileSystem
    .readDirectory(input.targetPath)
    .pipe(Effect.orElseSucceed(() => null));
  if (names === null) {
    return HttpServerResponse.text("Forbidden", {
      status: 403,
      headers: FILE_VIEW_PAGE_HEADERS,
    });
  }
  const truncatedCount = Math.max(0, names.length - FILE_VIEW_DIRECTORY_MAX_ENTRIES);
  const boundedNames =
    truncatedCount > 0
      ? names
          .toSorted((a, b) => a.localeCompare(b, undefined, { numeric: true }))
          .slice(0, FILE_VIEW_DIRECTORY_MAX_ENTRIES)
      : names;
  const allowedRoots =
    input.allowedRoots && input.allowedRoots.length > 0 ? input.allowedRoots : [input.targetPath];
  const sensitiveOptions = input.sensitiveOptions ?? {};
  const entriesWithHidden = yield* Effect.forEach(
    boundedNames,
    (name) =>
      Effect.gen(function* () {
        const entryPath = path.join(input.targetPath, name);
        if (
          isGitMetadataSegment(name) ||
          (input.omitHiddenEnv && isHiddenEnvSegment(name)) ||
          isHardDeniedSensitiveHostPath(entryPath, sensitiveOptions)
        ) {
          return null;
        }
        const linkInfo = yield* Effect.tryPromise(() => NodeFSP.lstat(entryPath)).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (linkInfo === null) {
          return { name, kind: "other", size: null } satisfies FileViewDirectoryEntry;
        }
        if (linkInfo.isSymbolicLink()) {
          const resolved = yield* fileSystem
            .realPath(entryPath)
            .pipe(Effect.orElseSucceed(() => null));
          if (
            resolved === null ||
            hasGitMetadataSegment(resolved) ||
            (input.omitHiddenEnv && hasHiddenEnvSegment(resolved)) ||
            isHardDeniedSensitiveHostPath(resolved, sensitiveOptions) ||
            !allowedRoots.some((root) => isPathWithinCanonicalRoot(resolved, root))
          ) {
            return input.omitHiddenEnv && resolved !== null && hasHiddenEnvSegment(resolved)
              ? null
              : ({ name, kind: "other", size: null } satisfies FileViewDirectoryEntry);
          }
          const targetInfo = yield* fileSystem
            .stat(resolved)
            .pipe(Effect.orElseSucceed(() => null));
          if (targetInfo === null) {
            return { name, kind: "other", size: null } satisfies FileViewDirectoryEntry;
          }
          return {
            name,
            kind:
              targetInfo.type === "Directory"
                ? "directory"
                : targetInfo.type === "File"
                  ? "file"
                  : "other",
            size: targetInfo.type === "File" ? Number(targetInfo.size) : null,
          } satisfies FileViewDirectoryEntry;
        }
        return {
          name,
          kind: linkInfo.isDirectory() ? "directory" : linkInfo.isFile() ? "file" : "other",
          size: linkInfo.isFile() ? Number(linkInfo.size) : null,
        } satisfies FileViewDirectoryEntry;
      }),
    { concurrency: 16 },
  );
  const entries = entriesWithHidden.filter(
    (entry): entry is FileViewDirectoryEntry => entry !== null,
  );
  return HttpServerResponse.text(
    renderFileViewDirectoryPage({
      path: input.targetPath,
      entries,
      ...(input.linkForPath ? { linkForPath: input.linkForPath } : {}),
      ...(truncatedCount > 0 ? { truncatedCount } : {}),
    }),
    {
      status: 200,
      contentType: "text/html; charset=utf-8",
      headers: FILE_VIEW_PAGE_HEADERS,
    },
  );
});

export const fileViewFileResponse = Effect.fn("fileViewFileResponse")(function* (input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly targetPath: string;
  readonly size: number;
  readonly mode: number;
  readonly allowCrossOrigin?: boolean;
}) {
  const { request, targetPath, size, mode } = input;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fileName = path.basename(targetPath);
  const executableResponse = () =>
    HttpServerResponse.text(
      "Open this executable from its chat in Solla Code to review and run it.",
      {
        status: 415,
        headers: FILE_VIEW_PAGE_HEADERS,
      },
    );
  const tooLargeResponse = () =>
    HttpServerResponse.text("This file is too large to open as text (1 MiB limit).", {
      status: 413,
      headers: FILE_VIEW_PAGE_HEADERS,
    });

  // Sniff the file header and, when serving text, read the full bounded body
  // from a single open file handle to avoid a second open() and TOCTOU races.
  const opened = yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(targetPath, { flag: "r" });
      const headBudget = Math.min(FILE_VIEW_SNIFF_BYTES, Math.max(size, 0));
      const head =
        headBudget === 0
          ? new Uint8Array(0)
          : Option.getOrElse(yield* file.readAlloc(headBudget), () => new Uint8Array(0));
      if (isExecutablePreviewFile(fileName, head, mode)) {
        return { _tag: "executable" as const };
      }
      const contentType = fileViewContentType({
        fileName,
        mimeType: Mime.getType(targetPath),
        looksBinary: head.includes(0),
      });
      if (contentType !== FILE_VIEW_TEXT_CONTENT_TYPE) {
        return { _tag: "stream" as const, contentType };
      }
      if (size > FILE_VIEW_TEXT_MAX_BYTES) {
        return { _tag: "too-large" as const };
      }
      // Read any remaining bytes (up to 1 MiB + 1 to detect growth) from the same handle.
      const chunks: Uint8Array[] = head.byteLength > 0 ? [head] : [];
      let totalBytes = head.byteLength;
      while (totalBytes <= FILE_VIEW_TEXT_MAX_BYTES) {
        const next = yield* file.readAlloc(FILE_VIEW_TEXT_MAX_BYTES + 1 - totalBytes);
        if (Option.isNone(next) || next.value.byteLength === 0) break;
        chunks.push(next.value);
        totalBytes += next.value.byteLength;
      }
      let body: Uint8Array;
      if (chunks.length === 0) {
        body = new Uint8Array(0);
      } else if (chunks.length === 1) {
        body = chunks[0]!;
      } else {
        body = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
      return { _tag: "text" as const, contentType, body };
    }),
  ).pipe(Effect.orElseSucceed(() => null));

  if (opened === null) {
    return HttpServerResponse.text("Forbidden", { status: 403, headers: FILE_VIEW_PAGE_HEADERS });
  }
  if (opened._tag === "executable") return executableResponse();
  if (opened._tag === "too-large") return tooLargeResponse();

  const contentType = opened.contentType;
  const headers = {
    ...fileViewResponseHeaders(contentType, input),
    "Content-Disposition": fileViewContentDisposition(fileName),
  };
  if (opened._tag === "text") {
    const body = opened.body;
    if (body.byteLength > FILE_VIEW_TEXT_MAX_BYTES) return tooLargeResponse();
    if (isExecutablePreviewFile(fileName, body, mode)) return executableResponse();
    if (body.includes(0)) {
      return HttpServerResponse.text("This file cannot be opened as text.", {
        status: 415,
        headers: FILE_VIEW_PAGE_HEADERS,
      });
    }
    const textHeaders = { ...headers, "Accept-Ranges": "bytes" };
    const range = resolveByteRange(request.headers.range, body.byteLength);
    if (range === "unsatisfiable") {
      return HttpServerResponse.text("Range Not Satisfiable", {
        status: 416,
        headers: { ...textHeaders, "Content-Range": `bytes */${body.byteLength}` },
      });
    }
    return range
      ? HttpServerResponse.uint8Array(
          body.subarray(range.offset, range.offset + range.bytesToRead),
          {
            status: 206,
            contentType,
            headers: {
              ...textHeaders,
              "Content-Range": `bytes ${range.offset}-${range.offset + range.bytesToRead - 1}/${body.byteLength}`,
            },
          },
        )
      : HttpServerResponse.uint8Array(body, { contentType, headers: textHeaders });
  }
  const baseHeaders = { ...headers, "Accept-Ranges": "bytes" };
  const range = Number.isSafeInteger(size) ? resolveByteRange(request.headers.range, size) : null;
  if (range === "unsatisfiable") {
    return HttpServerResponse.text("Range Not Satisfiable", {
      status: 416,
      headers: { ...baseHeaders, "Content-Range": `bytes */${size}` },
    });
  }
  const options = range
    ? {
        status: 206,
        headers: {
          ...baseHeaders,
          "Content-Range": `bytes ${range.offset}-${range.offset + range.bytesToRead - 1}/${size}`,
        },
        offset: range.offset,
        bytesToRead: range.bytesToRead,
      }
    : { status: 200, headers: baseHeaders };
  return yield* HttpServerResponse.file(targetPath, options).pipe(
    Effect.map((response) => HttpServerResponse.setHeader(response, "content-type", contentType)),
    Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
  );
});

/**
 * Plain-HTTP file viewer: `GET /api/view/<absolute path>`.
 *
 * Chat file chips carry this URL as their `href` (see
 * `@t3tools/shared/fileView`). It exists for the browser paths the app's own
 * click handler never sees — Safari's long-press preview, "Open in New Tab",
 * a link pasted elsewhere — which used to land on the SPA catch-all and read
 * "Not Found". A folder answers with a listing page whose entries link back
 * into the viewer; a file streams with a type the browser can show inline.
 *
 * Authentication is the browser session the app already holds (cookie), so
 * the same link works from a phone over Tailscale. Text is always served as
 * `text/plain` and every file response is sandboxed: this route is on the
 * app's origin, and a workspace HTML file must never execute there.
 */
export function missingFileViewStatus(input: {
  readonly resolvedTargetPath: string;
  readonly canonicalRoots: ReadonlyArray<string>;
}): 403 | 404 {
  return input.canonicalRoots.some((root) =>
    isPathWithinCanonicalRoot(input.resolvedTargetPath, root),
  )
    ? 404
    : 403;
}

export const fileViewRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
    const sensitiveOptions = yield* resolveCanonicalSensitiveHostOptions({
      stateDir: config.stateDir,
      baseDir: config.baseDir,
    });
    const canonicalizeBestEffort = (target: string) =>
      canonicalizePathBestEffort(fileSystem, path, target);
    // Share the sequence-cached, forbidden-root-filtered dynamic root loader
    // with WorkspaceAuthorizer and ReviewService so `/api/view/*` enforces the
    // exact same containment policy without re-running realPath per request.
    const loadDynamicWorkspaceRoots = makeDynamicWorkspaceRootsLoader({
      projectionSnapshotQuery,
      canonicalizeRoot: canonicalizeBestEffort,
      sensitiveHostOptions: sensitiveOptions,
    });

    return HttpRouter.add(
      "GET",
      `${FILE_VIEW_ROUTE_PREFIX}/*`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = HttpServerRequest.toURL(request);
        if (Option.isNone(url)) {
          return HttpServerResponse.text("Bad Request", { status: 400 });
        }
        yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);

        const requestedPath = decodeFileViewPath(url.value.pathname);
        if (requestedPath === null || isUncPath(requestedPath)) {
          return HttpServerResponse.text("Invalid file path", {
            status: 400,
            headers: FILE_VIEW_PAGE_HEADERS,
          });
        }

        const targetPath = path.normalize(requestedPath);
        if (isUncPath(targetPath)) {
          return HttpServerResponse.text("Forbidden", {
            status: 403,
            headers: FILE_VIEW_PAGE_HEADERS,
          });
        }
        const resolvedTargetPath = yield* canonicalizeBestEffort(targetPath);
        // Deny `.git` metadata, UNC paths, and hard-denied sensitive paths before `stat` so
        // callers cannot use 404 vs 403 responses as an existence oracle or trigger SMB probes.
        if (
          isUncPath(resolvedTargetPath) ||
          hasGitMetadataSegment(requestedPath) ||
          hasGitMetadataSegment(resolvedTargetPath) ||
          isHardDeniedSensitiveHostPath(resolvedTargetPath, sensitiveOptions)
        ) {
          return HttpServerResponse.text("Forbidden", {
            status: 403,
            headers: FILE_VIEW_PAGE_HEADERS,
          });
        }

        const canonicalRoots = yield* loadDynamicWorkspaceRoots();

        const info = yield* fileSystem.stat(targetPath).pipe(Effect.orElseSucceed(() => null));
        if (info === null) {
          // Never distinguish nonexistent vs unauthorized paths outside authorized
          // workspace roots; only return 404 inside an authorized workspace.
          const status = missingFileViewStatus({ resolvedTargetPath, canonicalRoots });
          return HttpServerResponse.text(status === 404 ? "Not Found" : "Forbidden", {
            status,
            headers: FILE_VIEW_PAGE_HEADERS,
          });
        }

        const canonicalTarget = yield* fileSystem
          .realPath(targetPath)
          .pipe(Effect.orElseSucceed(() => null));
        if (canonicalTarget === null) {
          return HttpServerResponse.text("Forbidden", {
            status: 403,
            headers: FILE_VIEW_PAGE_HEADERS,
          });
        }
        const homeDir = sensitiveOptions.homeDir;
        if (
          isUncPath(canonicalTarget) ||
          hasGitMetadataSegment(canonicalTarget) ||
          isHardDeniedSensitiveHostPath(canonicalTarget, sensitiveOptions)
        ) {
          return HttpServerResponse.text("Forbidden", {
            status: 403,
            headers: FILE_VIEW_PAGE_HEADERS,
          });
        }
        const insideWorkspace = canonicalRoots.some((root) =>
          isPathWithinCanonicalRoot(canonicalTarget, root),
        );

        if (!insideWorkspace) {
          if (info.type !== "File") {
            return HttpServerResponse.text("Forbidden", {
              status: 403,
              headers: FILE_VIEW_PAGE_HEADERS,
            });
          }
          const terms = [
            ...new Set([
              ...threadFileMentionTerms(targetPath),
              ...threadFileMentionTerms(canonicalTarget),
            ]),
          ];
          const [messages, activities] = yield* Effect.all([
            (
              projectionSnapshotQuery.listAnyAssistantMessagesMentioning?.(terms) ??
              Effect.succeed([])
            ).pipe(Effect.orElseSucceed(() => [])),
            (
              projectionSnapshotQuery.listAnyFileToolActivitiesMentioning?.(terms) ??
              Effect.succeed([])
            ).pipe(Effect.orElseSucceed(() => [])),
          ]);
          const referencedInChat =
            messages.some(
              (message) =>
                messageAuthorizesExternalFilePath(message, targetPath, homeDir) ||
                messageAuthorizesExternalFilePath(message, canonicalTarget, homeDir),
            ) ||
            activities.some(
              (activity) =>
                activityAuthorizesExternalFilePath(activity, targetPath, path) ||
                activityAuthorizesExternalFilePath(activity, canonicalTarget, path),
            );
          if (!referencedInChat) {
            return HttpServerResponse.text("Forbidden", {
              status: 403,
              headers: FILE_VIEW_PAGE_HEADERS,
            });
          }
        }

        if (info.type === "Directory") {
          return yield* fileViewDirectoryResponse({
            targetPath: canonicalTarget,
            allowedRoots: canonicalRoots,
            sensitiveOptions,
          });
        }

        if (info.type !== "File") {
          return HttpServerResponse.text("Not a file", {
            status: 415,
            headers: FILE_VIEW_PAGE_HEADERS,
          });
        }

        return yield* fileViewFileResponse({
          request,
          targetPath: canonicalTarget,
          size: Number(info.size),
          mode: info.mode,
        });
      }).pipe(
        Effect.catchTags({
          EnvironmentAuthInvalidError: () =>
            Effect.succeed(
              HttpServerResponse.text(renderFileViewSignInPage(), {
                status: 401,
                contentType: "text/html; charset=utf-8",
                headers: FILE_VIEW_PAGE_HEADERS,
              }),
            ),
          EnvironmentInternalError: HttpServerRespondable.toResponse,
          EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
        }),
      ),
    );
  }),
);
