import { describe, expect, it } from "vite-plus/test";

import { AGENT_CONTINUE_PROMPT } from "./agentMode.ts";
import {
  autoEffortMessageText,
  autoEffortSystemPrompt,
  chooseAutoEffort,
  isAutoEffortLevel,
  isAutoEffortRaise,
} from "./autoEffort.ts";
import { RESUME_PROMPT } from "./resumePrompt.ts";

const level = (text: string, extra: Partial<Parameters<typeof chooseAutoEffort>[0]> = {}) =>
  chooseAutoEffort({ text, ...extra }).level;

describe("auto effort", () => {
  it("runs asides and status checks at low", () => {
    for (const text of ["Status?", "thanks!", "Nope.", "wait", "How's it going?"]) {
      expect(level(text), text).toBe("low");
    }
    expect(level("Quickly: which port does the dev server use?")).toBe("low");
  });

  it("runs ordinary requests at medium", () => {
    expect(level("Add a Remove button beside each saved login.")).toBe("medium");
    expect(level("Rename the helper and update its two callers.")).toBe("medium");
  });

  it("runs hard problems at high", () => {
    for (const text of [
      "Figure out why messages get stuck as queued after a restart.",
      "Please investigate the memory leak in the server.",
      "Audit the release pipeline end to end.",
      "It fails with:\nTypeError: cannot read properties of undefined\n    at run (/Users/me/app/main.ts:10:3)",
      "x".repeat(2_000),
    ]) {
      expect(level(text), text.slice(0, 40)).toBe("high");
    }
    expect(level("Look at these.", { attachmentCount: 4 })).toBe("high");
    expect(level("Add a settings row.", { interactionMode: "plan" })).toBe("high");
  });

  it("goes to extra high only when the person asks for it", () => {
    expect(level("Think very hard about the migration order.")).toBe("xhigh");
    expect(level("ultrathink: is this lock ordering safe?")).toBe("xhigh");
  });

  it("treats a status check on hard work as a status check", () => {
    expect(level("Status on the audit?")).toBe("low");
    expect(level("What's the progress on the migration?")).toBe("low");
    // Work that merely mentions a status is still work.
    expect(level("Audit the status page.")).toBe("high");
    // In plan mode too: the question is not a request for a plan.
    expect(level("Status?", { interactionMode: "plan" })).toBe("low");
  });

  it("keeps the level of the work in hand across resume and keep-going prompts", () => {
    expect(chooseAutoEffort({ text: RESUME_PROMPT, previous: "high" })).toEqual({
      level: "high",
      reason: "continuation",
      newWork: false,
    });
    expect(level(AGENT_CONTINUE_PROMPT, { previous: "low" })).toBe("low");
    expect(level(AGENT_CONTINUE_PROMPT)).toBe("medium");
    expect(
      level("Settings updated: Claude Fable 5.2. Apply these settings.", { previous: "high" }),
    ).toBe("high");
  });

  it("reads an approval as carrying on, not as a small task", () => {
    for (const text of ["ok", "Yes.", "go ahead", "Do it!", "continue", "sounds good"]) {
      expect(level(text, { previous: "high" }), text).toBe("high");
    }
  });

  it("holds the agent's request for the work in hand, and ends it with new work", () => {
    // Keep-going prompts and approvals carry the request.
    expect(
      chooseAutoEffort({ text: AGENT_CONTINUE_PROMPT, requested: "xhigh", previous: "low" }),
    ).toEqual({
      level: "xhigh",
      reason: "agent",
      newWork: false,
    });
    expect(level("go ahead", { requested: "xhigh" })).toBe("xhigh");
    // An aside is answered cheaply without ending the request.
    expect(chooseAutoEffort({ text: "Status?", requested: "xhigh" })).toEqual({
      level: "low",
      reason: "brief",
      newWork: false,
    });
    // New work from the person is judged on its own.
    expect(chooseAutoEffort({ text: "Rename the helper.", requested: "xhigh" })).toEqual({
      level: "medium",
      reason: "default",
      newWork: true,
    });
    expect(level("Debug why the build hangs.", { requested: "low" })).toBe("high");
  });

  it("judges what the person typed, not the blocks Solla adds", () => {
    const wrapped = `Status?\n\n[Solla host tools]\n${"Investigate and debug. ".repeat(200)}\n[/Solla host tools]`;
    expect(autoEffortMessageText(wrapped)).toBe("Status?");
    expect(level(wrapped)).toBe("low");
    expect(level(`<system-reminder>${"design ".repeat(400)}</system-reminder>thanks`)).toBe("low");
    expect(
      level(`${RESUME_PROMPT}\n\n[Solla host tools] client [/Solla host tools]`, {
        previous: "xhigh",
      }),
    ).toBe("xhigh");
  });

  it("knows its own levels and tells the agent how to change them", () => {
    expect(isAutoEffortLevel("xhigh")).toBe(true);
    expect(isAutoEffortLevel("max")).toBe(false);
    expect(isAutoEffortLevel("auto")).toBe(false);
    expect(isAutoEffortRaise("medium", "high")).toBe(true);
    expect(isAutoEffortRaise("high", "low")).toBe(false);
    expect(isAutoEffortRaise("high", "high")).toBe(false);
    expect(autoEffortSystemPrompt(true)).toContain("set_effort");
    // A session with no tool to offer must not be told to call one.
    expect(autoEffortSystemPrompt(false)).not.toContain("set_effort");
    expect(autoEffortSystemPrompt(false)).toContain("set to Auto");
  });
});
