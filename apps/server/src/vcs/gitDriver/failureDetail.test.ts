import { describe, expect, it } from "@effect/vitest";

import {
  describeWorktreeAddFailure,
  formatGitFailureDetail,
  gitStderrExcerpt,
  markdownCodeBlock,
  redactHomePath,
  sanitizeGitOutput,
  splitGitFailureDetail,
} from "./failureDetail.ts";
import { shouldEnableGitLongPaths } from "./parsers.ts";

const WINDOWS_HOME = String.raw`C:\Users\Me`;
const WINDOWS_WORKTREE = String.raw`C:\Users\Me\.solla-code\worktrees\Acme\vibe-fix-login-timeout-1a2b3c4d`;

describe("sanitizeGitOutput", () => {
  it("strips terminal escapes, control and bidi characters, and keeps the last progress drawing", () => {
    const raw =
      "\u001b[31merror:\u001b[0m bad\u0007 thing\r\n" +
      "Updating files:  10% (1/10)\rUpdating files: 100% (10/10), done.\n" +
      "\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007 text\u202e reversed\u2066\n";
    expect(sanitizeGitOutput(raw)).toBe(
      "error: bad thing\nUpdating files: 100% (10/10), done.\nlink text reversed\n",
    );
  });
});

describe("redactHomePath", () => {
  it("replaces the home folder in either slash style and any case, only as a whole path prefix", () => {
    const text = [
      "fatal: 'C:/Users/Me/.solla-code/worktrees/Acme/vibe-x' already exists",
      String.raw`at c:\users\me\repo`,
      "C:/Users/Me2/other stays",
      "D:/Acme/C:/Users/Me is not a prefix",
    ].join("\n");
    expect(redactHomePath(text, WINDOWS_HOME)).toBe(
      [
        "fatal: '~/.solla-code/worktrees/Acme/vibe-x' already exists",
        String.raw`at ~\repo`,
        "C:/Users/Me2/other stays",
        "D:/Acme/C:/Users/Me is not a prefix",
      ].join("\n"),
    );
    expect(redactHomePath("/Users/me/acme: missing", "/Users/me")).toBe("~/acme: missing");
  });

  it("leaves text alone for a missing or root-like home", () => {
    expect(redactHomePath("/etc/x", "/")).toBe("/etc/x");
    expect(redactHomePath(String.raw`C:\x`, "C:")).toBe(String.raw`C:\x`);
    expect(redactHomePath("/a/b", null)).toBe("/a/b");
  });
});

