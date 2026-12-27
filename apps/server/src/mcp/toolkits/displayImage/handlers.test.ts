// @effect-diagnostics nodeBuiltinImport:off - Uses temp fixture files for path-containment tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  ChatImageAttachment,
  CommandId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { toolResultImageAttachmentId } from "@t3tools/shared/filePreview";

import { createAttachmentId, createContentAttachmentId } from "../../../attachmentStore.ts";
import { ServerConfig } from "../../../config.ts";
import { decideOrchestrationCommand } from "../../../orchestration/decider.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { storeSnapshotImages } from "../../../orchestration/snapshotImageAttachments.ts";
import { SqlitePersistenceMemory } from "../../../persistence/Layers/Sqlite.ts";
import { makeSharedConversation } from "../../../provider/Layers/sharedConversation.ts";
import type { ProviderAdapterShape } from "../../../provider/Services/ProviderAdapter.ts";
import {
  getSharedRequestContext,
  clearSharedHost,
  registerSharedHostChat,
  unregisterSharedHostChat,
} from "../../../provider/sharedConversationRegistry.ts";
import { deriveWorktreeScratchDir } from "../../../vibe/vibeScratch.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  detectImageMimeFromBytes,
  displayImage,
  resolveDisplayImageTargetThread,
} from "./handlers.ts";

const encodeUnknownJson = Schema.encodeEffect(Schema.UnknownFromJsonString);
const decodeStoredImage = Schema.decodeUnknownEffect(ChatImageAttachment);

// Minimal valid 1x1 PNG bytes.
const SAMPLE_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const SAMPLE_JPEG = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);

const SAMPLE_WEBP = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x08, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

const SAMPLE_GIF = Uint8Array.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00,
]);

const makeHarness = (input: {
  readonly invocationThreadId: ThreadId;
  readonly attachmentsDir: string;
  readonly artifactsDir: string;
  readonly scratchRootDir: string;
  readonly dispatched: Array<OrchestrationCommand>;
}) => {
  const engineLayer = Layer.succeed(OrchestrationEngineService, {
    dispatch: (command: OrchestrationCommand) =>
      Effect.sync(() => {
        input.dispatched.push(command);
        return { sequence: input.dispatched.length };
      }),
  } as never);
  const configLayer = Layer.succeed(ServerConfig, {
    attachmentsDir: input.attachmentsDir,
    artifactsDir: input.artifactsDir,
    scratchRootDir: input.scratchRootDir,
  } as never);
  const invocationLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: "env-test" as never,
    threadId: input.invocationThreadId,
    providerSessionId: "sess-test",
    providerInstanceId: ProviderInstanceId.make("inst-test"),
    capabilities: new Set<McpInvocationContext.McpCapability>(),
    issuedAt: 0,
  });
  return Layer.mergeAll(
    SqlitePersistenceMemory,
    engineLayer,
    configLayer,
    invocationLayer,
    NodeServices.layer,
  );
};

