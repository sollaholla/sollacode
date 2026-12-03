import { describe, expect, it } from "@effect/vitest";

import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";
import { SYSTEM_PROMPT_MEMORY_POLICY, WORKSPACE_STORAGE_POLICY } from "./workspaceStoragePolicy.ts";
import {
  buildGrokCollaborationInstructions,
  grokCollaborationPromptBlock,
  resolveGrokPermissionAction,
} from "./GrokCollaboration.ts";

describe("buildGrokCollaborationInstructions", () => {
  it("uses plan instructions only for plan mode", () => {
    const plan = buildGrokCollaborationInstructions("plan");
    const defaultMode = buildGrokCollaborationInstructions("default");
    const agent = buildGrokCollaborationInstructions("agent");
    expect(plan).toContain("Plan Mode");
    expect(plan).toContain("<proposed_plan>");
    expect(defaultMode).toContain("Default Mode");
    expect(agent).toContain("Default Mode");
    for (const instructions of [plan, defaultMode, agent]) {
      expect(instructions).toContain(T3_BROWSER_CONTROL_POLICY);
      expect(instructions).toContain(WORKSPACE_STORAGE_POLICY);
      expect(instructions).toContain(SYSTEM_PROMPT_MEMORY_POLICY);
      expect(instructions).toContain("selection-required");
      expect(instructions).toContain("preview_close");
    }
  });
});

describe("grokCollaborationPromptBlock", () => {
  it("omits a prompt block when the turn has no interaction mode", () => {
    expect(grokCollaborationPromptBlock(undefined)).toBeUndefined();
    expect(grokCollaborationPromptBlock("plan")).toEqual({
      type: "text",
      text: buildGrokCollaborationInstructions("plan"),
    });
  });
});

describe("resolveGrokPermissionAction", () => {
  it("denies mutating work in plan mode even with full access", () => {
    expect(
      resolveGrokPermissionAction({
        runtimeMode: "full-access",
        interactionMode: "plan",
        kind: "edit",
      }),
    ).toBe("deny");
    expect(
      resolveGrokPermissionAction({
        runtimeMode: "full-access",
        interactionMode: "plan",
        kind: "execute",
      }),
    ).toBe("deny");
  });

  it("allows read-only exploration in plan mode", () => {
    expect(
      resolveGrokPermissionAction({
        runtimeMode: "approval-required",
        interactionMode: "plan",
        kind: "search",
      }),
    ).toBe("allow");
  });

  it("auto-approves file edits in auto-accept and auto, but still asks for commands", () => {
    expect(
      resolveGrokPermissionAction({
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        kind: "edit",
      }),
    ).toBe("allow");
    expect(
      resolveGrokPermissionAction({
        runtimeMode: "auto",
        interactionMode: "agent",
        kind: "delete",
      }),
    ).toBe("allow");
    expect(
      resolveGrokPermissionAction({
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        kind: "execute",
      }),
    ).toBe("ask");
  });

  it("auto-approves every permission in full access outside plan mode", () => {
    expect(
      resolveGrokPermissionAction({
        runtimeMode: "full-access",
        interactionMode: "default",
        kind: "execute",
      }),
    ).toBe("allow");
  });
});
