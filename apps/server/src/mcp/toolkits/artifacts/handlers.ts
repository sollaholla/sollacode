import {
  isVibeReviewThreadId,
  ThreadArtifactId,
  ThreadArtifactInvalidInputError,
  ThreadArtifactStorageError,
  type ThreadId,
} from "@t3tools/contracts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  hasGitMetadataSegment,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  isUncPath,
} from "@t3tools/shared/fileView";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { issueArtifactAssetUrl } from "../../../assets/AssetAccess.ts";
import { ThreadArtifactService } from "../../../artifacts/ThreadArtifactService.ts";
import * as ServerConfig from "../../../config.ts";
import { agentAttachmentRoots } from "../../../messages/messagesAttachments.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { resolveCanonicalSensitiveHostOptions } from "../../../sensitiveHostOptions.ts";
import { realRoots } from "../preview/savedEvaluation.ts";
import {
  describeLocalPathRejection,
  isInside,
  MAX_LOCAL_FILE_BYTES,
  resolveArtifactLocalPath,
} from "./localFiles.ts";
import {
  describeMissingAssetReferences,
  findMissingAssetReferences,
  normalizeArtifactPath,
} from "./assetReferences.ts";
import { describeArtifactMediaWarnings, findArtifactMediaWarnings } from "./mediaChecks.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { resolveOwningThreadId } from "../../owningThread.ts";
import { ThreadArtifactToolkit } from "./tools.ts";
import type { ThreadArtifactToolInput } from "./types.ts";

const requireField = <K extends "artifactId" | "key" | "title" | "kind" | "entryPath" | "files">(
  input: ThreadArtifactToolInput,
  field: K,
): Effect.Effect<NonNullable<ThreadArtifactToolInput[K]>, ThreadArtifactInvalidInputError> => {
  const value = input[field];
  return value === undefined
    ? Effect.fail(
        new ThreadArtifactInvalidInputError({
          field,
          reason: `is required for ${input.action}`,
        }),
      )
    : Effect.succeed(value as NonNullable<ThreadArtifactToolInput[K]>);
};

function decodeBase64(value: string): Uint8Array | null {
  const normalized = value.replaceAll(/\s/gu, "");
  if (
    normalized.length === 0 ||
    normalized.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(normalized)
  ) {
    return null;
  }
  const bytes = Buffer.from(normalized, "base64");
  const canonical = bytes.toString("base64").replaceAll("=", "");
  return canonical === normalized.replaceAll("=", "") ? bytes : null;
}

