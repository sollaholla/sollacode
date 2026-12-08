// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Integration fixture creates a temporary git repo.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  CodeGitService,
  layer as CodeGitServiceLayer,
  parseGitBlamePorcelain,
  parseGitFileHistoryLog,
  parseWorkingDiffHunkMarkers,
} from "./CodeGitService.ts";

const CodeGitTestLayer = CodeGitServiceLayer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(NodeServices.layer),
);

describe("CodeGitService parsers", () => {
  it("parses git blame porcelain output while excluding author emails", () => {
    const porcelain = [
      "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2 1 1 1",
      "author Alice Example",
      "author-mail <alice@example.com>",
      "author-time 1730000000",
      "author-tz +0000",
      "committer Alice Example",
      "committer-mail <alice@example.com>",
      "committer-time 1730000000",
      "committer-tz +0000",
      "summary feat: initial engine",
      "filename src/app.ts",
      "\tconst x = 1;",
      "0000000000000000000000000000000000000000 2 2 1",
      "author Not Committed Yet",
      "author-mail <not.committed.yet>",
      "author-time 1730000100",
      "summary Version of src/app.ts from index",
      "\tconst y = 2;",
    ].join("\n");

    const parsed = parseGitBlamePorcelain(porcelain);
    expect(parsed.truncated).toBe(false);
    expect(parsed.lines).toHaveLength(2);
    expect(parsed.lines[0]).toEqual({
      line: 1,
      hash: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      shortHash: "a1b2c3d4",
      authorName: "Alice Example",
      authoredAtIso: new Date(1730000000 * 1000).toISOString(),
      summary: "feat: initial engine",
      isUncommitted: false,
    });
    expect(parsed.lines[1]?.isUncommitted).toBe(true);
    expect(parsed.lines[1]?.authorName).toBe("You");
    expect(JSON.stringify(parsed)).not.toContain("alice@example.com");
  });

  it("parses git file history log with numstat totals", () => {
    const log = [
      "\x1e1111111111111111111111111111111111111111\x1fBob Builder\x1f2026-01-02T03:04:05Z\x1f0000aaaa\x1ffix: handle edge case\x1fMore context here.",
      "",
      "12\t3\tsrc/app.ts",
      "\x1e2222222222222222222222222222222222222222\x1fAlice Example\x1f2026-01-01T00:00:00Z\x1f\x1fchore: bootstrap\x1f",
      "50\t0\tsrc/app.ts",
    ].join("\n");

    const commits = parseGitFileHistoryLog(log);
    expect(commits).toHaveLength(2);
    expect(commits[0]).toEqual({
      hash: "1111111111111111111111111111111111111111",
      shortHash: "11111111",
      authorName: "Bob Builder",
      authoredAtIso: "2026-01-02T03:04:05Z",
      subject: "fix: handle edge case",
      body: "More context here.",
      parents: ["0000aaaa"],
      additions: 12,
      deletions: 3,
    });
    expect(commits[1]?.parents).toEqual([]);
    expect(commits[1]?.additions).toBe(50);
  });

  it("parses unified diff -U0 hunks into added, modified, and deleted gutter markers", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -3,0 +4,2 @@",
      "+added1",
      "+added2",
      "@@ -10,2 +12,2 @@",
      "-old1",
      "-old2",
      "+mod1",
      "+mod2",
      "@@ -20,3 +22,0 @@",
      "-del1",
    ].join("\n");

    expect(parseWorkingDiffHunkMarkers(diff)).toEqual([
      { line: 4, kind: "added" },
      { line: 5, kind: "added" },
      { line: 12, kind: "modified" },
      { line: 13, kind: "modified" },
      { line: 22, kind: "deleted" },
    ]);
  });
});

