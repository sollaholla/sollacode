// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Paths, argv and real child processes.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import { describe, it } from "vite-plus/test";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

import {
  VerificationConfig,
  type VerificationCommand,
  type VerificationProject,
  commandHash,
  formatVerificationSchemaError,
  fullyQualified,
  programProblem,
} from "./config.ts";
import { parseUnittestSummary, runProcess } from "./execute.ts";
import { hashFile, isWindows, systemRoot } from "./files.ts";
import { openReceiptStore, receiptProves } from "./receipts.ts";
import { PathCollisions, repoPathProblem } from "./repoPaths.ts";
import { linkReadOnlyNodeModules, receiptKey, runVerification } from "./runner.ts";
import {
  expandArgv,
  hostVerificationEnv,
  isSensitiveVerificationEnvKey,
  runLayout,
  sandboxArgs,
  sandboxEnv,
} from "./sandbox.ts";

const decodeConfig = Schema.decodeUnknownExit(VerificationConfig);
const decode = (value: unknown) => decodeConfig(value, { onExcessProperty: "error" });

const project = {
  repositoryRoot: "/work/example",
  codex: { path: "/opt/example/codex", sha256: "a".repeat(64) },
  git: { path: "/opt/example/git", sha256: "b".repeat(64) },
  commands: [
    {
      id: "unit-tests",
      argv: ["/usr/bin/python3", "-I", "-B", "-m", "unittest", "{output}"],
      timeoutSeconds: 600,
      resultFiles: ["summary.json"],
      summary: "python-unittest" as const,
      required: true,
    },
  ],
};

describe("repository paths", () => {
  it("accepts ordinary paths", () => {
    for (const path of ["a", "src/main.py", "Assets/Example Scene.unity", "docs/v1.2/readme.md"])
      NodeAssert.equal(repoPathProblem(path), undefined, path);
  });

  it("refuses traversal, git metadata, devices, streams and runner-owned names", () => {
    // Letters that fold onto reserved names on a case-insensitive filesystem.
    NodeAssert.equal(repoPathProblem(".\u017Folla-verify/output/report.json"), "reserved");
    NodeAssert.equal(repoPathProblem(".g\u0131t/config"), "git");
    // Names that make libuv before 1.52 abort the process on Windows.
    for (const name of ["src/\u{10FFFF}.txt", "a\uFFFF", "b\uFDD0", "\u{F0000}/x", "c\u{1FFFE}"])
      NodeAssert.equal(repoPathProblem(name), "character", JSON.stringify(name));
    NodeAssert.equal(repoPathProblem("caf\u00e9/\u{1F600}.txt"), undefined);
    // NTFS 8.3 aliases could name a long sibling directory.
    for (const alias of ["LONGDI~1/b.py", "src/progra~2", "docs~9.md"])
      NodeAssert.equal(repoPathProblem(alias), "short-name", alias);
    for (const path of [
      "",
      "/abs",
      "a//b",
      "a/./b",
      "../x",
      "a/../b",
      ".git/config",
      "sub/.GIT/hooks/x",
      "GIT~1/config",
      "a/CON",
      "a/nul.txt",
      "COM1.log",
      "file:stream",
      "a\\b",
      "trailing.",
      "trailing ",
      "a\u0000b",
      "line\nbreak",
      ".solla-verify/output/x",
      ".SOLLA-VERIFY",
      "x".repeat(256),
    ])
      NodeAssert.notEqual(repoPathProblem(path), undefined, JSON.stringify(path));
  });

  it("refuses names that collide on case-insensitive filesystems", () => {
    const seen = new PathCollisions();
    NodeAssert.equal(seen.add("src/Main.py"), true);
    NodeAssert.equal(seen.add("SRC/main.py"), false);
    NodeAssert.equal(seen.add("src/main.PY/inner"), false);
    NodeAssert.equal(seen.add("docs"), true);
    NodeAssert.equal(seen.add("Docs/x"), false);
    // NTFS uppercases both sigmas to the same letter.
    NodeAssert.equal(seen.add("\u03a3/test_one.py"), true);
    NodeAssert.equal(seen.add("\u03c2/__init__.py"), false);
    NodeAssert.equal(seen.add("Tests/test_one.py"), true);
    NodeAssert.equal(seen.add("tests/__init__.py"), false);
    NodeAssert.equal(seen.add("Tests/inner/a.py"), true);
    NodeAssert.equal(seen.add("Tests/Inner/b.py"), false);
    NodeAssert.equal(seen.add("caf\u00e9"), true);
    NodeAssert.equal(seen.add("cafe\u0301"), false);
  });
});