export const handleThreadArtifact = Effect.fn("ThreadArtifact.handle")(function* (
  input: ThreadArtifactToolInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("artifacts")) {
    return yield* new ThreadArtifactInvalidInputError({
      field: "capability",
      reason: "this provider session cannot manage artifacts",
    });
  }
  // A side chat can resolve to its builder. Check the caller before resolving
  // the owner or reading any files supplied in a publish request.
  if (
    isVibeReviewThreadId(invocation.threadId) &&
    input.action !== "list" &&
    input.action !== "get"
  ) {
    return yield* new ThreadArtifactInvalidInputError({
      field: "action",
      reason: "Vibe reviewers may only list or get artifacts.",
    });
  }
  const service = yield* ThreadArtifactService;
  const artifactThreadId = yield* resolveOwningThreadId(invocation.threadId);

  switch (input.action) {
    case "list": {
      const list = yield* service.list({
        threadId: artifactThreadId,
        includeArchived: input.includeArchived,
      });
      return { action: input.action, status: "Artifacts loaded.", list };
    }
    case "get": {
      const artifactId = yield* requireField(input, "artifactId");
      const detail = yield* service.get({ threadId: artifactThreadId, artifactId });
      const urls = yield* issueDetailUrls(invocation, artifactThreadId, detail);
      return { action: input.action, status: "Artifact loaded.", detail, ...urls };
    }
    case "publish": {
      const [key, title, kind, entryPath, files] = yield* Effect.all([
        requireField(input, "key"),
        requireField(input, "title"),
        requireField(input, "kind"),
        requireField(input, "entryPath"),
        requireField(input, "files"),
      ]);
      const localRoots = files.some((file) => file.localPath !== undefined)
        ? yield* artifactLocalRootsForThisChat(artifactThreadId)
        : null;
      const sensitiveHostOptions =
        localRoots !== null ? yield* resolveCanonicalSensitiveHostOptions() : null;
      const decodedFiles = yield* Effect.forEach(files, (file) => {
        const hasText = file.text !== undefined;
        const hasBase64 = file.dataBase64 !== undefined;
        const hasLocalPath = file.localPath !== undefined;
        const sourceCount = [hasText, hasBase64, hasLocalPath].filter(Boolean).length;
        if (sourceCount !== 1) {
          return new ThreadArtifactInvalidInputError({
            field: `files.${file.path}`,
            reason: "must provide exactly one of text, dataBase64 or localPath",
          });
        }
        if (file.localPath !== undefined) {
          return readLocalArtifactFile({
            path: file.path,
            contentType: file.contentType,
            localPath: file.localPath,
            localDir: input.localDir,
            allowedRoots: localRoots?.roots ?? [],
            browserDownloadsDir: localRoots?.browserDownloadsDir,
            sensitiveHostOptions: sensitiveHostOptions ?? {},
          });
        }
        if (file.text !== undefined) {
          return Effect.succeed({
            path: file.path,
            contentType: file.contentType,
            bytes: new TextEncoder().encode(file.text),
          });
        }
        const bytes = decodeBase64(file.dataBase64 ?? "");
        return bytes
          ? Effect.succeed({ path: file.path, contentType: file.contentType, bytes })
          : new ThreadArtifactInvalidInputError({
              field: `files.${file.path}.dataBase64`,
              reason: "is not valid base64",
            });
      });
      // A revision is served from exactly these files, so a path pointing
      // outside them is a broken page rather than a partial one. Better to
      // refuse here, while whoever is publishing still has the asset, than to
      // hand back a URL that renders empty frames.
      const missing = findMissingAssetReferences(decodedFiles);
      if (missing.length > 0) {
        return yield* new ThreadArtifactInvalidInputError({
          field: "files",
          reason: describeMissingAssetReferences(missing),
        });
      }
      if (
        !decodedFiles.some(
          (file) => normalizeArtifactPath(file.path) === normalizeArtifactPath(entryPath),
        )
      ) {
        return yield* new ThreadArtifactInvalidInputError({
          field: "entryPath",
          reason: `'${entryPath}' is not among the published files`,
        });
      }
      const detail = yield* service.publish({
        threadId: artifactThreadId,
        ...(input.artifactId === undefined ? {} : { artifactId: input.artifactId }),
        key,
        title,
        ...(input.description === undefined ? {} : { description: input.description }),
        kind,
        entryPath,
        files: decodedFiles,
        ...(input.iconSvg === undefined ? {} : { iconSvg: input.iconSvg }),
      });
      const urls = yield* issueDetailUrls(invocation, artifactThreadId, detail);
      // Media that only fails on a phone ships looking finished; say so now,
      // while the agent still has the files open.
      const warnings = kind === "web" ? findArtifactMediaWarnings(decodedFiles) : [];
      const publishedRevision = detail.revision?.revision ?? detail.artifact.currentRevision;
      return {
        action: input.action,
        status:
          warnings.length === 0
            ? `Artifact revision ${publishedRevision} published.`
            : `Artifact revision ${publishedRevision} published with ${describeArtifactMediaWarnings(warnings)}`,
        detail,
        ...urls,
        ...(warnings.length === 0 ? {} : { warnings }),
      };
    }
    case "delete": {
      const artifactId = yield* requireField(input, "artifactId");
      const deleted = yield* service.deleteArtifact({ threadId: artifactThreadId, artifactId });
      return {
        action: input.action,
        status: "Artifact permanently deleted. All revisions were removed and storage quota freed.",
        deleted,
      };
    }
    case "archive":
    case "restore": {
      const artifactId = ThreadArtifactId.make(yield* requireField(input, "artifactId"));
      const detail = yield* service.setArchived({
        threadId: artifactThreadId,
        artifactId,
        archived: input.action === "archive",
      });
      const urls = yield* issueDetailUrls(invocation, artifactThreadId, detail);
      return {
        action: input.action,
        status: input.action === "archive" ? "Artifact archived." : "Artifact restored.",
        detail,
        ...urls,
      };
    }
  }
});

