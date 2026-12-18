import type { ChatAttachment } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { attachmentRelativePath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";

/**
 * Post-commit filesystem effects derived from projected thread attachment
 * events (fork copies and deleted/pruned thread attachment cleanup).
 *
 * Collected purely inside the SQLite projection transaction and executed
 * outside it so projection reducers stay purely transactional over SQLite.
 */
export interface AttachmentSideEffects {
  readonly deletedThreadRelativePaths: Map<string, Set<string>>;
  readonly prunedThreadRelativePaths: Map<string, Set<string>>;
  readonly forkedAttachments: Array<{
    readonly source: ChatAttachment;
    readonly target: ChatAttachment;
  }>;
}

export function createEmptyAttachmentSideEffects(): AttachmentSideEffects {
  return {
    deletedThreadRelativePaths: new Map(),
    prunedThreadRelativePaths: new Map(),
    forkedAttachments: [],
  };
}

export function hasAttachmentSideEffects(sideEffects: AttachmentSideEffects): boolean {
  return (
    sideEffects.forkedAttachments.length > 0 ||
    sideEffects.deletedThreadRelativePaths.size > 0 ||
    sideEffects.prunedThreadRelativePaths.size > 0
  );
}

export const runAttachmentSideEffects = Effect.fn("runAttachmentSideEffects")(function* (
  sideEffects: AttachmentSideEffects,
) {
  if (!hasAttachmentSideEffects(sideEffects)) {
    return;
  }
  const serverConfig = yield* Effect.service(ServerConfig);
  const fileSystem = yield* Effect.service(FileSystem.FileSystem);
  const path = yield* Effect.service(Path.Path);

  const attachmentsRootDir = serverConfig.attachmentsDir;

  const copyForkedAttachment = Effect.fn("copyForkedAttachment")(function* (input: {
    readonly source: ChatAttachment;
    readonly target: ChatAttachment;
  }) {
    if (input.source.id === input.target.id) {
      return;
    }
    const sourcePath = path.join(attachmentsRootDir, attachmentRelativePath(input.source));
    const targetPath = path.join(attachmentsRootDir, attachmentRelativePath(input.target));
    yield* fileSystem.copyFile(sourcePath, targetPath).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("failed to copy attachment into forked conversation", {
          sourceAttachmentId: input.source.id,
          targetAttachmentId: input.target.id,
          cause,
        }),
      ),
    );
  });

  const deleteAttachmentRelativePaths = Effect.fn("deleteAttachmentRelativePaths")(function* (
    relativePaths: Set<string>,
  ) {
    yield* Effect.forEach(
      relativePaths,
      (relativePath) =>
        fileSystem.remove(path.join(attachmentsRootDir, relativePath), {
          force: true,
        }),
      { concurrency: 1 },
    );
  });

  yield* Effect.forEach(sideEffects.forkedAttachments, copyForkedAttachment, {
    concurrency: 1,
  });

  yield* Effect.forEach(
    sideEffects.deletedThreadRelativePaths.values(),
    deleteAttachmentRelativePaths,
    {
      concurrency: 1,
    },
  );

  yield* Effect.forEach(
    sideEffects.prunedThreadRelativePaths.values(),
    deleteAttachmentRelativePaths,
    {
      concurrency: 1,
    },
  );
});
