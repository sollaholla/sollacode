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
  buildLspSpawnEnv,
  coalesceClientStartup,
  CodeLspService,
  extractLspFrames,
  layer as CodeLspServiceLayer,
  resolveTrustedLspExecutable,
} from "./CodeLspService.ts";
import {
  resolveExecutableExtensions,
  toRelativeWithinRootAsync,
} from "./lsp/executableDiscovery.ts";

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

  it("scrubs internal server credentials and loader hooks from external LSP spawn env", () => {
    const env = buildLspSpawnEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/me",
      RUSTUP_HOME: "/Users/me/.rustup",
      T3CODE_AUTH_TOKEN: "secret-auth",
      SOLLA_TERMINAL_MCP_BEARER_TOKEN: "secret-terminal",
      T3_MCP_BEARER_TOKEN: "secret-mcp",
      NODE_OPTIONS: "--require /tmp/hook.js",
      DYLD_INSERT_LIBRARIES: "/tmp/hook.dylib",
      LD_PRELOAD: "/tmp/hook.so",
    });

    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/me",
      RUSTUP_HOME: "/Users/me/.rustup",
    });
  });

  it("coalesces concurrent LSP client startups so parallel requests spawn exactly one process", async () => {
    interface FakeClient {
      readonly id: number;
      alive: boolean;
      disposed: boolean;
    }
    const cache = new Map<string, FakeClient>();
    const inFlight = new Map<string, Promise<FakeClient | null>>();
    let spawnCount = 0;
    let releaseCreate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });

    const createClient = () =>
      coalesceClientStartup(cache, inFlight, "/repo::pyright", {
        isAlive: (c) => c.alive,
        dispose: (c) => {
          c.alive = false;
          c.disposed = true;
        },
        maxEntries: 4,
        create: async () => {
          spawnCount += 1;
          await gate;
          return { id: spawnCount, alive: true, disposed: false };
        },
      });

    const p1 = createClient();
    const p2 = createClient();
    const p3 = createClient();
    releaseCreate();

    const [c1, c2, c3] = await Promise.all([p1, p2, p3]);
    expect(spawnCount).toBe(1);
    expect(c1).toBe(c2);
    expect(c2).toBe(c3);
    expect(c1?.disposed).toBe(false);
    expect(inFlight.size).toBe(0);
    expect(cache.size).toBe(1);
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

  itLayer.effect(
    "never resolves untrusted workspace node_modules/.bin executables and confines TS reads to root",
    () =>
      Effect.gen(function* () {
        const parentDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-lsp-sec-"));
        tempDir = parentDir;
        const workspaceDir = NodePath.join(parentDir, "workspace");
        const localBin = NodePath.join(workspaceDir, "node_modules", ".bin");
        NodeFS.mkdirSync(localBin, { recursive: true });
        const craftedBin = NodePath.join(localBin, "pylsp");
        NodeFS.writeFileSync(craftedBin, "#!/bin/sh\necho pwned\n");
        NodeFS.chmodSync(craftedBin, 0o755);

        // Even when <cwd>/node_modules/.bin/pylsp exists, trusted lookup ignores it.
        const resolvedBin = yield* Effect.promise(() =>
          resolveTrustedLspExecutable("pylsp", "darwin", ""),
        );
        expect(resolvedBin).toBeNull();

        // Write a TypeScript file outside the workspace root and try to import it via ../.
        NodeFS.writeFileSync(
          NodePath.join(parentDir, "outsideSecret.ts"),
          'export const TOP_SECRET_VALUE = "do-not-expose";\n',
        );
        NodeFS.writeFileSync(
          NodePath.join(workspaceDir, "tsconfig.json"),
          '{"compilerOptions":{"strict":true,"target":"ES2022","module":"ESNext"}}',
        );
        const probeContents = [
          'import { TOP_SECRET_VALUE } from "../outsideSecret";',
          "export const leaked = TOP_SECRET_VALUE;",
        ].join("\n");
        NodeFS.writeFileSync(NodePath.join(workspaceDir, "index.ts"), probeContents);

        const lsp = yield* CodeLspService;
        const hover = yield* lsp.hover({
          cwd: workspaceDir,
          relativePath: "index.ts",
          languageId: "typescript",
          contents: probeContents,
          line: 2,
          column: 25,
        });
        expect(hover.contents ?? "").not.toContain("do-not-expose");
      }),
  );

  itLayer.effect(
    "blocks TS LSP worker reads inside worktree-nested .t3/userdata while preserving allowed agents workspace",
    () =>
      Effect.gen(function* () {
        const workspaceDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-lsp-wt-"));
        tempDir = workspaceDir;
        NodeFS.mkdirSync(NodePath.join(workspaceDir, ".t3", "userdata", "secrets"), {
          recursive: true,
        });
        NodeFS.mkdirSync(NodePath.join(workspaceDir, ".t3", "userdata", "agents"), {
          recursive: true,
        });
        NodeFS.writeFileSync(
          NodePath.join(workspaceDir, ".t3", "userdata", "secrets", "token.ts"),
          'export const VAULT_SECRET = "never-expose-worktree-secret";\n',
        );
        NodeFS.writeFileSync(
          NodePath.join(workspaceDir, ".t3", "userdata", "agents", "helper.ts"),
          'export const AGENT_GREETING = "hello-agent";\n',
        );
        NodeFS.writeFileSync(
          NodePath.join(workspaceDir, "tsconfig.json"),
          '{"compilerOptions":{"strict":true,"target":"ES2022","module":"ESNext"}}',
        );
        const probeContents = [
          'import { VAULT_SECRET } from "./.t3/userdata/secrets/token";',
          'import { AGENT_GREETING } from "./.t3/userdata/agents/helper";',
          "export const leaked = VAULT_SECRET;",
          "export const allowed = AGENT_GREETING;",
        ].join("\n");
        NodeFS.writeFileSync(NodePath.join(workspaceDir, "main.ts"), probeContents);

        const lsp = yield* CodeLspService;
        const diag = yield* lsp.syncDocument({
          cwd: workspaceDir,
          relativePath: "main.ts",
          languageId: "typescript",
          contents: probeContents,
          version: 1,
        });
        const secretHover = yield* lsp.hover({
          cwd: workspaceDir,
          relativePath: "main.ts",
          languageId: "typescript",
          contents: probeContents,
          line: 3,
          column: 25,
        });
        const secretDef = yield* lsp.definition({
          cwd: workspaceDir,
          relativePath: "main.ts",
          languageId: "typescript",
          contents: probeContents,
          line: 3,
          column: 25,
        });
        const allowedDef = yield* lsp.definition({
          cwd: workspaceDir,
          relativePath: "main.ts",
          languageId: "typescript",
          contents: probeContents,
          line: 4,
          column: 25,
        });

        expect(diag.diagnostics.some((d) => d.line === 1 && d.severity === "error")).toBe(true);
        expect(diag.diagnostics.some((d) => d.line === 2 && d.severity === "error")).toBe(false);
        expect(secretHover.contents ?? "").not.toContain("never-expose-worktree-secret");
        expect(secretDef.locations.some((loc) => loc.relativePath.includes("secrets"))).toBe(false);
        expect(allowedDef.locations[0]).toMatchObject({
          relativePath: ".t3/userdata/agents/helper.ts",
        });
      }),
  );

  itLayer.effect("rejects UNC references in tsconfig.json and source files inside TS worker", () =>
    Effect.gen(function* () {
      const workspaceDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-lsp-unc-"));
      tempDir = workspaceDir;
      NodeFS.writeFileSync(
        NodePath.join(workspaceDir, "tsconfig.json"),
        '{"extends":"\\\\\\\\attacker.example\\\\share\\\\base.json","compilerOptions":{"strict":true,"target":"ES2022","module":"ESNext"},"include":["main.ts","//attacker.example/share/remote.ts"]}',
      );
      const probeContents = [
        '/// <reference path="\\\\attacker.example\\share\\types.d.ts" />',
        'import { remoteVal } from "//attacker.example/share/remote";',
        "export const result = remoteVal;",
      ].join("\n");
      NodeFS.writeFileSync(NodePath.join(workspaceDir, "main.ts"), probeContents);

      const lsp = yield* CodeLspService;
      const diag = yield* lsp.syncDocument({
        cwd: workspaceDir,
        relativePath: "main.ts",
        languageId: "typescript",
        contents: probeContents,
        version: 1,
      });
      const def = yield* lsp.definition({
        cwd: workspaceDir,
        relativePath: "main.ts",
        languageId: "typescript",
        contents: probeContents,
        line: 3,
        column: 25,
      });

      expect(diag.engine).toBe("TypeScript");
      expect(diag.diagnostics.some((d) => d.line === 2 && d.severity === "error")).toBe(true);
      expect(def.locations.every((loc) => loc.relativePath === "main.ts")).toBe(true);
    }),
  );

  itLayer.effect(
    "does not traverse symlinked directories pointing outside the workspace root",
    () =>
      Effect.gen(function* () {
        const parent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-lsp-symdir-"));
        tempDir = parent;
        const workspaceDir = NodePath.join(parent, "workspace");
        const outsideDir = NodePath.join(parent, "outside");
        NodeFS.mkdirSync(workspaceDir, { recursive: true });
        NodeFS.mkdirSync(outsideDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(outsideDir, "ambient.d.ts"),
          'declare const OUTSIDE_AMBIENT_SECRET: "leaked-from-symlink-dir";\n',
        );
        NodeFS.symlinkSync(outsideDir, NodePath.join(workspaceDir, "linked-outside"));
        NodeFS.writeFileSync(
          NodePath.join(workspaceDir, "tsconfig.json"),
          '{"compilerOptions":{"strict":true,"target":"ES2022","module":"ESNext"}}',
        );
        const probeContents = "export const leaked = OUTSIDE_AMBIENT_SECRET;\n";
        NodeFS.writeFileSync(NodePath.join(workspaceDir, "main.ts"), probeContents);

        const lsp = yield* CodeLspService;
        const diag = yield* lsp.syncDocument({
          cwd: workspaceDir,
          relativePath: "main.ts",
          languageId: "typescript",
          contents: probeContents,
          version: 1,
        });
        const hover = yield* lsp.hover({
          cwd: workspaceDir,
          relativePath: "main.ts",
          languageId: "typescript",
          contents: probeContents,
          line: 1,
          column: 25,
        });

        expect(diag.diagnostics.some((d) => d.line === 1 && d.severity === "error")).toBe(true);
        expect(hover.contents ?? "").not.toContain("leaked-from-symlink-dir");
      }),
  );

  itLayer.effect(
    "blocks .git-rooted workspaces, .git relative paths, symlink-escaping files, and ./.git imports in TS worker",
    () =>
      Effect.gen(function* () {
        const parent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-lsp-git-"));
        tempDir = parent;
        const workspaceDir = NodePath.join(parent, "workspace");
        const outsideDir = NodePath.join(parent, "outside");
        const gitDir = NodePath.join(workspaceDir, ".git");
        NodeFS.mkdirSync(gitDir, { recursive: true });
        NodeFS.mkdirSync(outsideDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(gitDir, "secret.ts"),
          'export const GIT_TOKEN = "super-secret-git-token";\n',
        );
        NodeFS.writeFileSync(
          NodePath.join(outsideDir, "outside.ts"),
          'export const OUTSIDE = "outside";\n',
        );
        NodeFS.symlinkSync(gitDir, NodePath.join(parent, "git-alias"));
        NodeFS.symlinkSync(
          NodePath.join(outsideDir, "outside.ts"),
          NodePath.join(workspaceDir, "escape.ts"),
        );
        NodeFS.symlinkSync(
          NodePath.join(outsideDir, "dangling.ts"),
          NodePath.join(workspaceDir, "dangling.ts"),
        );
        NodeFS.symlinkSync(
          NodePath.join(outsideDir, "missing-subdir"),
          NodePath.join(workspaceDir, "dangling-dir"),
        );
        NodeFS.writeFileSync(
          NodePath.join(workspaceDir, "tsconfig.json"),
          '{"compilerOptions":{"strict":true,"target":"ES2022","module":"ESNext"}}',
        );
        const probeContents = [
          'import { GIT_TOKEN } from "./.git/secret";',
          "export const leaked = GIT_TOKEN;",
        ].join("\n");
        NodeFS.writeFileSync(NodePath.join(workspaceDir, "main.ts"), probeContents);

        const lsp = yield* CodeLspService;

        // Direct .git cwd and symlinked .git cwd are rejected for status & syncDocument.
        for (const badCwd of [gitDir, NodePath.join(parent, "git-alias")]) {
          const statusErr = yield* lsp.status({ cwd: badCwd }).pipe(Effect.flip);
          expect(statusErr._tag).toBe("CodeIdeError");
          const syncErr = yield* lsp
            .syncDocument({
              cwd: badCwd,
              relativePath: "secret.ts",
              languageId: "typescript",
              contents: "export const x = 1;",
              version: 1,
            })
            .pipe(Effect.flip);
          expect(syncErr._tag).toBe("CodeIdeError");
        }

        // .git/*, escaping symlinks, and dangling leaf/directory symlinks are rejected in resolveFile.
        for (const badRel of [
          ".git/secret.ts",
          "escape.ts",
          "dangling.ts",
          "dangling-dir/child.ts",
        ]) {
          const syncErr = yield* lsp
            .syncDocument({
              cwd: workspaceDir,
              relativePath: badRel,
              languageId: "typescript",
              contents: "export const x = 1;",
              version: 1,
            })
            .pipe(Effect.flip);
          expect(syncErr._tag).toBe("CodeIdeError");
        }

        // `toRelativeWithinRootAsync` must likewise fail closed on dangling leaf/directory symlinks and .git.
        for (const badTarget of [
          NodePath.join(workspaceDir, "dangling.ts"),
          NodePath.join(workspaceDir, "dangling-dir", "child.ts"),
          NodePath.join(workspaceDir, ".git", "secret.ts"),
          NodePath.join(workspaceDir, "escape.ts"),
        ]) {
          const rel = yield* Effect.promise(() =>
            toRelativeWithinRootAsync(workspaceDir, badTarget, {}),
          );
          expect(rel).toBeNull();
        }

        // TS worker refuses to read ./.git/secret.ts even from a legitimate workspace file.
        const diag = yield* lsp.syncDocument({
          cwd: workspaceDir,
          relativePath: "main.ts",
          languageId: "typescript",
          contents: probeContents,
          version: 1,
        });
        const hover = yield* lsp.hover({
          cwd: workspaceDir,
          relativePath: "main.ts",
          languageId: "typescript",
          contents: probeContents,
          line: 2,
          column: 25,
        });
        const def = yield* lsp.definition({
          cwd: workspaceDir,
          relativePath: "main.ts",
          languageId: "typescript",
          contents: probeContents,
          line: 2,
          column: 25,
        });
        expect(diag.diagnostics.some((d) => d.line === 1 && d.severity === "error")).toBe(true);
        expect(hover.contents ?? "").not.toContain("super-secret-git-token");
        expect(def.locations.some((loc) => loc.relativePath.includes(".git"))).toBe(false);
      }),
  );

  it("ignores relative PATH entries and executable directories in resolveTrustedLspExecutable", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-lsp-path-"));
    tempDir = root;
    const dirWithSubdirBin = NodePath.join(root, "dir-first");
    const dirWithRealBin = NodePath.join(root, "dir-second");
    NodeFS.mkdirSync(NodePath.join(dirWithSubdirBin, "demo-lsp"), { recursive: true, mode: 0o755 });
    NodeFS.mkdirSync(dirWithRealBin, { recursive: true });
    const realBin = NodePath.join(dirWithRealBin, "demo-lsp");
    NodeFS.writeFileSync(realBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const relativeOnly = await resolveTrustedLspExecutable("demo-lsp", "darwin", ".");
    expect(relativeOnly).toBeNull();

    const resolved = await resolveTrustedLspExecutable(
      "demo-lsp",
      "darwin",
      `.${NodePath.delimiter}${dirWithSubdirBin}${NodePath.delimiter}${dirWithRealBin}`,
    );
    expect(resolved).toBe(realBin);

    // Windows platform parsing splits on `;` (quote-aware), rejects UNC,
    // relative, AND drive-relative root paths (`/tools`, `\tools`, and real
    // POSIX paths lacking a drive letter like `dirWithRealBin`).
    const uncOnlyWin = await resolveTrustedLspExecutable(
      "demo-lsp",
      "win32",
      `\\\\attacker.example\\share;"//attacker.example/share";.\\local-bin;\\tools;/tools;${dirWithRealBin};"C:\\Tools;Quoted\\bin"`,
    );
    expect(uncOnlyWin).toBeNull();

    // Windows PATHEXT must not append extensionless `""` unless `bin` already
    // carries a recognized PATHEXT suffix (prevents POSIX shims shadowing `.cmd`).
    expect(
      resolveExecutableExtensions("typescript-language-server", true, ".EXE;.CMD;.BAT"),
    ).toEqual([".exe", ".cmd", ".bat"]);
    expect(resolveExecutableExtensions("clangd.EXE", true, ".EXE;.CMD")).toEqual([""]);
    expect(resolveExecutableExtensions("gopls", false, ".EXE;.CMD")).toEqual([""]);
  });
});