const issueDetailUrls = Effect.fn("ThreadArtifact.issueDetailUrls")(function* (
  invocation: McpInvocationContext.McpInvocationScope,
  // The thread the artifact belongs to — the parent for connected side chats.
  artifactThreadId: ThreadId,
  detail: {
    readonly artifact: { readonly artifactId: ThreadArtifactId };
    readonly revision: { readonly revision: number; readonly entryPath: string } | null;
  },
) {
  const openPath = `/${encodeURIComponent(invocation.environmentId)}/${encodeURIComponent(artifactThreadId)}?artifact=${encodeURIComponent(detail.artifact.artifactId)}`;
  if (detail.revision === null) {
    return {
      openPath,
      deepLink: openPath,
    };
  }
  const resource = {
    threadId: artifactThreadId,
    artifactId: detail.artifact.artifactId,
    revision: detail.revision.revision,
  } as const;
  const [content, icon] = yield* Effect.all([
    issueArtifactAssetUrl({
      _tag: "artifact-revision",
      ...resource,
      path: detail.revision.entryPath,
    }),
    issueArtifactAssetUrl({ _tag: "artifact-icon", ...resource }),
  ]).pipe(
    Effect.mapError(
      (cause) =>
        new ThreadArtifactStorageError({
          operation: "issuing signed artifact URLs",
          cause,
        }),
    ),
  );
  const resourcePath = detail.revision.entryPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return {
    contentUrl: content.relativeUrl,
    iconUrl: icon.relativeUrl,
    openPath,
    deepLink: openPath,
    resourceUri: `t3-artifact://${encodeURIComponent(invocation.environmentId)}/${encodeURIComponent(artifactThreadId)}/${encodeURIComponent(detail.artifact.artifactId)}/revisions/${detail.revision.revision}/${resourcePath}`,
    expiresAt: Math.min(content.expiresAt, icon.expiresAt),
  };
});

const handlers = {
  thread_artifact: handleThreadArtifact,
} satisfies Parameters<typeof ThreadArtifactToolkit.toLayer>[0];

export const ThreadArtifactToolkitHandlersLive = ThreadArtifactToolkit.toLayer(handlers);

const artifactLocalRootsForThisChat = Effect.fn("ThreadArtifact.localRootsForThisChat")(function* (
  owningThreadId: ThreadId,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const projection = yield* ProjectionSnapshotQuery;
  const config = yield* ServerConfig.ServerConfig;
  const threadIds =
    owningThreadId === invocation.threadId
      ? [invocation.threadId]
      : [invocation.threadId, owningThreadId];
  const folders: Array<string> = [];
  for (const threadId of threadIds) {
    const thread = yield* projection
      .getThreadShellById(threadId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(thread)) {
      if (typeof thread.value.worktreePath === "string" && thread.value.worktreePath.length > 0) {
        folders.push(thread.value.worktreePath);
      }
      if (typeof thread.value.projectId === "string" && thread.value.projectId.length > 0) {
        const project = yield* projection
          .getProjectShellById(thread.value.projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(project) && !isAgentsProjectId(project.value.id)) {
          folders.push(project.value.workspaceRoot);
        }
      }
    }
  }
  const rawBrowserDownloadsDir = NodePath.join(config.stateDir, "browser-artifacts", "downloads");
  const [resolvedFolders, browserDownloadsRoots, ...attachmentRootLists] = yield* Effect.promise(
    () =>
      Promise.all([
        realRoots(folders),
        realRoots([rawBrowserDownloadsDir]),
        ...threadIds.map((agentThreadId) =>
          agentAttachmentRoots({
            agentsWorkspaceDir: config.agentsWorkspaceDir,
            agentThreadId,
          }),
        ),
      ]),
  );
  return {
    roots: [
      ...new Set([...resolvedFolders, ...browserDownloadsRoots, ...attachmentRootLists.flat()]),
    ],
    browserDownloadsDir: browserDownloadsRoots[0],
  };
});

/**
 * Reads one bundle file from disk instead of from the tool call.
 *
 * Confinement is checked against both `localDir` and the calling chat's
 * authorized roots (project workspace, worktree, agent folder, browser
 * downloads, and temp folder), after following symlinks and hard-denying
 * sensitive host paths.
 */
