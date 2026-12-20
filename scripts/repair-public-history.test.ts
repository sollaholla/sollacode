// @effect-diagnostics nodeBuiltinImport:off - Exercises the CLI with disposable Git objects.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

const secret = ["studio", "tailabcdef", "ts", "net"].join(".");
it("repairs only approved message lines, preserving the DAG and refusing historical file leaks", () => {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "history-test-"));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    CI: "1",
    GIT_CONFIG_GLOBAL: NodeOS.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    TMPDIR: cwd,
    TEMP: cwd,
    TMP: cwd,
  };
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const run = (file: string, args: string[], input = "") =>
    NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(import.meta.dirname, file), ...args],
      {
        cwd,
        env,
        encoding: "utf8",
        input,
      },
    );
  const repair = (...args: string[]) => run("repair-public-history.ts", args);
  const head = () => git("rev-parse", "HEAD");
  try {
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Example");
    git("config", "user.email", "dev@example.com");
    git("commit", "--allow-empty", "-qm", "Base");
    const base = head();
    git("update-ref", "refs/remotes/origin/main", base);
    const credits = [
      "Acked-by: Example <reviewer@example.com>",
      "Tested-by: Example <tester@example.com>",
      "  on two platforms",
      "Signed-off-by: Example <dev@example.com>",
    ].join("\n");
    git(
      "commit",
      "--allow-empty",
      "-qm",
      "Safe subject",
      "-m",
      secret,
      "-m",
      "Safe footer",
      "-m",
      credits,
    );
    const body = head();
    git("checkout", "-qb", "topic", base);
    git("commit", "--allow-empty", "-qm", "Side branch");
    const side = head();
    git("merge", "--no-ff", "-qm", "Merge " + secret, "main");
    const merge = head();
    NodeFS.writeFileSync(NodePath.join(cwd, "file"), "clean");
    git("add", "file");
    git("commit", "-qm", "Clean descendant");
    const pin = head();
    const refs = git("show-ref");
    const original = run(
      "check-public-safety.ts",
      ["--pre-push", "origin"],
      "HEAD " + pin + " refs/heads/new " + "0".repeat(40) + "\n",
    );
    expect(original.status).toBe(1);
    expect(original.stderr).toContain("tailnet address");
    expect(original.stderr).not.toContain(secret);
    for (const args of [
      [pin, body],
      [pin, base],
      [pin, side],
      ["HEAD", body],
      [pin, merge, merge],
    ]) {
      const failure = repair("--keep", ...args);
      expect(failure.status).toBe(1);
      expect(failure.stderr + failure.stdout).not.toContain(secret);
    }
    const raw = git("cat-file", "commit", body);
    const synthetic = (commit: string) =>
      NodeChildProcess.execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
        cwd,
        env,
        input: commit + "\n",
        encoding: "utf8",
      }).trim();
    const signed = synthetic(raw.replace("\n\n", "\ngpgsig example\n\n"));
    expect(repair(signed, signed).stderr).toContain("Refusing signed");
    const unsafeTrailer = synthetic(raw + "\n\nSigned-off-by: " + secret);
    expect(repair(unsafeTrailer, unsafeTrailer).stderr).toContain("Outgoing safety check failed");
    for (const unsafe of [
      credits
        .replaceAll("reviewer@example.com", ["reviewer", "studio.invalid"].join("@"))
        .replaceAll("tester@example.com", ["tester", "studio.invalid"].join("@")),
      credits.replace("on two platforms", secret),
      credits.replace("Tested-by: Example <tester@example.com>", "Custom-credit: " + secret),
    ]) {
      const id = synthetic(raw.replace(credits, unsafe));
      const result = repair("--keep", id, id);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Outgoing safety check failed");
      expect(result.stderr + result.stdout).not.toContain(secret);
    }
    const sibling = synthetic(raw.replace(secret, "Another " + secret));
    const fork = git("commit-tree", "HEAD^{tree}", "-p", body, "-p", sibling, "-m", "Join");
    expect(repair(fork, body, sibling).stderr).toContain("change the outgoing graph");
    const dry = repair(pin, body, merge);
    expect(dry.status, dry.stderr).toBe(0);
    expect(NodeFS.readdirSync(cwd).filter((name) => name.startsWith("public-history-"))).toEqual(
      [],
    );
    const kept = repair("--keep", pin, body, merge);
    expect(kept.status, kept.stderr).toBe(0);
    const { objectDirectory, candidate } = JSON.parse(kept.stdout);
    expect(JSON.parse(dry.stdout)).toEqual({
      pin,
      candidate,
      checked: 4,
      rewritten: 3,
      objectDirectory: null,
    });
    expect(git("show-ref")).toBe(refs);
    expect(git("status", "--porcelain", "--untracked-files=no")).toBe("");
    expect(
      NodeChildProcess.spawnSync("git", ["cat-file", "-e", candidate], { cwd, env }).status,
    ).not.toBe(0);
    const { commits } = JSON.parse(
      NodeFS.readFileSync(NodePath.join(objectDirectory, "mapping.json"), "utf8"),
    );
    const show = (id: string, format: string) =>
      NodeChildProcess.execFileSync("git", ["log", "-1", "--format=" + format, id], {
        cwd,
        env: { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: objectDirectory },
        encoding: "utf8",
      }).trim();
    expect(Object.keys(commits)).toEqual([body, merge, pin]);
    for (const id of [body, merge, pin]) {
      const meta = "%T %an %ae %at %cn %ce %ct";
      expect(show(commits[id], meta)).toBe(show(id, meta));
      expect(show(commits[id], "%P")).toBe(
        show(id, "%P")
          .split(" ")
          .map((parent) => commits[parent] ?? parent)
          .join(" "),
      );
    }
    expect(show(commits[body], "%B")).toBe(
      "Safe subject\n\n[Private commit text removed]\n\nSafe footer\n\n" + credits,
    );
    expect(show(commits[body], "%(trailers:only)")).toBe(credits);
    expect(show(commits[merge], "%B")).toBe("[Private commit text removed]");
    expect(show(candidate, "%B")).toBe("Clean descendant");
    NodeFS.writeFileSync(NodePath.join(cwd, "file"), secret);
    git("commit", "-qam", "Unsafe file");
    git("rm", "-q", "file");
    git("commit", "-qm", "Remove file");
    const refused = repair("--keep", head(), body, merge);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("Outgoing safety check failed");
    expect(refused.stderr).not.toContain(secret);
  } finally {
    NodeFS.rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);
