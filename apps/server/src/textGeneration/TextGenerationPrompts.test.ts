import { describe, expect, it } from "vite-plus/test";

import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildFollowUpSuggestionPrompt,
  buildPrContentPrompt,
  buildProviderHandoffPrompt,
  buildThreadTitlePrompt,
  buildVoiceTranscriptCorrectionPrompt,
  buildVmAgentTaskPrompt,
} from "./TextGenerationPrompts.ts";
import {
  normalizeCliError,
  PROVIDER_HANDOFF_PROMPT_MAX_CHARS,
  sanitizeProviderHandoffPrompt,
  sanitizeThreadTitle,
} from "./TextGenerationUtils.ts";
import { TextGenerationError } from "@t3tools/contracts";

describe("buildCommitMessagePrompt", () => {
  it("includes staged patch and summary in the prompt", () => {
    const result = buildCommitMessagePrompt({
      branch: "main",
      stagedSummary: "M README.md",
      stagedPatch: "diff --git a/README.md b/README.md\n+hello",
      includeBranch: false,
    });

    expect(result.prompt).toContain("Staged files:");
    expect(result.prompt).toContain("M README.md");
    expect(result.prompt).toContain("Staged patch:");
    expect(result.prompt).toContain("diff --git a/README.md b/README.md");
    expect(result.prompt).toContain("Branch: main");
    // Should NOT include the branch generation instruction
    expect(result.prompt).not.toContain("branch must be a short semantic git branch fragment");
  });

  it("includes branch generation instruction when includeBranch is true", () => {
    const result = buildCommitMessagePrompt({
      branch: "feature/foo",
      stagedSummary: "M README.md",
      stagedPatch: "diff",
      includeBranch: true,
    });

    expect(result.prompt).toContain("branch must be a short semantic git branch fragment");
    expect(result.prompt).toContain("Return a JSON object with keys: subject, body, branch.");
  });

  it("shows (detached) when branch is null", () => {
    const result = buildCommitMessagePrompt({
      branch: null,
      stagedSummary: "M a.ts",
      stagedPatch: "diff",
      includeBranch: false,
    });

    expect(result.prompt).toContain("Branch: (detached)");
  });

  it("includes policy instructions", () => {
    const result = buildCommitMessagePrompt({
      branch: "main",
      stagedSummary: "M a.ts",
      stagedPatch: "diff",
      includeBranch: false,
      policy: {
        kind: "custom",
        commitInstructions: "Use a terse repository-specific subject.",
        inferRepositoryConventions: false,
      },
    });

    expect(result.prompt).toContain("Additional instructions:");
    expect(result.prompt).toContain("Use a terse repository-specific subject.");
  });
});

describe("buildPrContentPrompt", () => {
  it("includes branch names, commits, and diff in the prompt", () => {
    const result = buildPrContentPrompt({
      baseBranch: "main",
      headBranch: "feature/auth",
      commitSummary: "feat: add login page",
      diffSummary: "3 files changed",
      diffPatch: "diff --git a/auth.ts b/auth.ts\n+export function login()",
    });

    expect(result.prompt).toContain("Base branch: main");
    expect(result.prompt).toContain("Head branch: feature/auth");
    expect(result.prompt).toContain("Commits:");
    expect(result.prompt).toContain("feat: add login page");
    expect(result.prompt).toContain("Diff stat:");
    expect(result.prompt).toContain("3 files changed");
    expect(result.prompt).toContain("Diff patch:");
    expect(result.prompt).toContain("export function login()");
    expect(result.prompt).toContain("include headings '## Summary' and '## Testing'");
  });

  it("follows a repository PR template instead of the default body headings", () => {
    const result = buildPrContentPrompt({
      baseBranch: "main",
      headBranch: "feature/auth",
      commitSummary: "feat: add login page",
      diffSummary: "3 files changed",
      diffPatch: "diff",
      changeRequestTemplate: "<!-- remove me -->\n## What changed\n\n## Verification",
      policy: {
        kind: "custom",
        changeRequestInstructions: "Keep the title in sentence case.",
        inferRepositoryConventions: false,
      },
    });

    expect(result.prompt).toContain("Keep the title in sentence case.");
    expect(result.prompt).toContain("follow the repository change request template structure");
    expect(result.prompt).toContain("drop HTML comments from the template");
    expect(result.prompt).toContain("Repository change request template:");
    expect(result.prompt).toContain("<!-- remove me -->\n## What changed\n\n## Verification");
    expect(result.prompt).not.toContain("include headings '## Summary' and '## Testing'");
  });
});