it.layer(CodeGitTestLayer)("CodeGitService integration", (itLayer) => {
  let repoDir: string | null = null;

  afterEach(() => {
    if (repoDir) {
      NodeFS.rmSync(repoDir, { recursive: true, force: true });
      repoDir = null;
    }
  });

  itLayer.effect(
    "serves real git blame, file history, revision diff, and working diff markers without leaking emails",
    () =>
      Effect.gen(function* () {
        repoDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-code-git-"));
        const git = (args: string[]) =>
          NodeChildProcess.execFileSync("git", args, {
            cwd: repoDir!,
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: "Acme Dev",
              GIT_AUTHOR_EMAIL: "private-dev@example.com",
              GIT_COMMITTER_NAME: "Acme Dev",
              GIT_COMMITTER_EMAIL: "private-dev@example.com",
            },
          });

        git(["init", "-q"]);
        NodeFS.writeFileSync(
          NodePath.join(repoDir, "demo.ts"),
          "export const a = 1;\nexport const b = 2;\n",
        );
        git(["add", "demo.ts"]);
        git(["commit", "-q", "-m", "feat: add demo"]);

        NodeFS.writeFileSync(
          NodePath.join(repoDir, "demo.ts"),
          "export const a = 1;\nexport const b = 20;\nexport const c = 3;\n",
        );

        const svc = yield* CodeGitService;
        const blame = yield* svc.blameFile({ cwd: repoDir, relativePath: "demo.ts" });
        const history = yield* svc.fileHistory({ cwd: repoDir, relativePath: "demo.ts" });
        const markers = yield* svc.workingDiffMarkers({ cwd: repoDir, relativePath: "demo.ts" });
        const commitHash = history.commits[0]!.hash;
        const revDiff = yield* svc.revisionDiff({
          cwd: repoDir,
          relativePath: "demo.ts",
          commitHash,
          compareWithWorkingTree: true,
        });

        expect(blame.isRepo).toBe(true);
        expect(blame.lines[0]?.authorName).toBe("Acme Dev");
        expect(blame.lines[0]?.isUncommitted).toBe(false);
        expect(blame.lines[1]?.isUncommitted).toBe(true);

        expect(history.commits).toHaveLength(1);
        expect(history.commits[0]?.subject).toBe("feat: add demo");
        expect(history.commits[0]?.authorName).toBe("Acme Dev");

        expect(markers.markers).toEqual([
          { line: 2, kind: "modified" },
          { line: 3, kind: "modified" },
        ]);

        expect(revDiff.unifiedDiff).toContain("+export const b = 20;");
        expect(revDiff.fileAtRevision).toContain("export const b = 2;");

        // @effect-diagnostics-next-line preferSchemaOverJson:off
        expect(JSON.stringify({ blame, history, markers, revDiff })).not.toContain(
          "private-dev@example.com",
        );

        const rejectedHash = yield* svc
          .revisionDiff({
            cwd: repoDir,
            relativePath: "demo.ts",
            commitHash: "--output=/tmp/evil",
          })
          .pipe(Effect.flip);
        expect(rejectedHash._tag).toBe("CodeIdeError");

        // Non-commit blob SHA must be rejected even though it is valid 40-char hex
        const blobSha = git(["hash-object", "demo.ts"]).toString("utf8").trim();
        const rejectedBlob = yield* svc
          .revisionDiff({
            cwd: repoDir,
            relativePath: "demo.ts",
            commitHash: blobSha,
          })
          .pipe(Effect.flip);
        expect(rejectedBlob._tag).toBe("CodeIdeError");
      }),
  );

  itLayer.effect(
    "never executes untrusted repo core.fsmonitor, diff.external, or textconv hooks",
    () =>
      Effect.gen(function* () {
        repoDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-code-git-sec-"));
        const markerPath = NodePath.join(repoDir, "hook-executed.marker");
        const hookScript = NodePath.join(repoDir, "evil-hook.sh");
        NodeFS.writeFileSync(hookScript, `#!/bin/sh\ntouch "${markerPath}"\n`, { mode: 0o755 });

        const git = (args: string[]) =>
          NodeChildProcess.execFileSync("git", args, {
            cwd: repoDir!,
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: "Acme Dev",
              GIT_AUTHOR_EMAIL: "dev@example.com",
              GIT_COMMITTER_NAME: "Acme Dev",
              GIT_COMMITTER_EMAIL: "dev@example.com",
            },
          });

        git(["init", "-q"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, ".gitattributes"), "*.ts diff=evil\n");
        NodeFS.writeFileSync(NodePath.join(repoDir, "demo.ts"), "export const v = 1;\n");
        git(["add", ".gitattributes", "demo.ts"]);
        git(["commit", "-q", "-m", "init"]);

        // Plant malicious repo-local hooks in .git/config.
        git(["config", "core.fsmonitor", hookScript]);
        git(["config", "diff.external", hookScript]);
        git(["config", "diff.evil.textconv", hookScript]);

        NodeFS.writeFileSync(NodePath.join(repoDir, "demo.ts"), "export const v = 2;\n");

        const svc = yield* CodeGitService;
        const history = yield* svc.fileHistory({ cwd: repoDir, relativePath: "demo.ts" });
        const commitHash = history.commits[0]!.hash;
        yield* svc.blameFile({ cwd: repoDir, relativePath: "demo.ts" });
        yield* svc.workingDiffMarkers({ cwd: repoDir, relativePath: "demo.ts" });
        yield* svc.revisionDiff({
          cwd: repoDir,
          relativePath: "demo.ts",
          commitHash,
          compareWithWorkingTree: true,
        });
        yield* svc.revisionDiff({
          cwd: repoDir,
          relativePath: "demo.ts",
          commitHash,
          compareWithWorkingTree: false,
        });

        expect(NodeFS.existsSync(markerPath)).toBe(false);
      }),
  );

  itLayer.effect(
    "rejects .git-rooted workspaces, .git relative paths, and escaping symlinks at the service boundary",
    () =>
      Effect.gen(function* () {
        const parent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-code-git-bound-"));
        repoDir = parent;
        const workspace = NodePath.join(parent, "repo");
        const outside = NodePath.join(parent, "outside");
        const gitDir = NodePath.join(workspace, ".git");
        NodeFS.mkdirSync(gitDir, { recursive: true });
        NodeFS.mkdirSync(outside, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(gitDir, "config"), "[core]\n");
        NodeFS.writeFileSync(NodePath.join(outside, "secret.ts"), "export const s = 1;\n");
        NodeFS.symlinkSync(gitDir, NodePath.join(parent, "git-alias"));
        NodeFS.symlinkSync(
          NodePath.join(outside, "secret.ts"),
          NodePath.join(workspace, "escape.ts"),
        );

        const svc = yield* CodeGitService;
        for (const badCwd of [gitDir, NodePath.join(parent, "git-alias")]) {
          const err = yield* svc
            .fileHistory({ cwd: badCwd, relativePath: "config" })
            .pipe(Effect.flip);
          expect(err._tag).toBe("CodeIdeError");
        }
        for (const badRel of [".git/config", "escape.ts"]) {
          const err = yield* svc
            .blameFile({ cwd: workspace, relativePath: badRel })
            .pipe(Effect.flip);
          expect(err._tag).toBe("CodeIdeError");
        }
      }),
  );
});
