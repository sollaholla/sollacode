// @effect-diagnostics nodeBuiltinImport:off - Integration fixture creates a temporary TypeScript project.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  CodeLspService,
  extractLspFrames,
  layer as CodeLspServiceLayer,
} from "./CodeLspService.ts";

const CodeLspTestLayer = CodeLspServiceLayer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(NodeServices.layer),
);

describe("CodeLspService framing", () => {
  it("parses multiple Content-Length JSON-RPC frames and preserves partial trailing chunks", () => {
    const msg1 = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    const msg2 = JSON.stringify({
      jsonrpc: "2.0",
      method: "window/logMessage",
      params: { message: "hi" },
    });
    const partial = 'Content-Length: 40\r\n\r\n{"jsonrpc":"2.0"';

    const combined = Buffer.from(
      `Content-Length: ${Buffer.byteLength(msg1)}\r\n\r\n${msg1}` +
        `Content-Length: ${Buffer.byteLength(msg2)}\r\n\r\n${msg2}` +
        partial,
      "utf8",
    );

    const { messages, remainder } = extractLspFrames(combined);
    expect(messages).toHaveLength(2);
    expect(messages[0]?.id).toBe(1);
    expect(messages[1]?.method).toBe("window/logMessage");
    expect(remainder.toString("utf8")).toBe(partial);
  });
});

it.layer(CodeLspTestLayer)("CodeLspService TypeScript intelligence", (itLayer) => {
  let tempDir: string | null = null;

  afterEach(() => {
    if (tempDir) {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  itLayer.effect(
    "provides real TypeScript diagnostics, completions, hover, and cross-file go-to-definition",
    () =>
      Effect.gen(function* () {
        tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-code-lsp-"));
        NodeFS.writeFileSync(
          NodePath.join(tempDir, "tsconfig.json"),
          '{"compilerOptions":{"strict":true,"target":"ES2022","module":"ESNext"}}',
        );
        NodeFS.writeFileSync(
          NodePath.join(tempDir, "helper.ts"),
          "/** Adds two integers. */\nexport function addNumbers(a: number, b: number): number { return a + b; }\n",
        );
        const mainContents = [
          'import { addNumbers } from "./helper";',
          "const ok = addNumbers(1, 2);",
          'const bad: number = "oops";',
          "const obj = { alphaCount: 1, betaValue: 2 };",
          "const probe = obj.",
        ].join("\n");
        NodeFS.writeFileSync(NodePath.join(tempDir, "main.ts"), mainContents);

        const lsp = yield* CodeLspService;
        const diag = yield* lsp.syncDocument({
          cwd: tempDir,
          relativePath: "main.ts",
          languageId: "typescript",
          contents: mainContents,
          version: 1,
        });
        const hover = yield* lsp.hover({
          cwd: tempDir,
          relativePath: "main.ts",
          languageId: "typescript",
          contents: mainContents,
          line: 2,
          column: 14,
        });
        const def = yield* lsp.definition({
          cwd: tempDir,
          relativePath: "main.ts",
          languageId: "typescript",
          contents: mainContents,
          line: 2,
          column: 14,
        });
        const completions = yield* lsp.complete({
          cwd: tempDir,
          relativePath: "main.ts",
          languageId: "typescript",
          contents: mainContents,
          line: 5,
          column: 19,
        });

        expect(diag.engine).toBe("TypeScript");
        expect(diag.diagnostics.some((d) => d.line === 3 && d.severity === "error")).toBe(true);
        expect(hover.contents).toContain("addNumbers");
        expect(def.locations[0]).toMatchObject({ relativePath: "helper.ts", line: 2 });
        expect(completions.items.map((i) => i.label)).toContain("alphaCount");
        expect(completions.items.map((i) => i.label)).toContain("betaValue");
      }),
  );
});