describe("buildBranchNamePrompt", () => {
  it("includes the user message in the prompt", () => {
    const result = buildBranchNamePrompt({
      message: "Fix the login timeout bug",
    });

    expect(result.prompt).toContain("User message:");
    expect(result.prompt).toContain("Fix the login timeout bug");
    expect(result.prompt).not.toContain("Attachment metadata:");
  });

  it("includes attachment metadata when attachments are provided", () => {
    const result = buildBranchNamePrompt({
      message: "Fix the layout from screenshot",
      attachments: [
        {
          type: "image" as const,
          id: "att-123",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 12345,
        },
      ],
    });

    expect(result.prompt).toContain("Attachment metadata:");
    expect(result.prompt).toContain("screenshot.png");
    expect(result.prompt).toContain("image/png");
    expect(result.prompt).toContain("12345 bytes");
  });
});

describe("buildThreadTitlePrompt", () => {
  it("includes the user message in the prompt", () => {
    const result = buildThreadTitlePrompt({
      message: "Investigate reconnect regressions after session restore",
    });

    expect(result.prompt).toContain("User message:");
    expect(result.prompt).toContain("Investigate reconnect regressions after session restore");
    expect(result.prompt).not.toContain("Attachment metadata:");
  });

  it("includes attachment metadata when attachments are provided", () => {
    const result = buildThreadTitlePrompt({
      message: "Name this thread from the screenshot",
      attachments: [
        {
          type: "image" as const,
          id: "att-456",
          name: "thread.png",
          mimeType: "image/png",
          sizeBytes: 67890,
        },
      ],
    });

    expect(result.prompt).toContain("Attachment metadata:");
    expect(result.prompt).toContain("thread.png");
    expect(result.prompt).toContain("image/png");
    expect(result.prompt).toContain("67890 bytes");
  });
});

describe("buildVoiceTranscriptCorrectionPrompt", () => {
  it("asks for real grammar cleanup while protecting technical notation", () => {
    const result = buildVoiceTranscriptCorrectionPrompt({
      transcript: "The settings renders behind chat so I can't saw it",
      conversationContext: "User: The Settings panel is hidden by the agent chat.",
    });

    expect(result.prompt).toContain("decisively correct likely recognition errors");
    expect(result.prompt).toContain("correct obvious grammar problems");
    expect(result.prompt).toContain(
      "do not leave an obvious grammar or recognition error unchanged",
    );
    expect(result.prompt).toContain(
      "preserve commands, paths, URLs, flags, identifiers, versions, units, and deliberate technical notation",
    );
    expect(result.prompt).toContain(
      "Corrected: The settings render behind the chat, so I can't see them.",
    );
  });

  it("calls out a bare leading decimal so the model resolves spoken point words from context", () => {
    const result = buildVoiceTranscriptCorrectionPrompt({
      transcript: "And .2 if it is a particular Codex thread keep its preview mounted",
      conversationContext: "User: Point one, let the thread keep running in the background.",
    });

    expect(result.prompt).toContain("Detected artifact to resolve:");
    expect(result.prompt).toContain("spoken words ('point to'/'point two') or an actual decimal");
    expect(result.prompt).toContain("never silently delete an autoformatted token such as .2");
    expect(result.prompt).toContain(
      "Corrected: And point two, if it is a particular Codex thread, keep its preview mounted.",
    );
    expect(result.prompt).toContain("Corrected: Set opacity to .2 and keep package v0.2.1.");
  });

  it("does not claim a leading-decimal artifact when the transcript has only technical decimals", () => {
    const result = buildVoiceTranscriptCorrectionPrompt({
      transcript: "Keep version v0.2.1 and port 3000.",
      conversationContext: "",
    });

    expect(result.prompt).not.toContain("Detected artifact to resolve:");
  });

  it("repairs semantically incoherent sound-alikes without globally rewriting literal words", () => {
    const result = buildVoiceTranscriptCorrectionPrompt({
      transcript:
        "Show the transcription in a short form with lip but then when hover over it expands fully",
      conversationContext:
        "User: The completed-transcription notification should show a shortened preview.",
    });

    expect(result.prompt).toContain("plausible-looking homophones, sound-alikes, or clipped words");
    expect(result.prompt).toContain(
      "do not preserve an incoherent phrase when one phonetically similar reading clearly fits",
    );
    expect(result.prompt).toContain(
      "Corrected: Show the transcription in a short form with an ellipsis, but then, when you hover over it, it expands fully.",
    );
    expect(result.prompt).toContain("Corrected: Use a cup with a lip so it does not spill.");
  });
});

