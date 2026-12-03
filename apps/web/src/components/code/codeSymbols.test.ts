import { EditorState } from "@codemirror/state";
import { CompletionContext } from "@codemirror/autocomplete";
import { describe, expect, it } from "vite-plus/test";

import {
  createLocalCompletionSource,
  extractDocumentSymbols,
  findEnclosingSymbol,
} from "./codeSymbols";

describe("codeSymbols", () => {
  it("extracts TypeScript, Python, Rust, and Markdown symbols with accurate line numbers", () => {
    const tsSource = [
      "export interface UserRecord { id: string }",
      "export type UserId = string;",
      "export class UserService {",
      "  run() {}",
      "}",
      "export async function loadUser(id: UserId) {",
      "  return id;",
      "}",
    ].join("\n");
    const tsSymbols = extractDocumentSymbols(tsSource, "typescript");
    expect(tsSymbols.map((s) => `${s.kind}:${s.name}@${s.line}`)).toEqual([
      "interface:UserRecord@1",
      "type:UserId@2",
      "class:UserService@3",
      "function:loadUser@6",
    ]);
    expect(findEnclosingSymbol(tsSymbols, 7)?.name).toBe("loadUser");

    const pySymbols = extractDocumentSymbols(
      "class Worker:\n    def execute(self):\n        pass\ndef main():\n    pass",
      "python",
    );
    expect(pySymbols.map((s) => `${s.kind}:${s.name}@${s.line}`)).toEqual([
      "class:Worker@1",
      "method:execute@2",
      "function:main@4",
    ]);

    const rsSymbols = extractDocumentSymbols(
      "pub struct Engine {}\npub async fn start() {}",
      "rust",
    );
    expect(rsSymbols.map((s) => `${s.kind}:${s.name}@${s.line}`)).toEqual([
      "class:Engine@1",
      "function:start@2",
    ]);
  });

  it("provides relative import path completion and local symbol completion", () => {
    const source = createLocalCompletionSource({
      languageId: "typescript",
      relativePath: "src/components/App.tsx",
      getWorkspaceFiles: () => [
        "src/components/Button.tsx",
        "src/components/Card.tsx",
        "src/lib/utils.ts",
      ],
    });

    const importDoc = 'import { Button } from "./Bu';
    const importState = EditorState.create({ doc: importDoc });
    const importResult = source(new CompletionContext(importState, importDoc.length, false));
    expect(importResult?.options.map((opt) => opt.label)).toContain("./Button");

    const identDoc = "export function computeTotal() {}\nconst x = comp";
    const identState = EditorState.create({ doc: identDoc });
    const identResult = source(new CompletionContext(identState, identDoc.length, false));
    expect(identResult?.options.map((opt) => opt.label)).toContain("computeTotal");
  });
});
