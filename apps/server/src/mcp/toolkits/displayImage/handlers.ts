// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import {
  CommandId,
  MessageId,
  ThreadId,
  type ChatImageAttachment,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/unstable/sql";

import { activityAuthorizesExternalImagePath } from "../../../assets/ThreadAssetAuthorization.ts";
import {
  createContentAttachmentId,
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
  writeContentAttachmentFile,
} from "../../../attachmentStore.ts";
import { detectImageMimeFromBytes, type SupportedRasterImageMime } from "../../../imageMime.ts";
import { ServerConfig } from "../../../config.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { isSharedHost } from "../../../provider/Layers/sharedConversationProtocol.ts";
import * as Clock from "effect/Clock";
import { noteVisualProgress } from "../../../provider/sharedVisualProgress.ts";
import {
  getSharedHostForChat,
  getLiveSharedTurn,
  sharedHostOwnsChat,
} from "../../../provider/sharedConversationRegistry.ts";
import { deriveWorktreeScratchDir } from "../../../vibe/vibeScratch.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { DisplayImageToolkit } from "./tools.ts";
import {
  DISPLAY_IMAGE_MAX_ALT_CHARS,
  DISPLAY_IMAGE_MAX_BYTES,
  DISPLAY_IMAGE_MAX_CAPTION_CHARS,
  DisplayImageError,
  type DisplayImageInput,
  type DisplayImageResult,
} from "./types.ts";

export type SupportedDisplayImageMime = SupportedRasterImageMime;
export { detectImageMimeFromBytes };

const decodeActivityPayload = Schema.decodeUnknownOption(Schema.UnknownFromJsonString);

/** Reaches back through a very long chat; a page of rows takes a few milliseconds. */
const TOOL_PATH_SCAN_ROWS = 5_000;
const TOOL_PATH_SCAN_PAGE_ROWS = 100;

interface ToolPathRow {
  readonly id: string;
  readonly turnId: string | null;
  readonly tone: string;
  readonly kind: string;
  readonly summary: string;
  /** Null unless the row mentions the file's name. */
  readonly payloadJson: string | null;
  readonly createdAt: string;
}

interface ThreadWorkspaceRow {
  readonly threadId: string;
  readonly deletedAt: string | null;
  readonly worktreePath: string | null;
  readonly workspaceRoot: string | null;
}

const SENSITIVE_PATH_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".docker",
]);

const SENSITIVE_FILE_NAMES = new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "authorized_keys",
  "known_hosts",
  "credentials",
  "credentials.json",
  ".env",
]);

function isPathInsideRoot(pathSvc: Path.Path, candidate: string, root: string): boolean {
  const rel = pathSvc.relative(root, candidate);
  if (rel === "") return false;
  return !rel.startsWith("..") && !pathSvc.isAbsolute(rel);
}

function containsSensitiveSegment(pathSvc: Path.Path, resolvedPath: string): boolean {
  const parts = resolvedPath
    .split(pathSvc.sep)
    .flatMap((part) => part.split("/"))
    .filter((part) => part.length > 0);
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (SENSITIVE_PATH_SEGMENTS.has(lower)) return true;
  }
  const base = pathSvc.basename(resolvedPath).toLowerCase();
  if (SENSITIVE_FILE_NAMES.has(base) || base.startsWith(".env.")) return true;
  return false;
}

function deriveSafeAttachmentName(
  alt: string | undefined,
  caption: string | undefined,
  mimeType: SupportedDisplayImageMime,
): string {
  const extByMime: Record<SupportedDisplayImageMime, string> = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
  };
  const preferred = (alt ?? caption ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\\/]+/g, " ")
    .trim()
    .slice(0, DISPLAY_IMAGE_MAX_ALT_CHARS)
    // The cut can leave half an emoji or a trailing space.
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd();
  if (preferred.length > 0) {
    return preferred;
  }
  return `image${extByMime[mimeType]}`;
}

