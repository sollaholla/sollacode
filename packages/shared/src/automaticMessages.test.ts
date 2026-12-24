import { describe, expect, it } from "vite-plus/test";

import { AGENT_CONTINUE_PROMPT } from "./agentMode.ts";
import {
  automaticMessageChip,
  isSyntheticHousekeepingUserMessageId,
  isTextingNudgeMessageId,
  PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX,
  TEXTING_DISABLED_MESSAGE_ID_PREFIX,
  TEXTING_ENABLED_MESSAGE_ID_PREFIX,
} from "./automaticMessages.ts";
import { perfectRequestMessage } from "./perfect.ts";
import { responseRequestNudgeMessageId } from "./responseApprovalPrompt.ts";
import { RESUME_PROMPT } from "./resumePrompt.ts";
import {
  buildSollaToolUpdatePrompt,
  SOLLA_TOOL_UPDATE_MESSAGE_ID_PREFIX,
} from "./sollaToolUpdate.ts";

describe("automaticMessageChip", () => {
  it("labels project storage cleanup requests for both feeds without exposing the prompt", () => {
    const text = "Review storage used by your work in this project.";
    expect(
      automaticMessageChip({
        id: `${PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX}request:chat`,
        text,
      }),
    ).toEqual({
      kind: "project-storage-cleanup",
      label: "Project storage cleanup",
    });
    expect(automaticMessageChip({ id: "ordinary-user-message", text })).toBeNull();
  });

  it("collapses automated response-request nudges to a chip and marks them as synthetic housekeeping", () => {
    const id = responseRequestNudgeMessageId("assistant:msg-1");
    expect(
      automaticMessageChip({
        id,
        text: "Solla auto-detected what looks like a question...",
      }),
    ).toEqual({
      kind: "response-request-nudge",
      label: "Suggested user card",
    });
    expect(isSyntheticHousekeepingUserMessageId(id)).toBe(true);
  });
  it.each([
    [TEXTING_ENABLED_MESSAGE_ID_PREFIX, "texting-enabled", "Texting enabled"],
    [TEXTING_DISABLED_MESSAGE_ID_PREFIX, "texting-disabled", "Texting disabled"],
  ])("collapses a %s nudge to a chip that is never a person's reply", (prefix, kind, label) => {
    const id = `${prefix}agent-1:flip-1`;
    const text = "The user changed texting (Messages) for you.";
    expect(automaticMessageChip({ id, text })).toEqual({ kind, label });
    expect(isTextingNudgeMessageId(id)).toBe(true);
    expect(isSyntheticHousekeepingUserMessageId(id)).toBe(true);
    // The person's own message about texting is an ordinary message.
    expect(automaticMessageChip({ id: "message-1", text })).toBeNull();
    expect(isTextingNudgeMessageId("message-1")).toBe(false);
    expect(isSyntheticHousekeepingUserMessageId("message-1")).toBe(false);
  });

  it("names a scheduled task by its title", () => {
    expect(
      automaticMessageChip({
        id: "vm-task:run-1",
        text: "[Scheduled task: Score the paper trades]\n\nDeliver this request to the side chat.",
      }),
    ).toEqual({ kind: "scheduled-task", label: "Scheduled task: Score the paper trades" });
  });

  it("shortens a long task title", () => {
    const chip = automaticMessageChip({
      id: "vm-task:run-2",
      text: `[Scheduled task: ${"a".repeat(120)}]\n\nBody`,
    });
    expect(chip?.label.length).toBeLessThanOrEqual("Scheduled task: ".length + 60);
    expect(chip?.label.endsWith("…")).toBe(true);
  });

  it("tells sign-in answers from other approval answers", () => {
    expect(
      automaticMessageChip({
        id: "action-approval-response:credential-request:abc",
        text: "The user entered the login",
      })?.kind,
    ).toBe("sign-in-answer");
    expect(
      automaticMessageChip({
        id: "action-approval-response:action-approval:abc",
        text: "Approved",
      })?.kind,
    ).toBe("approval-answer");
  });

  it("keeps the chips that already existed", () => {
    expect(automaticMessageChip({ id: "m1", text: AGENT_CONTINUE_PROMPT })?.kind).toBe(
      "agent-continue",
    );
    expect(automaticMessageChip({ id: "m2", text: RESUME_PROMPT })?.kind).toBe("resume");
    expect(
      automaticMessageChip({ id: "browser-tab-cleanup-message:t:1", text: "Close tabs" })?.kind,
    ).toBe("browser-tab-cleanup");
    expect(automaticMessageChip({ id: "blocker-resolved:b1", text: "Done" })?.kind).toBe(
      "blocker-resolved",
    );
  });

  it("collapses app-authored project action requests to a chip while leaving plain user text alone", () => {
    expect(
      automaticMessageChip({
        id: "m-action-1",
        text: [
          "Create a project action: To play your demo",
          "",
          "Use the project_actions tool: list the existing actions, then add this one.",
        ].join("\n"),
      }),
    ).toEqual({ kind: "project-action", label: "Create action: To play your demo" });

    expect(
      automaticMessageChip({
        id: "m-action-ultrathink",
        text: [
          "Ultrathink:",
          "Create a project action: To play your demo",
          "",
          "Use the project_actions tool: list the existing actions, then add this one.",
        ].join("\n"),
      }),
    ).toEqual({ kind: "project-action", label: "Create action: To play your demo" });

    const longAction = automaticMessageChip({
      id: "m-action-2",
      text: `Create a project action: ${"x".repeat(120)}\n\nUse the project_actions tool: list existing.`,
    });
    expect(longAction?.kind).toBe("project-action");
    expect(longAction?.label.length).toBeLessThanOrEqual("Create action: ".length + 60);
    expect(longAction?.label.endsWith("…")).toBe(true);

    // Without the Solla tool-instruction body, treat it as ordinary user text.
    expect(
      automaticMessageChip({
        id: "m-action-plain",
        text: "Create a project action: run tests",
      }),
    ).toBeNull();
  });

  it("collapses artifact create and revision prompts to a chip while leaving plain user text alone", () => {
    const createUntitled = [
      "Create a new artifact:",
      "Interactive chart of quarterly build times.",
      "",
      'If any work, data gathering, or analysis needed to create this artifact is not finished yet, finish that work first. Then publish the artifact with `thread_artifact` (`action: "publish"`) using `artifactId: "artifact-1"` and `key: "quarterly-build-times-a1"`, assigning a clear, concise `title` for it. The artifact page is already open in work-in-progress state and will render automatically as soon as you publish.',
    ].join("\n");
    expect(
      automaticMessageChip({
        id: "m-artifact-1",
        text: createUntitled,
      }),
    ).toEqual({
      kind: "artifact-request",
      label: "New artifact: Interactive chart of quarterly build times.",
    });

    const createTitled = [
      'Create an artifact titled "Release Dashboard":',
      "Show open checks and latency trends.",
      "",
      'If any work, data gathering, or analysis needed to create this artifact is not finished yet, finish that work first. Then publish the artifact with `thread_artifact` (`action: "publish"`) using `artifactId: "artifact-2"` and `key: "release-dashboard-b2"`, keeping or refining the title "Release Dashboard". The artifact page is already open in work-in-progress state and will render automatically as soon as you publish.',
    ].join("\n");
    expect(
      automaticMessageChip({
        id: "m-artifact-2",
        text: `Ultrathink:\n${createTitled}`,
      }),
    ).toEqual({
      kind: "artifact-request",
      label: "New artifact: Release Dashboard",
    });

    const longCreate = automaticMessageChip({
      id: "m-artifact-long",
      text: [
        "Create a new artifact:",
        "x".repeat(120),
        "",
        'If any work, data gathering, or analysis needed to create this artifact is not finished yet, finish that work first. Then publish the artifact with `thread_artifact` (`action: "publish"`) using `artifactId: "artifact-3"` and `key: "long-c3"`, assigning a clear, concise `title` for it. The artifact page is already open in work-in-progress state and will render automatically as soon as you publish.',
      ].join("\n"),
    });
    expect(longCreate?.kind).toBe("artifact-request");
    expect(longCreate?.label.length).toBeLessThanOrEqual("New artifact: ".length + 60);
    expect(longCreate?.label.endsWith("…")).toBe(true);

    const revisePrompt = [
      'Revise the existing artifact "Release Dashboard" (revision 2, kind `web`):',
      "Add a dark-mode toggle.",
      "",
      'If any additional work, data gathering, or fixes are needed for this revision, finish that work first. Then publish the updated revision with `thread_artifact` (`action: "publish"`) using `artifactId: "artifact-2"`, `key: "release-dashboard-b2"`, and `kind: "web"` (including the complete file set for the revision). The artifact page shows this revision as in progress and will update once published.',
    ].join("\n");
    expect(
      automaticMessageChip({
        id: "m-artifact-revise-1",
        text: revisePrompt,
      }),
    ).toEqual({
      kind: "artifact-revision",
      label: "Revise artifact: Release Dashboard · Add a dark-mode toggle.",
    });

    expect(
      automaticMessageChip({
        id: "m-artifact-plain",
        text: "Create a new artifact:\nMake me a quick checklist.",
      }),
    ).toBeNull();
  });

  it("collapses /perfect prompts to a chip while leaving plain user text alone", () => {
    expect(
      automaticMessageChip({
        id: "m-perfect-1",
        text: perfectRequestMessage("Polish the onboarding flow"),
      }),
    ).toEqual({ kind: "perfect", label: "Perfect: Polish the onboarding flow" });
    expect(
      automaticMessageChip({
        id: "m-perfect-ultrathink",
        text: `Ultrathink:\n${perfectRequestMessage("Polish the\nonboarding flow")}`,
      }),
    ).toEqual({ kind: "perfect", label: "Perfect: Polish the onboarding flow" });
    expect(automaticMessageChip({ id: "m-perfect-bare", text: perfectRequestMessage("") })).toEqual(
      { kind: "perfect", label: "Perfect" },
    );

    const long = automaticMessageChip({
      id: "m-perfect-long",
      text: perfectRequestMessage("design ".repeat(20)),
    });
    expect(long?.kind).toBe("perfect");
    expect(long?.label.length).toBeLessThanOrEqual("Perfect: ".length + 60);
    expect(long?.label.endsWith("…")).toBe(true);

    expect(automaticMessageChip({ id: "m-perfect-plain", text: "Perfect: thanks" })).toBeNull();
  });

  it("still collapses prompts sent by the retired /noslop command", () => {
    const recorded =
      "No-slop audit: UI/UX design, programming\n\nCreate a sub-agent who is an expert in UI/UX design and programming with 10 years of industry experience at the highest level in each field.\n\nReview target: Composer command menu";
    expect(automaticMessageChip({ id: "m-noslop-1", text: recorded })).toEqual({
      kind: "no-slop",
      label: "No slop: UI/UX design, programming · Composer command menu",
    });
    expect(
      automaticMessageChip({ id: "m-noslop-plain", text: "No-slop audit: check the spacing" }),
    ).toBeNull();
  });

  it("collapses Solla tool update prompts to a chip while leaving plain text alone", () => {
    const prompt = buildSollaToolUpdatePrompt({
      tools: [{ name: "present_ship_it", summary: "Show a Ship it launch button." }],
      hasShellBridge: true,
    });
    expect(
      automaticMessageChip({
        id: `${SOLLA_TOOL_UPDATE_MESSAGE_ID_PREFIX}thread-1:turn-1`,
        text: prompt,
      }),
    ).toEqual({
      kind: "solla-tool-update",
      label: "New Solla tool: present_ship_it",
    });

    expect(
      automaticMessageChip({
        id: "m-tools-standalone",
        text: prompt,
      }),
    ).toEqual({
      kind: "solla-tool-update",
      label: "New Solla tool: present_ship_it",
    });

    expect(
      automaticMessageChip({
        id: "m-tools-plain",
        text: "Please check the new Solla tools",
      }),
    ).toBeNull();
  });

  it("collapses ask_user_question responses to a Question answered chip", () => {
    expect(
      automaticMessageChip({
        id: "user-question-response:user-question:req-1",
        text: "The user answered your question card:\n\nWhich target?\nAnswer: macOS",
      }),
    ).toEqual({
      kind: "question-answer",
      label: "Question answered",
    });
  });

  it("leaves the person's own messages and other chats' messages alone", () => {
    expect(automaticMessageChip({ id: "m3", text: "Please fix the login" })).toBeNull();
    expect(
      automaticMessageChip({
        id: "vm-task:run-3",
        text: "[Scheduled task: x]",
        senderThreadId: "t2",
      }),
    ).toBeNull();
  });
});
