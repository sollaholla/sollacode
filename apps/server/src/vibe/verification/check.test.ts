// @effect-diagnostics nodeBuiltinImport:off - Builds throwaway owner files, tools and git repositories on disk.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, it } from "vite-plus/test";

import {
  type CheckOptions,
  type ConfigCheck,
  type HostPlatform,
  checkVerificationConfig,
} from "./check.ts";
import {
  VERIFICATION_CONFIG_FILE,
  commandCostTier,
  commandHash,
  commandScope,
  loadVerificationConfig,
} from "./config.ts";
import { hashFile, isWindows, sha256Hex } from "./files.ts";

// The real git behind the one on PATH, pinned the way an owner pins it.
const execPath = NodeChildProcess.execFileSync("git", ["--exec-path"]).toString().trim();
const gitPath = NodeFS.realpathSync(
  isWindows
    ? NodePath.resolve(execPath, "..", "..", "bin", "git.exe")
    : NodePath.join(execPath, "git"),
);
const gitPin = { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) };

let root: string;
let stateDir: string;
let repo: string;
let tools: string;

beforeEach(() => {
  root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-check-")));
  stateDir = NodePath.join(root, "state");
  repo = NodePath.join(root, "repo");
  tools = NodePath.join(root, "tools");
  for (const dir of [stateDir, repo, tools]) NodeFS.mkdirSync(dir);
});
afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

const writeConfig = (value: unknown, dir = stateDir) =>
  NodeFS.writeFileSync(
    NodePath.join(dir, VERIFICATION_CONFIG_FILE),
    typeof value === "string" ? value : JSON.stringify(value),
  );

const command = {
  id: "unit-tests",
  argv: ["/usr/bin/python3", "-I", "-m", "unittest"],
  timeoutSeconds: 600,
};
const project = () => ({
  repositoryRoot: repo,
  codex: { path: "/opt/example/codex", sha256: "a".repeat(64) },
  git: { path: "/opt/example/git", sha256: "b".repeat(64) },
  env: { EXAMPLE_TOKEN: "do-not-print-me" },
  commands: [command],
});