describe("buildVmAgentTaskPrompt", () => {
  it("keeps agent identity, timing, approvals, and credential boundaries explicit", () => {
    const result = buildVmAgentTaskPrompt({
      agentName: "Scout",
      agentPurpose: "Monitor the Auth0 dashboard",
      request: "Every day check Auth0, but stop at login if credentials are needed.",
      currentTime: "2026-08-21T21:00:00.000Z",
    });

    expect(result.prompt).toContain("Agent: Scout");
    expect(result.prompt).toContain("Monitor the Auth0 dashboard");
    expect(result.prompt).toContain("2026-08-21T21:00:00.000Z");
    expect(result.prompt).toContain("stop at login");
    expect(result.prompt).toContain("everyMinutes");
    expect(result.prompt).toContain("never invent credentials");
  });
});

describe("sanitizeThreadTitle", () => {
  it("truncates long titles with the shared sidebar-safe limit", () => {
    expect(
      sanitizeThreadTitle(
        '  "Reconnect failures after restart because the session state does not recover"  ',
      ),
    ).toBe("Reconnect failures after restart because the se...");
  });
});

describe("normalizeCliError", () => {
  it("detects 'Command not found' and includes CLI name in the message", () => {
    const error = normalizeCliError(
      "claude",
      "generateCommitMessage",
      new Error("Command not found: claude"),
      "Something went wrong",
    );

    expect(error).toBeInstanceOf(TextGenerationError);
    expect(error.detail).toContain("Claude CLI");
    expect(error.detail).toContain("not available on PATH");
  });

  it("uses the CLI name from the first argument for codex", () => {
    const error = normalizeCliError(
      "codex",
      "generateBranchName",
      new Error("Command not found: codex"),
      "Something went wrong",
    );

    expect(error).toBeInstanceOf(TextGenerationError);
    expect(error.detail).toContain("Codex CLI");
    expect(error.detail).toContain("not available on PATH");
  });

  it("returns the error as-is if it is already a TextGenerationError", () => {
    const existing = new TextGenerationError({
      operation: "generatePrContent",
      detail: "Already wrapped",
    });

    const result = normalizeCliError("claude", "generatePrContent", existing, "fallback");

    expect(result).toBe(existing);
  });

  it("wraps unknown non-Error values with the fallback message", () => {
    const result = normalizeCliError("codex", "generateCommitMessage", "string error", "fallback");

    expect(result).toBeInstanceOf(TextGenerationError);
    expect(result.detail).toBe("fallback");
  });

  it("does not expose CLI failure details in the public error message", () => {
    const result = normalizeCliError(
      "codex",
      "generateCommitMessage",
      new Error("request failed with access_token=secret-token"),
      "Failed to generate a commit message",
    );

    expect(result.detail).toBe("Failed to generate a commit message");
    expect(result.message).not.toContain("secret-token");
  });
});

describe("buildFollowUpSuggestionPrompt", () => {
  it("frames the person's messages as style and the conversation as data", () => {
    const { prompt } = buildFollowUpSuggestionPrompt({
      conversation: "Person: fix it\nAgent: Fixed. Ship it?",
      voiceSamples: ["pls fix", "ship it"],
    });
    expect(prompt).toContain("- pls fix\n- ship it");
    expect(prompt).toContain("Agent: Fixed. Ship it?");
    expect(prompt).toContain("return an empty suggestion when no follow-up is clearly likely");
  });

  it("says when there are no samples of the person's voice yet", () => {
    const { prompt } = buildFollowUpSuggestionPrompt({
      conversation: "Agent: Hi",
      voiceSamples: [],
    });
    expect(prompt).toContain("(none yet)");
  });
});