describe("gitStderrExcerpt", () => {
  it("returns null when git said nothing useful", () => {
    expect(gitStderrExcerpt("")).toBeNull();
    expect(gitStderrExcerpt("\n\u001b[0m\nhint: try again\n")).toBeNull();
  });

  it("prefers git's own error lines, drops hints, and keeps the final fatal line", () => {
    const stderr = [
      "Preparing worktree (new branch 'vibe/x')",
      "hint: Using 'master' as the name for the initial branch.",
      "error: unable to create file Assets/A.cs: Filename too long",
      "fatal: Could not reset index file to revision 'HEAD'.",
    ].join("\n");
    expect(gitStderrExcerpt(stderr)).toBe(
      [
        "error: unable to create file Assets/A.cs: Filename too long",
        "fatal: Could not reset index file to revision 'HEAD'.",
      ].join("\n"),
    );
  });

  it("falls back to the last three lines when git printed no error level", () => {
    expect(gitStderrExcerpt("one\ntwo\nthree\nfour\n")).toBe("two\nthree\nfour");
  });

  it("folds thousands of per-file lines into one example and a count", () => {
    const perFile = Array.from(
      { length: 1_204 },
      (_, index) =>
        `error: unable to create file Assets/Deep/__Generated__/F${index}.cs: Filename too long`,
    );
    const excerpt = gitStderrExcerpt(
      [...perFile, "fatal: Could not reset index file to revision 'HEAD'."].join("\n"),
    );
    expect(excerpt).toBe(
      [
        "error: unable to create file Assets/Deep/__Generated__/F0.cs: Filename too long (and 1,203 more like it)",
        "fatal: Could not reset index file to revision 'HEAD'.",
      ].join("\n"),
    );
  });

  it("keeps the last fatal line even when an earlier one looks the same", () => {
    const excerpt = gitStderrExcerpt(
      "fatal: Assets/a.png: smudge filter lfs failed\nfatal: Assets/b.png: smudge filter lfs failed\n",
    );
    expect(excerpt).toBe(
      "fatal: Assets/a.png: smudge filter lfs failed (and 1 more like it)\nfatal: Assets/b.png: smudge filter lfs failed",
    );
  });

  it("redacts credentials, tokens and the home folder before truncating", () => {
    const token = `ghp_${"a".repeat(36)}`;
    const stderr = [
      "fatal: unable to access 'https://me:hunter2secret@git.example.com/acme/app.git/': Could not resolve host",
      `error: auth failed for ${token}`,
      "error: header: Authorization: Bearer abcdefghijklmnop",
      "error: http.extraheader=AUTHORIZATION: basic c2VjcmV0OnZhbHVl",
      "error: could not lock 'C:/Users/Me/.solla-code/worktrees/Acme/x/index.lock'",
      "error: contact work@example.com or 10.2.3.4",
    ].join("\n");
    const excerpt = gitStderrExcerpt(stderr, { homeDir: WINDOWS_HOME }) ?? "";
    for (const secret of [
      "hunter2secret",
      token,
      "abcdefghijklmnop",
      "c2VjcmV0OnZhbHVl",
      "C:/Users/Me",
      "work@example.com",
      "10.2.3.4",
    ]) {
      expect(excerpt).not.toContain(secret);
    }
    expect(excerpt).toContain("~/.solla-code/worktrees/Acme/x/index.lock");
  });

  it("redacts a token used as URL userinfo whole, before the bare-token sweep", () => {
    const token = `glpat-${"b".repeat(20)}`;
    const excerpt =
      gitStderrExcerpt(
        `fatal: unable to access 'https://oauth2:${token}@gitlab.example.com/acme.git/'`,
      ) ?? "";
    expect(excerpt).not.toContain(token);
    expect(excerpt).not.toContain("token]@");
    expect(excerpt).not.toContain("[redacted token]");
    expect(excerpt).toMatch(/^fatal: unable to access 'https:\/\/\S+'$/u);
  });

  it("redacts option values git echoes back from the command line", () => {
    const secret = "secret-token-value";
    const excerpt =
      gitStderrExcerpt(
        `error: unknown option \`unknown-option=${secret}'\nfatal: bad config value 'hunter2-config' for 'http.x'`,
        { args: ["-c", "http.x=hunter2-config", "status", `--unknown-option=${secret}`, "--x=%H"] },
      ) ?? "";
    expect(excerpt).not.toContain(secret);
    expect(excerpt).not.toContain("hunter2-config");
    expect(excerpt).toContain("unknown-option=[redacted]");
  });

  it("caps line length, line count and total size", () => {
    const long = `error: ${"x".repeat(1_000)}`;
    const lines = Array.from(
      { length: 20 },
      (_, index) => `error: distinct failure number ${index} ${"y".repeat(250)}`,
    );
    const single = gitStderrExcerpt(long) ?? "";
    expect(single.length).toBe(300);
    expect(single.endsWith("…")).toBe(true);
    const many = gitStderrExcerpt([...lines, "fatal: the end"].join("\n")) ?? "";
    expect(many.split("\n").length).toBeLessThanOrEqual(8);
    expect(many.length).toBeLessThanOrEqual(1_200);
    expect(many.startsWith("error: distinct failure number 0")).toBe(true);
    expect(many.endsWith("fatal: the end")).toBe(true);
  });
});

describe("failure detail formatting", () => {
  it("round-trips the summary and git's words", () => {
    const detail = formatGitFailureDetail("Plain reason.", "fatal: one\nerror: two");
    expect(detail).toBe("Plain reason.\nGit said: fatal: one\nerror: two");
    expect(splitGitFailureDetail(detail)).toEqual({
      summary: "Plain reason.",
      gitSaid: "fatal: one\nerror: two",
    });
    expect(formatGitFailureDetail("Only a reason.", null)).toBe("Only a reason.");
    expect(splitGitFailureDetail("Only a reason.")).toEqual({
      summary: "Only a reason.",
      gitSaid: null,
    });
  });

  it("fences a code block so no line inside can close it", () => {
    expect(markdownCodeBlock("error: __Generated__ *x*")).toBe(
      "```text\nerror: __Generated__ *x*\n```",
    );
    expect(markdownCodeBlock("a ```` b")).toBe("`````text\na ```` b\n`````");
  });
});

