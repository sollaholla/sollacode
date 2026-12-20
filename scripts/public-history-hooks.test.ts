// @effect-diagnostics nodeBuiltinImport:off - Run the actual hook entry points in isolated repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

const token = "ghp_" + "X".repeat(24);
const address = ["writer", "fictional.invalid"].join("@");
const script = NodePath.join(import.meta.dirname, "check-public-safety.ts");
const hooks = NodePath.resolve(import.meta.dirname, "../.vite-hooks");

function withRepository(run: (repo: ReturnType<typeof setup>) => void) {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "metadata-"));
  try {
    run(setup(cwd));
  } finally {
    NodeFS.rmSync(cwd, { recursive: true, force: true });
  }
}

function setup(cwd: string) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    CI: "1",
    GIT_CONFIG_GLOBAL: NodeOS.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const command = (program: string, args: string[], input = "") =>
    NodeChildProcess.spawnSync(program, args, { cwd, env, input, encoding: "utf8", timeout: 8000 });
  const git = (...args: string[]) => {
    const result = command("git", args);
    expect(result.status).toBe(0);
    return result.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Example");
  git("config", "user.email", address);
  git("remote", "add", "origin", "https://github.com/sollaholla/sollacode.git");
  git("commit", "--allow-empty", "-qm", "Initial");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  const tree = git("rev-parse", "HEAD^{tree}");
  const commit = (message: string, ...parents: string[]) =>
    git("commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message);
  // Vite launches the tracked commit-msg script through sh. Use a private shim
  // so this fixture never runs the project's unrelated staging or lint tasks.
  const dir = NodePath.join(cwd, "hooks");
  NodeFS.mkdirSync(dir);
  NodeFS.writeFileSync(NodePath.join(dir, "commit-msg"), '#!/bin/sh\nexec sh "$TEST_HOOK" "$1"\n', {
    mode: 0o755,
  });
  Object.assign(env, { TEST_HOOK: NodePath.join(hooks, "commit-msg") });
  git("config", "core.hooksPath", dir);
  const transactions = () => git("config", "core.hooksPath", NodePath.join(hooks, "_"));
  const pin = (sha: string) => command(process.execPath, [script, "--public-pin", sha]);
  const installer = (sha: string, ...args: string[]) =>
    NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(import.meta.dirname, "build-install-desktop-release.ts"), ...args],
      {
        cwd,
        env: {
          ...env,
          T3CODE_DEPLOY_COMMIT: sha,
          T3CODE_WINDOWS_SSH_TARGET: "off",
          T3CODE_DESKTOP_APP_PATH: NodePath.join(cwd, "absent.app"),
        },
        encoding: "utf8",
        timeout: 8000,
      },
    );
  return { cwd, git, command, base, commit, transactions, pin, installer };
}

function rejected(result: NodeChildProcess.SpawnSyncReturns<string>) {
  expect(result.error).toBeUndefined();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toMatch(/[Pp]ublic/u);
  expect(result.stderr).not.toContain(token);
  expect(result.stderr).not.toContain(address);
}

it("checks actual Git subjects, multiline bodies, amend, identity and attribution without echoes", () => {
  withRepository(({ git, command, cwd }) => {
    git("commit", "--allow-empty", "-qm", "vibe: Commit pending item changes");
    git(
      "commit",
      "--allow-empty",
      "--amend",
      "-qm",
      "vibe: Merge target changes into item",
      "-m",
      "Co-authored-by: Writer <" + address + ">",
    );
    const head = git("rev-parse", "HEAD");
    for (const message of [
      token,
      "Title\n\nDetails\n" + address,
      "Reviewed-by: " + token + " <" + address + ">",
    ]) {
      rejected(command("git", ["commit", "--allow-empty", "-qm", message]));
    }
    rejected(command("git", ["commit", "--amend", "--allow-empty", "-qm", "Change\n\n" + token]));
    rejected(
      command("git", ["-c", "user.name=" + token, "commit", "--allow-empty", "-qm", "Clean"]),
    );
    expect(git("rev-parse", "HEAD")).toBe(head);
    const path = NodePath.join(cwd, "large");
    NodeFS.writeFileSync(path, Buffer.alloc(256 * 1024 + 1, 65));
    rejected(command(process.execPath, [script, "--commit-msg", path]));
  });
});

it("blocks stale second parents before direct and transactional adoption, then accepts a clean replay", () => {
  withRepository(({ git, base, commit, command, pin, transactions }) => {
    const unsafe = commit("Old\n\n" + token, base);
    const cleanTip = commit("Looks clean", unsafe);
    const next = commit("Current", base);
    const merge = commit("vibe: Merge target changes into item", next, cleanTip);
    const clean = commit("Reviewed replacement", next);
    transactions();
    git("update-ref", "refs/heads/main", next, base);
    git("update-ref", "refs/heads/local", cleanTip);
    git("update-ref", "refs/remotes/private/main", cleanTip);
    rejected(command("git", ["update-ref", "refs/heads/main", merge, next]));
    rejected(
      command(
        "git",
        ["update-ref", "--stdin"],
        "start\nupdate refs/heads/main " + merge + " " + next + "\nprepare\ncommit\n",
      ),
    );
    rejected(command("git", ["tag", "v1.2.3", cleanTip]));
    rejected(pin(merge));
    git("replace", unsafe, clean);
    rejected(pin(merge));
    git("replace", "-d", unsafe);
    expect(git("rev-parse", "main")).toBe(next);
    git("update-ref", "refs/heads/main", clean, next);
    expect(pin(clean).status).toBe(0);
    git("tag", "-a", "v1.2.3", clean, "-m", "Clean release");
    git("remote", "set-url", "origin", "https://example.com/private.git");
    git("update-ref", "refs/heads/main", merge, clean);
    rejected(pin(merge));
  });
});

it("guards actual fast forwards and fails closed without a verifiable baseline", () => {
  withRepository(({ git, base, commit, command, pin, transactions }) => {
    const tip = commit("Clean", commit(address, base));
    transactions();
    rejected(command("git", ["merge", "--ff-only", tip]));
    expect(git("rev-parse", "main")).toBe(base);
    git("update-ref", "-d", "refs/remotes/origin/main");
    rejected(pin(base));
    rejected(pin("HEAD"));
  });
});

it("handles help and invalid arguments without starting an installation", () => {
  withRepository(({ cwd, installer }) => {
    const help = installer("invalid", "--help");
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("--public-distribution");
    expect(installer("invalid", "--unknown").status).toBe(2);
    expect(NodeFS.existsSync(NodePath.join(cwd, "release"))).toBe(false);
  });
});

// oxlint-disable-next-line t3code/no-global-process-runtime -- The child CLI checks the real host before any installer work.
it.runIf(process.platform === "darwin")(
  "stops a blocked public pin before local packaging but leaves local-only validation alone",
  () => {
    withRepository(({ base, commit, installer, cwd }) => {
      const unsafe = commit(token, base);
      const blocked = installer(unsafe, "--public-distribution");
      rejected(blocked);
      expect(blocked.stderr).toContain(unsafe.slice(0, 10));
      expect(installer(unsafe).stderr).toMatch(/installer/i);
      expect(installer(base, "--public-distribution").stderr).toMatch(/installer/i);
      expect(NodeFS.existsSync(NodePath.join(cwd, "release"))).toBe(false);
    });
  },
);
