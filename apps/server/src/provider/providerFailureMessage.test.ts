// @effect-diagnostics nodeBuiltinImport:off - One test makes a real folder for the spawner.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { describe, expect } from "vite-plus/test";

import { isTerminalProviderRefusal } from "@t3tools/shared/agentMode";

import { ProviderAdapterProcessError, ProviderAdapterRequestError } from "./Errors.ts";
import {
  CLAUDE_CODE_NOT_INSTALLED_MESSAGE,
  CODEX_CLI_NOT_INSTALLED_MESSAGE,
  GROK_CLI_NOT_INSTALLED_MESSAGE,
  MISSING_FOLDER_MESSAGES,
  PROVIDER_DISCONNECTED_MESSAGE,
  formatProviderFailureDetail,
  missingFolderMessage,
  missingFolderRole,
  sanitizeProviderFailureText,
  formatAutomaticResumptionPausedMessage,
  humanizeProviderFailureDetail,
} from "./providerFailureMessage.ts";

describe("formatProviderFailureDetail", () => {
  it("formats a shutdown timeout with no Error message", () => {
    expect(formatProviderFailureDetail(Cause.fail(new Cause.TimeoutError()))).toBe(
      "The provider operation timed out.",
    );
  });

  it("maps a missing Claude native binary to a short install instruction", () => {
    const error = new ProviderAdapterProcessError({
      provider: "claudeAgent",
      threadId: "ce00c987-98c3-4f49-b80a-01e2d4de10e5",
      detail: "Failed to start Claude runtime session.",
      cause: new ReferenceError(
        "Claude Code native binary not found at C:\\Users\\Developer\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe. Please ensure Claude Code is installed via native installer or specify a valid path with options.pathToClaudeCodeExecutable.",
      ),
    });
    expect(formatProviderFailureDetail(Cause.fail(error))).toBe(CLAUDE_CODE_NOT_INSTALLED_MESSAGE);
  });

  it("maps a missing Grok spawn to a short install instruction", () => {
    const error = new ProviderAdapterProcessError({
      provider: "grok",
      threadId: "thread-1",
      detail: "spawn grok ENOENT",
      cause: Object.assign(new Error("spawn grok ENOENT"), { code: "ENOENT" }),
    });
    expect(formatProviderFailureDetail(Cause.fail(error))).toBe(GROK_CLI_NOT_INSTALLED_MESSAGE);
  });

  it("maps a dropped pipe to a reconnect instruction", () => {
    const error = new ProviderAdapterRequestError({
      provider: "grok",
      method: "session/prompt",
      detail: "write EPIPE",
    });
    expect(formatProviderFailureDetail(Cause.fail(error))).toBe(PROVIDER_DISCONNECTED_MESSAGE);
  });

  it("keeps a request detail without dumping the Effect stack", () => {
    const error = new ProviderAdapterRequestError({
      provider: "codex",
      method: "thread.start",
      detail: "deterministic startup failure",
    });
    expect(formatProviderFailureDetail(Cause.fail(error))).toBe("deterministic startup failure");
  });

  it("strips stack frames from a pretty-printed process error", () => {
    expect(
      sanitizeProviderFailureText(
        [
          "ProviderAdapterProcessError: Provider adapter process error (claudeAgent) for thread abc: Failed to start Claude runtime session.",
          "    at catch (file:///C:/Users/Developer/AppData/Local/Programs/solla-code/resources/app.asar/apps/server/dist/bin.mjs:58420:22)",
          "    at failWithCatch (file:///C:/Users/Developer/AppData/Local/Programs/solla-code/resources/app.asar/node_modules/effect/dist/internal/effect.js:745:21)",
          "  [cause]: ReferenceError: Claude Code native binary not found at C:\\Users\\dev\\claude.exe.",
        ].join("\n"),
      ),
    ).toBe(CLAUDE_CODE_NOT_INSTALLED_MESSAGE);
  });
});

