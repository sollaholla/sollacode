import type { OrchestrationThreadActivity } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { readImageToolOutputPath, toolResultImageAttachmentId } from "@t3tools/shared/filePreview";
import { extractToolChangeDiff } from "@t3tools/shared/toolChangeDiff";
import { activityAuthorizesExternalImagePath } from "../assets/ThreadAssetAuthorization.ts";

import {
  MCP_RESULT_STRING_MAX_CHARS,
  projectActivityPayload,
} from "./ActivityPayloadProjection.ts";

const mcpActivity = (item: Record<string, unknown>): OrchestrationThreadActivity =>
  ({
    id: "activity-1",
    tone: "tool",
    kind: "tool.completed",
    summary: "MCP tool call complete",
    turnId: "turn-1",
    createdAt: "2026-09-30T00:00:00.000Z",
    payload: { itemType: "mcp_tool_call", data: { toolCallId: "call-1", item } },
  }) as unknown as OrchestrationThreadActivity;

const itemOf = (activity: OrchestrationThreadActivity) =>
  ((activity.payload as { data: { item: Record<string, unknown> } }).data.item ?? {}) as Record<
    string,
    unknown
  >;

describe("projectActivityPayload for image previews", () => {
  const path = "/workspace/agents/project/evidence/native-capture/eye-forward-00.png";

  it.each([
    { item: { type: "imageView", path } },
    { item: { type: "imageGeneration", savedPath: path } },
    { toolName: "ReadImage", params: path },
  ])("keeps the full viewed image available after projection: %j", (data) => {
    const activity = {
      ...mcpActivity({}),
      summary: "Image view",
      payload: {
        itemType: "image_view",
        title: "Image view",
        detail: path.slice(0, 40) + "...",
        data,
      },
    };
    const projected = projectActivityPayload(activity);
    expect(readImageToolOutputPath(projected.payload)).toBe(path);
    expect(readImageToolOutputPath(projectActivityPayload(projected).payload)).toBe(path);
    expect(activityAuthorizesExternalImagePath(activity, path)).toBe(true);
    expect(activityAuthorizesExternalImagePath(projected, path)).toBe(true);
    expect(activityAuthorizesExternalImagePath(projected, "/workspace/unrelated.png")).toBe(false);
  });

  it.each([
    {
      name: "raw pre-normalizer Antigravity read",
      payload: {
        itemType: "dynamic_tool_call",
        title: "read_file",
        data: { name: "read_file", arguments: { Path: path } },
      },
    },
    {
      name: "stored Antigravity Read file row",
      payload: {
        itemType: "dynamic_tool_call",
        title: "Read file",
        data: { name: "read_file", arguments: { Path: path }, kind: "read", path },
      },
    },
  ])("projects historical $name rows into inline image views", ({ payload }) => {
    const activity = {
      ...mcpActivity({}),
      summary: "Read file",
      payload,
    };
    const projected = projectActivityPayload(activity);
    expect(projected.payload).toMatchObject({
      itemType: "image_view",
      title: "Read image",
      data: { kind: "read", path },
    });
    expect(readImageToolOutputPath(projected.payload)).toBe(path);
    expect(readImageToolOutputPath(projectActivityPayload(projected).payload)).toBe(path);
    expect(activityAuthorizesExternalImagePath(activity, path)).toBe(true);
    expect(activityAuthorizesExternalImagePath(projected, path)).toBe(true);
    expect(activityAuthorizesExternalImagePath(projected, "/workspace/unrelated.png")).toBe(false);
  });
});

describe("projectActivityPayload for a Claude Read of a picture with a long path", () => {
  const path = `/Users/me/${"nested-folder/".repeat(14)}side.png`;
  const invocation = `Read: ${JSON.stringify({ file_path: path })}`;
  // The stored row keeps at most 180 characters of detail, which cuts this path.
  const detail = `${invocation.slice(0, 177)}...`;
  const image = { type: "image", mimeType: "image/png", attachmentId: "thread-1-side" };
  const readActivity = (toolName: string): OrchestrationThreadActivity =>
    ({
      ...mcpActivity({}),
      summary: "Tool call",
      payload: {
        itemType: "dynamic_tool_call",
        title: "Tool call",
        detail,
        data: {
          toolName,
          input: { file_path: path },
          result: { tool_use_id: "toolu_1", type: "tool_result", content: [image] },
        },
      },
    }) as unknown as OrchestrationThreadActivity;

  it("sends clients the full path and the stored picture", () => {
    expect(detail).not.toContain("side.png");
    const projected = projectActivityPayload(readActivity("Read"));
    expect(projected.payload).toMatchObject({
      itemType: "image_view",
      title: "Read image",
      data: { kind: "read", path, result: { content: [image] } },
    });
    const { data } = projected.payload as { data: Record<string, unknown> };
    expect(data.fileChangeDiff).toBeUndefined();
    expect(projectActivityPayload(projected).payload).toEqual(projected.payload);
  });

  it("lets a client open that exact file and no other", () => {
    const activity = readActivity("Read");
    for (const row of [activity, projectActivityPayload(activity)]) {
      expect(activityAuthorizesExternalImagePath(row, path)).toBe(true);
      expect(activityAuthorizesExternalImagePath(row, path.replace("side.png", "other.png"))).toBe(
        false,
      );
    }
  });

  it.each(["Write", "Edit"])("does not turn a %s of the same path into an image row", (tool) => {
    const activity = readActivity(tool);
    const projected = projectActivityPayload(activity);
    expect(projected.payload).toMatchObject({ itemType: "dynamic_tool_call", title: "Tool call" });
    expect(readImageToolOutputPath(projected.payload)).toBeNull();
    expect(activityAuthorizesExternalImagePath(activity, path)).toBe(false);
  });
});

