import * as NodeOS from "node:os";
import { HostProcessPlatform, HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import {
  type ClientOrchestrationCommand,
  type IsoDateTime,
  type OrchestrationCommand,
  OrchestrationDispatchCommandError,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";

import { createAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { isForbiddenWorkspaceRootPath } from "../fileView.ts";
import { parseBase64DataUrl } from "../imageMime.ts";
import { prepareModelCompatibleImage } from "../modelImageCompatibility.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { readVoiceNotePcm, transcribeVoiceNote } from "../voiceNoteTranscription.ts";

export function isSendImagePayloadByteLengthValid(byteLength: number): boolean {
  return byteLength > 0 && byteLength <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
}

export const canonicalizeClientCommandTimestamps = (
  command: ClientOrchestrationCommand,
  receivedAt: IsoDateTime,
): ClientOrchestrationCommand => {
  const canonicalCommand =
    "createdAt" in command
      ? {
          ...command,
          createdAt: receivedAt,
        }
      : command;

  if (canonicalCommand.type !== "thread.turn.start" || !canonicalCommand.bootstrap?.createThread) {
    return canonicalCommand;
  }

  return {
    ...canonicalCommand,
    bootstrap: {
      ...canonicalCommand.bootstrap,
      createThread: {
        ...canonicalCommand.bootstrap.createThread,
        createdAt: receivedAt,
      },
    },
  };
};

export const normalizeDispatchCommand = (command: ClientOrchestrationCommand) =>
  Effect.gen(function* () {
    const receivedAt = DateTime.formatIso(yield* DateTime.now);
    const canonicalCommand = canonicalizeClientCommandTimestamps(command, receivedAt);
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfig;
    const workspacePaths = yield* WorkspacePaths.WorkspacePaths;

    const expandHomePath = (value: string): string => {
      const trimmed = value.trim();
      if (trimmed === "~") return NodeOS.homedir();
      if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
        return path.join(NodeOS.homedir(), trimmed.slice(2));
      }
      return trimmed;
    };

    const canonicalizeBestEffort = (target: string) =>
      Effect.gen(function* () {
        const resolved = path.resolve(expandHomePath(target));
        let probe = resolved;
        const tail: string[] = [];
        while (true) {
          const real = yield* fileSystem.realPath(probe).pipe(Effect.option);
          if (Option.isSome(real)) {
            return tail.length === 0 ? real.value : path.join(real.value, ...tail.toReversed());
          }
          const parent = path.dirname(probe);
          if (parent === probe) {
            return resolved;
          }
          tail.push(path.basename(probe));
          probe = parent;
        }
      });

    const assertAllowedProjectWorkspaceRoot = (workspaceRoot: string) =>
      Effect.gen(function* () {
        const [canonicalTarget, canonicalHomeDir, canonicalStateDir, canonicalBaseDir] =
          yield* Effect.all([
            canonicalizeBestEffort(workspaceRoot),
            canonicalizeBestEffort(NodeOS.homedir()),
            canonicalizeBestEffort(serverConfig.stateDir),
            canonicalizeBestEffort(serverConfig.baseDir),
          ]);
        if (
          isForbiddenWorkspaceRootPath(canonicalTarget, {
            homeDir: canonicalHomeDir,
            stateDir: canonicalStateDir,
            baseDir: canonicalBaseDir,
          })
        ) {
          return yield* new OrchestrationDispatchCommandError({
            message:
              "Cannot use the home directory, a filesystem root, or a protected host directory as a project workspace.",
          });
        }
      });

    const normalizeProjectWorkspaceRoot = (workspaceRoot: string) =>
      Effect.gen(function* () {
        yield* assertAllowedProjectWorkspaceRoot(workspaceRoot);
        const normalized = yield* workspacePaths.normalizeWorkspaceRoot(workspaceRoot).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationDispatchCommandError({
                message: cause.message,
              }),
          ),
        );
        yield* assertAllowedProjectWorkspaceRoot(normalized);
        return normalized;
      });

    const normalizeProjectWorkspaceRootForCreate = (
      workspaceRoot: string,
      createIfMissing: boolean | undefined,
    ) =>
      Effect.gen(function* () {
        yield* assertAllowedProjectWorkspaceRoot(workspaceRoot);
        const normalized = yield* workspacePaths
          .normalizeWorkspaceRoot(workspaceRoot, {
            createIfMissing: createIfMissing === true,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationDispatchCommandError({
                  message: cause.message,
                }),
            ),
          );
        yield* assertAllowedProjectWorkspaceRoot(normalized);
        return normalized;
      });

    if (canonicalCommand.type === "project.create") {
      return {
        ...canonicalCommand,
        workspaceRoot: yield* normalizeProjectWorkspaceRootForCreate(
          canonicalCommand.workspaceRoot,
          canonicalCommand.createWorkspaceRootIfMissing,
        ),
        createWorkspaceRootIfMissing: canonicalCommand.createWorkspaceRootIfMissing === true,
      } satisfies OrchestrationCommand;
    }

    if (
      canonicalCommand.type === "project.meta.update" &&
      canonicalCommand.workspaceRoot !== undefined
    ) {
      return {
        ...canonicalCommand,
        workspaceRoot: yield* normalizeProjectWorkspaceRoot(canonicalCommand.workspaceRoot),
      } satisfies OrchestrationCommand;
    }

    if (canonicalCommand.type === "thread.create" && canonicalCommand.worktreePath !== null) {
      return {
        ...canonicalCommand,
        worktreePath: yield* normalizeProjectWorkspaceRoot(canonicalCommand.worktreePath),
      } satisfies OrchestrationCommand;
    }

    if (
      canonicalCommand.type === "thread.meta.update" &&
      canonicalCommand.worktreePath !== undefined &&
      canonicalCommand.worktreePath !== null
    ) {
      return {
        ...canonicalCommand,
        worktreePath: yield* normalizeProjectWorkspaceRoot(canonicalCommand.worktreePath),
      } satisfies OrchestrationCommand;
    }

    if (canonicalCommand.type !== "thread.turn.start") {
      return canonicalCommand as OrchestrationCommand;
    }

    const normalizedBootstrap = canonicalCommand.bootstrap
      ? {
          ...canonicalCommand.bootstrap,
          ...(canonicalCommand.bootstrap.createThread
            ? {
                createThread: {
                  ...canonicalCommand.bootstrap.createThread,
                  worktreePath:
                    canonicalCommand.bootstrap.createThread.worktreePath !== null
                      ? yield* normalizeProjectWorkspaceRoot(
                          canonicalCommand.bootstrap.createThread.worktreePath,
                        )
                      : null,
                },
              }
            : {}),
          ...(canonicalCommand.bootstrap.prepareWorktree
            ? {
                prepareWorktree: {
                  ...canonicalCommand.bootstrap.prepareWorktree,
                  projectCwd: yield* normalizeProjectWorkspaceRoot(
                    canonicalCommand.bootstrap.prepareWorktree.projectCwd,
                  ),
                },
              }
            : {}),
        }
      : undefined;

    const normalizedAttachments = yield* Effect.forEach(
      canonicalCommand.message.attachments,
      (attachment) =>
        Effect.gen(function* () {
          const parsed = parseBase64DataUrl(attachment.dataUrl);
          if (attachment.type === "audio") {
            const platform = yield* HostProcessPlatform;
            const hostEnvironment = yield* HostProcessEnvironment;
            const persistVoiceNote = Effect.tryPromise({
              try: async () => {
                if (!parsed || parsed.mimeType !== "audio/wav")
                  throw new Error("Invalid voice note audio payload.");
                const bytes = Buffer.from(parsed.base64, "base64");
                const { durationMs } = readVoiceNotePcm(bytes);
                const transcript = await transcribeVoiceNote(
                  bytes,
                  serverConfig.stateDir,
                  platform,
                  hostEnvironment,
                );
                const id = createAttachmentId(canonicalCommand.threadId);
                if (!id) throw new Error("Failed to create voice note attachment id.");
                return {
                  bytes,
                  attachment: {
                    type: "audio" as const,
                    id,
                    name: attachment.name,
                    mimeType: "audio/wav" as const,
                    sizeBytes: bytes.length,
                    durationMs,
                    transcript,
                  },
                };
              },
              catch: (cause) =>
                new OrchestrationDispatchCommandError({
                  message:
                    cause instanceof Error ? cause.message : "Host voice transcription failed.",
                }),
            });
            const note = yield* persistVoiceNote;
            const destination = resolveAttachmentPath({
              attachmentsDir: serverConfig.attachmentsDir,
              attachment: note.attachment,
            });
            if (!destination)
              return yield* new OrchestrationDispatchCommandError({
                message: "Invalid voice note storage path.",
              });
            yield* fileSystem.makeDirectory(path.dirname(destination), { recursive: true }).pipe(
              Effect.mapError(
                () =>
                  new OrchestrationDispatchCommandError({
                    message: "Could not create voice note storage.",
                  }),
              ),
            );
            yield* fileSystem.writeFile(destination, note.bytes).pipe(
              Effect.mapError(
                () =>
                  new OrchestrationDispatchCommandError({
                    message: "Could not save voice note.",
                  }),
              ),
            );
            return note.attachment;
          }
          if (!parsed || !parsed.mimeType.startsWith("image/")) {
            return yield* new OrchestrationDispatchCommandError({
              message: `Invalid image attachment payload for '${attachment.name}'.`,
            });
          }

          const bytes = Buffer.from(parsed.base64, "base64");
          if (!isSendImagePayloadByteLengthValid(bytes.byteLength)) {
            return yield* new OrchestrationDispatchCommandError({
              message: `Image attachment '${attachment.name}' is empty or too large.`,
            });
          }

          const preparedImage = yield* Effect.tryPromise({
            try: () =>
              prepareModelCompatibleImage({
                bytes,
                mimeType: parsed.mimeType,
                name: attachment.name,
                maxOutputBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
              }),
            catch: (cause) =>
              new OrchestrationDispatchCommandError({
                message:
                  cause instanceof Error
                    ? cause.message
                    : `Failed to prepare image attachment '${attachment.name}'.`,
              }),
          });

          const attachmentId = createAttachmentId(canonicalCommand.threadId);
          if (!attachmentId) {
            return yield* new OrchestrationDispatchCommandError({
              message: "Failed to create a safe attachment id.",
            });
          }

          const persistedAttachment = {
            type: "image" as const,
            id: attachmentId,
            name: preparedImage.name,
            mimeType: preparedImage.mimeType,
            sizeBytes: preparedImage.bytes.byteLength,
          };

          const attachmentPath = resolveAttachmentPath({
            attachmentsDir: serverConfig.attachmentsDir,
            attachment: persistedAttachment,
          });
          if (!attachmentPath) {
            return yield* new OrchestrationDispatchCommandError({
              message: `Failed to resolve persisted path for '${attachment.name}'.`,
            });
          }

          yield* fileSystem.makeDirectory(path.dirname(attachmentPath), { recursive: true }).pipe(
            Effect.mapError(
              () =>
                new OrchestrationDispatchCommandError({
                  message: `Failed to create attachment directory for '${attachment.name}'.`,
                }),
            ),
          );
          yield* fileSystem.writeFile(attachmentPath, preparedImage.bytes).pipe(
            Effect.mapError(
              () =>
                new OrchestrationDispatchCommandError({
                  message: `Failed to persist attachment '${attachment.name}'.`,
                }),
            ),
          );

          return persistedAttachment;
        }),
      { concurrency: 1 },
    );

    return {
      ...canonicalCommand,
      ...(normalizedBootstrap !== undefined ? { bootstrap: normalizedBootstrap } : {}),
      message: {
        ...canonicalCommand.message,
        attachments: normalizedAttachments,
        ...(normalizedAttachments.some((attachment) => attachment.type === "audio")
          ? { inputOrigin: "transcription" as const }
          : {}),
      },
    } satisfies OrchestrationCommand;
  });
