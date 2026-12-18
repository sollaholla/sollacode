// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import {
  agentAttachmentRoots,
  pruneStagedAttachments,
  stageAttachments,
  STAGED_ATTACHMENT_MAX_AGE_MS,
} from "./messagesAttachments.ts";
import { prepareOutboundBridgeImages } from "./remoteMessagesImages.ts";

const tempDir = (prefix: string) =>
  NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));

describe("agent attachments", () => {
  it("allows the agent's own folders under any name, and temp", async () => {
    const agents = tempDir("agents-");
    NodeFS.mkdirSync(NodePath.join(agents, "Old Name--thread-a"));
    NodeFS.mkdirSync(NodePath.join(agents, "New Name--thread-a"));
    NodeFS.mkdirSync(NodePath.join(agents, "Someone Else--thread-b"));
    const roots = await agentAttachmentRoots({
      agentsWorkspaceDir: agents,
      agentThreadId: "thread-a",
    });
    expect(roots).toContain(NodePath.join(agents, "Old Name--thread-a"));
    expect(roots).toContain(NodePath.join(agents, "New Name--thread-a"));
    expect(roots).not.toContain(NodePath.join(agents, "Someone Else--thread-b"));
    expect(roots).toContain(NodeFS.realpathSync(NodeOS.tmpdir()));
  });

  it("refuses a link that leads outside the allowed folders", async () => {
    const root = tempDir("root-");
    const elsewhere = tempDir("elsewhere-");
    const secret = NodePath.join(elsewhere, "secret.png");
    NodeFS.writeFileSync(secret, "private");
    const link = NodePath.join(root, "innocent.png");
    NodeFS.symlinkSync(secret, link);
    await expect(
      stageAttachments({
        paths: [link],
        roots: [root],
        stagingDir: tempDir("staging-"),
        nowMs: Date.now(),
      }),
    ).rejects.toThrow(/outside the folders/);
  });

  it("refuses a folder, an empty file, and a sibling folder sharing the root's prefix", async () => {
    const parent = tempDir("parent-");
    const root = NodePath.join(parent, "agent");
    NodeFS.mkdirSync(root);
    NodeFS.mkdirSync(NodePath.join(root, "pictures.png"));
    NodeFS.writeFileSync(NodePath.join(root, "empty.png"), "");
    NodeFS.mkdirSync(NodePath.join(parent, "agent-other"));
    NodeFS.writeFileSync(NodePath.join(parent, "agent-other", "x.png"), "x");
    const stage = (path: string) =>
      stageAttachments({ paths: [path], roots: [root], stagingDir: parent, nowMs: 1 });
    await expect(stage(NodePath.join(root, "pictures.png"))).rejects.toThrow(/isn't a file/);
    await expect(stage(NodePath.join(root, "empty.png"))).rejects.toThrow(/is empty/);
    await expect(stage(NodePath.join(parent, "agent-other", "x.png"))).rejects.toThrow(
      /outside the folders/,
    );
  });

  it("removes only its own staged folders once they are old", async () => {
    const staging = tempDir("staging-");
    const now = 10 * STAGED_ATTACHMENT_MAX_AGE_MS;
    const old = NodePath.join(staging, `${now - STAGED_ATTACHMENT_MAX_AGE_MS - 1}-0123abcd`);
    const fresh = NodePath.join(staging, `${now - 1_000}-89abcdef`);
    const foreign = NodePath.join(staging, "keep-me");
    for (const directory of [old, fresh, foreign]) NodeFS.mkdirSync(directory);
    await pruneStagedAttachments(staging, now);
    expect(NodeFS.existsSync(old)).toBe(false);
    expect(NodeFS.existsSync(fresh)).toBe(true);
    expect(NodeFS.existsSync(foreign)).toBe(true);
  });

  it("refuses UNC paths and outside targets in stageAttachments and prepareOutboundBridgeImages", async () => {
    const root = tempDir("unc-root-");
    const staging = tempDir("unc-staging-");
    for (const uncPath of [
      "\\\\attacker.example\\share\\photo.png",
      "//attacker.example/share/photo.png",
      "\\/attacker.example\\share\\photo.png",
      "/\\attacker.example/share/photo.png",
    ]) {
      await expect(
        stageAttachments({
          paths: [uncPath],
          roots: [root],
          stagingDir: staging,
          nowMs: 1,
        }),
      ).rejects.toThrow(/network share path/);
      await expect(
        prepareOutboundBridgeImages({
          paths: [uncPath],
          roots: [root],
        }),
      ).rejects.toThrow(/network share path/);
    }
  });
});