describe("projectActivityPayload for a read picture", () => {
  // A Claude Read of a picture, as stored once the host has saved the bytes.
  const readActivity = (content: unknown[]) =>
    ({
      ...mcpActivity({}),
      summary: "Tool call",
      payload: {
        itemType: "dynamic_tool_call",
        title: "Tool call",
        detail: 'Read: {"file_path":"D:\\\\Work\\\\shots\\\\ship.png"}',
        data: {
          toolName: "Read",
          input: { file_path: "D:\\Work\\shots\\ship.png" },
          result: { tool_use_id: "toolu_1", type: "tool_result", content },
        },
      },
    }) as unknown as OrchestrationThreadActivity;

  it("keeps the stored copy clients show before trying the file", () => {
    const projected = projectActivityPayload(
      readActivity([
        { type: "text", text: "a long tool text the client never reads" },
        { type: "image", mimeType: "image/png", attachmentId: "thread-1-picture-1" },
      ]),
    );
    expect(toolResultImageAttachmentId(projected.payload)).toBe("thread-1-picture-1");
    expect((projected.payload as { data: { result: unknown } }).data.result).toEqual({
      content: [{ type: "image", mimeType: "image/png", attachmentId: "thread-1-picture-1" }],
    });
  });

  it("still drops a result with no stored picture", () => {
    const projected = projectActivityPayload(
      readActivity([{ type: "image", source: { type: "base64", data: "AAAA" } }]),
    );
    expect((projected.payload as { data: Record<string, unknown> }).data.result).toBeUndefined();
  });
});

describe("projectActivityPayload for MCP tool calls", () => {
  it("drops structuredContent when content already carries the same result", () => {
    const projected = projectActivityPayload(
      mcpActivity({
        server: "t3-code",
        tool: "preview_status",
        result: {
          content: [{ type: "text", text: '{"url":"https://example.com"}' }],
          structuredContent: { url: "https://example.com" },
        },
      }),
    );
    expect(itemOf(projected).result).toEqual({
      content: [{ type: "text", text: '{"url":"https://example.com"}' }],
    });
  });

  it("keeps structuredContent when there is no content to stand in for it", () => {
    const result = { structuredContent: { ok: true } };
    const activity = mcpActivity({ server: "s", tool: "t", result });
    expect(projectActivityPayload(activity)).toBe(activity);
  });

  it("cuts long result text and says how much was left out", () => {
    const text = "x".repeat(MCP_RESULT_STRING_MAX_CHARS + 500);
    const projected = projectActivityPayload(
      mcpActivity({ server: "s", tool: "t", result: { content: [{ type: "text", text }] } }),
    );
    const [block] = (itemOf(projected).result as { content: Array<{ text: string }> }).content;
    expect(block!.text.startsWith("x".repeat(MCP_RESULT_STRING_MAX_CHARS))).toBe(true);
    expect(block!.text).toContain("500 more characters not shown");
    expect(block!.text.length).toBeLessThan(MCP_RESULT_STRING_MAX_CHARS + 60);
  });

  it("does not split a surrogate pair at the cut", () => {
    const text = `${"a".repeat(MCP_RESULT_STRING_MAX_CHARS - 1)}😀${"b".repeat(50)}`;
    const projected = projectActivityPayload(
      mcpActivity({ server: "s", tool: "t", result: { content: [{ type: "text", text }] } }),
    );
    const [block] = (itemOf(projected).result as { content: Array<{ text: string }> }).content;
    expect(block!.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/u);
  });

  it("leaves image data, arguments, and short results exactly as sent", () => {
    const base64 = "A".repeat(MCP_RESULT_STRING_MAX_CHARS * 3);
    const longCode = "tab.goto('x');".repeat(1_500);
    const activity = mcpActivity({
      server: "node_repl",
      tool: "js",
      arguments: { code: longCode, title: "Open page" },
      result: { content: [{ type: "image", mimeType: "image/png", data: base64 }] },
    });
    const projected = projectActivityPayload(activity);
    expect(projected).toBe(activity);
    expect(itemOf(projected).arguments).toEqual({ code: longCode, title: "Open page" });
  });

  it("returns the same activity when there is nothing to trim", () => {
    const activity = mcpActivity({
      server: "t3-code",
      tool: "preview_click",
      result: { content: [{ type: "text", text: "ok" }] },
    });
    expect(projectActivityPayload(activity)).toBe(activity);
  });

  it("does not change what the shared control detection reads", () => {
    const projected = projectActivityPayload(
      mcpActivity({
        server: "t3-code",
        tool: "preview_navigate",
        arguments: { url: "https://example.com" },
        status: "completed",
        result: {
          content: [{ type: "text", text: "y".repeat(20_000) }],
          structuredContent: { big: "z".repeat(20_000) },
        },
      }),
    );
    const item = itemOf(projected);
    expect(item.server).toBe("t3-code");
    expect(item.tool).toBe("preview_navigate");
    expect(item.arguments).toEqual({ url: "https://example.com" });
    expect(item.status).toBe("completed");
  });
});