const seedProjectAndThread = Effect.fn("seedProjectAndThread")(function* (input: {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly threadId: ThreadId;
  readonly worktreePath?: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  const now = IsoDateTime.make("2026-12-17T00:00:00.000Z");
  yield* sql`
    INSERT OR IGNORE INTO projection_projects (
      project_id, title, workspace_root, scripts_json, created_at, updated_at
    ) VALUES (
      ${input.projectId}, 'Test Project', ${input.workspaceRoot}, '[]', ${now}, ${now}
    )
  `;
  yield* sql`
    INSERT INTO projection_threads (
      thread_id, project_id, title, runtime_mode, interaction_mode,
      branch, worktree_path, created_at, updated_at, deleted_at
    ) VALUES (
      ${input.threadId}, ${input.projectId}, 'Chat', 'full-access', 'default',
      NULL, ${input.worktreePath ?? null}, ${now}, ${now}, NULL
    )
  `;
});

describe("detectImageMimeFromBytes", () => {
  it("recognizes PNG, JPEG, WebP, and GIF magic bytes and rejects SVG/HTML/text", () => {
    assert.equal(detectImageMimeFromBytes(SAMPLE_PNG), "image/png");
    assert.equal(detectImageMimeFromBytes(SAMPLE_JPEG), "image/jpeg");
    assert.equal(detectImageMimeFromBytes(SAMPLE_WEBP), "image/webp");
    assert.equal(detectImageMimeFromBytes(SAMPLE_GIF), "image/gif");
    assert.isNull(
      detectImageMimeFromBytes(
        new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"),
      ),
    );
    assert.isNull(
      detectImageMimeFromBytes(new TextEncoder().encode("<html><body>hi</body></html>")),
    );
    assert.isNull(detectImageMimeFromBytes(Uint8Array.from([1, 2, 3])));
  });
});

describe("resolveDisplayImageTargetThread", () => {
  it.effect("enforces strict isolation in direct and shared-mode sessions", () =>
    Effect.gen(function* () {
      const chatA = ThreadId.make("chat-a");
      const chatB = ThreadId.make("chat-b");
      const sharedHost = ThreadId.make("solla-shared:host-1");

      // Direct session allows omitted or matching chatId, rejects foreign chatId.
      assert.equal(yield* resolveDisplayImageTargetThread({ invocationThreadId: chatA }), chatA);
      assert.equal(
        yield* resolveDisplayImageTargetThread({
          invocationThreadId: chatA,
          requestedChatId: chatA,
        }),
        chatA,
      );
      const crossDirect = yield* resolveDisplayImageTargetThread({
        invocationThreadId: chatA,
        requestedChatId: chatB,
      }).pipe(Effect.exit);
      assert.equal(crossDirect._tag, "Failure");

      // Shared host requires chatId and verifies ownership.
      const missingShared = yield* resolveDisplayImageTargetThread({
        invocationThreadId: sharedHost,
        ownsChat: () => true,
      }).pipe(Effect.exit);
      assert.equal(missingShared._tag, "Failure");

      const foreignShared = yield* resolveDisplayImageTargetThread({
        invocationThreadId: sharedHost,
        requestedChatId: chatB,
        ownsChat: (_host, target) => target === chatA,
      }).pipe(Effect.exit);
      assert.equal(foreignShared._tag, "Failure");

      assert.equal(
        yield* resolveDisplayImageTargetThread({
          invocationThreadId: sharedHost,
          requestedChatId: chatA,
          ownsChat: (_host, target) => target === chatA,
        }),
        chatA,
      );
    }),
  );
});

describe("DisplayImageToolkit.displayImage", () => {
  it.effect(
    "persists a valid workspace image into attachmentStore and dispatches assistant media post",
    () => {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-display-img-"));
      const workspaceDir = NodePath.join(tmpRoot, "workspace");
      const attachmentsDir = NodePath.join(tmpRoot, "attachments");
      const artifactsDir = NodePath.join(tmpRoot, "artifacts");
      const scratchRootDir = NodePath.join(tmpRoot, "scratch");
      NodeFS.mkdirSync(workspaceDir, { recursive: true });
      const imgPath = NodePath.join(workspaceDir, "preview.png");
      NodeFS.writeFileSync(imgPath, SAMPLE_PNG);

      const chatId = ThreadId.make("thread-direct-1");
      const dispatched: Array<OrchestrationCommand> = [];

      return Effect.gen(function* () {
        yield* seedProjectAndThread({
          projectId: ProjectId.make("proj-1"),
          workspaceRoot: workspaceDir,
          threadId: chatId,
        });

        const res = yield* displayImage({
          path: "preview.png",
          caption: "Updated mobile layout",
          alt: "Mobile screenshot",
        });

        assert.equal(res.status, "displayed");
        assert.equal(res.chatId, chatId);
        assert.equal(res.mimeType, "image/png");
        assert.equal(res.sizeBytes, SAMPLE_PNG.byteLength);
        assert.isTrue(NodeFS.existsSync(NodePath.join(attachmentsDir, `${res.attachmentId}.png`)));

        assert.equal(dispatched.length, 1);
        const cmd = dispatched[0]!;
        assert.equal(cmd.type, "thread.message.assistant.media.post");
        if (cmd.type === "thread.message.assistant.media.post") {
          assert.equal(cmd.threadId, chatId);
          assert.equal(cmd.text, "Updated mobile layout");
          assert.equal(cmd.attachments.length, 1);
          assert.equal(cmd.attachments[0]?.id, res.attachmentId);
          assert.equal(cmd.attachments[0]?.name, "Mobile screenshot");
        }
      }).pipe(
        Effect.provide(
          makeHarness({
            invocationThreadId: chatId,
            attachmentsDir,
            artifactsDir,
            scratchRootDir,
            dispatched,
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
          }),
        ),
      );
    },
  );

  it.effect(
    "forwards shared-mode native calls to owned chatId and blocks sibling chat leakage",
    () => {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-display-shared-"));
      const worktreeA = NodePath.join(tmpRoot, "wt-a");
      const worktreeB = NodePath.join(tmpRoot, "wt-b");
      const attachmentsDir = NodePath.join(tmpRoot, "attachments");
      const artifactsDir = NodePath.join(tmpRoot, "artifacts");
      const scratchRootDir = NodePath.join(tmpRoot, "scratch");
      NodeFS.mkdirSync(worktreeA, { recursive: true });
      NodeFS.mkdirSync(worktreeB, { recursive: true });
      const imgA = NodePath.join(worktreeA, "chart.jpg");
      const imgB = NodePath.join(worktreeB, "secret.png");
      NodeFS.writeFileSync(imgA, SAMPLE_JPEG);
      NodeFS.writeFileSync(imgB, SAMPLE_PNG);

      const sharedHost = ThreadId.make("solla-shared:host-test-1");
      const chatA = ThreadId.make("chat-owned-a");
      const chatB = ThreadId.make("chat-other-b");
      const dispatched: Array<OrchestrationCommand> = [];

      return Effect.gen(function* () {
        yield* seedProjectAndThread({
          projectId: ProjectId.make("proj-shared"),
          workspaceRoot: worktreeA,
          threadId: chatA,
          worktreePath: worktreeA,
        });
        yield* seedProjectAndThread({
          projectId: ProjectId.make("proj-shared"),
          workspaceRoot: worktreeB,
          threadId: chatB,
          worktreePath: worktreeB,
        });

        registerSharedHostChat(sharedHost, chatA);

        // Forwarding to owned chatA succeeds and stores attachment under chatA.
        const ok = yield* displayImage({
          chatId: chatA,
          path: imgA,
          caption: "Shared chart",
        });
        assert.equal(ok.chatId, chatA);
        assert.equal(ok.mimeType, "image/jpeg");
        assert.equal(dispatched.length, 1);

        // Forwarding to unowned sibling chatB is strictly rejected.
        const forbiddenChat = yield* displayImage({
          chatId: chatB,
          path: imgB,
        }).pipe(Effect.exit);
        assert.equal(forbiddenChat._tag, "Failure");
        assert.equal(dispatched.length, 1);

        // After chatA detaches, forwarding to chatA is also rejected.
        unregisterSharedHostChat(sharedHost, chatA);
        const afterDetach = yield* displayImage({
          chatId: chatA,
          path: imgA,
        }).pipe(Effect.exit);
        assert.equal(afterDetach._tag, "Failure");
      }).pipe(
        Effect.provide(
          makeHarness({
            invocationThreadId: sharedHost,
            attachmentsDir,
            artifactsDir,
            scratchRootDir,
            dispatched,
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            clearSharedHost(sharedHost);
            NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
          }),
        ),
      );
    },
  );

  it.effect("rejects SVG, non-image files, missing files, and paths outside allowed roots", () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-display-invalid-"));
    const workspaceDir = NodePath.join(tmpRoot, "workspace");
    const attachmentsDir = NodePath.join(tmpRoot, "attachments");
    const artifactsDir = NodePath.join(tmpRoot, "artifacts");
    const scratchRootDir = NodePath.join(tmpRoot, "scratch");
    NodeFS.mkdirSync(workspaceDir, { recursive: true });
    const svgPath = NodePath.join(workspaceDir, "vector.svg");
    NodeFS.writeFileSync(
      svgPath,
      "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
    );
    const fakePng = NodePath.join(workspaceDir, "fake.png");
    NodeFS.writeFileSync(fakePng, "not actually a png");
    const envFile = NodePath.join(workspaceDir, ".env");
    NodeFS.writeFileSync(envFile, SAMPLE_PNG);

    const chatId = ThreadId.make("thread-invalid-1");
    const dispatched: Array<OrchestrationCommand> = [];

    return Effect.gen(function* () {
      yield* seedProjectAndThread({
        projectId: ProjectId.make("proj-invalid"),
        workspaceRoot: workspaceDir,
        threadId: chatId,
      });

      const svgRes = yield* displayImage({ path: svgPath }).pipe(Effect.exit);
      assert.equal(svgRes._tag, "Failure");

      const fakeRes = yield* displayImage({ path: fakePng }).pipe(Effect.exit);
      assert.equal(fakeRes._tag, "Failure");

      const missingRes = yield* displayImage({ path: "does-not-exist.png" }).pipe(Effect.exit);
      assert.equal(missingRes._tag, "Failure");

      const sensitiveRes = yield* displayImage({ path: envFile }).pipe(Effect.exit);
      assert.equal(sensitiveRes._tag, "Failure");

      const outsideRes = yield* displayImage({ path: "/etc/hosts" }).pipe(Effect.exit);
      assert.equal(outsideRes._tag, "Failure");

      assert.equal(dispatched.length, 0);
    }).pipe(
      Effect.provide(
        makeHarness({
          invocationThreadId: chatId,
          attachmentsDir,
          artifactsDir,
          scratchRootDir,
          dispatched,
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }),
      ),
    );
  });

  it.effect(
    "decider emits assistant thread.message-sent with turnId null and attachments preserved",
    () =>
      Effect.gen(function* () {
        const now = IsoDateTime.make("2026-12-17T00:00:00.000Z");
        const threadId = ThreadId.make("thread-decider-1");
        const readModel = {
          snapshotSequence: 1,
          updatedAt: now,
          projects: [],
          threads: [
            {
              id: threadId,
              projectId: ProjectId.make("proj-1"),
              title: "Chat",
              modelSelection: { provider: "codex" as const, model: "gpt-5" },
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
              branch: null,
              worktreePath: null,
              latestTurn: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              deletedAt: null,
              messages: [],
              proposedPlans: [],
              activities: [],
              checkpoints: [],
              session: null,
            },
          ],
        };
        const event = yield* decideOrchestrationCommand({
          readModel: readModel as never,
          command: {
            type: "thread.message.assistant.media.post",
            commandId: CommandId.make("cmd-media-1"),
            threadId,
            messageId: MessageId.make("agent-image:1"),
            text: "Inline preview",
            attachments: [
              {
                type: "image",
                id: "thread-decider-1-11111111-1111-4111-8111-111111111111",
                name: "Preview",
                mimeType: "image/png",
                sizeBytes: 64,
              },
            ],
            createdAt: now,
          },
        });
        const events = Array.isArray(event) ? event : [event];
        assert.equal(events.length, 1);
        const emitted = events[0]!;
        assert.equal(emitted.type, "thread.message-sent");
        if (emitted.type === "thread.message-sent") {
          assert.equal(emitted.payload.role, "assistant");
          assert.equal(emitted.payload.turnId, null);
          assert.equal(emitted.payload.streaming, false);
          assert.equal(emitted.payload.text, "Inline preview");
          assert.equal(emitted.payload.attachments?.length, 1);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "isolates cross-chat attachments, artifacts, and peer worktree scratch directories while allowing own-chat stores",
    () => {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-display-iso-"));
      const worktreeA = NodePath.join(tmpRoot, "wt-a");
      const worktreeB = NodePath.join(tmpRoot, "wt-b");
      const attachmentsDir = NodePath.join(tmpRoot, "attachments");
      const artifactsDir = NodePath.join(tmpRoot, "artifacts");
      const scratchRootDir = NodePath.join(tmpRoot, "scratch");
      NodeFS.mkdirSync(worktreeA, { recursive: true });
      NodeFS.mkdirSync(worktreeB, { recursive: true });
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });

      const chatA = ThreadId.make("thread-iso-a");
      const chatB = ThreadId.make("thread-iso-b");

      const attIdA = createAttachmentId(chatA)!;
      const attIdB = createAttachmentId(chatB)!;
      const ownAttPath = NodePath.join(attachmentsDir, `${attIdA}.png`);
      const foreignAttPath = NodePath.join(attachmentsDir, `${attIdB}.png`);
      NodeFS.writeFileSync(ownAttPath, SAMPLE_PNG);
      NodeFS.writeFileSync(foreignAttPath, SAMPLE_PNG);

      const ownArtDir = NodePath.join(artifactsDir, "art-owned-a", "revisions", "1");
      const foreignArtDir = NodePath.join(artifactsDir, "art-owned-b", "revisions", "1");
      NodeFS.mkdirSync(ownArtDir, { recursive: true });
      NodeFS.mkdirSync(foreignArtDir, { recursive: true });
      const ownArtPath = NodePath.join(ownArtDir, "preview.png");
      const foreignArtPath = NodePath.join(foreignArtDir, "secret.png");
      NodeFS.writeFileSync(ownArtPath, SAMPLE_PNG);
      NodeFS.writeFileSync(foreignArtPath, SAMPLE_PNG);

      const ownScratchDir = deriveWorktreeScratchDir(scratchRootDir, worktreeA);
      const foreignScratchDir = deriveWorktreeScratchDir(scratchRootDir, worktreeB);
      NodeFS.mkdirSync(ownScratchDir, { recursive: true });
      NodeFS.mkdirSync(foreignScratchDir, { recursive: true });
      const ownScratchPath = NodePath.join(ownScratchDir, "capture.png");
      const foreignScratchPath = NodePath.join(foreignScratchDir, "peer.png");
      NodeFS.writeFileSync(ownScratchPath, SAMPLE_PNG);
      NodeFS.writeFileSync(foreignScratchPath, SAMPLE_PNG);

      const dispatched: Array<OrchestrationCommand> = [];

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = IsoDateTime.make("2026-12-17T00:00:00.000Z");
        yield* seedProjectAndThread({
          projectId: ProjectId.make("proj-iso"),
          workspaceRoot: worktreeA,
          threadId: chatA,
          worktreePath: worktreeA,
        });
        yield* seedProjectAndThread({
          projectId: ProjectId.make("proj-iso"),
          workspaceRoot: worktreeB,
          threadId: chatB,
          worktreePath: worktreeB,
        });
        yield* sql`
          INSERT INTO thread_artifacts (
            artifact_id, thread_id, artifact_key, title, description, kind,
            current_revision, archived_at, created_at, updated_at
          ) VALUES
            ('art-owned-a', ${chatA}, 'k-a', 'A', NULL, 'image', 1, NULL, ${now}, ${now}),
            ('art-owned-b', ${chatB}, 'k-b', 'B', NULL, 'image', 1, NULL, ${now}, ${now})
        `;

        // Foreign attachment, artifact, and peer worktree scratch MUST be rejected.
        assert.equal(
          (yield* displayImage({ path: foreignAttPath }).pipe(Effect.exit))._tag,
          "Failure",
        );
        assert.equal(
          (yield* displayImage({ path: foreignArtPath }).pipe(Effect.exit))._tag,
          "Failure",
        );
        assert.equal(
          (yield* displayImage({ path: foreignScratchPath }).pipe(Effect.exit))._tag,
          "Failure",
        );
        assert.equal(dispatched.length, 0);

        // Target chat's own attachment, own artifact, and own worktree scratch MUST succeed.
        const okAtt = yield* displayImage({ path: ownAttPath });
        const okArt = yield* displayImage({ path: ownArtPath });
        const okScratch = yield* displayImage({ path: ownScratchPath });
        assert.equal(okAtt.chatId, chatA);
        assert.equal(okArt.chatId, chatA);
        assert.equal(okScratch.chatId, chatA);
        assert.equal(dispatched.length, 3);
      }).pipe(
        Effect.provide(
          makeHarness({
            invocationThreadId: chatA,
            attachmentsDir,
            artifactsDir,
            scratchRootDir,
            dispatched,
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
          }),
        ),
      );
    },
  );

  it.effect(
    "end-to-end makeSharedConversation lifecycle registers chats on lazy open and reopen and revokes on detach/stopAll",
    () => {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-display-e2e-"));
      const worktreeA = NodePath.join(tmpRoot, "wt-a");
      const worktreeB = NodePath.join(tmpRoot, "wt-b");
      const worktreeC = NodePath.join(tmpRoot, "wt-c");
      const attachmentsDir = NodePath.join(tmpRoot, "attachments");
      const artifactsDir = NodePath.join(tmpRoot, "artifacts");
      const scratchRootDir = NodePath.join(tmpRoot, "scratch");
      NodeFS.mkdirSync(worktreeA, { recursive: true });
      NodeFS.mkdirSync(worktreeB, { recursive: true });
      NodeFS.mkdirSync(worktreeC, { recursive: true });
      const imgA = NodePath.join(worktreeA, "a.png");
      const imgB = NodePath.join(worktreeB, "b.jpg");
      const imgC = NodePath.join(worktreeC, "c.png");
      NodeFS.writeFileSync(imgA, SAMPLE_PNG);
      NodeFS.writeFileSync(imgB, SAMPLE_JPEG);
      NodeFS.writeFileSync(imgC, SAMPLE_PNG);

      const chatA = ThreadId.make("e2e-chat-a");
      const chatB = ThreadId.make("e2e-chat-b");
      const chatC = ThreadId.make("e2e-chat-c");
      const startedHosts: Array<ThreadId> = [];
      const dispatched: Array<OrchestrationCommand> = [];

      return Effect.scoped(
        Effect.gen(function* () {
          const incoming = yield* Queue.unbounded<ProviderRuntimeEvent>();
          const codexProvider = ProviderDriverKind.make("codex");
          let turnCounter = 0;
          const nativeAdapter: ProviderAdapterShape<never> = {
            provider: codexProvider,
            capabilities: {
              sessionModelSwitch: "in-session",
              liveSteering: "native",
            },
            startSession: (input) =>
              Effect.sync(() => {
                startedHosts.push(input.threadId);
                return {
                  provider: codexProvider,
                  status: "ready",
                  runtimeMode: input.runtimeMode,
                  threadId: input.threadId,
                  createdAt: "2026-12-17T00:00:00.000Z",
                  updatedAt: "2026-12-17T00:00:00.000Z",
                };
              }),
            sendTurn: (input) =>
              Effect.sync(() => ({
                threadId: input.threadId,
                turnId: TurnId.make(`native-turn-${++turnCounter}`),
              })),
            interruptTurn: () => Effect.void,
            respondToRequest: () => Effect.void,
            respondToUserInput: () => Effect.void,
            stopSession: () => Effect.void,
            listSessions: () => Effect.succeed([]),
            hasSession: () => Effect.succeed(false),
            readThread: () => Effect.succeed({ threadId: chatA, turns: [] }),
            rollbackThread: () => Effect.succeed({ threadId: chatA, turns: [] }),
            stopAll: () => Effect.void,
            streamEvents: Stream.fromQueue(incoming),
          };

          const codexInstanceId = ProviderInstanceId.make("codex");
          const shared = yield* makeSharedConversation(
            nativeAdapter,
            codexInstanceId,
            tmpRoot,
            Effect.succeed(true),
          );

          yield* seedProjectAndThread({
            projectId: ProjectId.make("proj-e2e"),
            workspaceRoot: worktreeA,
            threadId: chatA,
            worktreePath: worktreeA,
          });
          yield* seedProjectAndThread({
            projectId: ProjectId.make("proj-e2e"),
            workspaceRoot: worktreeB,
            threadId: chatB,
            worktreePath: worktreeB,
          });
          yield* seedProjectAndThread({
            projectId: ProjectId.make("proj-e2e"),
            workspaceRoot: worktreeC,
            threadId: chatC,
            worktreePath: worktreeC,
          });

          const invokeOnHost = (hostId: ThreadId, input: Parameters<typeof displayImage>[0]) =>
            displayImage(input).pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, {
                environmentId: "env-test" as never,
                threadId: hostId,
                providerSessionId: "sess-e2e",
                providerInstanceId: codexInstanceId,
                capabilities: new Set<McpInvocationContext.McpCapability>(),
                issuedAt: 0,
              }),
            );

          // Attach both chatA and chatB onto the shared host.
          yield* shared.startSession({
            threadId: chatA,
            provider: codexProvider,
            cwd: worktreeA,
            runtimeMode: "full-access",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
          });
          yield* shared.startSession({
            threadId: chatB,
            provider: codexProvider,
            cwd: worktreeB,
            runtimeMode: "full-access",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
          });
          assert.equal(startedHosts.length, 1);
          const host1 = startedHosts[0]!;

          // Send a turn on chatA and verify BOTH chatA and chatB work on host1.
          yield* shared.sendTurn({
            threadId: chatA,
            input: "Show preview",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
          });

          const turnB = yield* shared.sendTurn({
            threadId: chatB,
            input: "Draw a logo",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
          });
          const progress = (id: ThreadId) =>
            getSharedRequestContext(id)?.receipts.find((r) => r.kind === "visual_progress")
              ?.receiptId;
          assert.equal(
            (yield* invokeOnHost(host1, { chatId: chatA, path: imgB }).pipe(Effect.exit))._tag,
            "Failure",
          );
          assert.equal(
            (yield* invokeOnHost(chatB, { chatId: chatA, path: imgA }).pipe(Effect.exit))._tag,
            "Failure",
          );
          assert.isUndefined(progress(chatA));
          assert.isUndefined(progress(chatB));
          const resA = yield* invokeOnHost(host1, { chatId: chatA, path: imgA, caption: "A" });
          assert.equal(progress(chatA), resA.messageId);
          assert.isUndefined(progress(chatB));
          const failed = yield* invokeOnHost(chatB, { path: imgB }).pipe(
            Effect.provideService(OrchestrationEngineService, {
              dispatch: () => Effect.fail({ _tag: "DispatchRejected" } as const),
            } as never),
            Effect.exit,
          );
          assert.equal(failed._tag, "Failure");
          assert.equal(progress(chatB), "observed");
          const resB = yield* invokeOnHost(chatB, { path: imgB, caption: "B" });
          assert.equal(progress(chatB), resB.messageId);
          assert.equal(getSharedRequestContext(chatB)?.requestId, turnB.turnId);
          assert.equal(progress(chatA), resA.messageId);
          assert.equal(resA.chatId, chatA);
          assert.equal(resB.chatId, chatB);
          assert.equal(dispatched.length, 2);

          // Unattached chatC must be rejected (no sibling leak).
          assert.equal(
            (yield* invokeOnHost(host1, { chatId: chatC, path: imgC }).pipe(Effect.exit))._tag,
            "Failure",
          );

          // Switching model selection via startSession reopens a replacement host2; host1 is cleared and open() syncs both chatA and non-restarted chatB onto host2.
          yield* shared.startSession({
            threadId: chatA,
            provider: codexProvider,
            cwd: worktreeA,
            runtimeMode: "full-access",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5-mini" },
          });
          assert.equal(startedHosts.length, 2);
          const host2 = startedHosts[1]!;

          assert.equal(
            (yield* invokeOnHost(host1, { chatId: chatA, path: imgA }).pipe(Effect.exit))._tag,
            "Failure",
          );
          const resB2 = yield* invokeOnHost(host2, { chatId: chatB, path: imgB });
          assert.equal(resB2.chatId, chatB);

          // Detaching chatA revokes only chatA while chatB remains valid on host2.
          yield* shared.stopSession(chatA);
          assert.equal(
            (yield* invokeOnHost(host2, { chatId: chatA, path: imgA }).pipe(Effect.exit))._tag,
            "Failure",
          );
          const resB3 = yield* invokeOnHost(host2, { chatId: chatB, path: imgB });
          assert.equal(resB3.chatId, chatB);

          // stopAll clears remaining host ownership.
          yield* shared.stopAll();
          assert.equal(
            (yield* invokeOnHost(host2, { chatId: chatB, path: imgB }).pipe(Effect.exit))._tag,
            "Failure",
          );
        }),
      ).pipe(
        Effect.provide(
          makeHarness({
            invocationThreadId: chatA,
            attachmentsDir,
            artifactsDir,
            scratchRootDir,
            dispatched,
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            for (const hostId of startedHosts) clearSharedHost(hostId);
            NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
          }),
        ),
      );
    },
  );

  it.effect(
    "uses content-addressed IDs, preserves pre-existing files on failed re-display, and authorizes thread-generated external paths",
    () => {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-display-dedup-"));
      const workspaceDir = NodePath.join(tmpRoot, "workspace");
      const attachmentsDir = NodePath.join(tmpRoot, "attachments");
      const artifactsDir = NodePath.join(tmpRoot, "artifacts");
      const scratchRootDir = NodePath.join(tmpRoot, "scratch");
      // External directory outside workspace/scratch/tmpdir (mimics ~/.codex/generated_images).
      const ignoredScratchDir = NodePath.join(process.cwd(), ".solla-cache");
      NodeFS.mkdirSync(ignoredScratchDir, { recursive: true });
      const externalDir = NodeFS.mkdtempSync(NodePath.join(ignoredScratchDir, "display-ext-test-"));
      NodeFS.mkdirSync(workspaceDir, { recursive: true });
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      const workImg = NodePath.join(workspaceDir, "existing.png");
      const externalGenImg = NodePath.join(externalDir, "generated.png");
      const externalOtherImg = NodePath.join(externalDir, "other.png");
      NodeFS.writeFileSync(workImg, SAMPLE_PNG);
      NodeFS.writeFileSync(externalGenImg, SAMPLE_JPEG);
      NodeFS.writeFileSync(externalOtherImg, SAMPLE_WEBP);

      const chatId = ThreadId.make("vibe-item:item-1:11111111");
      const foreignChatId = ThreadId.make("vibe-item:item-2:22222222");
      const dispatched: Array<OrchestrationCommand> = [];

      return Effect.gen(function* () {
        yield* seedProjectAndThread({
          projectId: ProjectId.make("proj-dedup"),
          workspaceRoot: workspaceDir,
          threadId: chatId,
        });
        yield* seedProjectAndThread({
          projectId: ProjectId.make("proj-dedup"),
          workspaceRoot: workspaceDir,
          threadId: foreignChatId,
        });

        // 1) Content-addressed ID matches createContentAttachmentId.
        const expectedPngId = createContentAttachmentId(chatId, SAMPLE_PNG)!;
        const first = yield* displayImage({ path: "existing.png", caption: "First show" });
        assert.equal(first.attachmentId, expectedPngId);
        const pngFile = NodePath.join(attachmentsDir, `${expectedPngId}.png`);
        assert.isTrue(NodeFS.existsSync(pngFile));

        // 2) Failed re-display of an already-persisted content-addressed file MUST NOT delete it.
        const failedRedisplay = yield* displayImage({
          path: "existing.png",
          caption: "Retry",
        }).pipe(
          Effect.provideService(OrchestrationEngineService, {
            dispatch: () => Effect.fail({ _tag: "DispatchRejected" } as const),
          } as never),
          Effect.exit,
        );
        assert.equal(failedRedisplay._tag, "Failure");
        assert.isTrue(NodeFS.existsSync(pngFile));

        // A copy cut short by a crash is repaired by the next display.
        NodeFS.writeFileSync(pngFile, SAMPLE_PNG.slice(0, 20));
        yield* displayImage({ path: "existing.png", caption: "Repair" });
        assert.deepEqual(new Uint8Array(NodeFS.readFileSync(pngFile)), SAMPLE_PNG);

        // 3) External path is rejected without a persisted tool.completed authorization on this thread.
        const deniedBefore = yield* displayImage({ path: externalGenImg }).pipe(Effect.exit);
        assert.equal(deniedBefore._tag, "Failure");

        // Record a foreign thread's imageGeneration activity: must still be rejected for chatId.
        const sql = yield* SqlClient.SqlClient;
        const genPayload = yield* encodeUnknownJson({
          itemType: "image_view",
          title: "Image view",
          data: {
            item: {
              id: "ig-1",
              type: "imageGeneration",
              savedPath: externalGenImg,
            },
          },
        });
        yield* sql`
          INSERT INTO projection_thread_activities
            (activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at)
          VALUES
            ('act-foreign', ${foreignChatId}, 'tool', 'tool.completed', 'Image view', ${genPayload}, 1, '2026-12-21T00:00:00.000Z')
        `;
        const deniedForeign = yield* displayImage({ path: externalGenImg }).pipe(Effect.exit);
        assert.equal(deniedForeign._tag, "Failure");

        // Record chatId's own imageGeneration activity -> exact generated path is now allowed,
        // while a sibling external file remains rejected.
        yield* sql`
          INSERT INTO projection_thread_activities
            (activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at)
          VALUES
            ('act-own', ${chatId}, 'tool', 'tool.completed', 'Image view', ${genPayload}, 2, '2026-12-21T00:00:01.000Z')
        `;
        // Generating stores the image; displaying it afterwards reuses that one file and ID.
        const generated = yield* storeSnapshotImages({
          activity: {
            payload: {
              itemType: "image_view",
              title: "Image view",
              data: { item: { id: "ig-1", type: "imageGeneration", savedPath: externalGenImg } },
            },
          },
          threadId: chatId,
          attachmentsDir,
        });
        const filesAfterGenerate = NodeFS.readdirSync(attachmentsDir).toSorted();
        const allowed = yield* displayImage({ path: externalGenImg, caption: "Generated mockup" });
        assert.equal(toolResultImageAttachmentId(generated.payload), allowed.attachmentId);
        assert.deepEqual(NodeFS.readdirSync(attachmentsDir).toSorted(), filesAfterGenerate);
        assert.equal(allowed.attachmentId, createContentAttachmentId(chatId, SAMPLE_JPEG));
        assert.equal(allowed.mimeType, "image/jpeg");

        const deniedSibling = yield* displayImage({ path: externalOtherImg }).pipe(Effect.exit);
        assert.equal(deniedSibling._tag, "Failure");

        // Later work in a long chat does not hide the file: every row here shares a
        // timestamp, so pages must also continue correctly within one instant.
        const addLaterRows = (from: number, to: number) => sql`
          WITH RECURSIVE later(n) AS (
            SELECT ${from} UNION ALL SELECT n + 1 FROM later WHERE n < ${to}
          )
          INSERT INTO projection_thread_activities
            (activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at)
          SELECT printf('later-%05d', n), ${chatId}, 'tool', 'tool.completed', 'Ran a command',
            '{"itemType":"command_execution"}', n + 10, '2026-12-21T00:00:02.000Z'
          FROM later
        `;
        yield* addLaterRows(1, 4_950);
        const afterMoreWork = yield* displayImage({ path: externalGenImg });
        assert.equal(afterMoreWork.attachmentId, allowed.attachmentId);

        // The search is bounded, so a file from far earlier is refused.
        yield* addLaterRows(4_951, 5_100);
        const tooOld = yield* displayImage({ path: externalGenImg }).pipe(Effect.exit);
        assert.equal(tooOld._tag, "Failure");
      }).pipe(
        Effect.provide(
          makeHarness({
            invocationThreadId: chatId,
            attachmentsDir,
            artifactsDir,
            scratchRootDir,
            dispatched,
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
            NodeFS.rmSync(externalDir, { recursive: true, force: true });
          }),
        ),
      );
    },
  );

  it.effect("keeps the stored image name within its limit without shortening the caption", () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-display-name-"));
    const workspaceDir = NodePath.join(tmpRoot, "workspace");
    NodeFS.mkdirSync(workspaceDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(workspaceDir, "preview.png"), SAMPLE_PNG);

    const chatId = ThreadId.make("thread-long-names");
    const dispatched: Array<OrchestrationCommand> = [];
    const cases = [
      { caption: "c".repeat(255), name: "c".repeat(255) },
      { caption: "c".repeat(256), name: "c".repeat(255) },
      { caption: "c".repeat(1_000), name: "c".repeat(255) },
      { caption: "Short caption", alt: "a".repeat(300), name: "a".repeat(255) },
      // The limit falls inside the emoji, which must go as a whole.
      { caption: `${"c".repeat(254)}🎨`, name: "c".repeat(254) },
      // The limit falls just after a space.
      { caption: `${"c".repeat(254)} layout`, name: "c".repeat(254) },
    ];

    return Effect.gen(function* () {
      yield* seedProjectAndThread({
        projectId: ProjectId.make("proj-long-names"),
        workspaceRoot: workspaceDir,
        threadId: chatId,
      });

      for (const { name, ...input } of cases) {
        yield* displayImage({ path: "preview.png", ...input });
        const cmd = dispatched.at(-1);
        assert(cmd?.type === "thread.message.assistant.media.post");
        assert.equal(cmd.text, input.caption);
        const image = cmd.attachments[0];
        // The event store refuses a post whose attachment does not decode.
        yield* decodeStoredImage(image);
        assert.equal(image?.name, name);
        assert.isTrue(image?.name.isWellFormed());
      }
      assert.equal(dispatched.length, cases.length);
    }).pipe(
      Effect.provide(
        makeHarness({
          invocationThreadId: chatId,
          attachmentsDir: NodePath.join(tmpRoot, "attachments"),
          artifactsDir: NodePath.join(tmpRoot, "artifacts"),
          scratchRootDir: NodePath.join(tmpRoot, "scratch"),
          dispatched,
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }),
      ),
    );
  });
});