const readLocalArtifactFile = Effect.fn("ThreadArtifact.readLocalFile")(function* (input: {
  readonly path: string;
  readonly contentType: string;
  readonly localPath: string;
  readonly localDir: string | undefined;
  readonly allowedRoots: ReadonlyArray<string>;
  readonly browserDownloadsDir: string | undefined;
  readonly sensitiveHostOptions: {
    readonly homeDir?: string | undefined;
    readonly baseDir?: string | undefined;
    readonly stateDir?: string | undefined;
  };
}) {
  const trimmedLocalPath = input.localPath.trim();
  const trimmedLocalDir = input.localDir?.trim() ?? "";
  const resolution = resolveArtifactLocalPath({
    localPath: trimmedLocalPath,
    localDir: trimmedLocalDir || undefined,
  });
  if (!resolution.ok) {
    return yield* new ThreadArtifactInvalidInputError({
      field: `files.${input.path}.localPath`,
      reason: describeLocalPathRejection(input.localPath, resolution.rejection),
    });
  }

  if (
    isUncPath(trimmedLocalDir) ||
    isUncPath(trimmedLocalPath) ||
    isUncPath(resolution.absolutePath)
  ) {
    return yield* new ThreadArtifactInvalidInputError({
      field: `files.${input.path}.localPath`,
      reason: "network share paths cannot be published as artifacts",
    });
  }

  const real = yield* Effect.promise(() =>
    NodeFSP.realpath(resolution.absolutePath).then(
      (value): string | null => value,
      () => null,
    ),
  );
  if (real === null) {
    return yield* new ThreadArtifactInvalidInputError({
      field: `files.${input.path}.localPath`,
      reason: `'${input.localPath}' does not exist or cannot be read`,
    });
  }
  if (isUncPath(real)) {
    return yield* new ThreadArtifactInvalidInputError({
      field: `files.${input.path}.localPath`,
      reason: "network share paths cannot be published as artifacts",
    });
  }
  // The link target, not the link, is what would actually be published — but
  // compare it against the resolved directory, not the one as written. On
  // macOS /tmp is itself a link to /private/tmp, so realpathing only one side
  // makes every path under it look like an escape.
  const realDir = yield* Effect.promise(() =>
    NodeFSP.realpath(trimmedLocalDir).then(
      (value): string | null => value,
      () => null,
    ),
  );
  if (realDir === null) {
    return yield* new ThreadArtifactInvalidInputError({
      field: "localDir",
      reason: `'${trimmedLocalDir}' does not exist or cannot be read`,
    });
  }
  if (isUncPath(realDir)) {
    return yield* new ThreadArtifactInvalidInputError({
      field: "localDir",
      reason: "network share paths cannot be published as artifacts",
    });
  }
  if (!isInside(realDir, real)) {
    return yield* new ThreadArtifactInvalidInputError({
      field: `files.${input.path}.localPath`,
      reason: `'${input.localPath}' resolves through a link to '${real}', outside localDir`,
    });
  }
  if (
    hasGitMetadataSegment(trimmedLocalDir) ||
    hasGitMetadataSegment(realDir) ||
    hasGitMetadataSegment(real)
  ) {
    return yield* new ThreadArtifactInvalidInputError({
      field: `files.${input.path}.localPath`,
      reason: "repository metadata (.git) files cannot be published as artifacts",
    });
  }
  const platform = yield* HostProcessPlatform;
  const caseInsensitive = platform === "win32" || platform === "darwin";
  const inBrowserDownloads =
    input.browserDownloadsDir !== undefined &&
    isPathWithinCanonicalRoot(real, input.browserDownloadsDir, { caseInsensitive: true });
  if (
    !inBrowserDownloads &&
    (isHardDeniedSensitiveHostPath(realDir, input.sensitiveHostOptions) ||
      isHardDeniedSensitiveHostPath(real, input.sensitiveHostOptions))
  ) {
    return yield* new ThreadArtifactInvalidInputError({
      field: `files.${input.path}.localPath`,
      reason: "sensitive system or credential files cannot be published as artifacts",
    });
  }
  if (
    !input.allowedRoots.some((root) => isPathWithinCanonicalRoot(real, root, { caseInsensitive }))
  ) {
    return yield* new ThreadArtifactInvalidInputError({
      field: "localDir",
      reason:
        "must be inside this chat's project folder, worktree, agent folder, browser downloads, or temp folder",
    });
  }

  const stat = yield* Effect.promise(() =>
    NodeFSP.stat(real).then(
      (value) => value,
      () => null,
    ),
  );
  if (stat === null || !stat.isFile()) {
    return yield* new ThreadArtifactInvalidInputError({
      field: `files.${input.path}.localPath`,
      reason: `'${input.localPath}' is not a regular file`,
    });
  }
  if (stat.size > MAX_LOCAL_FILE_BYTES) {
    return yield* new ThreadArtifactInvalidInputError({
      field: `files.${input.path}.localPath`,
      reason: `'${input.localPath}' is ${stat.size} bytes, over the ${MAX_LOCAL_FILE_BYTES} byte limit`,
    });
  }

  const bytes = yield* Effect.promise(() =>
    NodeFSP.readFile(real).then(
      (value): Buffer | null => value,
      () => null,
    ),
  );
  if (bytes === null) {
    return yield* new ThreadArtifactInvalidInputError({
      field: `files.${input.path}.localPath`,
      reason: `'${input.localPath}' could not be read`,
    });
  }
  return { path: input.path, contentType: input.contentType, bytes: new Uint8Array(bytes) };
});
