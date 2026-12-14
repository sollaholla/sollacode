// @effect-diagnostics nodeBuiltinImport:off - Shared host-tool and diagnostic helpers for real-sandbox integration tests.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { isWindows, systemRoot } from "./files.ts";
import type { VerificationReceipt } from "./receipts.ts";
import { runLayout, sandboxArgs, sandboxEnv } from "./sandbox.ts";

export function expectedSandboxContainment(): "windows-mxc" | "macos-seatbelt" | "linux-codex" {
  if (isWindows) return "windows-mxc";
  if (NodeOS.type() === "Darwin") return "macos-seatbelt";
  return "linux-codex";
}

export function runGit(cwd: string, ...args: string[]): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      ...(isWindows
        ? {
            SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
            SystemDrive: (process.env.SystemRoot ?? "C:\\Windows").slice(0, 2),
            USERPROFILE: process.env.USERPROFILE ?? NodeOS.homedir(),
            TEMP: process.env.TEMP ?? NodeOS.tmpdir(),
            TMP: process.env.TMP ?? NodeOS.tmpdir(),
          }
        : {}),
      GIT_CONFIG_NOSYSTEM: "1",
      // Git for Windows refuses `\\.\nul` (os.devNull there) but accepts `NUL`.
      GIT_CONFIG_GLOBAL: isWindows ? "NUL" : NodeOS.devNull,
      GIT_AUTHOR_NAME: "Example",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Example",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    },
  })
    .toString("utf8")
    .trim();
}

export function resolveGitBinary(repo: string): string {
  const execPath = runGit(repo, "--exec-path");
  // Git for Windows keeps its DLLs beside mingw64\bin\git.exe, not libexec\git-core\git.exe.
  const candidates = isWindows
    ? [NodePath.resolve(execPath, "..", "..", "bin", "git.exe"), NodePath.join(execPath, "git.exe")]
    : [NodePath.join(execPath, "git")];
  for (const candidate of candidates) {
    if (NodeFS.existsSync(candidate)) {
      return NodeFS.realpathSync.native(candidate);
    }
  }
  const located = NodeChildProcess.execFileSync(isWindows ? "where" : "which", ["git"], {
    encoding: "utf8",
  })
    .trim()
    .split(/\r?\n/u)[0];
  NodeAssert.ok(located, "could not locate git binary");
  return NodeFS.realpathSync.native(located);
}

function pathWithin(candidate: string, parent: string): boolean {
  const a = isWindows ? candidate.toLowerCase() : candidate;
  const b = isWindows ? parent.toLowerCase() : parent;
  const prefix = b.endsWith(NodePath.sep) ? b : b + NodePath.sep;
  return a === b || a.startsWith(prefix);
}

/**
 * Minimal read roots needed to execute `process.execPath` inside Codex's
 * `:minimal` sandbox profile without exposing the test root or canaries.
 */
export function nodeReadRoots(nodeBinary: string, excludedRoot: string): string[] {
  const realNode = NodeFS.realpathSync.native(nodeBinary);
  const realExcluded = NodeFS.realpathSync.native(excludedRoot);
  const candidates = new Set<string>();
  const add = (dir: string) => {
    try {
      const resolved = NodeFS.realpathSync.native(dir);
      // Never grant the test root or a parent of it (such as the user home dir).
      if (pathWithin(realExcluded, resolved) || pathWithin(resolved, realExcluded)) {
        return;
      }
      candidates.add(resolved);
    } catch {
      // Ignore nonexistent optional directories.
    }
  };
  if (isWindows) {
    add(NodePath.dirname(realNode));
    add(NodePath.dirname(nodeBinary));
  } else {
    const binDir = NodePath.dirname(realNode);
    add(binDir);
    const prefixDir = NodePath.dirname(binDir);
    if (prefixDir !== "/" && prefixDir !== "/usr" && prefixDir !== "/usr/local") {
      add(prefixDir);
    }
    if (realNode.startsWith("/opt/homebrew/")) {
      add("/opt/homebrew");
    } else if (realNode.startsWith("/usr/local/Cellar/")) {
      add("/usr/local");
    }
    if (NodeOS.type() === "Darwin") {
      // Official Node.js macOS builds read /System/Library/OpenSSL/openssl.cnf at startup.
      add("/System/Library/OpenSSL");
    }
    const vitePlusIdx = realNode.indexOf("/.vite-plus/");
    if (vitePlusIdx >= 0) {
      add(realNode.slice(0, vitePlusIdx + "/.vite-plus".length));
    }
    add(NodePath.dirname(nodeBinary));
  }
  return [...candidates];
}

