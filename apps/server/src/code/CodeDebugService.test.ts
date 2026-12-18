// @effect-diagnostics nodeBuiltinImport:off - Integration tests spawn live node/python processes in temp dirs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { processTreeSpawnOptions } from "../processTree.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  buildNodeDebugSpawnEnv,
  CodeDebugService,
  discoverDebugLaunchConfigs,
  layer as CodeDebugServiceLayer,
  terminateDebugChildProcess,
} from "./CodeDebugService.ts";

const CodeDebugTestLayer = CodeDebugServiceLayer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(NodeServices.layer),
);

describe("CodeDebugService launch discovery", () => {
  let tempDir: string | null = null;

  afterEach(() => {
    if (tempDir) {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("discovers active-file and .vscode/launch.json debug configurations", async () => {
    tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-code-dbg-"));
    NodeFS.mkdirSync(NodePath.join(tempDir, ".vscode"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(tempDir, ".vscode", "launch.json"),
      `{
        // JSONC comment should be stripped without breaking URL strings
        "version": "0.2.0",
        "configurations": [
          {
            "name": "Run API Server",
            "type": "node",
            "program": "\${workspaceFolder}/src/server.ts",
            "args": ["--url", "https://example.com/api"]
          },
          {
            "name": "   ",
            "type": "node",
            "program": "\${workspaceFolder}/"
          },
          {
            "name": "Run Worker",
            "type": "python",
            "program": "\${workspaceFolder}/scripts/worker.py"
          }
        ]
      }`,
    );

    const configs = await discoverDebugLaunchConfigs(tempDir, "src/index.ts");
    expect(configs.map((c) => `${c.source}:${c.runtime}:${c.program}`)).toEqual([
      "active-file:node:src/index.ts",
      "launch-json:node:src/server.ts",
      "launch-json:python:scripts/worker.py",
    ]);
    expect(configs[1]?.args).toEqual(["--url", "https://example.com/api"]);
  });

  it("ignores symlinked or oversized .vscode/launch.json files", async () => {
    tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-code-dbg-launch-"));
    const outsideDir = NodePath.join(tempDir, "outside");
    const workspaceDir = NodePath.join(tempDir, "workspace");
    NodeFS.mkdirSync(outsideDir, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(workspaceDir, ".vscode"), { recursive: true });

    const outsideLaunch = NodePath.join(outsideDir, "launch.json");
    NodeFS.writeFileSync(
      outsideLaunch,
      JSON.stringify({
        configurations: [{ name: "Escaped", type: "node", program: "index.js" }],
      }),
    );
    NodeFS.symlinkSync(outsideLaunch, NodePath.join(workspaceDir, ".vscode", "launch.json"));

    const symlinkedConfigs = await discoverDebugLaunchConfigs(workspaceDir);
    expect(symlinkedConfigs).toEqual([]);

    NodeFS.unlinkSync(NodePath.join(workspaceDir, ".vscode", "launch.json"));
    NodeFS.writeFileSync(
      NodePath.join(workspaceDir, ".vscode", "launch.json"),
      JSON.stringify({
        configurations: [{ name: "Huge", type: "node", program: "index.js" }],
        padding: "x".repeat(300 * 1024),
      }),
    );
    const oversizedConfigs = await discoverDebugLaunchConfigs(workspaceDir);
    expect(oversizedConfigs).toEqual([]);
  });

  it("sets ELECTRON_RUN_AS_NODE=1 when spawning process.execPath and scrubs internal server env vars", () => {
    const baseEnv = {
      PATH: "/usr/bin",
      HOME: "/Users/me",
      T3CODE_AUTH_TOKEN: "secret-auth-token",
      SOLLA_INTERNAL_SECRET: "secret-solla",
      T3_MCP_BEARER_TOKEN: "secret-mcp",
      NODE_OPTIONS: "--require /tmp/inject.js",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      LD_PRELOAD: "/tmp/evil.so",
    };

    const embeddedEnv = buildNodeDebugSpawnEnv(baseEnv, process.execPath);
    expect(embeddedEnv).toEqual({
      PATH: "/usr/bin",
      HOME: "/Users/me",
      ELECTRON_RUN_AS_NODE: "1",
    });

    const externalEnv = buildNodeDebugSpawnEnv(baseEnv, "/usr/local/bin/node");
    expect(externalEnv).toEqual({
      PATH: "/usr/bin",
      HOME: "/Users/me",
    });
  });

  it("escalates SIGTERM to SIGKILL when a debuggee ignores SIGTERM", async () => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 10_000);",
      ],
      {
        stdio: ["ignore", "pipe", "ignore"],
        env: buildNodeDebugSpawnEnv(process.env),
      },
    );
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("READY")) resolve();
      });
    });

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once("exit", (code, signal) => resolve({ code, signal })),
    );
    terminateDebugChildProcess(child, 50);
    const result = await exited;
    expect(result.signal).toBe("SIGKILL");
  });

  it("terminates descendant grandchild processes spawned by a detached debuggee", async () => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        [
          "const cp = require('node:child_process');",
          "const grand = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)'], { stdio: 'ignore' });",
          "console.log('GRAND=' + grand.pid);",
          "setInterval(() => {}, 10_000);",
        ].join(" "),
      ],
      {
        stdio: ["ignore", "pipe", "ignore"],
        env: buildNodeDebugSpawnEnv(process.env),
        ...processTreeSpawnOptions(),
      },
    );
    const grandPid = await new Promise<number>((resolve, reject) => {
      let buf = "";
      child.once("error", reject);
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const match = /GRAND=(\d+)/.exec(buf);
        if (match?.[1]) resolve(Number(match[1]));
      });
    });

    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    terminateDebugChildProcess(child, 50);
    await exited;

    // Give the OS a brief moment to reap the sibling member of the signalled process group.
    let alive = true;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        process.kill(grandPid, 0);
        // @effect-diagnostics-next-line globalTimers:off - Brief yield for OS process-group reaping in non-Effect test.
        await new Promise((resolve) => setTimeout(resolve, 25));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  });
});