export const resolveDisplayImageTargetThread = (input: {
  readonly invocationThreadId: ThreadId;
  readonly requestedChatId?: string | undefined;
  readonly ownsChat?: (hostThreadId: ThreadId, targetThreadId: ThreadId) => boolean;
}): Effect.Effect<ThreadId, DisplayImageError> =>
  Effect.suspend(() => {
    const owns = input.ownsChat ?? sharedHostOwnsChat;
    const rawRequested = input.requestedChatId?.trim();
    if (isSharedHost(input.invocationThreadId)) {
      if (!rawRequested) {
        return Effect.fail(
          new DisplayImageError({
            code: "invalid_chat_target",
            detail:
              "When invoking display_image natively from a shared-mode host session, pass the target chatId (or call display_image via the target chat's session-scoped MCP client).",
          }),
        );
      }
      if (isSharedHost(rawRequested)) {
        return Effect.fail(
          new DisplayImageError({
            code: "cross_chat_forbidden",
            detail: "Cannot target a shared host session directly; specify a logical chatId.",
          }),
        );
      }
      const targetThreadId = ThreadId.make(rawRequested);
      if (!owns(input.invocationThreadId, targetThreadId)) {
        return Effect.fail(
          new DisplayImageError({
            code: "cross_chat_forbidden",
            detail:
              "Refused to display image in a chat not actively hosted by this shared session.",
          }),
        );
      }
      return Effect.succeed(targetThreadId);
    }

    if (rawRequested && rawRequested !== input.invocationThreadId) {
      return Effect.fail(
        new DisplayImageError({
          code: "cross_chat_forbidden",
          detail: "Cross-chat image display is forbidden: chatId must match the current chat.",
        }),
      );
    }
    return Effect.succeed(input.invocationThreadId);
  });

/**
 * Whether one of the chat's recent tool rows read or generated exactly one of
 * these paths. SQLite runs on the server's main thread and a chat can hold tens
 * of megabytes of rows, so this reads small pages, newest first, and lets other
 * work run between them.
 */
const threadToolAuthorizesImagePath = Effect.fn("threadToolAuthorizesImagePath")(function* (
  threadId: ThreadId,
  paths: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const pathSvc = yield* Path.Path;
  const names = [...new Set(paths.map((path) => pathSvc.basename(path)))];
  const namesFile = sql.or(names.map((name) => sql`instr(payload_json, ${name}) > 0`));
  let before: { readonly createdAt: string; readonly id: string } | null = null;
  for (let scanned = 0; scanned < TOOL_PATH_SCAN_ROWS; scanned += TOOL_PATH_SCAN_PAGE_ROWS) {
    const rows: ReadonlyArray<ToolPathRow> = yield* sql<ToolPathRow>`
      SELECT
        activity_id AS "id",
        turn_id AS "turnId",
        tone,
        kind,
        summary,
        CASE WHEN ${namesFile} THEN payload_json END AS "payloadJson",
        created_at AS "createdAt"
      FROM projection_thread_activities
      WHERE thread_id = ${threadId}
        AND kind = 'tool.completed'
        ${before ? sql`AND (created_at, activity_id) < (${before.createdAt}, ${before.id})` : sql``}
      ORDER BY created_at DESC, activity_id DESC
      LIMIT ${TOOL_PATH_SCAN_PAGE_ROWS}
    `.pipe(Effect.orElseSucceed(() => []));
    for (const { payloadJson, ...row } of rows) {
      if (payloadJson === null) continue;
      const payload = decodeActivityPayload(payloadJson);
      if (Option.isNone(payload)) continue;
      const activity = { ...row, payload: payload.value } as OrchestrationThreadActivity;
      if (paths.some((path) => activityAuthorizesExternalImagePath(activity, path))) return true;
    }
    const last = rows.at(-1);
    if (!last || rows.length < TOOL_PATH_SCAN_PAGE_ROWS) return false;
    before = last;
    yield* Effect.yieldNow;
  }
  return false;
});