function readSysctlText(filePath: string): string {
  try {
    return NodeFS.readFileSync(filePath, "utf8").trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "ERR";
    return `<${code}>`;
  }
}

/**
 * Collects host diagnostics and one direct sandbox probe stderr when
 * `runSelfTest` fails so CI logs record the concrete failure reason rather
 * than skipping silently.
 */
export function diagnoseSandboxSelfTestFailure(
  receipt: VerificationReceipt,
  codexBinary: string,
  scratchParent: string,
): string {
  const isLinux = NodeOS.type() === "Linux";
  const failedChecks = (receipt.selfTest?.checks ?? [])
    .filter((entry) => !entry.passed)
    .map((entry) => entry.name);
  const probeRoot = NodeFS.mkdtempSync(NodePath.join(scratchParent, "sandbox-diag-"));
  let probeOutput = "";
  try {
    const layout = runLayout(probeRoot);
    for (const dir of [
      layout.work,
      layout.output,
      layout.tmp,
      layout.home,
      layout.codexHome,
      layout.localAppData,
      layout.canary,
    ]) {
      NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const probeArgv = isWindows
      ? [NodePath.join(systemRoot(), "System32", "cmd.exe"), "/c", "echo", "ok"]
      : ["/usr/bin/true"];
    const probe = NodeChildProcess.spawnSync(
      codexBinary,
      sandboxArgs({ readRoots: [], layout }, "solla_host_diag", probeArgv, isWindows),
      {
        cwd: layout.root,
        env: sandboxEnv(layout, {}, isWindows),
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    const stderr = (probe.stderr ?? "").trim().replace(/\s+/gu, " ").slice(0, 600);
    const stdout = (probe.stdout ?? "").trim().replace(/\s+/gu, " ").slice(0, 300);
    probeOutput = `exit=${String(probe.status)} signal=${String(probe.signal)} stderr=${JSON.stringify(stderr)} stdout=${JSON.stringify(stdout)}`;
  } catch (error) {
    probeOutput = `probe-error=${error instanceof Error ? error.message : String(error)}`;
  } finally {
    NodeFS.rmSync(probeRoot, { recursive: true, force: true });
  }

  const fields = [
    `reason=${receipt.reason ?? "unknown"}`,
    `failedChecks=[${failedChecks.join(", ")}]`,
    `codexVersion=${receipt.adapter.codexVersion ?? "unknown"}`,
    `os=${NodeOS.type()}/${NodeOS.release()}/${NodeOS.machine()}`,
    ...(isLinux
      ? [
          `lsm=${readSysctlText("/sys/kernel/security/lsm")}`,
          `unprivileged_userns_clone=${readSysctlText("/proc/sys/kernel/unprivileged_userns_clone")}`,
          `apparmor_restrict_unprivileged_userns=${readSysctlText("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")}`,
        ]
      : []),
    `probe=(${probeOutput})`,
  ];
  const summary = fields.join("; ");
  const tag = isLinux ? "LINUX_SANDBOX_SELF_TEST_REASON" : "HOST_SANDBOX_SELF_TEST_REASON";
  process.stderr.write(`${tag}: ${summary}\n`);
  return summary;
}

export function assertSandboxPassedOrDiagnose(
  receipt: VerificationReceipt,
  codexBinary: string,
  scratchParent: string,
): void {
  if (receipt.status === "unsupported" && receipt.selfTest?.passed === false) {
    const detail = diagnoseSandboxSelfTestFailure(receipt, codexBinary, scratchParent);
    const label = NodeOS.type() === "Linux" ? "Linux" : NodeOS.type();
    NodeAssert.fail(`${label} sandbox self-test failed on this host: ${detail}`);
  }
  NodeAssert.equal(
    receipt.status,
    "passed",
    [
      receipt.reason,
      receipt.tool?.path ? `tool=${receipt.tool.path}` : undefined,
      receipt.stderrTail ? `stderr=${JSON.stringify(receipt.stderrTail.slice(-600))}` : undefined,
      receipt.stdoutTail ? `stdout=${JSON.stringify(receipt.stdoutTail.slice(-300))}` : undefined,
    ]
      .filter(Boolean)
      .join(" | "),
  );
}