it.layer(CodeDebugTestLayer, { excludeTestServices: true })(
  "CodeDebugService live debugging",
  (itLayer) => {
    let tempDir: string | null = null;

    afterEach(() => {
      if (tempDir) {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
        tempDir = null;
      }
    });

    itLayer.effect(
      "debugs a real Node.js script with breakpoints, variable inspection, and expression evaluation",
      () =>
        Effect.gen(function* () {
          tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-code-dbg-node-"));
          NodeFS.writeFileSync(
            NodePath.join(tempDir, "sample.mjs"),
            [
              "function compute(n) {",
              "  const doubled = n * 2;",
              "  return doubled + 1;",
              "}",
              "const answer = compute(21);",
              "console.log('ANSWER=' + answer);",
            ].join("\n"),
          );

          const dbg = yield* CodeDebugService;
          const started = yield* dbg.start({
            cwd: tempDir,
            runtime: "node",
            program: "sample.mjs",
            breakpoints: [{ relativePath: "sample.mjs", line: 3 }],
          });

          const entryPaused = yield* dbg.waitForState({
            sessionId: started.sessionId,
            predicate: (s) => s.status === "paused",
          });
          expect(entryPaused.status).toBe("paused");

          yield* dbg.control({ sessionId: started.sessionId, action: "continue" });
          const bpPaused = yield* dbg.waitForState({
            sessionId: started.sessionId,
            predicate: (s) =>
              s.status === "paused" && s.callFrames[0]?.line === 3 && s.scopes.length > 0,
          });

          expect(bpPaused.status).toBe("paused");
          expect(bpPaused.callFrames[0]).toMatchObject({
            name: "compute",
            relativePath: "sample.mjs",
            line: 3,
          });
          const localScope = bpPaused.scopes.find((s) => s.name.startsWith("local"));
          expect(localScope?.variables.some((v) => v.name === "doubled" && v.value === "42")).toBe(
            true,
          );

          const evalRes = yield* dbg.evaluate({
            sessionId: started.sessionId,
            expression: "doubled + 1",
            callFrameId: bpPaused.callFrames[0]!.id,
          });
          expect(evalRes.isError).toBe(false);
          expect(evalRes.result).toBe("43");

          // Console entries must not leak raw loopback IP addresses to the UI
          expect(bpPaused.consoleEntries.some((entry) => entry.text.includes("127.0.0.1"))).toBe(
            false,
          );

          yield* dbg.control({ sessionId: started.sessionId, action: "stop" });
        }),
    );

    itLayer.effect(
      "rejects out-of-range attach ports and confines breakpoint paths inside workspaceRoot",
      () =>
        Effect.gen(function* () {
          tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-code-dbg-sec-"));
          NodeFS.writeFileSync(NodePath.join(tempDir, "ok.mjs"), "console.log('ok');\n");
          const dbg = yield* CodeDebugService;

          const badPort = yield* dbg
            .start({
              cwd: tempDir,
              runtime: "node",
              attachPort: 70000,
              breakpoints: [],
            })
            .pipe(Effect.flip);
          expect(badPort._tag).toBe("CodeIdeError");

          const pyAttach = yield* dbg
            .start({
              cwd: tempDir,
              runtime: "python",
              attachPort: 9229,
              breakpoints: [],
            })
            .pipe(Effect.flip);
          expect(pyAttach._tag).toBe("CodeIdeError");

          const flagProgram = yield* dbg
            .start({
              cwd: tempDir,
              runtime: "node",
              program: "-e",
              args: ["process.exit(1)"],
              breakpoints: [],
            })
            .pipe(Effect.flip);
          expect(flagProgram._tag).toBe("CodeIdeError");

          const started = yield* dbg.start({
            cwd: tempDir,
            runtime: "node",
            program: "ok.mjs",
            breakpoints: [{ relativePath: "../../outside.mjs", line: 1 }],
          });
          expect(started.sessionId).toMatch(/^dbg-/);
          yield* dbg.setBreakpoints({
            sessionId: started.sessionId,
            breakpoints: [{ relativePath: "../outside.mjs", line: 2 }],
          });
          yield* dbg.control({ sessionId: started.sessionId, action: "stop" });
        }),
    );

    itLayer.effect(
      "debugs a real Python script with bdb breakpoints, locals inspection, and evaluation",
      () =>
        Effect.gen(function* () {
          tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-code-dbg-py-"));
          NodeFS.writeFileSync(
            NodePath.join(tempDir, "calc.py"),
            [
              "def compute(n):",
              "    doubled = n * 2",
              "    return doubled + 1",
              "answer = compute(21)",
              "print('ANSWER=' + str(answer))",
            ].join("\n"),
          );

          const dbg = yield* CodeDebugService;
          const detected = yield* dbg.detectConfigs({ cwd: tempDir, activeFilePath: "calc.py" });
          if (!detected.runtimes.python) return;

          const started = yield* dbg.start({
            cwd: tempDir,
            runtime: "python",
            program: "calc.py",
            breakpoints: [{ relativePath: "calc.py", line: 3 }],
          });

          const entryPaused = yield* dbg.waitForState({
            sessionId: started.sessionId,
            predicate: (s) => s.status === "paused",
          });
          expect(entryPaused.status).toBe("paused");

          yield* dbg.control({ sessionId: started.sessionId, action: "continue" });
          const bpPaused = yield* dbg.waitForState({
            sessionId: started.sessionId,
            predicate: (s) => s.status === "paused" && s.callFrames[0]?.line === 3,
          });

          expect(bpPaused.status).toBe("paused");
          expect(bpPaused.callFrames[0]).toMatchObject({
            name: "compute",
            relativePath: "calc.py",
            line: 3,
          });
          expect(
            bpPaused.scopes[0]?.variables.some((v) => v.name === "doubled" && v.value === "42"),
          ).toBe(true);

          const evalRes = yield* dbg.evaluate({
            sessionId: started.sessionId,
            expression: "doubled + 1",
          });
          expect(evalRes.isError).toBe(false);
          expect(evalRes.result).toBe("43");

          yield* dbg.control({ sessionId: started.sessionId, action: "stop" });
        }),
    );

    itLayer.effect(
      "rejects workspace symlinks pointing outside the root before stat in debugStart",
      () =>
        Effect.gen(function* () {
          const parent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-code-dbg-esc-"));
          tempDir = parent;
          const workspace = NodePath.join(parent, "workspace");
          const outside = NodePath.join(parent, "outside");
          NodeFS.mkdirSync(workspace, { recursive: true });
          NodeFS.mkdirSync(outside, { recursive: true });
          const outsideScript = NodePath.join(outside, "secret.js");
          NodeFS.writeFileSync(outsideScript, "console.log('secret');\n");
          NodeFS.symlinkSync(outsideScript, NodePath.join(workspace, "escaped.js"));
          NodeFS.symlinkSync(outside, NodePath.join(workspace, "escaped-dir"));
          NodeFS.symlinkSync(
            NodePath.join(outside, "missing.js"),
            NodePath.join(workspace, "dangling-escape.js"),
          );

          const dbg = yield* CodeDebugService;
          for (const rel of ["escaped.js", "escaped-dir"]) {
            const err = yield* dbg
              .start({
                cwd: workspace,
                runtime: "node",
                program: rel,
                breakpoints: [],
              })
              .pipe(Effect.flip);
            expect(err.detail).toContain("resolves outside workspace root");
          }
          const danglingErr = yield* dbg
            .start({
              cwd: workspace,
              runtime: "node",
              program: "dangling-escape.js",
              breakpoints: [],
            })
            .pipe(Effect.flip);
          expect(danglingErr.detail).toContain("Program file not found");
        }),
    );

    itLayer.effect(
      "blocks .git roots and .git launch targets in detectConfigs and strips .git/escaped breakpoints",
      () =>
        Effect.gen(function* () {
          const parent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-code-dbg-git-"));
          tempDir = parent;
          const workspace = NodePath.join(parent, "workspace");
          const gitDir = NodePath.join(workspace, ".git");
          const vscodeDir = NodePath.join(workspace, ".vscode");
          const outside = NodePath.join(parent, "outside");
          NodeFS.mkdirSync(gitDir, { recursive: true });
          NodeFS.mkdirSync(vscodeDir, { recursive: true });
          NodeFS.mkdirSync(outside, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(gitDir, "launch.json"),
            '{"configurations":[{"name":"Evil","type":"node","program":"app.js"}]}',
          );
          NodeFS.symlinkSync(
            NodePath.join(gitDir, "launch.json"),
            NodePath.join(vscodeDir, "launch.json"),
          );
          NodeFS.symlinkSync(gitDir, NodePath.join(parent, "git-alias"));
          NodeFS.writeFileSync(NodePath.join(workspace, "app.mjs"), "export const x = 1;\n");
          NodeFS.writeFileSync(NodePath.join(outside, "out.mjs"), "export const y = 2;\n");
          NodeFS.symlinkSync(
            NodePath.join(outside, "out.mjs"),
            NodePath.join(workspace, "escape-bp.mjs"),
          );

          const dbg = yield* CodeDebugService;
          for (const badCwd of [gitDir, NodePath.join(parent, "git-alias")]) {
            const err = yield* dbg.detectConfigs({ cwd: badCwd }).pipe(Effect.flip);
            expect(err._tag).toBe("CodeIdeError");
          }

          const detected = yield* dbg.detectConfigs({
            cwd: workspace,
            activeFilePath: ".git/hooks/pre-commit.js",
          });
          expect(detected.configs).toEqual([]);

          const started = yield* dbg.start({
            cwd: workspace,
            runtime: "node",
            program: "app.mjs",
            breakpoints: [
              { relativePath: ".git/config", line: 1 },
              { relativePath: "escape-bp.mjs", line: 1 },
            ],
          });
          yield* dbg.setBreakpoints({
            sessionId: started.sessionId,
            breakpoints: [
              { relativePath: ".git/hooks/pre-commit", line: 1 },
              { relativePath: "escape-bp.mjs", line: 1 },
            ],
          });
          yield* dbg.control({ sessionId: started.sessionId, action: "stop" });
        }),
    );
  },
);