export const displayImage = Effect.fn("DisplayImageToolkit.displayImage")(function* (
  input: DisplayImageInput,
): Effect.fn.Return<
  DisplayImageResult,
  DisplayImageError,
  | McpInvocationContext.McpInvocationContext
  | SqlClient.SqlClient
  | OrchestrationEngineService
  | ServerConfig
  | FileSystem.FileSystem
  | Path.Path
  | Crypto.Crypto
> {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* OrchestrationEngineService;
  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const pathSvc = yield* Path.Path;
  const crypto = yield* Crypto.Crypto;

  const targetThreadId = yield* resolveDisplayImageTargetThread({
    invocationThreadId: invocation.threadId,
    requestedChatId: input.chatId,
  });

  const owner = getSharedHostForChat(targetThreadId);
  const turn = getLiveSharedTurn(targetThreadId)?.turnId;
  const rawPath = input.path.trim();
  if (rawPath.length === 0 || rawPath.includes("\0")) {
    return yield* new DisplayImageError({
      code: "invalid_path",
      detail: "Image path must be a non-empty file path.",
    });
  }

  const caption =
    input.caption !== undefined
      ? input.caption.trim().slice(0, DISPLAY_IMAGE_MAX_CAPTION_CHARS)
      : "";
  const alt = input.alt?.trim();

  const threadRows = yield* sql<ThreadWorkspaceRow>`
    SELECT
      t.thread_id AS "threadId",
      t.deleted_at AS "deletedAt",
      t.worktree_path AS "worktreePath",
      p.workspace_root AS "workspaceRoot"
    FROM projection_threads AS t
    LEFT JOIN projection_projects AS p ON p.project_id = t.project_id
    WHERE t.thread_id = ${targetThreadId}
    LIMIT 1
  `.pipe(
    Effect.mapError(
      () =>
        new DisplayImageError({
          code: "thread_not_found",
          detail: "Failed to verify the target chat before displaying the image.",
        }),
    ),
  );
  const threadRow = threadRows[0];
  if (!threadRow || threadRow.deletedAt !== null) {
    return yield* new DisplayImageError({
      code: "thread_not_found",
      detail: "Target chat was not found or has been deleted.",
    });
  }

  const baseWorkspace = threadRow.worktreePath ?? threadRow.workspaceRoot;
  let candidatePath: string;
  if (pathSvc.isAbsolute(rawPath)) {
    candidatePath = pathSvc.normalize(rawPath);
  } else {
    if (!baseWorkspace) {
      return yield* new DisplayImageError({
        code: "invalid_path",
        detail:
          "Relative image paths require a chat workspace directory; provide an absolute path instead.",
      });
    }
    candidatePath = pathSvc.resolve(baseWorkspace, rawPath);
  }

  const resolvedFilePath = yield* fs.realPath(candidatePath).pipe(
    Effect.mapError(
      () =>
        new DisplayImageError({
          code: "file_not_found",
          detail: "Image file was not found or is not readable.",
        }),
    ),
  );

  if (containsSensitiveSegment(pathSvc, resolvedFilePath)) {
    return yield* new DisplayImageError({
      code: "path_outside_allowed_roots",
      detail: "Refused to read from a sensitive path.",
    });
  }

  const resolveRootOpt = (root: string | null | undefined) =>
    typeof root === "string" && root.trim().length > 0
      ? fs.realPath(root).pipe(
          Effect.map(Option.some),
          Effect.orElseSucceed(() => Option.none<string>()),
        )
      : Effect.succeed(Option.none<string>());

  const attachmentsRootOpt = yield* resolveRootOpt(config.attachmentsDir);
  const artifactsRootOpt = yield* resolveRootOpt(config.artifactsDir);
  const scratchRootOpt = yield* resolveRootOpt(config.scratchRootDir);

  let withinAllowedRoot = false;

  // Enforce strict per-chat ownership BEFORE falling back to workspace/tmpdir so
  // foreign chat stores can never be bypassed even when rooted under tmpdir.
  if (
    Option.isSome(attachmentsRootOpt) &&
    isPathInsideRoot(pathSvc, resolvedFilePath, attachmentsRootOpt.value)
  ) {
    const expectedSegment = toSafeThreadAttachmentSegment(targetThreadId);
    const baseNameNoExt = pathSvc.basename(resolvedFilePath, pathSvc.extname(resolvedFilePath));
    if (
      pathSvc.dirname(resolvedFilePath) !== attachmentsRootOpt.value ||
      expectedSegment === null ||
      parseThreadSegmentFromAttachmentId(baseNameNoExt) !== expectedSegment
    ) {
      return yield* new DisplayImageError({
        code: "path_outside_allowed_roots",
        detail: "Refused to read an attachment belonging to another chat.",
      });
    }
    withinAllowedRoot = true;
  } else if (
    Option.isSome(artifactsRootOpt) &&
    isPathInsideRoot(pathSvc, resolvedFilePath, artifactsRootOpt.value)
  ) {
    const rel = pathSvc.relative(artifactsRootOpt.value, resolvedFilePath);
    const artifactId = rel.split(pathSvc.sep)[0];
    const ownedRows =
      artifactId && artifactId.length > 0
        ? yield* sql<{ readonly owned: number }>`
            SELECT 1 AS "owned"
            FROM thread_artifacts
            WHERE artifact_id = ${artifactId}
              AND thread_id = ${targetThreadId}
            LIMIT 1
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly owned: number }>))
        : [];
    if (ownedRows.length === 0) {
      return yield* new DisplayImageError({
        code: "path_outside_allowed_roots",
        detail: "Refused to read an artifact belonging to another chat.",
      });
    }
    withinAllowedRoot = true;
  } else if (
    Option.isSome(scratchRootOpt) &&
    isPathInsideRoot(pathSvc, resolvedFilePath, scratchRootOpt.value)
  ) {
    const ownScratchCandidates = [
      threadRow.worktreePath,
      owner && threadRow.worktreePath ? null : threadRow.workspaceRoot,
    ]
      .filter((root): root is string => typeof root === "string" && root.trim().length > 0)
      .map((root) => deriveWorktreeScratchDir(config.scratchRootDir, root));
    const resolvedOwnScratchRoots = yield* Effect.forEach(ownScratchCandidates, (root) =>
      resolveRootOpt(root),
    ).pipe(
      Effect.map((options) => options.flatMap((opt) => (Option.isSome(opt) ? [opt.value] : []))),
    );
    if (
      !resolvedOwnScratchRoots.some((root) => isPathInsideRoot(pathSvc, resolvedFilePath, root))
    ) {
      return yield* new DisplayImageError({
        code: "path_outside_allowed_roots",
        detail: "Refused to read from another worktree's scratch directory.",
      });
    }
    withinAllowedRoot = true;
  } else {
    const rawAllowedRoots = [
      threadRow.worktreePath,
      owner && threadRow.worktreePath ? null : threadRow.workspaceRoot,
      // A machine-wide temp directory also contains sibling chats' captures.
      owner ? null : NodeOS.tmpdir(),
    ].filter((root): root is string => typeof root === "string" && root.trim().length > 0);
    const resolvedAllowedRoots = yield* Effect.forEach(rawAllowedRoots, (root) =>
      resolveRootOpt(root),
    ).pipe(
      Effect.map((options) => options.flatMap((opt) => (Option.isSome(opt) ? [opt.value] : []))),
    );
    withinAllowedRoot = resolvedAllowedRoots.some((root) =>
      isPathInsideRoot(pathSvc, resolvedFilePath, root),
    );
  }

  // Allow displaying an external image path (e.g. ~/.codex/generated_images/...)
  // only when a persisted tool.completed activity on this exact target thread
  // explicitly authorizes it, after sensitive paths and foreign chat stores
  // have already been rejected above.
  if (!withinAllowedRoot) {
    withinAllowedRoot = yield* threadToolAuthorizesImagePath(targetThreadId, [
      ...new Set([resolvedFilePath, candidatePath]),
    ]);
  }

  if (!withinAllowedRoot) {
    return yield* new DisplayImageError({
      code: "path_outside_allowed_roots",
      detail: owner
        ? "Use an inspected image in this chat's worktree, scoped scratch or own media."
        : "Image path is outside the target chat's permitted workspace, scratch, attachment, or temporary directories.",
    });
  }

  const stat = yield* fs.stat(resolvedFilePath).pipe(
    Effect.mapError(
      () =>
        new DisplayImageError({
          code: "file_not_found",
          detail: "Unable to inspect the image file.",
        }),
    ),
  );
  if (stat.type !== "File") {
    return yield* new DisplayImageError({
      code: "invalid_path",
      detail: "Image path must point to a regular file.",
    });
  }
  const sizeBytes = Number(stat.size);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return yield* new DisplayImageError({
      code: "unsupported_format",
      detail: "Image file is empty.",
    });
  }
  if (sizeBytes > DISPLAY_IMAGE_MAX_BYTES) {
    return yield* new DisplayImageError({
      code: "file_too_large",
      detail: `Image exceeds the ${Math.floor(DISPLAY_IMAGE_MAX_BYTES / (1024 * 1024))} MB inline display limit.`,
    });
  }

  const bytes = yield* fs.readFile(resolvedFilePath).pipe(
    Effect.mapError(
      () =>
        new DisplayImageError({
          code: "file_not_found",
          detail: "Failed to read the image file.",
        }),
    ),
  );
  if (bytes.byteLength === 0 || bytes.byteLength > DISPLAY_IMAGE_MAX_BYTES) {
    return yield* new DisplayImageError({
      code: "file_too_large",
      detail: `Image exceeds the ${Math.floor(DISPLAY_IMAGE_MAX_BYTES / (1024 * 1024))} MB inline display limit.`,
    });
  }

  const mimeType = detectImageMimeFromBytes(bytes);
  if (!mimeType) {
    return yield* new DisplayImageError({
      code: "unsupported_format",
      detail: "Unsupported image format. Only PNG, JPEG, WebP, and GIF images are supported.",
    });
  }

  const nowMs = yield* Clock.currentTimeMillis;
  if (turn) noteVisualProgress(targetThreadId, turn, "observed", nowMs);
  const attachmentId = createContentAttachmentId(targetThreadId, bytes);
  if (!attachmentId) {
    return yield* new DisplayImageError({
      code: "storage_failed",
      detail: "Failed to allocate a durable attachment ID for the target chat.",
    });
  }
  const attachment: ChatImageAttachment = {
    type: "image",
    id: attachmentId,
    name: deriveSafeAttachmentName(alt, caption, mimeType),
    mimeType,
    sizeBytes: bytes.byteLength,
  };
  const destinationPath = resolveAttachmentPath({
    attachmentsDir: config.attachmentsDir,
    attachment,
  });
  if (!destinationPath) {
    return yield* new DisplayImageError({
      code: "storage_failed",
      detail: "Failed to resolve durable attachment storage path.",
    });
  }

  const nowSeconds = nowMs / 1000;
  const createdNewFile = yield* Effect.tryPromise({
    try: async () => {
      await NodeFSP.mkdir(config.attachmentsDir, { recursive: true });
      return writeContentAttachmentFile({ filePath: destinationPath, bytes, nowSeconds });
    },
    catch: () =>
      new DisplayImageError({
        code: "storage_failed",
        detail: "Failed to persist the image into Solla's attachment store.",
      }),
  });

  const cleanupCreatedFile = createdNewFile
    ? fs.remove(destinationPath, { force: true }).pipe(Effect.ignore)
    : Effect.void;

  const messageId = MessageId.make(
    `agent-image:${yield* crypto.randomUUIDv4.pipe(
      Effect.mapError(
        () =>
          new DisplayImageError({
            code: "dispatch_failed",
            detail: "Failed to generate a message ID.",
          }),
      ),
    )}`,
  );
  const commandId = CommandId.make(
    yield* crypto.randomUUIDv4.pipe(
      Effect.mapError(
        () =>
          new DisplayImageError({
            code: "dispatch_failed",
            detail: "Failed to generate a command ID.",
          }),
      ),
    ),
  );
  const createdAt = DateTime.formatIso(yield* DateTime.now);

  if (
    owner !== getSharedHostForChat(targetThreadId) ||
    turn !== getLiveSharedTurn(targetThreadId)?.turnId ||
    (isSharedHost(invocation.threadId) && invocation.threadId !== owner)
  ) {
    yield* cleanupCreatedFile;
    return yield* new DisplayImageError({
      code: "cross_chat_forbidden",
      detail: "The owning shared session changed before the image could be posted.",
    });
  }

  yield* engine
    .dispatch({
      type: "thread.message.assistant.media.post",
      commandId,
      threadId: targetThreadId,
      messageId,
      text: caption,
      attachments: [attachment],
      createdAt,
    })
    .pipe(
      Effect.tapError(() => cleanupCreatedFile),
      Effect.mapError(
        () =>
          new DisplayImageError({
            code: "dispatch_failed",
            detail: "Failed to post the inline image into the chat transcript.",
          }),
      ),
    );

  // Only a committed media post can satisfy the request. The turn may have
  // closed during dispatch, so never look up a replacement request here.
  if (turn)
    noteVisualProgress(
      targetThreadId,
      turn,
      "displayed",
      yield* Clock.currentTimeMillis,
      messageId,
    );
  return {
    status: "displayed" as const,
    detail: "Displayed inline in chat.",
    chatId: targetThreadId,
    messageId,
    attachmentId,
    mimeType,
    sizeBytes: bytes.byteLength,
  };
});

export const DisplayImageToolkitHandlersLive = DisplayImageToolkit.toLayer({
  display_image: displayImage,
} satisfies Parameters<typeof DisplayImageToolkit.toLayer>[0]);