describe("a missing working folder", () => {
  const reviewFolder = "/Users/me/worktrees/acme/vibe-review-1a2b3c4d";

  it("names the folder's role and never its path", () => {
    const cases = [
      ["vibe-review:item:1", reviewFolder, "review"],
      ["vibe-review:item:1", "C:\\worktrees\\acme\\vibe-review-1a2b3c4d", "review"],
      // A Reviewer without its own checkout works in the item's folder.
      ["vibe-review:item:1", "/Users/me/worktrees/acme/vibe-add-search-1a2b3c4d", "item"],
      // An item titled "Review …" gets a folder that starts like a review's.
      ["vibe-item:item", "/Users/me/worktrees/acme/vibe-review-queue-1a2b3c4d", "item"],
      ["vibe-advisor:item", "/Users/me/worktrees/acme/vibe-add-search-1a2b3c4d", "item"],
      ["vibe-deploy:project", "/Users/me/acme", "chat"],
      ["thread-1", "/Users/me/acme", "chat"],
    ] as const;
    for (const [threadId, folder, role] of cases) {
      const message = missingFolderMessage(threadId, folder);
      expect(message).toBe(MISSING_FOLDER_MESSAGES[role]);
      expect(missingFolderRole(message)).toBe(role);
      expect(message).not.toContain("acme");
    }
  });

  it("wins over the missing CLI the provider reported", () => {
    const error = new ProviderAdapterProcessError({
      provider: "claudeAgent",
      threadId: "vibe-review:item:1",
      detail: MISSING_FOLDER_MESSAGES.review,
      cause: new ProviderAdapterProcessError({
        provider: "claudeAgent",
        threadId: "vibe-review:item:1",
        detail: CLAUDE_CODE_NOT_INSTALLED_MESSAGE,
        cause: new Error("spawn claude ENOENT"),
      }),
    });
    expect(formatProviderFailureDetail(Cause.fail(error))).toBe(MISSING_FOLDER_MESSAGES.review);
  });

  it("is final, so no automatic retry repeats it", () => {
    for (const message of Object.values(MISSING_FOLDER_MESSAGES))
      expect(isTerminalProviderRefusal(message)).toBe(true);
  });

  // Some providers start their process with the first prompt, so the text is all there is.
  // Run the real spawner: this breaks if Effect ever words the failure differently.
  it.effect("is told apart from a missing command by what the spawner says", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "missing-folder-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
      );
      const explain = (command: string, cwd: string) =>
        spawner.spawn(ChildProcess.make(command, ["--version"], { cwd })).pipe(
          Effect.scoped,
          Effect.exit,
          Effect.map((exit) =>
            Exit.isFailure(exit) ? formatProviderFailureDetail(exit.cause) : "started",
          ),
        );
      expect(yield* explain("codex", NodePath.join(folder, "vibe-review-1a2b3c4d"))).toBe(
        MISSING_FOLDER_MESSAGES.review,
      );
      expect(yield* explain("codex", NodePath.join(folder, "gone"))).toBe(
        MISSING_FOLDER_MESSAGES.chat,
      );
      expect(yield* explain("no-such-codex-cli", folder)).toBe(CODEX_CLI_NOT_INSTALLED_MESSAGE);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("sanitizeProviderFailureText", () => {
  // 2026-09-18: this reached the thread banner in front of an otherwise
  // readable sentence, because ingestion wrote the provider's message raw.
  it("drops the adapter request wrapper", () => {
    expect(
      sanitizeProviderFailureText(
        "Provider adapter request failed (grok) for session/prompt: Grok Build's usage balance is exhausted, so xAI declined this turn.",
      ),
    ).toBe("Grok Build's usage balance is exhausted, so xAI declined this turn.");
  });
});

describe("paused auto-resume banner", () => {
  // Reported 2026-09-18: the banner read "Gave up after 8 failed attempts:
  // model stream idle timeout after 180000ms Use Resume to try again" —
  // retry accounting first, provider jargon second, no full stop between the
  // cause and the instruction.
  it("leads with the cause and keeps the retry count as an aside", () => {
    expect(
      formatAutomaticResumptionPausedMessage(
        "Gave up after 8 failed attempts: model stream idle timeout after 180000ms",
      ),
    ).toBe(
      "The model stopped sending output for 3 minutes. Solla retried 8 times, then paused. Use Resume to try again, or switch provider.",
    );
  });

  // The same banner carried eleven frames of bundler stack for OpenCode.
  it("drops a provider stack trace and names the missing model", () => {
    const message = formatAutomaticResumptionPausedMessage(
      [
        "Gave up after 8 failed attempts: ProviderModelNotFoundError: Model not found: opencode/union-alpha.",
        "    at <anonymous> (/$bunfs/root/chunk-1x5k94j8.js:439:94278)",
        "    at SessionPrompt.getModel (/$bunfs/root/chunk-ew1rm7q3.js:1142:11505)",
      ].join("\n"),
    );

    expect(message).toBe(
      "The provider no longer offers the model opencode/union-alpha. Solla retried 8 times, then paused. Use Resume to try again, or switch provider.",
    );
    expect(message).not.toContain("bunfs");
    expect(message).not.toContain("ProviderModelNotFoundError");
  });

  it("still reads as a sentence when the reason is unrecognised", () => {
    expect(
      formatAutomaticResumptionPausedMessage("Gave up after 1 failed attempt: weird thing"),
    ).toBe(
      "Weird thing. Solla retried 1 time, then paused. Use Resume to try again, or switch provider.",
    );
    expect(formatAutomaticResumptionPausedMessage("something else entirely")).toBe(
      "Something else entirely. Use Resume to try again, or switch provider.",
    );
  });

  it("clamps a runaway provider sentence instead of pasting a wall of text", () => {
    const long = `Gave up after 2 failed attempts: ${"word ".repeat(120)}`;
    const message = formatAutomaticResumptionPausedMessage(long);

    expect(message.length).toBeLessThan(300);
    expect(message).toContain("…");
    expect(message).toContain("Use Resume to try again");
  });

  it("converts a sub-minute timeout into seconds", () => {
    expect(humanizeProviderFailureDetail("model stream idle timeout after 45000ms")).toBe(
      "The model stopped sending output for 45 seconds.",
    );
  });
});