describe("owner configuration", () => {
  it("accepts a bounded project and hashes everything that changes a result", () => {
    const decoded = decode({ version: 1, projects: [project] });
    NodeAssert.equal(decoded._tag, "Success");
    const base = commandHash(project, project.commands[0]!);
    NodeAssert.match(base, /^[0-9a-f]{64}$/u);
    NodeAssert.equal(commandHash({ ...project }, { ...project.commands[0]! }), base);
    for (const changed of [
      { ...project, env: { EXAMPLE: "1" } },
      { ...project, readRoots: ["/opt/example"] },
      { ...project, codex: { ...project.codex, sha256: "b".repeat(64) } },
      { ...project, limits: { maxFiles: 10 } },
    ])
      NodeAssert.notEqual(commandHash(changed, project.commands[0]!), base);
    NodeAssert.notEqual(
      commandHash(project, { ...project.commands[0]!, includeRoots: ["src"] }),
      base,
    );
  });

  it("binds commands to criterion IDs without changing what their receipts prove", () => {
    const command = project.commands[0]!;
    const bound = { ...command, criteria: ["C1", "C12"] };
    NodeAssert.equal(
      decode({ version: 1, projects: [{ ...project, commands: [bound] }] })._tag,
      "Success",
    );
    // The binding decides which criteria a receipt may be cited for, not its result.
    NodeAssert.equal(commandHash(project, bound), commandHash(project, command));
    for (const criteria of [[], ["c1"], ["C0"], ["C1000"], ["lint"], ["C1", "C1"]])
      NodeAssert.equal(
        decode({ version: 1, projects: [{ ...project, commands: [{ ...command, criteria }] }] })
          ._tag,
        "Failure",
        JSON.stringify(criteria),
      );
  });

  it("refuses unknown keys, shells, scripts, relative programs and unsafe roots", () => {
    const command = project.commands[0]!;
    for (const bad of [
      { ...project, extra: true },
      { ...project, commands: [{ ...command, shell: true }] },
      { ...project, commands: [{ ...command, argv: ["python3", "x.py"] }] },
      { ...project, commands: [{ ...command, argv: ["/bin/sh", "-c", "x"] }] },
      {
        ...project,
        commands: [{ ...command, argv: ["C:\\Windows\\System32\\cmd.exe", "/c", "x"] }],
      },
      { ...project, commands: [{ ...command, argv: ["/opt/example/run.sh"] }] },
      { ...project, commands: [{ ...command, argv: ["/opt/example/run.ps1"] }] },
      { ...project, commands: [{ ...command, argv: ["/usr/bin/env", "python3"] }] },
      { ...project, commands: [{ ...command, argv: ["/usr/bin/python3", "a\nb"] }] },
      { ...project, commands: [{ ...command, includeRoots: ["../outside"] }] },
      { ...project, commands: [{ ...command, includeRoots: [".git"] }] },
      { ...project, commands: [{ ...command, resultFiles: ["../escape"] }] },
      { ...project, commands: [{ ...command, resultFiles: ["stdout.txt"] }] },
      { ...project, commands: [{ ...command, resultFiles: ["Stderr.TXT"] }] },
      { ...project, commands: [{ ...command, resultFiles: ["a.json", "A.json"] }] },
      { ...project, commands: [{ ...command, resultFiles: ["con.txt"] }] },
      { ...project, commands: [{ ...command, id: "Bad Id" }] },
      { ...project, commands: [command, command] },
      { ...project, env: { Path: "/x" } },
      { ...project, env: { systemroot: "/x" } },
      { ...project, env: { LocalAppData: "/x" } },
      { ...project, env: { EXAMPLE: "1", example: "2" } },
      { ...project, readRoots: ["relative/path"] },
      { ...project, readRoots: ["/opt/it's"] },
      { ...project, codex: { ...project.codex, sha256: "short" } },
    ])
      NodeAssert.equal(
        decode({ version: 1, projects: [bad] })._tag,
        "Failure",
        JSON.stringify(bad),
      );
    NodeAssert.equal(programProblem("/usr/bin/python3"), undefined);
    // Windows paths must carry a drive: `\\Tools` follows whichever drive a process starts on.
    for (const path of ["C:/Tools/codex.exe", "d:\\Tools\\git.exe"])
      NodeAssert.equal(fullyQualified(path, true), true, path);
    for (const path of [
      "/Tools/codex.exe",
      "\\Tools\\codex.exe",
      "C:Tools\\codex.exe",
      "\\\\server\\share\\codex.exe",
      "//server/share/codex.exe",
      "\\\\?\\C:\\codex.exe",
      "C://server/codex.exe",
    ])
      NodeAssert.equal(fullyQualified(path, true), false, path);
    const saved = process.env.SystemRoot;
    try {
      for (const [value, expected] of [
        ["D:\\Windows", "D:\\Windows"],
        ["\\Windows", "C:\\Windows"],
        ["\\\\server\\share", "C:\\Windows"],
        ["C:\\Windows;D:\\x", "C:\\Windows"],
      ]) {
        process.env.SystemRoot = value;
        NodeAssert.equal(systemRoot(), expected, value);
      }
    } finally {
      if (saved === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = saved;
    }
    NodeAssert.equal(fullyQualified("/usr/bin/git", false), true);
    NodeAssert.equal(fullyQualified("usr/bin/git", false), false);
    NodeAssert.notEqual(programProblem("C:\\Tools\\PowerShell.EXE"), undefined);
  });
});

describe("sandbox arguments", () => {
  const layout = runLayout("/runs/r1");

  it("pins the POSIX profile: minimal reads, the work root writable, no shared /tmp, no network", () => {
    NodeAssert.deepEqual(
      sandboxArgs(
        { readRoots: ["/opt/example"], layout },
        "solla_verify_p1",
        ["/usr/bin/python3", "-V"],
        false,
      ),
      [
        "sandbox",
        "-C",
        layout.work,
        "-P",
        "solla_verify_p1",
        "-c",
        "permissions.solla_verify_p1.filesystem={':minimal'='read',':workspace_roots'={'.'='write'},':slash_tmp'='none','/opt/example'='read'}",
        "-c",
        "permissions.solla_verify_p1.network.enabled=false",
        "--",
        "/usr/bin/python3",
        "-V",
      ],
    );
  });

  it("pins the Windows profile to the unelevated MXC sandbox", () => {
    NodeAssert.deepEqual(
      sandboxArgs(
        { readRoots: ["C:/ProgramData/miniconda3"], layout },
        "solla_verify_p2",
        ["C:/Python/python.exe"],
        true,
      ),
      [
        "sandbox",
        "--enable",
        "prefer_mxc",
        "-C",
        layout.work,
        "-P",
        "solla_verify_p2",
        "-c",
        "permissions.solla_verify_p2.filesystem={':minimal'='read',':workspace_roots'={'.'='write'},'C:/ProgramData/miniconda3'='read'}",
        "-c",
        "permissions.solla_verify_p2.network.enabled=false",
        "--",
        "C:/Python/python.exe",
      ],
    );
  });

  it("keeps the snapshot root writable when running with a subdirectory cwd", () => {
    const subCwd = `${layout.work}/packages/server`;
    NodeAssert.deepEqual(
      sandboxArgs(
        { readRoots: ["/opt/example"], layout },
        "solla_verify_p3",
        ["/usr/bin/node", "-v"],
        false,
        subCwd,
      ),
      [
        "sandbox",
        "-C",
        subCwd,
        "-P",
        "solla_verify_p3",
        "-c",
        `permissions.solla_verify_p3.filesystem={':minimal'='read',':workspace_roots'={'.'='write'},'${layout.work}'='write',':slash_tmp'='none','/opt/example'='read'}`,
        "-c",
        "permissions.solla_verify_p3.network.enabled=false",
        "--",
        "/usr/bin/node",
        "-v",
      ],
    );
  });

  it("gives commands only the run directories and the owner's variables", () => {
    const env = sandboxEnv(layout, { EXAMPLE: "1", HOME: "/owner-home" });
    NodeAssert.equal(env.EXAMPLE, "1");
    NodeAssert.equal(env.HOME, layout.home);
    NodeAssert.equal(env.TMPDIR, layout.tmp);
    NodeAssert.equal(env.CODEX_HOME, layout.codexHome);
    NodeAssert.equal(env.T3_MCP_BEARER_TOKEN, undefined);
    // MXC needs a nonempty LOCALAPPDATA: a fresh run directory beside `work`, never the host's.
    const windows = sandboxEnv(layout, { LOCALAPPDATA: "C:/Users/me/AppData/Local" }, true);
    NodeAssert.equal(windows.LOCALAPPDATA, layout.localAppData);
    NodeAssert.match(windows.SystemDrive ?? "", /^[A-Za-z]:$/u);
    // Owner variables cannot replace the runner's in any letter case.
    const shadowed = sandboxEnv(
      layout,
      {
        Path: "D:/evil",
        systemroot: "D:/evil",
        WinDir: "D:/evil",
        SYSTEMDRIVE: "D:",
        temp: "D:/t",
      },
      true,
    );
    for (const [name, value] of Object.entries(shadowed))
      NodeAssert.ok(!String(value).startsWith("D:"), name);
    NodeAssert.equal(NodePath.dirname(layout.localAppData), NodePath.dirname(layout.work));
    NodeAssert.equal(env.LOCALAPPDATA, undefined);
    NodeAssert.deepEqual(
      expandArgv(["--out", "{output}", "{output}/report.json", "{tmp}/t", "x{output}"], layout),
      [
        "--out",
        layout.output,
        NodePath.join(layout.output, "report.json"),
        NodePath.join(layout.tmp, "t"),
        "x{output}",
      ],
    );
  });
});

describe("unittest summaries", () => {
  const summary = (text: string) => parseUnittestSummary(Buffer.from(text));

  it("reads counts from the closing lines", () => {
    NodeAssert.deepEqual(summary("..\n------\nRan 2 tests in 0.010s\n\nOK\n"), {
      ran: 2,
      failures: 0,
      errors: 0,
      skipped: 0,
      expectedFailures: 0,
      unexpectedSuccesses: 0,
      ok: true,
    });
    NodeAssert.equal(summary("Ran 5 tests in 1.2s\n\nOK (skipped=2)")?.skipped, 2);
    // Counts a command could inflate past a safe integer are refused, not rounded.
    NodeAssert.equal(summary(`Ran ${"9".repeat(400)} tests in 0.1s\n\nOK`), undefined);
    NodeAssert.equal(summary(`Ran 3 tests in 0.1s\n\nOK (skipped=${"9".repeat(20)})`), undefined);
    NodeAssert.deepEqual(
      summary("Ran 1 test in 0.1s\n\nFAILED (failures=1, errors=2, skipped=3)\n"),
      {
        ran: 1,
        failures: 1,
        errors: 2,
        skipped: 3,
        expectedFailures: 0,
        unexpectedSuccesses: 0,
        ok: false,
      },
    );
  });

  it("refuses output that does not end like unittest", () => {
    for (const text of ["", "OK", "Ran 2 tests in 0.1s\n\nOK\nextra line", "Ran x tests\nOK"])
      NodeAssert.equal(summary(text), undefined, text);
  });
});

describe("running processes", () => {
  const posix = NodePath.sep === "/";
  const base = {
    cwd: "/",
    env: { PATH: "/usr/bin:/bin" },
    timeoutMs: 20_000,
    maxOutputBytes: 64 * 1024,
  };

  it("never starts a process once the run is stopped", async () => {
    const controller = new AbortController();
    controller.abort();
    const outcome = await runProcess({
      ...base,
      program: "/bin/echo",
      args: ["started"],
      signal: controller.signal,
    });
    NodeAssert.equal(outcome.signal, "aborted");
    NodeAssert.equal(outcome.stdout.length, 0);
  });

  it.skipIf(!posix)(
    "ends with the process even when a descendant keeps its output open",
    async () => {
      // The trusted test argv uses a shell; owner commands never may.
      const outcome = await runProcess({
        ...base,
        program: "/bin/sh",
        args: ["-c", "/bin/sleep 30 & echo $!"],
      });
      NodeAssert.equal(outcome.exitCode, 0);
      NodeAssert.ok(outcome.durationMs < 15_000, String(outcome.durationMs));
      NodeAssert.equal(outcome.survivors, true);
      const child = Number(outcome.stdout.toString("utf8").trim());
      // SIGKILL is already sent; the OS reaps the orphan asynchronously.
      const alive = () => {
        try {
          process.kill(child, 0);
          return true;
        } catch {
          return false;
        }
      };
      for (let attempt = 0; attempt < 50 && alive(); attempt++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      NodeAssert.equal(alive(), false);
    },
  );

  it.skipIf(!posix)("stops a run when its guard reports a problem", async () => {
    const outcome = await runProcess({
      ...base,
      program: "/bin/sleep",
      args: ["30"],
      guard: () => "free disk space fell below the reserve",
    });
    NodeAssert.equal(outcome.stoppedBy, "free disk space fell below the reserve");
    NodeAssert.ok(outcome.durationMs < 15_000);
  });
});

describe("verification config ergonomics", () => {
  it("normalizes uppercase sha256 pins to lowercase and treats omitted resultFiles identically to []", () => {
    const withUpper = decode({
      version: 1,
      projects: [
        {
          repositoryRoot: "/work/example",
          codex: { path: "/opt/example/codex", sha256: "A".repeat(64) },
          git: { path: "/opt/example/git", sha256: "B".repeat(64) },
          commands: [
            {
              id: "smoke",
              argv: ["/usr/bin/true"],
              timeoutSeconds: 60,
            },
          ],
        },
      ],
    });
    NodeAssert.equal(withUpper._tag, "Success");
    if (withUpper._tag !== "Success") return;
    const p1 = withUpper.value.projects[0]!;
    NodeAssert.equal(p1.codex.sha256, "a".repeat(64));
    NodeAssert.equal(p1.git.sha256, "b".repeat(64));
    const withEmpty = decode({
      version: 1,
      projects: [
        {
          repositoryRoot: "/work/example",
          codex: { path: "/opt/example/codex", sha256: "a".repeat(64) },
          git: { path: "/opt/example/git", sha256: "b".repeat(64) },
          commands: [
            {
              id: "smoke",
              argv: ["/usr/bin/true"],
              timeoutSeconds: 60,
              resultFiles: [],
            },
          ],
        },
      ],
    });
    NodeAssert.equal(withEmpty._tag, "Success");
    if (withEmpty._tag !== "Success") return;
    const p2 = withEmpty.value.projects[0]!;
    NodeAssert.equal(commandHash(p1, p1.commands[0]!), commandHash(p2, p2.commands[0]!));
  });

  it("formats schema errors with the offending path cleanly", () => {
    const bad = decode({
      version: 1,
      projects: [
        {
          repositoryRoot: "/work/example",
          codex: { path: "/opt/example/codex", sha256: "not-hex" },
          git: { path: "/opt/example/git", sha256: "b".repeat(64) },
          commands: [],
        },
      ],
    });
    NodeAssert.equal(bad._tag, "Failure");
    if (bad._tag !== "Failure") return;
    const fail = bad.cause.reasons.find((reason) => reason._tag === "Fail");
    NodeAssert.ok(fail && fail._tag === "Fail");
    const formatted = formatVerificationSchemaError(fail.error.issue);
    NodeAssert.match(formatted, /projects\[0\]\.codex\.sha256/u);
    NodeAssert.ok(formatted.length <= 320);
  });
});

describe("node_modules snapshot projection", () => {
  it("rewrites workspace links into the snapshot so main-checkout-only files never resolve", () => {
    const tmp = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-nm-proj-")),
    );
    try {
      const repo = NodePath.join(tmp, "repo");
      const work = NodePath.join(tmp, "work");
      NodeFS.mkdirSync(NodePath.join(repo, "packages", "shared"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(repo, "apps", "server", "node_modules", "@acme"), {
        recursive: true,
      });
      NodeFS.mkdirSync(NodePath.join(repo, "node_modules", "third-party"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(repo, "packages", "shared", "index.js"),
        "export const version = 'main-checkout';\n",
      );
      NodeFS.writeFileSync(
        NodePath.join(repo, "packages", "shared", "only-in-main.js"),
        "export const leaked = true;\n",
      );
      NodeFS.writeFileSync(
        NodePath.join(repo, "node_modules", "third-party", "index.js"),
        "export const ok = true;\n",
      );
      NodeFS.symlinkSync(
        NodePath.join(repo, "packages", "shared"),
        NodePath.join(repo, "apps", "server", "node_modules", "@acme", "shared"),
        "dir",
      );

      // Snapshot contains the reviewed commit version (without `only-in-main.js`).
      NodeFS.mkdirSync(NodePath.join(work, "packages", "shared"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(work, "apps", "server"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(work, "packages", "shared", "index.js"),
        "export const version = 'reviewed-commit';\n",
      );

      linkReadOnlyNodeModules(repo, work);

      const projectedShared = NodePath.join(
        work,
        "apps",
        "server",
        "node_modules",
        "@acme",
        "shared",
      );
      NodeAssert.equal(
        NodeFS.readFileSync(NodePath.join(projectedShared, "index.js"), "utf8"),
        "export const version = 'reviewed-commit';\n",
      );
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(projectedShared, "only-in-main.js")), false);
      NodeAssert.equal(
        NodeFS.existsSync(NodePath.join(work, "node_modules", "third-party", "index.js")),
        true,
      );
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("host-worktree verification security and isolation", () => {
  it("keeps host SDK variables while stripping Solla internals, SSH agents, and credentials", () => {
    NodeAssert.equal(isSensitiveVerificationEnvKey("T3CODE_AUTH_TOKEN"), true);
    NodeAssert.equal(isSensitiveVerificationEnvKey("SOLLA_SECRET"), true);
    NodeAssert.equal(isSensitiveVerificationEnvKey("OPENAI_API_KEY"), true);
    NodeAssert.equal(isSensitiveVerificationEnvKey("ANTHROPIC_API_KEY"), true);
    NodeAssert.equal(isSensitiveVerificationEnvKey("GITHUB_TOKEN"), true);
    NodeAssert.equal(isSensitiveVerificationEnvKey("SSH_AUTH_SOCK"), true);
    NodeAssert.equal(isSensitiveVerificationEnvKey("ELECTRON_RUN_AS_NODE"), true);
    NodeAssert.equal(isSensitiveVerificationEnvKey("CUSTOM_PASSWORD"), true);
    NodeAssert.equal(isSensitiveVerificationEnvKey("FLUTTER_ROOT"), false);
    NodeAssert.equal(isSensitiveVerificationEnvKey("PUB_CACHE"), false);
    NodeAssert.equal(isSensitiveVerificationEnvKey("PYTHONPATH"), false);
    NodeAssert.equal(isSensitiveVerificationEnvKey("APPDATA"), false);

    const env = hostVerificationEnv({
      tmpDir: "/private/run/tmp",
      windows: false,
      extraPath: ["/private/work/node_modules/.bin"],
      owner: { FLUTTER_ROOT: "/opt/flutter", T3CODE_LEAK: "blocked" },
      baseEnv: {
        PATH: "/opt/homebrew/bin:/usr/bin",
        HOME: "/Users/me",
        PUB_CACHE: "/Users/me/.pub-cache",
        PYTHONPATH: "/Users/me/py",
        T3CODE_HOME: "/Users/me/.solla-code",
        OPENAI_API_KEY: "sk-secret",
        SSH_AUTH_SOCK: "/tmp/agent.sock",
        ELECTRON_RUN_AS_NODE: "1",
        TMPDIR: "/tmp/host",
      },
    });
    NodeAssert.equal(env.HOME, "/Users/me");
    NodeAssert.equal(env.PUB_CACHE, "/Users/me/.pub-cache");
    NodeAssert.equal(env.PYTHONPATH, "/Users/me/py");
    NodeAssert.equal(env.FLUTTER_ROOT, "/opt/flutter");
    NodeAssert.equal(env.TMPDIR, "/private/run/tmp");
    NodeAssert.equal(env.TEMP, "/private/run/tmp");
    NodeAssert.equal(env.TMP, "/private/run/tmp");
    NodeAssert.equal(
      env.PATH?.startsWith("/private/work/node_modules/.bin:/opt/homebrew/bin"),
      true,
    );
    NodeAssert.equal(env.T3CODE_HOME, undefined);
    NodeAssert.equal(env.T3CODE_LEAK, undefined);
    NodeAssert.equal(env.OPENAI_API_KEY, undefined);
    NodeAssert.equal(env.SSH_AUTH_SOCK, undefined);
    NodeAssert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  });

  it("runs against a disposable detached worktree of the exact commit, strips secrets, cleans up, and detects Builder worktree mutation", async () => {
    const tmp = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-host-wt-")),
    );
    const prevSecret = process.env.T3CODE_TEST_SECRET_TOKEN;
    process.env.T3CODE_TEST_SECRET_TOKEN = "must-not-leak";
    try {
      const repo = NodePath.join(tmp, "repo");
      const builderWt = NodePath.join(tmp, "builder-wt");
      const stateDir = NodePath.join(tmp, "state");
      NodeFS.mkdirSync(repo, { recursive: true });
      NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

      const gitBin = NodeFS.realpathSync.native(
        NodeChildProcess.execFileSync(isWindows ? "where" : "which", ["git"], { encoding: "utf8" })
          .trim()
          .split(/\r?\n/u)[0]!,
      );
      const gitSha = await hashFile(gitBin, 2 * 1024 * 1024 * 1024);
      NodeAssert.ok(gitSha);

      const git = (cwd: string, ...args: string[]) =>
        NodeChildProcess.execFileSync(gitBin, args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Acme",
            GIT_AUTHOR_EMAIL: "work@example.com",
            GIT_COMMITTER_NAME: "Acme",
            GIT_COMMITTER_EMAIL: "work@example.com",
          },
        }).trim();

      git(repo, "init", "-b", "main");
      NodeFS.writeFileSync(NodePath.join(repo, "value.txt"), "base\n");
      git(repo, "add", ".");
      git(repo, "commit", "-m", "init");

      git(repo, "worktree", "add", "-b", "vibe/demo", builderWt, "main");
      NodeFS.writeFileSync(NodePath.join(builderWt, "value.txt"), "reviewed-commit\n");
      git(builderWt, "add", "value.txt");
      git(builderWt, "commit", "-m", "reviewed change");
      const reviewedCommit = git(builderWt, "rev-parse", "HEAD");
      // Put an uncommitted file in the Builder worktree to prove verification checks the exact commit, not dirty state.
      NodeFS.writeFileSync(NodePath.join(builderWt, "uncommitted.txt"), "dirty\n");

      const store = openReceiptStore(stateDir);
      NodeAssert.ok(store);
      const runsDirectory = NodePath.join(stateDir, "vibe-verification", "runs");

      const verifyScript = [
        "const fs = require('node:fs');",
        "const os = require('node:os');",
        "const path = require('node:path');",
        "if (fs.readFileSync('value.txt', 'utf8').trim() !== 'reviewed-commit') process.exit(2);",
        "if (fs.existsSync('uncommitted.txt')) process.exit(3);",
        "if (process.env.T3CODE_TEST_SECRET_TOKEN) process.exit(4);",
        `if (path.resolve(os.tmpdir()).startsWith(${JSON.stringify(NodePath.resolve(runsDirectory))})) process.exit(5);`,
        "console.log('verified-ok TMP=' + os.tmpdir());",
      ].join(" ");
      const cmd: VerificationCommand = {
        id: "adhoc-host-check",
        argv: [process.execPath, "-e", verifyScript],
        timeoutSeconds: 60,
        resultFiles: [],
        captureStdout: true,
      };
      const proj: VerificationProject = {
        repositoryRoot: repo,
        codex: { path: "host-worktree", sha256: "0".repeat(64) },
        git: { path: gitBin, sha256: gitSha },
        limits: { diskReserveBytes: 1, memoryReserveBytes: 0 },
        commands: [cmd],
      };
      const key = receiptKey(proj, cmd, reviewedCommit);
      const passed = await runVerification({
        store,
        runsDirectory,
        project: proj,
        command: cmd,
        commit: reviewedCommit,
        key,
        now: () => "2026-12-14T18:30:00.000Z",
        adHoc: true,
        executionMode: "host-worktree",
        builderWorktreePath: builderWt,
      });

      NodeAssert.equal(passed.status, "passed", passed.reason);
      NodeAssert.equal(passed.adapter.containment, "host-worktree");
      NodeAssert.equal(passed.selfTest?.passed, true);
      NodeAssert.equal(passed.worktreeBefore?.head, reviewedCommit);
      NodeAssert.equal(passed.worktreeBefore?.trackedClean, true);
      NodeAssert.equal(passed.worktreeAfter?.trackedClean, true);
      NodeAssert.match(passed.stdoutTail ?? "", /verified-ok/u);
      NodeAssert.equal(
        await receiptProves(store, passed, {
          commit: reviewedCommit,
          commandHash: commandHash(proj, cmd),
        }),
        true,
      );
      // Disposable worktree and per-run host temp dir must be removed and pruned.
      const worktreeList = git(repo, "worktree", "list");
      NodeAssert.equal(worktreeList.includes(passed.receiptId), false);
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(runsDirectory, passed.receiptId)), false);
      const tmpMatch = /TMP=(.+)$/mu.exec(passed.stdoutTail ?? "");
      NodeAssert.ok(tmpMatch?.[1], "expected TMP path in verification output");
      NodeAssert.equal(NodeFS.existsSync(tmpMatch[1].trim()), false);

      // Mutating the Builder's worktree during verification must fail the receipt.
      const mutateScript = `require('node:fs').writeFileSync(${JSON.stringify(NodePath.join(builderWt, "value.txt"))}, 'tampered\\n')`;
      const mutateCmd: VerificationCommand = {
        id: "adhoc-mutate-check",
        argv: [process.execPath, "-e", mutateScript],
        timeoutSeconds: 60,
        resultFiles: [],
        captureStdout: true,
      };
      const mutateProj: VerificationProject = { ...proj, commands: [mutateCmd] };
      const tampered = await runVerification({
        store,
        runsDirectory,
        project: mutateProj,
        command: mutateCmd,
        commit: reviewedCommit,
        key: receiptKey(mutateProj, mutateCmd, reviewedCommit),
        now: () => "2026-12-14T18:31:00.000Z",
        adHoc: true,
        executionMode: "host-worktree",
        builderWorktreePath: builderWt,
      });
      NodeAssert.equal(tampered.status, "failed");
      NodeAssert.match(tampered.reason ?? "", /Builder's worktree changed/u);
    } finally {
      if (prevSecret === undefined) delete process.env.T3CODE_TEST_SECRET_TOKEN;
      else process.env.T3CODE_TEST_SECRET_TOKEN = prevSecret;
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