describe("owner configuration decoding", () => {
  it("decodes a missing resultFiles as [] with the same commandHash as the explicit form", () => {
    writeConfig({ version: 1, projects: [project()] });
    const absent = loadVerificationConfig(stateDir);
    writeConfig({
      version: 1,
      projects: [{ ...project(), commands: [{ ...command, resultFiles: [] }] }],
    });
    const explicit = loadVerificationConfig(stateDir);
    NodeAssert.equal(absent.status, "ok");
    NodeAssert.equal(explicit.status, "ok");
    if (absent.status !== "ok" || explicit.status !== "ok") return;
    const [a, b] = [absent.config.projects[0]!, explicit.config.projects[0]!];
    NodeAssert.deepEqual(a.commands[0]!.resultFiles, []);
    NodeAssert.equal(commandHash(a, a.commands[0]!), commandHash(b, b.commands[0]!));
  });

  it("accepts uppercase sha256 pins and stores them lowercase", () => {
    const hex = "0123456789abcdef".repeat(4);
    writeConfig({
      version: 1,
      projects: [
        { ...project(), codex: { path: "/opt/example/codex", sha256: hex.toUpperCase() } },
      ],
    });
    const upper = loadVerificationConfig(stateDir);
    writeConfig({
      version: 1,
      projects: [{ ...project(), codex: { path: "/opt/example/codex", sha256: hex } }],
    });
    const lower = loadVerificationConfig(stateDir);
    NodeAssert.equal(upper.status, "ok");
    if (upper.status !== "ok" || lower.status !== "ok") return NodeAssert.fail("did not decode");
    NodeAssert.equal(upper.config.projects[0]!.codex.sha256, hex);
    NodeAssert.deepEqual(upper.config, lower.config);
    const [u, l] = [upper.config.projects[0]!, lower.config.projects[0]!];
    NodeAssert.equal(commandHash(u, u.commands[0]!), commandHash(l, l.commands[0]!));
  });

  it("locates schema failures without quoting the file", () => {
    const cases: Array<readonly [unknown, string]> = [
      [
        {
          version: 1,
          projects: [{ ...project(), commands: [{ ...command, timeoutSeconds: "x" }] }],
        },
        "projects[0].commands[0].timeoutSeconds: expected a number",
      ],
      [
        { version: 1, projects: [{ ...project(), commands: [{ ...command, timeoutSeconds: 0 }] }] },
        "projects[0].commands[0].timeoutSeconds: expected a value between 1 and 14400",
      ],
      [
        { version: 1, projects: [{ ...project(), commands: [{ ...command, id: undefined }] }] },
        "projects[0].commands[0].id: missing",
      ],
      [
        { version: 1, projects: [{ ...project(), codex: { path: "/x", sha256: "short" } }] },
        "projects[0].codex.sha256: expected a sha256 of 64 hex digits",
      ],
      [
        { version: 1, projects: [{ ...project(), extra: true }] },
        "projects[0][…]: unknown setting",
      ],
      ["{ do-not-print-me", "not valid JSON"],
    ];
    for (const [value, expected] of cases) {
      writeConfig(value);
      const loaded = loadVerificationConfig(stateDir);
      NodeAssert.equal(loaded.status, "invalid");
      if (loaded.status !== "invalid") continue;
      NodeAssert.equal(loaded.reason, expected);
      NodeAssert.ok(!loaded.reason.includes("do-not-print-me"));
    }
    // Only the schema's own field names are echoed; an env or unknown key name is file content.
    writeConfig({
      version: 1,
      projects: [{ ...project(), env: { EXAMPLE_TOKEN: "line\nbreak" }, "sk-example-1234": 1 }],
    });
    const named = loadVerificationConfig(stateDir);
    NodeAssert.equal(named.status, "invalid");
    if (named.status !== "invalid") return;
    NodeAssert.ok(!/EXAMPLE_TOKEN|sk-example|line\nbreak/u.test(named.reason), named.reason);
    NodeAssert.match(named.reason, /projects\[0\]\.env\[…\]: expected an argument/u);
    // Many failures stay bounded, and a hostile key name is not echoed.
    const keys = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [`do-not-print-me ${index}`, 1]),
    );
    writeConfig({ version: 1, projects: [{ ...project(), ...keys }] });
    const loaded = loadVerificationConfig(stateDir);
    NodeAssert.equal(loaded.status, "invalid");
    if (loaded.status !== "invalid") return;
    NodeAssert.ok(Array.from(loaded.reason).length <= 300, loaded.reason);
    NodeAssert.ok(!loaded.reason.includes("do-not-print-me"), loaded.reason);
    NodeAssert.match(loaded.reason, /^projects\[0\]\[…\]: unknown setting/u);
  });

  it("validates optional watchPaths without changing commandHash when omitted", () => {
    writeConfig({ version: 1, projects: [project()] });
    const withoutWatch = loadVerificationConfig(stateDir);
    NodeAssert.equal(withoutWatch.status, "ok");
    if (withoutWatch.status !== "ok") return;
    const baseProj = withoutWatch.config.projects[0]!;
    const baseHash = commandHash(baseProj, baseProj.commands[0]!);

    writeConfig({
      version: 1,
      projects: [
        {
          ...project(),
          commands: [{ ...command, watchPaths: ["src/main.py", "fixtures/data.json"] }],
        },
      ],
    });
    const withWatch = loadVerificationConfig(stateDir);
    NodeAssert.equal(withWatch.status, "ok");
    if (withWatch.status !== "ok") return;
    const watchedProj = withWatch.config.projects[0]!;
    NodeAssert.deepEqual(watchedProj.commands[0]!.watchPaths, [
      "src/main.py",
      "fixtures/data.json",
    ]);
    NodeAssert.notEqual(commandHash(watchedProj, watchedProj.commands[0]!), baseHash);

    // Rejects empty, duplicate, unsafe, and oversized watchPaths without echoing values.
    for (const badWatch of [
      [],
      ["src/a.py", "src/a.py"],
      ["../secret"],
      [".git/config"],
      Array.from({ length: 65 }, (_, i) => `dir/file-${i}.txt`),
    ]) {
      writeConfig({
        version: 1,
        projects: [{ ...project(), commands: [{ ...command, watchPaths: badWatch }] }],
      });
      const invalid = loadVerificationConfig(stateDir);
      NodeAssert.equal(invalid.status, "invalid", JSON.stringify(badWatch));
      if (invalid.status === "invalid") {
        NodeAssert.match(invalid.reason, /projects\[0\]\.commands\[0\]\.watchPaths/u);
        NodeAssert.ok(!invalid.reason.includes("secret"));
      }
    }
  });
});

