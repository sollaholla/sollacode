import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ClientOrchestrationCommand as ClientOrchestrationCommandSchema,
  CommandId,
  type ClientOrchestrationCommand,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { HEIC_FIXTURE_BASE64 } from "../modelImageCompatibility.test-fixture.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  canonicalizeClientCommandTimestamps,
  isSendImagePayloadByteLengthValid,
  normalizeDispatchCommand,
} from "./Normalizer.ts";

const decodeClientCommand = Schema.decodeUnknownEffect(ClientOrchestrationCommandSchema);
const clientCreatedAt = "2031-01-01T00:00:00.000Z";
const serverReceivedAt = "2026-07-18T00:00:00.000Z";

describe("canonicalizeClientCommandTimestamps", () => {
  it("replaces a client command timestamp with the server receipt timestamp", () => {
    const command: ClientOrchestrationCommand = {
      type: "project.create",
      commandId: CommandId.make("command-1"),
      projectId: ProjectId.make("project-1"),
      title: "Clock-safe project",
      workspaceRoot: "/tmp/clock-safe-project",
      createdAt: clientCreatedAt,
    };

    expect(canonicalizeClientCommandTimestamps(command, serverReceivedAt)).toEqual({
      ...command,
      createdAt: serverReceivedAt,
    });
  });

  it("replaces both timestamps when the first turn bootstraps a thread", () => {
    const command: ClientOrchestrationCommand = {
      type: "thread.turn.start",
      commandId: CommandId.make("command-2"),
      threadId: ThreadId.make("thread-1"),
      message: {
        messageId: MessageId.make("message-1"),
        role: "user",
        text: "Start a thread",
        attachments: [],
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      bootstrap: {
        createThread: {
          projectId: ProjectId.make("project-1"),
          title: "Clock-safe thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: clientCreatedAt,
        },
      },
      createdAt: clientCreatedAt,
    };

    const result = canonicalizeClientCommandTimestamps(command, serverReceivedAt);

    expect(result.type).toBe("thread.turn.start");
    if (result.type !== "thread.turn.start") {
      throw new Error("Expected a thread.turn.start command");
    }
    expect(result.createdAt).toBe(serverReceivedAt);
    expect(result.bootstrap?.createThread?.createdAt).toBe(serverReceivedAt);
  });
});

describe("isSendImagePayloadByteLengthValid", () => {
  it("accepts one byte below 2 MiB and rejects the exact boundary", () => {
    expect(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES).toBe(2 * 1024 * 1024 - 1);
    expect(isSendImagePayloadByteLengthValid(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)).toBe(true);
    expect(isSendImagePayloadByteLengthValid(2 * 1024 * 1024)).toBe(false);
  });

  it("rejects empty payloads", () => {
    expect(isSendImagePayloadByteLengthValid(0)).toBe(false);
  });
});

describe("normalizeDispatchCommand image compatibility", () => {
  it.effect("persists HEIC uploads as JPEG before a provider turn is created", () => {
    const heicBytes = Buffer.from(HEIC_FIXTURE_BASE64, "base64");
    const command: ClientOrchestrationCommand = {
      type: "thread.turn.start",
      commandId: CommandId.make("command-heic"),
      threadId: ThreadId.make("thread-heic"),
      message: {
        messageId: MessageId.make("message-heic"),
        role: "user",
        text: "Inspect this photo",
        attachments: [
          {
            type: "image",
            name: "FullSizeRender.heic",
            mimeType: "image/heic",
            sizeBytes: heicBytes.byteLength,
            dataUrl: `data:image/heic;base64,${HEIC_FIXTURE_BASE64}`,
          },
        ],
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: clientCreatedAt,
    };
    const testLayer = Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-normalizer-heic-test-" }),
      WorkspacePaths.layer,
    ).pipe(Layer.provideMerge(NodeServices.layer));

    return Effect.gen(function* () {
      const normalized = yield* normalizeDispatchCommand(command);
      if (normalized.type !== "thread.turn.start") {
        throw new Error("Expected a normalized thread.turn.start command");
      }
      const attachment = normalized.message.attachments[0];
      if (!attachment) {
        throw new Error("Expected a normalized attachment");
      }
      const { attachmentsDir } = yield* ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const attachmentPath = resolveAttachmentPath({ attachmentsDir, attachment });
      if (!attachmentPath) {
        throw new Error("Expected a persisted attachment path");
      }
      const bytes = yield* fileSystem.readFile(attachmentPath);
      expect(attachment.name).toBe("FullSizeRender.jpg");
      expect(attachment.mimeType).toBe("image/jpeg");
      expect(attachment.sizeBytes).toBe(bytes.byteLength);
      expect(Array.from(bytes.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
    }).pipe(Effect.provide(testLayer));
  });
});

describe("normalizeDispatchCommand running-turn guard", () => {
  it.effect("carries a client's running-turn guard through to the decider's command", () => {
    // Dropped anywhere between the wire and the decider, the guard would turn
    // "move this working chat" into "start this chat", stopped or not.
    const testLayer = Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-normalizer-guard-test-" }),
      WorkspacePaths.layer,
    ).pipe(Layer.provideMerge(NodeServices.layer));

    return Effect.gen(function* () {
      const decoded = yield* decodeClientCommand({
        type: "thread.turn.start",
        commandId: "command-guarded",
        threadId: "thread-guarded",
        expectedActiveTurnId: "turn-running",
        message: {
          messageId: "message-guarded",
          role: "user",
          text: "Settings updated: another-model. Apply these settings immediately.",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "agent",
        createdAt: clientCreatedAt,
      });
      const normalized = yield* normalizeDispatchCommand(
        canonicalizeClientCommandTimestamps(decoded, serverReceivedAt),
      );
      expect(normalized).toMatchObject({
        type: "thread.turn.start",
        expectedActiveTurnId: "turn-running",
      });
    }).pipe(Effect.provide(testLayer));
  });
});

describe("normalizeDispatchCommand project workspace root guard", () => {
  it.effect(
    "rejects bare $HOME, filesystem root, and sensitive host paths for project.create",
    () => {
      const testLayer = Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-normalizer-root-guard-" }),
        WorkspacePaths.layer,
      ).pipe(Layer.provideMerge(NodeServices.layer));

      return Effect.gen(function* () {
        const forbiddenRoots = ["~", NodeOS.homedir(), "/", "~/.ssh", "~/Library/LaunchAgents"];
        for (const workspaceRoot of forbiddenRoots) {
          const command: ClientOrchestrationCommand = {
            type: "project.create",
            commandId: CommandId.make(`cmd-forbidden-${workspaceRoot}`),
            projectId: ProjectId.make("project-forbidden"),
            title: "Forbidden",
            workspaceRoot,
            createWorkspaceRootIfMissing: true,
            createdAt: clientCreatedAt,
          };
          const error = yield* normalizeDispatchCommand(
            canonicalizeClientCommandTimestamps(command, serverReceivedAt),
          ).pipe(Effect.flip);
          expect(error._tag).toBe("OrchestrationDispatchCommandError");
          expect(error.message).toContain("Cannot use the home directory");
        }
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "rejects forbidden host paths in thread.create, thread.meta.update, and thread.turn.start bootstrap worktree paths",
    () => {
      const testLayer = Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-normalizer-worktree-guard-" }),
        WorkspacePaths.layer,
      ).pipe(Layer.provideMerge(NodeServices.layer));

      return Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig;
        const forbiddenPaths = ["/", "~", NodeOS.homedir(), "~/.ssh", stateDir];

        for (const worktreePath of forbiddenPaths) {
          const createErr = yield* normalizeDispatchCommand(
            canonicalizeClientCommandTimestamps(
              {
                type: "thread.create",
                commandId: CommandId.make(`cmd-wt-create-${worktreePath}`),
                threadId: ThreadId.make("thread-wt-create"),
                projectId: ProjectId.make("project-1"),
                title: "Escape",
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath,
                createdAt: clientCreatedAt,
              },
              serverReceivedAt,
            ),
          ).pipe(Effect.flip);
          expect(createErr._tag).toBe("OrchestrationDispatchCommandError");

          const metaErr = yield* normalizeDispatchCommand(
            canonicalizeClientCommandTimestamps(
              {
                type: "thread.meta.update",
                commandId: CommandId.make(`cmd-wt-meta-${worktreePath}`),
                threadId: ThreadId.make("thread-wt-meta"),
                worktreePath,
              },
              serverReceivedAt,
            ),
          ).pipe(Effect.flip);
          expect(metaErr._tag).toBe("OrchestrationDispatchCommandError");

          const bootstrapCreateErr = yield* normalizeDispatchCommand(
            canonicalizeClientCommandTimestamps(
              {
                type: "thread.turn.start",
                commandId: CommandId.make(`cmd-wt-boot-${worktreePath}`),
                threadId: ThreadId.make("thread-wt-boot"),
                message: {
                  messageId: MessageId.make("msg-wt-boot"),
                  role: "user",
                  text: "hello",
                  attachments: [],
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                bootstrap: {
                  createThread: {
                    projectId: ProjectId.make("project-1"),
                    title: "Boot",
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-5.4",
                    },
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: null,
                    worktreePath,
                    createdAt: clientCreatedAt,
                  },
                },
                createdAt: clientCreatedAt,
              },
              serverReceivedAt,
            ),
          ).pipe(Effect.flip);
          expect(bootstrapCreateErr._tag).toBe("OrchestrationDispatchCommandError");

          const prepareErr = yield* normalizeDispatchCommand(
            canonicalizeClientCommandTimestamps(
              {
                type: "thread.turn.start",
                commandId: CommandId.make(`cmd-wt-prep-${worktreePath}`),
                threadId: ThreadId.make("thread-wt-prep"),
                message: {
                  messageId: MessageId.make("msg-wt-prep"),
                  role: "user",
                  text: "hello",
                  attachments: [],
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                bootstrap: {
                  prepareWorktree: {
                    projectCwd: worktreePath,
                    baseBranch: "main",
                    branch: "feat/test",
                  },
                },
                createdAt: clientCreatedAt,
              },
              serverReceivedAt,
            ),
          ).pipe(Effect.flip);
          expect(prepareErr._tag).toBe("OrchestrationDispatchCommandError");
        }
      }).pipe(Effect.provide(testLayer));
    },
  );
});