describe("buildProviderHandoffPrompt & sanitizeProviderHandoffPrompt", () => {
  it("builds a rich read-only structured handoff briefing prompt with session context", () => {
    const { prompt } = buildProviderHandoffPrompt({
      threadTitle: "Refactor auth retries",
      cwd: "/Users/me/acme",
      branch: "fix/auth-retry",
      interactionMode: "agent",
      runtimeMode: "full-access",
      fromProvider: "codex",
      fromModel: "gpt-5.4",
      toProvider: "claudeAgent",
      toModel: "claude-sonnet-4-6",
      reason: "manual_provider_switch",
      threadHistoryToolAvailable: true,
      earlierRequests: "1. Add exponential backoff for 401 responses.",
      recentTranscript: "User: Continue.\nAssistant: Edited src/auth.ts and ran vitest.",
      currentPlanSteps: [
        { step: "Add retry helper", status: "completed" },
        { step: "Add integration test", status: "inProgress" },
      ],
      proposedPlanMarkdown: "# Plan\n- Step 1\n- Step 2",
      workEvidence: "Edited src/auth.ts (+40/-5); tests green.",
      incomingRequest: "Finish the integration test and commit.",
    });

    expect(prompt).toContain("Do NOT edit files, run shell commands, or invoke tools");
    expect(prompt).toContain("Mission & Requirements Checklist");
    expect(prompt).toContain("Active Work & Exact Stopping Point");
    expect(prompt).toContain("Remaining Plan & Immediate Next Action");
    expect(prompt).toContain("mcp__t3-code__thread_history_query");
    expect(prompt).toContain("- [completed] Add retry helper");
    expect(prompt).toContain("- [inProgress] Add integration test");
    expect(prompt).toContain("Edited src/auth.ts (+40/-5); tests green.");
    expect(prompt).toContain("Finish the integration test and commit.");
  });

  it("omits the thread-history MCP tool promise when target driver lacks it", () => {
    const { prompt } = buildProviderHandoffPrompt({
      threadTitle: "Mobile fix",
      cwd: "/Users/me/acme",
      branch: null,
      interactionMode: "default",
      runtimeMode: "approval-required",
      fromProvider: "claudeAgent",
      fromModel: "claude-sonnet-4-6",
      toProvider: "deepcode",
      toModel: "deepseek-reasoner",
      reason: "manual_provider_switch",
      threadHistoryToolAvailable: false,
      earlierRequests: "",
      recentTranscript: "User: Fix scroll.",
      currentPlanSteps: [],
      workEvidence: "",
      incomingRequest: "Continue.",
    });

    expect(prompt).not.toContain("HAS access to `mcp__t3-code__thread_history_query`");
    expect(prompt).toContain("does NOT have a native thread-history MCP tool");
  });

  it("sanitizes generated handoff prompts and rejects refusals, auth failures, or tiny fragments", () => {
    expect(sanitizeProviderHandoffPrompt("")).toBe("");
    expect(sanitizeProviderHandoffPrompt("Too short")).toBe("");
    expect(
      sanitizeProviderHandoffPrompt(
        "You've reached your usage limit for this plan. Please try again later when quota resets.",
      ),
    ).toBe("");
    expect(
      sanitizeProviderHandoffPrompt(
        "UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Please sign in again.",
      ),
    ).toBe("");
    expect(
      sanitizeProviderHandoffPrompt(
        "## Next Step\nUpdated the 429 retry backoff and quota window parser for rate limit handling; run vitest next.",
      ),
    ).toContain("429 retry backoff");

    const wrapped = JSON.stringify({
      handoffPrompt:
        "## Mission\r\n- [DONE] Fixed retry helper in src/auth.ts\r\n- [REMAINING] Run tests.",
    });
    expect(sanitizeProviderHandoffPrompt(wrapped)).toBe(
      "## Mission\n- [DONE] Fixed retry helper in src/auth.ts\n- [REMAINING] Run tests.",
    );

    const oversized = "a".repeat(PROVIDER_HANDOFF_PROMPT_MAX_CHARS + 500);
    const bounded = sanitizeProviderHandoffPrompt(oversized);
    expect(bounded.length).toBeLessThanOrEqual(PROVIDER_HANDOFF_PROMPT_MAX_CHARS);
    expect(bounded.endsWith("…")).toBe(true);
  });
});
