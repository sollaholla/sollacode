// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Runs the real Codex sandbox against a throwaway repository.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it } from "vite-plus/test";
import { isForbiddenWorkspaceRootPath } from "@t3tools/shared/fileView";

import type { VerificationProject } from "./config.ts";
import { sha256Hex } from "./files.ts";
import { openReceiptStore, receiptProves } from "./receipts.ts";
import { receiptKey, runVerification } from "./runner.ts";

// Set T3_TEST_CODEX_BINARY to the installed Codex executable (POSIX hosts).
const codex = process.env.T3_TEST_CODEX_BINARY;
const posix = NodePath.sep === "/";

it.skipIf(!codex || !posix)(
  "runs owner commands in the real sandbox and records honest receipts",
  async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.homedir(), ".solla-runner-test-"));
    try {
      const repo = NodePath.join(root, "repo");
      NodeFS.mkdirSync(repo);
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync("git", args, {
          cwd: repo,
          env: {
            PATH: process.env.PATH ?? "",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: NodeOS.devNull,
            GIT_AUTHOR_NAME: "Example",
            GIT_AUTHOR_EMAIL: "dev@example.com",
            GIT_COMMITTER_NAME: "Example",
            GIT_COMMITTER_EMAIL: "dev@example.com",
          },
        })
          .toString("utf8")
          .trim();
      git("init", "-q");
      NodeFS.writeFileSync(NodePath.join(repo, "input.txt"), "committed\n");
      git("add", "-A");
      git("commit", "-q", "-m", "init");
      const commit = git("rev-parse", "HEAD");
      const binary = NodeFS.realpathSync(codex!);
      const gitPath = NodeFS.realpathSync(NodePath.join(git("--exec-path"), "git"));
      const canary = NodePath.join(root, "outside.txt");
      const project: VerificationProject = {
        repositoryRoot: repo,
        codex: { path: binary, sha256: sha256Hex(NodeFS.readFileSync(binary)) },
        git: { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) },
        // macOS reports file cache as used memory; the guard is for Windows hosts.
        limits: { memoryReserveBytes: 0 },
        commands: [
          {
            id: "writes-result",
            argv: ["/usr/bin/touch", "{output}/done.txt"],
            timeoutSeconds: 60,
            resultFiles: ["done.txt"],
            captureStdout: true,
            required: true,
          },
          {
            id: "writes-tmp",
            argv: ["/usr/bin/mktemp", "-d", "{tmp}/fixture.XXXXXX"],
            timeoutSeconds: 60,
            resultFiles: [],
            captureStdout: true,
          },
          {
            id: "prints-tmpdir",
            argv: ["/usr/bin/printenv", "TMPDIR"],
            timeoutSeconds: 60,
            resultFiles: [],
            captureStdout: true,
          },
          { id: "fails", argv: ["/bin/ls", "missing-file"], timeoutSeconds: 60, resultFiles: [] },
          { id: "escapes", argv: ["/usr/bin/touch", canary], timeoutSeconds: 60, resultFiles: [] },
          {
            id: "licensed",
            argv: ["/usr/bin/true"],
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
      NodeAssert.equal(passed.status, "passed", passed.reason);
      if (NodeOS.type() === "Darwin") {
        NodeAssert.equal(passed.adapter.containment, "macos-seatbelt");
      }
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

      const tmpRun = await run("writes-tmp");
      NodeAssert.equal(tmpRun.status, "passed", tmpRun.reason);
      const createdSubdir = (tmpRun.stdoutTail ?? "").trim();
      NodeAssert.ok(createdSubdir.length > 0, "expected mktemp output in sandbox stdout");
      const sandboxTmp = NodePath.dirname(createdSubdir);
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
      NodeAssert.equal(NodeFS.existsSync(sandboxTmp), false, "sandbox TMPDIR must be cleaned up");

      const envRun = await run("prints-tmpdir");
      NodeAssert.equal(envRun.status, "passed", envRun.reason);
      const envTmpDir = (envRun.stdoutTail ?? "").trim();
      NodeAssert.ok(envTmpDir.length > 0, "expected TMPDIR in sandbox stdout");
      NodeAssert.equal(
        isForbiddenWorkspaceRootPath(envTmpDir, { stateDir: state, baseDir, homeDir }),
        false,
        `sandbox env TMPDIR must not be forbidden: ${envTmpDir}`,
      );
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
      if (NodeOS.type() === "Darwin") {
        const uncontained = await run("writes-result", {}, { contained: false });
        NodeAssert.equal(uncontained.status, "unsupported");
        NodeAssert.match(uncontained.reason ?? "", /Windows or macOS/u);
      }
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