describe("describeWorktreeAddFailure", () => {
  const context = {
    cwd: String.raw`D:\Acme`,
    worktreePath: WINDOWS_WORKTREE,
    branch: "vibe/fix-login-timeout-1a2b3c4d",
    homeDir: WINDOWS_HOME,
  };
  const describe_ = (stderr: string) => describeWorktreeAddFailure(stderr, context);

  it("explains a leftover folder with the path relative to home", () => {
    expect(
      describe_(
        "fatal: 'C:/Users/Me/.solla-code/worktrees/Acme/vibe-fix-login-timeout-1a2b3c4d' already exists\n",
      ),
    ).toBe(
      String.raw`A folder already exists at ~\.solla-code\worktrees\Acme\vibe-fix-login-timeout-1a2b3c4d. Move or delete it, then Retry.`,
    );
  });

  it("explains Windows path length limits and names the Git setting", () => {
    const reason = describe_(
      "error: unable to create file Assets/A.cs: Filename too long\nfatal: Could not reset index file to revision 'HEAD'.\n",
    );
    expect(reason).toContain("longer than Windows allows by default (260 characters)");
    expect(reason).toContain("`git config core.longpaths true`");
    expect(reason).not.toContain(WINDOWS_HOME);
  });

  it("doesn't call a ref git won't overwrite a folder", () => {
    expect(describe_("fatal: 'refs/heads/vibe/x' already exists")).toBeNull();
  });

  it("tells a leftover branch apart from one checked out elsewhere", () => {
    expect(
      describe_("fatal: a branch named 'vibe/fix-login-timeout-1a2b3c4d' already exists"),
    ).toContain("git branch -D vibe/fix-login-timeout-1a2b3c4d");
    for (const message of [
      "fatal: 'vibe/x' is already checked out at 'C:/Users/Me/elsewhere'",
      "fatal: 'vibe/x' is already used by worktree at 'C:/Users/Me/elsewhere'",
    ]) {
      expect(describe_(message)).toBe(
        "The branch vibe/fix-login-timeout-1a2b3c4d is already checked out in ~/elsewhere. Remove that worktree (`git worktree remove`) or switch it to another branch, then Retry.",
      );
    }
  });

  it("recognises the remaining failure classes", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        "fatal: 'C:/x' is a missing but already registered worktree;\nuse 'add -f' to override, or 'prune' or 'remove' to clear",
        "git worktree prune",
      ],
      ["fatal: 'C:/x' is a missing but locked worktree;", "git worktree prune"],
      [
        "fatal: detected dubious ownership in repository at 'D:/Acme'\n'D:/Acme' is owned by:\n\tBUILTIN/Administrators (S-1-5-32-544)\nbut the current user is:",
        "safe.directory",
      ],
      [
        "error: unable to write file Assets/a.bin: No space left on device",
        "Backup worktrees folder",
      ],
      ["fatal: write error: There is not enough space on the disk.", "ran out of space"],
      [
        "Error downloading object: Assets/a.png (abc): Smudge error\nfatal: Assets/a.png: smudge filter lfs failed",
        "Git LFS",
      ],
      ["fatal: Unable to create 'D:/Acme/.git/worktrees/x/index.lock': File exists.", "index.lock"],
      ["error: invalid path 'Assets/aux:file.txt'", "file names this system can't store"],
      ["error: unable to unlink old 'Assets/a.dll': Permission denied", "antivirus"],
    ];
    for (const [stderr, expected] of cases) {
      expect(describe_(stderr), stderr).toContain(expected);
    }
  });

  it("returns null for a message it doesn't recognise", () => {
    expect(describe_("fatal: something new and strange")).toBeNull();
  });
});

describe("shouldEnableGitLongPaths", () => {
  it("turns long paths on only on Windows and only when nobody chose", () => {
    const unset = { exitCode: 1, stdout: "" };
    expect(shouldEnableGitLongPaths("win32", unset)).toBe(true);
    expect(shouldEnableGitLongPaths("darwin", unset)).toBe(false);
    expect(shouldEnableGitLongPaths("linux", unset)).toBe(false);
    // An explicit choice, even false, stands.
    expect(shouldEnableGitLongPaths("win32", { exitCode: 0, stdout: "false\n" })).toBe(false);
    expect(shouldEnableGitLongPaths("win32", { exitCode: 0, stdout: "true\n" })).toBe(false);
    // A config git couldn't read, or a probe that never ran, is left alone.
    expect(shouldEnableGitLongPaths("win32", { exitCode: 128, stdout: "" })).toBe(false);
    expect(shouldEnableGitLongPaths("win32", { exitCode: null, stdout: "" })).toBe(false);
  });
});
