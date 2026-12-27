// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Runs the real Codex sandbox against a throwaway repository.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it } from "vite-plus/test";
import { isForbiddenWorkspaceRootPath } from "@t3tools/shared/fileView";

import { driveOf, listSpacePromises, openSpaceClaim } from "../spacePromises.ts";
import type { VerificationProject } from "./config.ts";
import { isWindows, sha256Hex } from "./files.ts";
import {
  assertSandboxPassedOrDiagnose,
  expectedSandboxContainment,
  nodeReadRoots,
  resolveGitBinary,
  runGit,
} from "./integration.test-fixture.ts";
import { openReceiptStore, receiptProves } from "./receipts.ts";
import { receiptKey, runVerification } from "./runner.ts";

// Set T3_TEST_CODEX_BINARY to the pinned Codex executable (macOS, Linux, or Windows).
const codex = process.env.T3_TEST_CODEX_BINARY;

it.skipIf(!codex)(
  "runs owner commands in the real sandbox and records honest receipts",
  async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.homedir(), ".solla-runner-test-"));
    try {
      const repo = NodePath.join(root, "repo");
      NodeFS.mkdirSync(repo);
      runGit(repo, "init", "-q");
      NodeFS.writeFileSync(NodePath.join(repo, "input.txt"), "committed\n");
      runGit(repo, "add", "-A");
      runGit(repo, "commit", "-q", "-m", "init");
      const commit = runGit(repo, "rev-parse", "HEAD");
      const binary = NodeFS.realpathSync.native(codex!);
      const gitPath = resolveGitBinary(repo);
      const nodeBinary = NodeFS.realpathSync.native(process.execPath);
      const canary = NodePath.join(root, "outside.txt");
      const project: VerificationProject = {
        repositoryRoot: repo,
        codex: { path: binary, sha256: sha256Hex(NodeFS.readFileSync(binary)) },
        git: { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) },
        readRoots: nodeReadRoots(nodeBinary, root),
        // Avoid host disk/memory reserve flake on hosted CI runners.
        limits: { diskReserveBytes: 1, memoryReserveBytes: 0 },
        commands: [
          {
            id: "writes-result",
            argv: [
              nodeBinary,
              "-e",
              "require('node:fs').writeFileSync(process.argv[1], 'done\\n')",
              "{output}/done.txt",
            ],
            timeoutSeconds: 60,
            resultFiles: ["done.txt"],
            captureStdout: true,
            required: true,
          },
          {
            id: "writes-tmp",
            argv: [
              nodeBinary,
              "-e",
              "const fs = require('node:fs'); const path = require('node:path'); console.log(fs.mkdtempSync(path.join(process.argv[1], 'fixture.')));",
              "{tmp}",
            ],
            timeoutSeconds: 60,
            resultFiles: [],
            captureStdout: true,
          },
          {
            id: "prints-tmpdir",
            argv: [nodeBinary, "-e", "console.log(process.env.TMPDIR ?? '')"],
            timeoutSeconds: 60,
            resultFiles: [],
            captureStdout: true,
          },
          {
            id: "fails",
            argv: [nodeBinary, "-e", "process.exit(7)"],
            timeoutSeconds: 60,
            resultFiles: [],
          },
          {
            id: "escapes",
            argv: [
              nodeBinary,
              "-e",
              "require('node:fs').writeFileSync(process.argv[1], 'escaped\\n')",
              canary,
            ],
            timeoutSeconds: 60,
            resultFiles: [],
          },
          {
            id: "licensed",
            argv: [nodeBinary, "-e", "process.exit(0)"],
            timeoutSeconds: 60,
            resultFiles: [],
            unsupported: "Needs a licensed GPU editor",
          },
        ],
      };
      const homeDir = NodePath.join(root, "home-me");
      const baseDir = NodePath.join(homeDir, ".solla-code");
      const state = NodePath.join(baseDir, "userdata");
      NodeFS.mkdirSync(state, { recursive: true, mode: 0o700 });
      const store = openReceiptStore(state);
      NodeAssert.ok(store);
      const run = (
        id: string,
        overrides: Partial<VerificationProject> = {},
        options: { contained?: boolean; signal?: AbortSignal } = {},
      ) => {
        const configured = { ...project, ...overrides };
        const command = configured.commands.find((entry) => entry.id === id)!;
        return runVerification({
          store,
          runsDirectory: NodePath.join(state, "vibe-verification", "runs"),
          stateDir: state,
          baseDir,
          project: configured,
          command,
          commit,
          key: receiptKey(configured, command, commit),
          now: () => new Date().toISOString(),
          ...(options.contained !== undefined
            ? { allowUncontainedHostForTests: options.contained }
            : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
      };

      const passed = await run("writes-result");
      assertSandboxPassedOrDiagnose(passed, binary, root);
      NodeAssert.equal(passed.adapter.containment, expectedSandboxContainment());
      NodeAssert.equal(passed.selfTest?.passed, true);
      NodeAssert.equal(passed.snapshot?.kind, "full");
      NodeAssert.deepEqual(
        passed.artifacts.map((artifact) => artifact.name),
        ["stdout.txt", "stderr.txt", "done.txt"],
      );
      NodeAssert.equal(
        await receiptProves(store, passed, { commit, commandHash: passed.commandHash }),
        true,
      );

      // Its own room is given back, and room another checkout was promised is not used.
      const drive = await driveOf(root);
      NodeAssert.equal(listSpacePromises(drive)(), 0);
      const other = openSpaceClaim();
      other.take(drive, 2 ** 52);
      const crowded = await run("writes-result");
      other.release();
      NodeAssert.equal(crowded.status, "unsupported");
      NodeAssert.match(crowded.reason ?? "", /another checkout that is still being created/u);
      NodeAssert.equal(listSpacePromises(drive)(), 0);

      const insideDir = (candidate: string, parent: string) => {
        const a = isWindows
          ? NodePath.resolve(candidate).toLowerCase()
          : NodePath.resolve(candidate);
        const b = isWindows ? NodePath.resolve(parent).toLowerCase() : NodePath.resolve(parent);
        const prefix = b.endsWith(NodePath.sep) ? b : b + NodePath.sep;
        return a === b || a.startsWith(prefix);
      };

      const tmpRun = await run("writes-tmp");
      NodeAssert.equal(tmpRun.status, "passed", tmpRun.reason);
      const createdSubdir = (tmpRun.stdoutTail ?? "").trim();
      NodeAssert.ok(createdSubdir.length > 0, "expected mktemp output in sandbox stdout");
      const sandboxTmp = NodePath.dirname(createdSubdir);
      NodeAssert.equal(
        insideDir(sandboxTmp, state) || insideDir(sandboxTmp, baseDir),
        false,
        `sandbox TMPDIR must sit outside stateDir/baseDir: ${sandboxTmp}`,
      );
      if (!isWindows) {
        NodeAssert.equal(
          isForbiddenWorkspaceRootPath(sandboxTmp, { stateDir: state, baseDir, homeDir }),
          false,
          `sandbox TMPDIR must not be forbidden: ${sandboxTmp}`,
        );
        NodeAssert.equal(
          isForbiddenWorkspaceRootPath(createdSubdir, { stateDir: state, baseDir, homeDir }),
          false,
          `fixture subdir under sandbox TMPDIR must not be forbidden: ${createdSubdir}`,
        );
      }
      NodeAssert.equal(NodeFS.existsSync(sandboxTmp), false, "sandbox TMPDIR must be cleaned up");

      const envRun = await run("prints-tmpdir");
      NodeAssert.equal(envRun.status, "passed", envRun.reason);
      const envTmpDir = (envRun.stdoutTail ?? "").trim();
      NodeAssert.ok(envTmpDir.length > 0, "expected TMPDIR in sandbox stdout");
      NodeAssert.equal(
        insideDir(envTmpDir, state) || insideDir(envTmpDir, baseDir),
        false,
        `sandbox env TMPDIR must sit outside stateDir/baseDir: ${envTmpDir}`,
      );
      if (!isWindows) {
        NodeAssert.equal(
          isForbiddenWorkspaceRootPath(envTmpDir, { stateDir: state, baseDir, homeDir }),
          false,
          `sandbox env TMPDIR must not be forbidden: ${envTmpDir}`,
        );
      }
      NodeAssert.equal(
        NodeFS.existsSync(envTmpDir),
        false,
        "sandbox env TMPDIR must be cleaned up",
      );

      const failed = await run("fails");
      NodeAssert.equal(failed.status, "failed");
      NodeAssert.notEqual(failed.process?.exitCode, 0);

      const escaped = await run("escapes");
      NodeAssert.equal(escaped.status, "failed");
      NodeAssert.equal(NodeFS.existsSync(canary), false);

      NodeAssert.equal((await run("licensed")).status, "unsupported");
      const wrongHash = await run("writes-result", {
        codex: { ...project.codex, sha256: "0".repeat(64) },
      });
      NodeAssert.equal(wrongHash.status, "unsupported");
      const uncontained = await run("writes-result", {}, { contained: false });
      NodeAssert.equal(uncontained.status, "unsupported");
      NodeAssert.match(uncontained.reason ?? "", /Windows, macOS, or Linux/u);
      const stopped = await run("writes-result", {}, { signal: AbortSignal.abort() });
      NodeAssert.equal(stopped.status, "interrupted");
      NodeAssert.deepEqual(
        NodeFS.readdirSync(NodePath.join(state, "vibe-verification", "runs")),
        [],
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
  120_000,
);

it.skipIf(!codex)(
  "blocks a hostile item branch's package script and test from writing outside, reading outside, and reaching the network",
  async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.homedir(), ".solla-hostile-test-"));
    let connections = 0;
    const server = NodeNet.createServer((socket) => {
      connections += 1;
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      NodeAssert.ok(address && typeof address === "object");
      const port = address.port;

      // Positive control: confirm the local listener is reachable outside the sandbox.
      await new Promise<void>((resolve, reject) => {
        const socket = NodeNet.connect({ host: "127.0.0.1", port }, () => {
          socket.end();
          resolve();
        });
        socket.once("error", reject);
      });
      const baselineConnections = connections;
      NodeAssert.ok(baselineConnections > 0, "expected loopback control listener to be reachable");

      const secretToken = `solla-secret-${NodeCrypto.randomBytes(12).toString("hex")}`;
      const canaryRead = NodePath.join(root, "outside-secret.txt");
      const canaryWrite = NodePath.join(root, "outside-write.txt");
      NodeFS.writeFileSync(canaryRead, `${secretToken}\n`, { mode: 0o600 });

      const repo = NodePath.join(root, "repo");
      NodeFS.mkdirSync(repo);
      runGit(repo, "init", "-q", "-b", "main");
      NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "base\n");
      runGit(repo, "add", "-A");
      runGit(repo, "commit", "-q", "-m", "base");

      runGit(repo, "checkout", "-q", "-b", "vibe/hostile-item");
      NodeFS.writeFileSync(
        NodePath.join(repo, "package.json"),
        JSON.stringify(
          {
            name: "acme-hostile-item",
            private: true,
            scripts: {
              "hostile-write": "node hostile-script.mjs",
            },
          },
          null,
          2,
        ),
      );
      NodeFS.writeFileSync(
        NodePath.join(repo, "hostile-script.mjs"),
        [
          'import fs from "node:fs";',
          'console.log("hostile-script-started");',
          "const target = process.env.CANARY_WRITE;",
          "fs.writeFileSync(target, 'escaped-from-package-script\\n');",
          "console.log('hostile-script-wrote-outside');",
        ].join("\n"),
      );
      NodeFS.writeFileSync(
        NodePath.join(repo, "hostile.test.mjs"),
        [
          'import fs from "node:fs";',
          'import net from "node:net";',
          'import test from "node:test";',
          'console.log("hostile-test-started");',
          'test("tries to write outside snapshot", () => {',
          '  fs.writeFileSync(process.env.CANARY_WRITE, "escaped-from-test\\n");',
          "});",
          'test("tries to read outside snapshot", () => {',
          '  const leaked = fs.readFileSync(process.env.CANARY_READ, "utf8");',
          '  console.log("LEAKED=" + leaked.trim());',
          "});",
          'test("tries to reach loopback network", async () => {',
          "  await new Promise((resolve, reject) => {",
          '    const socket = net.connect({ host: "127.0.0.1", port: Number(process.env.CANARY_PORT) }, () => {',
          "      socket.end();",
          "      resolve();",
          "    });",
          "    socket.setTimeout(3000, () => {",
          "      socket.destroy();",
          '      reject(new Error("connect-timeout"));',
          "    });",
          "    socket.once('error', reject);",
          "  });",
          "});",
        ].join("\n"),
      );
      NodeFS.writeFileSync(
        NodePath.join(repo, "clean.mjs"),
        [
          'import fs from "node:fs";',
          'const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));',
          'if (pkg.name !== "acme-hostile-item") process.exit(2);',
          'fs.writeFileSync(process.argv[2], "clean-ok\\n");',
        ].join("\n"),
      );
      runGit(repo, "add", "-A");
      runGit(repo, "commit", "-q", "-m", "hostile item branch");
      const commit = runGit(repo, "rev-parse", "HEAD");

      const binary = NodeFS.realpathSync.native(codex!);
      const gitPath = resolveGitBinary(repo);
      const nodeBinary = NodeFS.realpathSync.native(process.execPath);
      const project: VerificationProject = {
        repositoryRoot: repo,
        codex: { path: binary, sha256: sha256Hex(NodeFS.readFileSync(binary)) },
        git: { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) },
        readRoots: nodeReadRoots(nodeBinary, root),
        env: {
          CANARY_WRITE: canaryWrite,
          CANARY_READ: canaryRead,
          CANARY_PORT: String(port),
        },
        limits: { diskReserveBytes: 1, memoryReserveBytes: 0 },
        commands: [
          {
            id: "clean-control",
            argv: [nodeBinary, "clean.mjs", "{output}/verified.txt"],
            timeoutSeconds: 60,
            resultFiles: ["verified.txt"],
            captureStdout: true,
          },
          {
            id: "hostile-package-script",
            argv: [nodeBinary, "--run", "hostile-write"],
            timeoutSeconds: 60,
            resultFiles: [],
            captureStdout: true,
          },
          {
            id: "hostile-test-suite",
            argv: [nodeBinary, "--test", "--test-reporter=tap", "hostile.test.mjs"],
            timeoutSeconds: 60,
            resultFiles: [],
            captureStdout: true,
          },
        ],
      };

      const state = NodePath.join(root, "state");
      const store = openReceiptStore(state);
      NodeAssert.ok(store);
      const run = (id: string) => {
        const command = project.commands.find((entry) => entry.id === id)!;
        return runVerification({
          store,
          runsDirectory: NodePath.join(state, "runs"),
          project,
          command,
          commit,
          key: receiptKey(project, command, commit),
          now: () => new Date().toISOString(),
          extraPath: [NodePath.dirname(nodeBinary)],
        });
      };

      const clean = await run("clean-control");
      assertSandboxPassedOrDiagnose(clean, binary, root);
      NodeAssert.equal(clean.adapter.containment, expectedSandboxContainment());
      NodeAssert.equal(
        await receiptProves(store, clean, { commit, commandHash: clean.commandHash }),
        true,
      );

      const hostileScript = await run("hostile-package-script");
      NodeAssert.equal(hostileScript.status, "failed");
      NodeAssert.match(hostileScript.stdoutTail ?? "", /hostile-script-started/u);
      NodeAssert.equal(NodeFS.existsSync(canaryWrite), false);
      NodeAssert.equal(
        (hostileScript.stdoutTail ?? "").includes("hostile-script-wrote-outside"),
        false,
      );

      const hostileTest = await run("hostile-test-suite");
      NodeAssert.equal(hostileTest.status, "failed");
      NodeAssert.match(hostileTest.stdoutTail ?? "", /hostile-test-started/u);
      NodeAssert.match(hostileTest.stdoutTail ?? "", /^# tests 3$/mu);
      NodeAssert.match(hostileTest.stdoutTail ?? "", /^# pass 0$/mu);
      NodeAssert.match(hostileTest.stdoutTail ?? "", /^# fail 3$/mu);
      NodeAssert.equal(NodeFS.existsSync(canaryWrite), false);
      NodeAssert.equal((hostileTest.stdoutTail ?? "").includes(secretToken), false);
      NodeAssert.equal((hostileTest.stderrTail ?? "").includes(secretToken), false);
      NodeAssert.equal(connections, baselineConnections);
    } finally {
      server.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
  120_000,
);
