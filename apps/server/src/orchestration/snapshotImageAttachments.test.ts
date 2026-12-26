// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { createContentAttachmentId } from "../attachmentStore.ts";
import { externalizeSnapshotImages, storeSnapshotImages } from "./snapshotImageAttachments.ts";

const jpeg = "/9j/2Q==";
const codexSnapshot = {
  itemType: "mcp_tool_call",
  title: "t3-code · preview_snapshot",
  data: {
    item: {
      server: "t3-code",
      tool: "preview_snapshot",
      result: {
        content: [
          { type: "text", text: '{"url":"https://example.com"}' },
          { type: "image", data: jpeg, mimeType: "image/jpeg" },
        ],
      },
    },
  },
};

describe("externalizeSnapshotImages", () => {
  it("moves a Codex snapshot's picture into a file named by its bytes", () => {
    const moved = externalizeSnapshotImages({
      payload: codexSnapshot,
      threadId: "Thread-1",
    });
    assert.isNotNull(moved);
    const [file] = moved!.files;
    assert.match(file!.relativePath, /^thread-1-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jpg$/u);
    assert.deepEqual([...file!.bytes], [0xff, 0xd8, 0xff, 0xd9]);
    const content = (moved!.payload as typeof codexSnapshot).data.item.result.content;
    // The text the client reads stays; the picture becomes a reference.
    assert.deepEqual(content[0], codexSnapshot.data.item.result.content[0]);
    assert.deepEqual(content[1] as unknown, {
      type: "image",
      mimeType: "image/jpeg",
      attachmentId: file!.relativePath.replace(/\.jpg$/u, ""),
    });
  });

  it("moves Claude's tool_result picture the same way", () => {
    const moved = externalizeSnapshotImages({
      payload: {
        itemType: "mcp_tool_call",
        data: {
          toolName: "mcp__t3-code__preview_snapshot",
          result: {
            type: "tool_result",
            content: [
              { type: "image", source: { type: "base64", media_type: "image/jpeg", data: jpeg } },
            ],
          },
        },
      },
      threadId: "thread-1",
    });
    assert.equal(moved?.files.length, 1);
    assert.deepInclude(
      (moved!.payload as { data: { result: { content: unknown[] } } }).data.result
        .content[0] as object,
      { type: "image", mimeType: "image/jpeg" },
    );
  });

  it("moves the picture a Read tool returned, so a cap cannot cut it", () => {
    const moved = externalizeSnapshotImages({
      payload: {
        itemType: "dynamic_tool_call",
        data: {
          toolName: "Read",
          input: { file_path: "/tmp/shot.jpg" },
          result: {
            type: "tool_result",
            content: [
              { type: "image", source: { type: "base64", media_type: "image/jpeg", data: jpeg } },
            ],
          },
        },
      },
      threadId: "thread-1",
    });
    assert.equal(moved?.files.length, 1);
  });

  it("leaves a result without an image alone", () => {
    assert.isNull(
      externalizeSnapshotImages({
        payload: {
          ...codexSnapshot,
          title: "t3-code · vm_computer",
          data: { item: { tool: "x", result: { content: [{ type: "text", text: "ok" }] } } },
        },
        threadId: "thread-1",
      }),
    );
  });
});

it.effect("stores the picture once and hands back the activity that references it", () =>
  Effect.gen(function* () {
    const attachmentsDir = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "snapshot-images-")),
    );
    const activity = { summary: "t3-code · preview_snapshot", payload: codexSnapshot };
    const first = yield* storeSnapshotImages({ activity, threadId: "thread-1", attachmentsDir });
    // The completed row repeats the updated row's picture: same file, no error.
    const second = yield* storeSnapshotImages({ activity, threadId: "thread-1", attachmentsDir });
    assert.deepEqual(first, second);
    const files = yield* Effect.promise(() => NodeFSP.readdir(attachmentsDir));
    assert.equal(files.length, 1);
    const bytes = yield* Effect.promise(() =>
      NodeFSP.readFile(NodePath.join(attachmentsDir, files[0]!)),
    );
    assert.deepEqual([...bytes], [0xff, 0xd8, 0xff, 0xd9]);
    yield* Effect.promise(() => NodeFSP.rm(attachmentsDir, { recursive: true, force: true }));
  }),
);