describe("projectActivityPayload for file_change diffs", () => {
  it("preserves compact bounded diffs and exact line counts for Antigravity edit_file and stays idempotent", () => {
    const oldBody = Array.from({ length: 1_200 }, (_, i) => `old_call_${i}();`).join("\n");
    const newBody = Array.from({ length: 1_800 }, (_, i) => `new_call_${i}();`).join("\n");
    const activity = {
      ...mcpActivity({}),
      summary: "Edit file",
      payload: {
        itemType: "file_change",
        title: "Edit file",
        data: {
          toolCallId: "call-edit-1",
          name: "edit_file",
          kind: "edit",
          arguments: {
            Path: "/Users/me/repo/crates/core/src/actions.rs",
            Target: `${oldBody}\n`,
            Replacement: `${newBody}\n`,
          },
          changes: [{ path: "/Users/me/repo/crates/core/src/actions.rs" }],
        },
      },
    };

    const projected = projectActivityPayload(activity);
    const projectedData = (projected.payload as { data: Record<string, unknown> }).data;
    // Raw multi-hundred-KB arguments are pruned while the bounded diff summary is preserved.
    expect(projectedData.arguments).toBeUndefined();
    const diff = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: projectedData,
    });
    expect(diff).not.toBeNull();
    expect(diff?.additions).toBe(1_800);
    expect(diff?.deletions).toBe(1_200);
    expect(diff?.files[0]?.truncated).toBe(true);
    expect(diff?.files[0]?.patch.length).toBeLessThanOrEqual(24_000);

    // Projecting an already-projected activity preserves the exact same diff.
    const reprojected = projectActivityPayload(projected);
    expect(
      extractToolChangeDiff({
        itemType: "file_change",
        payloadData: (reprojected.payload as { data: Record<string, unknown> }).data,
      }),
    ).toEqual(diff);
  });

  it("preserves noChanges flag for no-op file edits", () => {
    const activity = {
      ...mcpActivity({}),
      summary: "Edit file",
      payload: {
        itemType: "file_change",
        title: "Edit file",
        data: {
          name: "edit_file",
          arguments: {
            Path: "/Users/me/repo/src/actions.rs",
            Target: "fn same() {}\n",
            Replacement: "fn same() {}\n",
          },
        },
      },
    };
    const projected = projectActivityPayload(activity);
    const diff = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: (projected.payload as { data: Record<string, unknown> }).data,
    });
    expect(diff?.noChanges).toBe(true);
    expect(diff?.additions).toBe(0);
    expect(diff?.deletions).toBe(0);
  });

  it("does not misclassify non-edit Claude Read dynamic_tool_call rows as changed files", () => {
    const activity = {
      ...mcpActivity({}),
      summary: "Tool call",
      payload: {
        itemType: "dynamic_tool_call",
        title: "Tool call",
        detail: 'Read: {"file_path":"/Users/me/repo/src/app.ts"}',
        data: {
          toolName: "Read",
          input: { file_path: "/Users/me/repo/src/app.ts" },
        },
      },
    };
    const projected = projectActivityPayload(activity);
    const projectedData = (projected.payload as { data: Record<string, unknown> }).data;
    expect(projectedData.files).toBeUndefined();
    expect(projectedData.fileChangeDiff).toBeUndefined();
  });
});
