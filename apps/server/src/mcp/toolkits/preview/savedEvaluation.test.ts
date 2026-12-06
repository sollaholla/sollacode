// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import { evaluationFileContents, realRoots, resolveSaveTarget } from "./savedEvaluation.ts";

const tempDir = (prefix: string) =>
  NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));

describe("evaluation results saved to a file", () => {
  it("writes a base64 data URL as the picture's bytes", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const file = evaluationFileContents(`data:image/png;base64,${png.toString("base64")}`);
    expect(file.contentType).toBe("image/png");
    expect(file.bytes.equals(png)).toBe(true);
  });

  it("writes a percent-encoded data URL, plain text, and JSON as they read", () => {
    const svg = evaluationFileContents("data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E");
    expect(svg.contentType).toBe("image/svg+xml");
    expect(svg.bytes.toString("utf8")).toBe("<svg/>");

    const text = evaluationFileContents("a, b, data:x,y");
    expect(text.contentType).toBe("text/plain");
    expect(text.bytes.toString("utf8")).toBe("a, b, data:x,y");

    const json = evaluationFileContents({ width: 640, height: 480 });
    expect(json.contentType).toBe("application/json");
    expect(JSON.parse(json.bytes.toString("utf8"))).toEqual({ width: 640, height: 480 });
  });

  it("saves inside an allowed folder, creating the folders on the way", async () => {
    const root = tempDir("save-root-");
    const target = await resolveSaveTarget(NodePath.join(root, "renders", "front.png"), [root]);
    expect(target).toBe(NodePath.join(root, "renders", "front.png"));
  });

  it("refuses a relative path, another folder, a sibling sharing the prefix, a link out, and a folder", async () => {
    const parent = tempDir("save-parent-");
    const root = NodePath.join(parent, "project");
    NodeFS.mkdirSync(root);
    NodeFS.mkdirSync(NodePath.join(parent, "project-other"));
    NodeFS.mkdirSync(NodePath.join(root, "shots.png"));
    const elsewhere = tempDir("save-elsewhere-");
    NodeFS.symlinkSync(elsewhere, NodePath.join(root, "escape"));
    NodeFS.symlinkSync(NodePath.join(elsewhere, "x.png"), NodePath.join(root, "pointer.png"));
    const roots = await realRoots([root]);

    const refusal = async (path: string) => {
      try {
        await resolveSaveTarget(path, roots);
        return null;
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(await refusal("renders/front.png")).toMatch(/absolute path/);
    expect(await refusal(NodePath.join(elsewhere, "front.png"))).toMatch(/outside the folders/);
    expect(await refusal(NodePath.join(parent, "project-other", "front.png"))).toMatch(
      /outside the folders/,
    );
    expect(await refusal(NodePath.join(root, "escape", "front.png"))).toMatch(
      /outside the folders/,
    );
    expect(await refusal(NodePath.join(root, "pointer.png"))).toMatch(/link to nothing|outside/);
    expect(await refusal(NodePath.join(root, "shots.png"))).toMatch(/other than a file/);
    expect(await refusal(NodePath.join(root, "fine.png"))).toBeNull();
  });
});