/** A stand-in Codex that only answers `--version`; no provider is ever started. */
function fakeCodex(): { path: string; sha256: string } {
  const path = NodePath.join(tools, "codex");
  NodeFS.writeFileSync(path, "#!/bin/sh\necho 'codex-cli 0.0.1-test'\n", { mode: 0o755 });
  return { path, sha256: sha256Hex(NodeFS.readFileSync(path)) };
}

const git = (...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd: repo,
    env: {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: isWindows ? "NUL" : NodeOS.devNull,
      GIT_AUTHOR_NAME: "Example",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Example",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    },
  })
    .toString("utf8")
    .trim();

function commitRepository() {
  git("init", "-q", "-b", "main");
  NodeFS.mkdirSync(NodePath.join(repo, "src"));
  NodeFS.writeFileSync(NodePath.join(repo, "src", "main.py"), "print(1)\n");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  return git("rev-parse", "HEAD");
}

const program = () => {
  const path = NodePath.join(tools, "python3");
  NodeFS.writeFileSync(path, "", { mode: 0o755 });
  return path;
};

const find = (checks: ReadonlyArray<ConfigCheck>, name: string) => {
  const found = checks.find((check) => check.name === name);
  NodeAssert.ok(found, `no ${name} check in ${JSON.stringify(checks.map((c) => c.name))}`);
  return found;
};

const run = (platform: HostPlatform = "windows", options: Partial<CheckOptions> = {}) =>
  checkVerificationConfig({
    stateDir,
    runsDirectory: NodePath.join(stateDir, "runs"),
    platform,
    ...options,
  });