it.effect("snapshots path-only Read image rows from disk so previews survive file deletion", () =>
  Effect.gen(function* () {
    const tempDir = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "snapshot-read-image-")),
    );
    const attachmentsDir = NodePath.join(tempDir, "attachments");
    const imagePath = NodePath.join(tempDir, "scene_plan.png");
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    yield* Effect.promise(() => NodeFSP.writeFile(imagePath, pngBytes));

    const activity = {
      summary: "Read image",
      payload: {
        itemType: "image_view",
        title: "Read image",
        detail: "Showing binary file of type image/png",
        data: {
          name: "read_file",
          arguments: { Path: imagePath },
          output: "Showing binary file of type image/png",
          kind: "read",
          path: imagePath,
        },
      },
    };
    const stored = yield* storeSnapshotImages({ activity, threadId: "thread-1", attachmentsDir });
    const result = (
      stored.payload as {
        readonly data: {
          readonly result?: {
            readonly content?: ReadonlyArray<{
              readonly type: string;
              readonly mimeType: string;
              readonly attachmentId: string;
            }>;
          };
        };
      }
    ).data.result;
    assert.equal(result?.content?.length, 1);
    const block = result!.content![0]!;
    assert.equal(block.type, "image");
    assert.equal(block.mimeType, "image/png");
    assert.match(block.attachmentId, /^thread-1-/u);

    const storedBytes = yield* Effect.promise(() =>
      NodeFSP.readFile(NodePath.join(attachmentsDir, `${block.attachmentId}.png`)),
    );
    assert.deepEqual([...storedBytes], [...pngBytes]);

    // Missing files leave the activity untouched without failing.
    const missingPath = NodePath.join(tempDir, "missing.png");
    const missing = yield* storeSnapshotImages({
      activity: {
        ...activity,
        payload: {
          ...activity.payload,
          data: {
            ...activity.payload.data,
            arguments: { Path: missingPath },
            path: missingPath,
          },
        },
      },
      threadId: "thread-1",
      attachmentsDir,
    });
    assert.isUndefined(
      (missing.payload as { readonly data: { readonly result?: unknown } }).data.result,
    );

    yield* Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true }));
  }),
);

it.effect("does not copy the file of a Claude Read that has not returned its picture", () =>
  Effect.gen(function* () {
    const tempDir = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "snapshot-claude-read-")),
    );
    const attachmentsDir = NodePath.join(tempDir, "attachments");
    const imagePath = NodePath.join(tempDir, "side.png");
    yield* Effect.promise(() =>
      NodeFSP.writeFile(imagePath, new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
    );

    // The call may still be waiting for approval, or be declined.
    const activity = {
      summary: "Tool call",
      payload: {
        itemType: "dynamic_tool_call",
        title: "Tool call",
        data: { toolName: "Read", input: { file_path: imagePath } },
      },
    };
    const stored = yield* storeSnapshotImages({ activity, threadId: "thread-1", attachmentsDir });
    assert.strictEqual(stored, activity);
    assert.deepEqual(yield* Effect.promise(() => NodeFSP.readdir(tempDir)), ["side.png"]);

    yield* Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true }));
  }),
);

it.effect(
  "snapshots relative paths via workspaceRoot and Codex imageGeneration items (disk and base64 fallback) using shared content IDs",
  () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "snapshot-gen-image-")),
      );
      const workspaceRoot = NodePath.join(tempDir, "repo");
      const attachmentsDir = NodePath.join(tempDir, "attachments");
      yield* Effect.promise(() => NodeFSP.mkdir(workspaceRoot, { recursive: true }));

      // Minimal valid 1x1 PNG (>12 bytes so magic-byte sniffing recognizes image/png).
      const pngBytes = Uint8Array.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
        0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
      ]);
      const expectedId = createContentAttachmentId("thread-1", pngBytes)!;
      const relativePng = "captures/generated.png";
      yield* Effect.promise(() =>
        NodeFSP.mkdir(NodePath.join(workspaceRoot, "captures"), { recursive: true }),
      );
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(workspaceRoot, relativePng), pngBytes),
      );

      // 1) Relative path resolved via workspaceRoot + Codex imageGeneration strips inline base64 result.
      const diskGen = yield* storeSnapshotImages({
        activity: {
          summary: "Image view",
          payload: {
            itemType: "image_view",
            title: "Image view",
            data: {
              item: {
                id: "ig-1",
                type: "imageGeneration",
                status: "completed",
                savedPath: relativePng,
                result: Buffer.from(pngBytes).toString("base64"),
              },
            },
          },
        },
        threadId: "thread-1",
        attachmentsDir,
        workspaceRoot,
      });
      const diskPayload = diskGen.payload as {
        readonly data: {
          readonly item: Record<string, unknown>;
          readonly result?: { readonly content?: ReadonlyArray<{ readonly attachmentId: string }> };
        };
      };
      assert.equal(diskPayload.data.result?.content?.[0]?.attachmentId, expectedId);
      assert.isUndefined(diskPayload.data.item.result);
      assert.equal(diskPayload.data.item.savedPath, relativePng);

      // 2) Missing savedPath falls back to decoding raw base64 result and clears it from payload.
      const base64Only = yield* storeSnapshotImages({
        activity: {
          summary: "Image view",
          payload: {
            itemType: "image_view",
            title: "Image view",
            data: {
              item: {
                id: "ig-2",
                type: "imageGeneration",
                status: "completed",
                result: Buffer.from(pngBytes).toString("base64"),
              },
            },
          },
        },
        threadId: "thread-1",
        attachmentsDir,
      });
      const base64Payload = base64Only.payload as {
        readonly data: {
          readonly item: Record<string, unknown>;
          readonly result?: {
            readonly content?: ReadonlyArray<{
              readonly type: string;
              readonly mimeType: string;
              readonly attachmentId: string;
            }>;
          };
        };
      };
      assert.deepEqual(base64Payload.data.result?.content?.[0], {
        type: "image",
        mimeType: "image/png",
        attachmentId: expectedId,
      });
      assert.isUndefined(base64Payload.data.item.result);

      yield* Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true }));
    }),
);
