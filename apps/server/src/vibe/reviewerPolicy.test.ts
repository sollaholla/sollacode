import { describe, expect, it } from "vite-plus/test";
import {
  isAllowedVibeReviewerShellCommand,
  isReadOnlyVibeReviewerTool,
  reviewerProviderError,
} from "./reviewerPolicy.ts";

describe("reviewerPolicy", () => {
  const threadId = "vibe-review:item-123";

  it("allows every provider to run Vibe reviews", () => {
    for (const provider of ["codex", "claudeAgent", "antigravity", "cursor", "opencode", "grok"]) {
      expect(reviewerProviderError(threadId, provider)).toBeUndefined();
    }
  });

  it("allows only this review thread's MCP helper and read-only git inspection commands", () => {
    expect(
      isAllowedVibeReviewerShellCommand(
        `ELECTRON_RUN_AS_NODE=1 '/Applications/Solla Code.app/Contents/MacOS/Solla Code' '/Users/me/.solla-code/userdata/mcp-tools/thread-vibe-review_item-123.cjs' call vibe_submit_review '{"grades":[{"discipline":"Engineering","grade":"A","findings":"a > b; c | d"}]}'`,
        threadId,
      ),
    ).toBe(true);

    expect(
      isAllowedVibeReviewerShellCommand(
        `cd /Users/me/worktree && ELECTRON_RUN_AS_NODE=1 '/Applications/Solla Code.app/Contents/MacOS/Solla Code' '/Users/me/.solla-code/userdata/mcp-tools/thread-vibe-review_item-123.cjs' call vibe_verification '{"action":"list"}'`,
        threadId,
      ),
    ).toBe(true);

    expect(
      isAllowedVibeReviewerShellCommand(
        `set "ELECTRON_RUN_AS_NODE=1" && "C:\\Program Files\\Solla Code\\Solla Code.exe" "C:\\Users\\me\\.solla-code\\userdata\\mcp-tools\\thread-vibe-review_item-123.cjs" list`,
        threadId,
      ),
    ).toBe(true);

    expect(
      isAllowedVibeReviewerShellCommand(
        `cd /d "C:\\Users\\me\\worktree" && set "ELECTRON_RUN_AS_NODE=1" && "C:\\Program Files\\Solla Code\\Solla Code.exe" "C:\\Users\\me\\.solla-code\\userdata\\mcp-tools\\thread-vibe-review_item-123.cjs" call vibe_submit_review "{\\"path\\":\\"C:\\\\\\\\repo\\\\\\\\\\"}"`,
        threadId,
      ),
    ).toBe(true);

    // Chained read-only commands with POSIX backslash-newline line continuations.
    expect(
      isAllowedVibeReviewerShellCommand(
        [
          `cd "/Users/me/worktree" && \\`,
          `ELECTRON_RUN_AS_NODE=1 '/Applications/Solla Code.app/Contents/MacOS/Solla Code' '/Users/me/.solla-code/userdata/mcp-tools/thread-vibe-review_item-123.cjs' list && \\`,
          `echo "=== GIT STATUS & LOG ===" && \\`,
          `git status --short --branch && \\`,
          `git log -n 5 --oneline && \\`,
          `git rev-parse HEAD && \\`,
          `git branch --show-current && \\`,
          `df -h .`,
        ].join("\n"),
        threadId,
      ),
    ).toBe(true);

    // Multi-line read-only commands where every line is allowed.
    expect(
      isAllowedVibeReviewerShellCommand(
        `cd "/Users/me/worktree"\ngit status --short\ngit diff --stat\n`,
        threadId,
      ),
    ).toBe(true);

    expect(
      isAllowedVibeReviewerShellCommand("cd /Users/me/worktree && git diff main..HEAD", threadId),
    ).toBe(true);
    expect(
      isAllowedVibeReviewerShellCommand("git -C /Users/me/worktree status --short", threadId),
    ).toBe(true);

    // Windows PowerShell syntax used by AGY reviewers on Windows (`$env:...`, `;`, `&`, `Set-Location`, `Write-Output`).
    expect(
      isAllowedVibeReviewerShellCommand(
        `$env:ELECTRON_RUN_AS_NODE = '1'; & "C:\\Users\\me\\AppData\\Local\\Programs\\solla-code\\Solla Code.exe" "C:\\Users\\me\\.solla-code\\userdata\\mcp-tools\\thread-vibe-review_item-123.cjs" list`,
        threadId,
      ),
    ).toBe(true);
    expect(
      isAllowedVibeReviewerShellCommand(
        `$env:ELECTRON_RUN_AS_NODE='1'; & "C:\\Users\\me\\AppData\\Local\\Programs\\solla-code\\Solla Code.exe" "C:\\Users\\me\\.solla-code\\userdata\\mcp-tools\\thread-vibe-review_item-123.cjs" describe vibe_verification; Write-Output "---"; & "C:\\Users\\me\\AppData\\Local\\Programs\\solla-code\\Solla Code.exe" "C:\\Users\\me\\.solla-code\\userdata\\mcp-tools\\thread-vibe-review_item-123.cjs" call vibe_verification '{"action":"list"}'`,
        threadId,
      ),
    ).toBe(true);
    expect(
      isAllowedVibeReviewerShellCommand(
        `Set-Location "C:\\Users\\me\\.solla-code\\worktrees\\acme\\vibe-item-123"; git status --short; git rev-parse HEAD; git log -n 5 --oneline; git diff --stat main..HEAD`,
        threadId,
      ),
    ).toBe(true);

    // Reject foreign thread helpers, command chaining with unsafe commands, writes, background &, env leaks, and arbitrary tools.
    expect(
      isAllowedVibeReviewerShellCommand(
        `ELECTRON_RUN_AS_NODE=1 '/Applications/Solla Code.app/Contents/MacOS/Solla Code' '/Users/me/.solla-code/userdata/mcp-tools/thread-other.cjs' list`,
        threadId,
      ),
    ).toBe(false);
    expect(isAllowedVibeReviewerShellCommand("git status && rm -rf /tmp/example", threadId)).toBe(
      false,
    );
    expect(isAllowedVibeReviewerShellCommand("git status; rm -rf /tmp/example", threadId)).toBe(
      false,
    );
    expect(isAllowedVibeReviewerShellCommand("git status &", threadId)).toBe(false);
    expect(
      isAllowedVibeReviewerShellCommand(
        `$env:ELECTRON_RUN_AS_NODE = '1'; & "C:\\Windows\\System32\\cmd.exe" /c whoami`,
        threadId,
      ),
    ).toBe(false);
    expect(isAllowedVibeReviewerShellCommand("git status\nrm -rf /tmp/example", threadId)).toBe(
      false,
    );
    expect(isAllowedVibeReviewerShellCommand("git commit -m 'bad'", threadId)).toBe(false);
    expect(isAllowedVibeReviewerShellCommand("git branch -D feature", threadId)).toBe(false);
    expect(isAllowedVibeReviewerShellCommand("git diff --output=leak.txt", threadId)).toBe(false);
    expect(isAllowedVibeReviewerShellCommand("git diff --ext-diff", threadId)).toBe(false);
    expect(isAllowedVibeReviewerShellCommand("echo $SECRET_KEY", threadId)).toBe(false);
    expect(isAllowedVibeReviewerShellCommand("Write-Output $env:SECRET_KEY", threadId)).toBe(false);
    expect(isAllowedVibeReviewerShellCommand("cd /Users/me/worktree", threadId)).toBe(false);
    expect(isAllowedVibeReviewerShellCommand("pnpm test", threadId)).toBe(false);
  });

  it("classifies read and search tools as read-only", () => {
    expect(isReadOnlyVibeReviewerTool("read", undefined)).toBe(true);
    expect(isReadOnlyVibeReviewerTool("search", undefined)).toBe(true);
    expect(isReadOnlyVibeReviewerTool("other", "read_file")).toBe(true);
    expect(isReadOnlyVibeReviewerTool("edit", "write_file")).toBe(false);
    expect(isReadOnlyVibeReviewerTool("other", "invoke_subagent")).toBe(false);
  });
});