// The fake Codex is a POSIX script; Windows hosts cover these paths in their own runs.
describe.skipIf(isWindows)("owner settings check", () => {
  it("reports an absent file and a located schema error", async () => {
    NodeAssert.equal((await run()).file, "absent");
    writeConfig({
      version: 1,
      projects: [{ ...project(), commands: [{ ...command, timeoutSeconds: "x" }] }],
    });
    const report = await run();
    NodeAssert.equal(report.file, "invalid");
    NodeAssert.equal(report.reason, "projects[0].commands[0].timeoutSeconds: expected a number");
  });

  it("passes a healthy project and explains a host that cannot run commands", async () => {
    const head = commitRepository();
    writeConfig({
      version: 1,
      projects: [
        {
          ...project(),
          codex: fakeCodex(),
          git: { ...gitPin, sha256: gitPin.sha256.toUpperCase() },
          commands: [
            {
              ...command,
              argv: [program(), "-m", "unittest"],
              includeRoots: ["src", "src/main.py"],
            },
          ],
        },
      ],
    });
    const report = await run("windows");
    NodeAssert.equal(report.file, "ok");
    NodeAssert.equal(report.host.status, "ok");
    const checks = report.projects[0]!.checks;
    const problems = checks.filter((check) => check.status !== "ok");
    NodeAssert.deepEqual(problems, []);
    NodeAssert.equal(report.problems, 0);
    NodeAssert.equal(find(checks, "codex version").detail, "codex-cli 0.0.1-test");
    NodeAssert.match(find(checks, "git version").detail, /^git version \d+\.\d+/u);
    NodeAssert.match(
      find(checks, "command unit-tests include root src").detail,
      new RegExp(head.slice(0, 12), "u"),
    );
    NodeAssert.ok(!JSON.stringify(report).includes("do-not-print-me"));

    // macOS hosts also support sandboxed verification runs (Seatbelt) and check Codex version.
    const macos = await run("macos");
    NodeAssert.equal(macos.host.status, "ok");
    NodeAssert.match(macos.host.detail, /Seatbelt/u);
    NodeAssert.equal(find(macos.projects[0]!.checks, "codex version").status, "ok");
    NodeAssert.equal(
      find(macos.projects[0]!.checks, "codex version").detail,
      "codex-cli 0.0.1-test",
    );
    NodeAssert.equal(macos.problems, 0);

    // Linux hosts also support sandboxed verification runs (Landlock/bwrap) and check Codex version.
    const linux = await run("linux");
    NodeAssert.equal(linux.host.status, "ok");
    NodeAssert.match(linux.host.detail, /Landlock/u);
    NodeAssert.equal(find(linux.projects[0]!.checks, "codex version").status, "ok");
    NodeAssert.equal(
      find(linux.projects[0]!.checks, "codex version").detail,
      "codex-cli 0.0.1-test",
    );
    NodeAssert.equal(linux.problems, 0);

    const unsupportedHost = await run("other");
    // Like a run, nothing starts Codex on a host that cannot run commands.
    NodeAssert.equal(find(unsupportedHost.projects[0]!.checks, "codex version").status, "skipped");
    NodeAssert.equal(unsupportedHost.host.status, "problem");
    NodeAssert.match(unsupportedHost.host.detail, /requires Windows, macOS, or Linux/u);
    NodeAssert.equal(unsupportedHost.problems, 1);
  });

  it("hashes a tool that several projects pin only once", async () => {
    commitRepository();
    const pinned = { ...project(), codex: fakeCodex(), git: gitPin };
    writeConfig({ version: 1, projects: [pinned, pinned, pinned] });
    const hashed: string[] = [];
    const steps: string[] = [];
    const report = await run("macos", {
      hashTool: (path, max, signal) => {
        hashed.push(path);
        return hashFile(path, max, signal);
      },
      onStep: (step) => steps.push(`${step.project} ${step.step} ${step.finished}`),
    });
    NodeAssert.deepEqual(hashed, [pinned.codex.path, gitPath]);
    NodeAssert.equal(report.notChecked, undefined);
    for (const { checks } of report.projects) {
      NodeAssert.equal(find(checks, "codex hash").status, "ok");
      NodeAssert.equal(find(checks, "git version").status, "ok");
    }
    NodeAssert.ok(steps.includes("2 git object store true"), steps.join(", "));
  });

  it("returns what it has when time runs out, and names what it did not check", async () => {
    commitRepository();
    const healthy = { ...project(), codex: fakeCodex(), git: gitPin };
    const slowCodex = { path: NodePath.join(tools, "slow-codex"), sha256: "d".repeat(64) };
    NodeFS.writeFileSync(slowCodex.path, "");
    writeConfig({
      version: 1,
      projects: [
        healthy,
        {
          ...healthy,
          codex: slowCodex,
          commands: [{ ...command, argv: [program()], includeRoots: ["src"] }],
        },
      ],
    });
    const deadline = new AbortController();
    const report = await run("macos", {
      deadline: deadline.signal,
      hashTool: (path, max, signal) => {
        if (path !== slowCodex.path) return hashFile(path, max, signal);
        // Never answers, not even to the abort, as when the disk is stuck.
        queueMicrotask(() => deadline.abort());
        return new Promise(() => {});
      },
    });
    const [first, second] = report.projects;
    NodeAssert.equal(find(first!.checks, "codex version").status, "ok");
    NodeAssert.equal(find(first!.checks, "git version").status, "ok");
    // Quick checks still ran, and nothing cut off reads as a problem.
    NodeAssert.equal(find(second!.checks, "command unit-tests program").status, "ok");
    NodeAssert.equal(report.problems, 0);
    NodeAssert.deepEqual(
      report.notChecked,
      [
        "codex hash",
        "codex version",
        "git hash",
        "git version",
        "command unit-tests include roots",
      ].map((name) => `${repo}: ${name}`),
    );
  });

  it("reports a hash mismatch, a missing program, a missing include root and a state overlap", async () => {
    commitRepository();
    const codex = fakeCodex();
    writeConfig({
      version: 1,
      projects: [
        {
          ...project(),
          codex: { ...codex, sha256: "c".repeat(64) },
          git: gitPin,
          commands: [
            { ...command, argv: [NodePath.join(tools, "missing-python")] },
            { ...command, id: "partial", argv: [program()], includeRoots: ["src", "docs/guide"] },
          ],
        },
      ],
    });
    const checks = (await run()).projects[0]!.checks;
    const hash = find(checks, "codex hash");
    NodeAssert.equal(hash.status, "problem");
    NodeAssert.equal(
      hash.detail,
      `codex.sha256 does not match the file, which hashes to ${codex.sha256}.`,
    );
    // An unpinned Codex is never started.
    NodeAssert.equal(find(checks, "codex version").status, "skipped");
    const missing = find(checks, "command unit-tests program");
    NodeAssert.deepEqual([missing.status, missing.detail], ["problem", "argv[0] does not exist."]);
    NodeAssert.equal(find(checks, "command partial include root src").status, "ok");
    const absentRoot = find(checks, "command partial include root docs/guide");
    NodeAssert.equal(absentRoot.status, "problem");
    NodeAssert.match(absentRoot.detail, /^Not in the repository's HEAD/u);

    // A state folder inside the repository cannot be trusted, so its matching pins start nothing.
    const inner = NodePath.join(repo, ".solla-state");
    NodeFS.mkdirSync(inner);
    writeConfig(
      {
        version: 1,
        projects: [
          {
            ...project(),
            codex,
            git: gitPin,
            commands: [{ ...command, argv: [program()], includeRoots: ["src"] }],
          },
        ],
      },
      inner,
    );
    const overlap = await checkVerificationConfig({
      stateDir: inner,
      runsDirectory: NodePath.join(root, "runs"),
      platform: "windows",
    });
    const overlapChecks = overlap.projects[0]!.checks;
    const state = find(overlapChecks, "state folder");
    NodeAssert.equal(state.status, "problem");
    NodeAssert.match(state.detail, /state folder is inside this repository/u);
    for (const name of [
      "codex hash",
      "codex version",
      "git hash",
      "git version",
      "command unit-tests include roots",
    ])
      NodeAssert.equal(find(overlapChecks, name).status, "skipped", name);
    NodeAssert.match(
      find(overlapChecks, "command unit-tests include roots").detail,
      /state folder is inside this repository/u,
    );
  });

  it("reports a repository that does not resolve and tools that are missing", async () => {
    writeConfig({
      version: 1,
      projects: [{ ...project(), repositoryRoot: NodePath.join(root, "gone") }],
    });
    const checks = (await run()).projects[0]!.checks;
    NodeAssert.equal(find(checks, "repositoryRoot").status, "problem");
    NodeAssert.equal(find(checks, "codex path").detail, "No file at codex.path.");
    NodeAssert.equal(find(checks, "git version").status, "skipped");

    // Matching pins are neither hashed nor started while the repository is unknown.
    writeConfig({
      version: 1,
      projects: [
        {
          ...project(),
          repositoryRoot: NodePath.join(root, "gone"),
          codex: fakeCodex(),
          git: gitPin,
        },
      ],
    });
    const unresolved = (await run()).projects[0]!.checks;
    for (const name of ["codex hash", "codex version", "git hash", "git version"])
      NodeAssert.equal(find(unresolved, name).status, "skipped", name);
  });

  it("checks command watchPaths against HEAD alongside includeRoots", async () => {
    const head = commitRepository();
    writeConfig({
      version: 1,
      projects: [
        {
          ...project(),
          codex: fakeCodex(),
          git: gitPin,
          commands: [
            {
              ...command,
              argv: [program(), "-m", "unittest"],
              watchPaths: ["src/main.py", "missing/fixture.json"],
            },
          ],
        },
      ],
    });
    const report = await run("macos");
    NodeAssert.equal(report.file, "ok");
    const checks = report.projects[0]!.checks;
    const present = find(checks, "command unit-tests watch path src/main.py");
    NodeAssert.equal(present.status, "ok");
    NodeAssert.match(present.detail, new RegExp(head.slice(0, 12), "u"));
    const absent = find(checks, "command unit-tests watch path missing/fixture.json");
    NodeAssert.equal(absent.status, "problem");
    NodeAssert.match(absent.detail, /^Not in the repository's HEAD/u);
    NodeAssert.equal(report.problems, 1);
  });

  it("decodes optional command scope, keeps commandHash backwards-compatible, validates invalid scopes, and reports scope in check_verification_config", async () => {
    // Omitted scope defaults to "item", and omitted / "item" / "whole-system" produce identical commandHash.
    writeConfig({ version: 1, projects: [project()] });
    const omitted = loadVerificationConfig(stateDir);
    writeConfig({
      version: 1,
      projects: [{ ...project(), commands: [{ ...command, scope: "item" }] }],
    });
    const explicitItem = loadVerificationConfig(stateDir);
    writeConfig({
      version: 1,
      projects: [{ ...project(), commands: [{ ...command, scope: "whole-system" }] }],
    });
    const wholeSystem = loadVerificationConfig(stateDir);
    NodeAssert.equal(omitted.status, "ok");
    NodeAssert.equal(explicitItem.status, "ok");
    NodeAssert.equal(wholeSystem.status, "ok");
    if (omitted.status !== "ok" || explicitItem.status !== "ok" || wholeSystem.status !== "ok")
      return;
    const [pOmitted, pItem, pWhole] = [
      omitted.config.projects[0]!,
      explicitItem.config.projects[0]!,
      wholeSystem.config.projects[0]!,
    ];
    NodeAssert.equal(commandScope(pOmitted.commands[0]!), "item");
    NodeAssert.equal(commandScope(pItem.commands[0]!), "item");
    NodeAssert.equal(commandScope(pWhole.commands[0]!), "whole-system");
    NodeAssert.equal(
      commandHash(pOmitted, pOmitted.commands[0]!),
      commandHash(pItem, pItem.commands[0]!),
    );
    NodeAssert.equal(
      commandHash(pOmitted, pOmitted.commands[0]!),
      commandHash(pWhole, pWhole.commands[0]!),
    );

    // Invalid scope fails closed with a located expectation and without quoting file values.
    writeConfig({
      version: 1,
      projects: [{ ...project(), commands: [{ ...command, scope: "secret-bad-scope" }] }],
    });
    const invalid = loadVerificationConfig(stateDir);
    NodeAssert.equal(invalid.status, "invalid");
    if (invalid.status !== "invalid") return;
    NodeAssert.equal(
      invalid.reason,
      'projects[0].commands[0].scope: expected "item" or "whole-system"',
    );
    NodeAssert.ok(!invalid.reason.includes("secret-bad-scope"));

    // check_verification_config reports each command's scope clearly.
    commitRepository();
    writeConfig({
      version: 1,
      projects: [
        {
          ...project(),
          codex: fakeCodex(),
          git: gitPin,
          commands: [
            { ...command, id: "unit-tests", argv: [program()] },
            {
              ...command,
              id: "full-sim",
              argv: [program()],
              scope: "whole-system",
              required: true,
            },
          ],
        },
      ],
    });
    const report = await run("macos");
    NodeAssert.equal(report.file, "ok");
    NodeAssert.equal(report.problems, 0);
    const checks = report.projects[0]!.checks;
    const itemScope = find(checks, "command unit-tests scope");
    NodeAssert.equal(itemScope.status, "ok");
    NodeAssert.match(itemScope.detail, /^item\b/u);
    const wholeScope = find(checks, "command full-sim scope");
    NodeAssert.equal(wholeScope.status, "ok");
    NodeAssert.match(wholeScope.detail, /^whole-system\b/u);
    NodeAssert.match(wholeScope.detail, /excluded from per-branch required blockers/u);
  });

  it("decodes optional costTier and entrypointRoots, preserves commandHash, rejects invalid values, and checks entrypointRoots against HEAD", async () => {
    // Omitted costTier defaults "item" -> "fast" and "whole-system" -> "heavy";
    // setting costTier and entrypointRoots keeps commandHash completely unchanged.
    writeConfig({ version: 1, projects: [project()] });
    const omitted = loadVerificationConfig(stateDir);
    writeConfig({
      version: 1,
      projects: [
        {
          ...project(),
          commands: [
            {
              ...command,
              scope: "whole-system",
            },
          ],
        },
      ],
    });
    const wholeDefault = loadVerificationConfig(stateDir);
    writeConfig({
      version: 1,
      projects: [
        {
          ...project(),
          commands: [
            {
              ...command,
              costTier: "heavy",
              entrypointRoots: ["src/main.py"],
            },
          ],
        },
      ],
    });
    const withMeta = loadVerificationConfig(stateDir);
    NodeAssert.equal(omitted.status, "ok");
    NodeAssert.equal(wholeDefault.status, "ok");
    NodeAssert.equal(withMeta.status, "ok");
    if (omitted.status !== "ok" || wholeDefault.status !== "ok" || withMeta.status !== "ok") return;
    const [pOmitted, pWhole, pMeta] = [
      omitted.config.projects[0]!,
      wholeDefault.config.projects[0]!,
      withMeta.config.projects[0]!,
    ];
    NodeAssert.equal(commandCostTier(pOmitted.commands[0]!), "fast");
    NodeAssert.equal(commandCostTier(pWhole.commands[0]!), "heavy");
    NodeAssert.equal(commandCostTier(pMeta.commands[0]!), "heavy");
    NodeAssert.deepEqual(pMeta.commands[0]!.entrypointRoots, ["src/main.py"]);
    NodeAssert.equal(
      commandHash(pOmitted, pOmitted.commands[0]!),
      commandHash(pMeta, pMeta.commands[0]!),
    );

    // Invalid costTier fails closed without quoting file values.
    writeConfig({
      version: 1,
      projects: [{ ...project(), commands: [{ ...command, costTier: "secret-tier" }] }],
    });
    const badTier = loadVerificationConfig(stateDir);
    NodeAssert.equal(badTier.status, "invalid");
    if (badTier.status === "invalid") {
      NodeAssert.equal(
        badTier.reason,
        'projects[0].commands[0].costTier: expected "fast", "medium", or "heavy"',
      );
      NodeAssert.ok(!badTier.reason.includes("secret-tier"));
    }

    // Invalid entrypointRoots fail closed via RepoPath guard without echoing secret paths.
    for (const badEntrypoints of [
      [],
      ["src/a.py", "src/a.py"],
      ["../secret"],
      [".git/config"],
      Array.from({ length: 65 }, (_, i) => `entrypoints/entry-${i}.py`),
    ]) {
      writeConfig({
        version: 1,
        projects: [{ ...project(), commands: [{ ...command, entrypointRoots: badEntrypoints }] }],
      });
      const invalid = loadVerificationConfig(stateDir);
      NodeAssert.equal(invalid.status, "invalid", JSON.stringify(badEntrypoints));
      if (invalid.status === "invalid") {
        NodeAssert.match(invalid.reason, /projects\[0\]\.commands\[0\]\.entrypointRoots/u);
        NodeAssert.ok(!invalid.reason.includes("secret"));
      }
    }

    // check_verification_config reports costTier and validates entrypointRoots against HEAD
    // even when neither includeRoots nor watchPaths is set.
    const head = commitRepository();
    writeConfig({
      version: 1,
      projects: [
        {
          ...project(),
          codex: fakeCodex(),
          git: gitPin,
          commands: [
            {
              ...command,
              id: "fast-unit",
              argv: [program()],
            },
            {
              ...command,
              id: "heavy-sim",
              argv: [program()],
              scope: "whole-system",
              entrypointRoots: ["src/main.py", "missing/runner.py"],
            },
            {
              ...command,
              id: "medium-int",
              argv: [program()],
              costTier: "medium",
            },
          ],
        },
      ],
    });
    const report = await run("macos");
    NodeAssert.equal(report.file, "ok");
    const checks = report.projects[0]!.checks;
    NodeAssert.match(
      find(checks, "command fast-unit cost tier").detail,
      /^fast \(default for item scope\)/u,
    );
    NodeAssert.match(
      find(checks, "command heavy-sim cost tier").detail,
      /^heavy \(default for whole-system scope; eligible for fail-closed pre-launch hunk reachability audit/u,
    );
    NodeAssert.match(
      find(checks, "command medium-int cost tier").detail,
      /^medium \(configured\)/u,
    );
    const presentEntry = find(checks, "command heavy-sim entrypoint root src/main.py");
    NodeAssert.equal(presentEntry.status, "ok");
    NodeAssert.match(presentEntry.detail, new RegExp(head.slice(0, 12), "u"));
    const absentEntry = find(checks, "command heavy-sim entrypoint root missing/runner.py");
    NodeAssert.equal(absentEntry.status, "problem");
    NodeAssert.match(absentEntry.detail, /^Not in the repository's HEAD/u);
    NodeAssert.equal(report.problems, 1);
  });
});
