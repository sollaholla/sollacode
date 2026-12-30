import { ProviderInstanceId, type ModelSelection } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildVibeTicketRoleModelPatch,
  buildVibeTicketRoleResetAllPatch,
  diffVibeTicketRoleModelDraft,
  formatVibeTicketRoleSourceTag,
  formatVibeTicketRoleUpdateTiming,
  mergeVibeTicketRoleModelDraft,
  resolveVibeTicketRoleModels,
  sameVibeTicketModelSelection,
  summarizeVibeTicketModelChip,
} from "./vibeItemModels.ts";

const sel = (instance: string, model: string, effort?: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instance),
  model,
  ...(effort ? { options: [{ id: "effort", value: effort }] } : {}),
});

const formatModel = (
  selection: ModelSelection,
  options?: { readonly includeInstance?: boolean },
) => {
  const effort = selection.options?.find((opt) => opt.id === "effort")?.value;
  const base = effort ? `${selection.model} (${String(effort)})` : selection.model;
  return options?.includeInstance ? `${selection.instanceId} · ${base}` : base;
};

describe("vibeItemModels", () => {
  it("resolves ticket override -> board default -> project default precedence for all roles", () => {
    const projectDefault = sel("codex", "gpt-5.3", "medium");
    const boardBuilder = sel("codex", "gpt-5.4", "high");
    const boardReviewer = sel("claude", "claude-sonnet-4-6", "medium");
    const ticketBuilder = sel("claude_work", "claude-opus-4-6", "xhigh");
    const ticketAdvisor = sel("antigravity", "gemini-4-neon", "high");

    // No overrides, no board defaults -> falls back to project default (and Advisor is Off)
    const fallbackProject = resolveVibeTicketRoleModels({
      item: {},
      boardDefaults: {
        builderModelSelection: null,
        reviewerModelSelection: null,
        advisorModelSelection: null,
      },
      projectDefault,
    });
    expect(fallbackProject.hasOverrides).toBe(false);
    expect(fallbackProject.overrideCount).toBe(0);
    expect(fallbackProject.builder.effective).toEqual(projectDefault);
    expect(fallbackProject.builder.source).toBe("project");
    expect(fallbackProject.reviewer.effective).toEqual(projectDefault);
    expect(fallbackProject.reviewer.source).toBe("builder");
    expect(fallbackProject.advisor.effective).toBeNull();
    expect(fallbackProject.advisor.source).toBe("off");
    expect(formatVibeTicketRoleSourceTag(fallbackProject.advisor)).toBe("Off (board)");

    // Ticket Builder override when board Reviewer is null -> Reviewer follows effective Builder
    const builderOnly = resolveVibeTicketRoleModels({
      item: { builderModelSelection: ticketBuilder },
      boardDefaults: {
        builderModelSelection: boardBuilder,
        reviewerModelSelection: null,
        advisorModelSelection: null,
      },
      projectDefault,
    });
    expect(builderOnly.overriddenRoles).toEqual(["builder"]);
    expect(builderOnly.builder.effective).toEqual(ticketBuilder);
    expect(builderOnly.builder.source).toBe("ticket");
    expect(builderOnly.reviewer.effective).toEqual(ticketBuilder);
    expect(builderOnly.reviewer.source).toBe("builder");
    expect(builderOnly.reviewer.isOverridden).toBe(false);

    // Ticket Builder + Advisor overrides when board pins Reviewer -> Reviewer stays on board Reviewer
    const mixed = resolveVibeTicketRoleModels({
      item: {
        builderModelSelection: ticketBuilder,
        advisorModelSelection: ticketAdvisor,
      },
      boardDefaults: {
        builderModelSelection: boardBuilder,
        reviewerModelSelection: boardReviewer,
        advisorModelSelection: null,
      },
      projectDefault,
    });
    expect(mixed.overriddenRoles).toEqual(["builder", "advisor"]);
    expect(mixed.overrideCount).toBe(2);
    expect(mixed.builder.effective).toEqual(ticketBuilder);
    expect(mixed.reviewer.effective).toEqual(boardReviewer);
    expect(mixed.reviewer.source).toBe("board");
    expect(mixed.advisor.effective).toEqual(ticketAdvisor);
    expect(mixed.advisor.source).toBe("ticket");
  });

  it("summarizes compact chip labels for board defaults, single-role, multi-role, and account overrides", () => {
    const boardBuilder = sel("codex", "gpt-5.4", "medium");
    const boardDefaults = {
      builderModelSelection: boardBuilder,
      reviewerModelSelection: null,
      advisorModelSelection: null,
    };

    const inheriting = resolveVibeTicketRoleModels({
      item: {},
      boardDefaults,
      projectDefault: null,
    });
    const inheritingChip = summarizeVibeTicketModelChip({
      resolved: inheriting,
      formatModel,
    });
    expect(inheritingChip.hasOverrides).toBe(false);
    expect(inheritingChip.label).toBe("gpt-5.4 (medium)");
    expect(inheritingChip.tooltip).toContain("Using board default models");

    const reviewerOnly = resolveVibeTicketRoleModels({
      item: { reviewerModelSelection: sel("claude", "claude-opus-4-6", "high") },
      boardDefaults,
      projectDefault: null,
    });
    const reviewerChip = summarizeVibeTicketModelChip({
      resolved: reviewerOnly,
      formatModel,
    });
    expect(reviewerChip.hasOverrides).toBe(true);
    expect(reviewerChip.label).toBe("Rev: claude-opus-4-6 (high)");
    expect(reviewerChip.ariaLabel).toContain("1 override");

    const advisorOnly = resolveVibeTicketRoleModels({
      item: { advisorModelSelection: sel("antigravity", "gemini-4-neon", "high") },
      boardDefaults,
      projectDefault: null,
    });
    expect(summarizeVibeTicketModelChip({ resolved: advisorOnly, formatModel }).label).toBe(
      "Adv: gemini-4-neon (high)",
    );

    // Multi-role override with different account/instance
    const multi = resolveVibeTicketRoleModels({
      item: {
        builderModelSelection: sel("codex_work", "gpt-5.4", "high"),
        reviewerModelSelection: sel("claude", "claude-opus-4-6", "high"),
      },
      boardDefaults,
      projectDefault: null,
    });
    const multiChip = summarizeVibeTicketModelChip({
      resolved: multi,
      formatModel,
      shouldShowInstanceForRole: (state) =>
        Boolean(
          state.isOverridden &&
          state.inherited &&
          state.effective?.instanceId !== state.inherited.instanceId,
        ),
    });
    expect(multiChip.overrideCount).toBe(2);
    expect(multiChip.label).toBe("codex_work · gpt-5.4 (high) +1");
    expect(multiChip.tooltip).toContain("Ticket model overrides");
  });

  it("has a Merge Agent model of its own only where the server keeps one per ticket", () => {
    const boardDefaults = {
      builderModelSelection: sel("codex", "gpt-5.4"),
      reviewerModelSelection: sel("claude", "claude-sonnet-4-6"),
      advisorModelSelection: null,
      releaseModelSelection: null,
    };
    const resolve = (item: Parameters<typeof resolveVibeTicketRoleModels>[0]["item"]) =>
      resolveVibeTicketRoleModels({ item, boardDefaults, projectDefault: null });
    const roles = (item: Parameters<typeof resolve>[0]) =>
      resolve(item).roles.map((state) => state.role);
    expect(roles({})).toEqual(["builder", "reviewer", "advisor"]);
    expect(roles({ releaseModelSelection: null })).toEqual([
      "builder",
      "reviewer",
      "advisor",
      "release",
    ]);
    // It follows the board's Reviewer, not the ticket's own Builder.
    expect(
      resolve({
        builderModelSelection: sel("claude_work", "claude-opus-4-6"),
        releaseModelSelection: null,
      }).roles.at(-1),
    ).toMatchObject({ effective: boardDefaults.reviewerModelSelection, source: "board" });

    const own = sel("claude_work", "claude-opus-4-6");
    const pinned = resolve({ releaseModelSelection: own });
    expect(pinned.overriddenRoles).toEqual(["release"]);
    const chip = summarizeVibeTicketModelChip({ resolved: pinned, formatModel });
    expect(chip.label).toBe("Merge: claude-opus-4-6");
    expect(chip.tooltip).toContain("Merge Agent: claude_work · claude-opus-4-6 (override)");

    // "Reset all" clears it, and never sends it to a server that does not have it.
    const resetAll = buildVibeTicketRoleResetAllPatch();
    expect(diffVibeTicketRoleModelDraft({ releaseModelSelection: own }, resetAll).patch).toEqual({
      releaseModelSelection: null,
    });
    expect(diffVibeTicketRoleModelDraft({}, resetAll).isDirty).toBe(false);
    expect(mergeVibeTicketRoleModelDraft({}, resetAll)).not.toHaveProperty("releaseModelSelection");
  });

  it("builds per-role and reset-all patches and formats lifecycle apply timing", () => {
    const selection = sel("claude", "claude-opus-4-6", "high");
    expect(buildVibeTicketRoleModelPatch("builder", selection)).toEqual({
      builderModelSelection: selection,
    });
    expect(buildVibeTicketRoleModelPatch("reviewer", null)).toEqual({
      reviewerModelSelection: null,
    });
    expect(buildVibeTicketRoleModelPatch("advisor", null)).toEqual({
      advisorModelSelection: null,
    });
    expect(buildVibeTicketRoleResetAllPatch()).toEqual({
      builderModelSelection: null,
      reviewerModelSelection: null,
      advisorModelSelection: null,
      releaseModelSelection: null,
    });

    expect(formatVibeTicketRoleUpdateTiming("queued", null)).toBeNull();
    expect(formatVibeTicketRoleUpdateTiming("working", null)).toContain(
      "switches the active builder immediately",
    );
    expect(formatVibeTicketRoleUpdateTiming("working", null)).not.toContain("next turn");
    expect(formatVibeTicketRoleUpdateTiming("reviewing", null)).toContain(
      "switches the active reviewer immediately",
    );
    expect(formatVibeTicketRoleUpdateTiming("needs-you", "usage-limit")).toContain(
      "resumes this ticket automatically",
    );
    expect(formatVibeTicketRoleUpdateTiming("done", null)).toContain("future retry");
  });

  it("compares selections and computes minimal atomic draft diffs across model, effort, and reset edits", () => {
    const base = sel("codex", "gpt-5.4", "medium");
    const highEffort = sel("codex", "gpt-5.4", "high");
    const claudeMax = sel("claude_work", "claude-opus-4-6", "max");

    expect(sameVibeTicketModelSelection(null, undefined)).toBe(true);
    expect(sameVibeTicketModelSelection(base, { ...base })).toBe(true);
    expect(sameVibeTicketModelSelection(base, highEffort)).toBe(false);
    expect(
      sameVibeTicketModelSelection(
        {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: true },
          ],
        },
        {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: [
            { id: "fastMode", value: true },
            { id: "reasoningEffort", value: "high" },
          ],
        },
      ),
    ).toBe(true);

    const saved = {
      builderModelSelection: base,
      reviewerModelSelection: null,
      advisorModelSelection: null,
    };

    // Editing back to the saved value clears dirtiness
    expect(diffVibeTicketRoleModelDraft(saved, { builderModelSelection: { ...base } })).toEqual({
      patch: {},
      dirtyRoles: [],
      dirtyCount: 0,
      isDirty: false,
    });

    // Changing Builder model/effort and enabling Advisor produces a single atomic patch
    const staged = {
      builderModelSelection: claudeMax,
      advisorModelSelection: highEffort,
    };
    expect(mergeVibeTicketRoleModelDraft(saved, staged)).toEqual({
      builderModelSelection: claudeMax,
      reviewerModelSelection: null,
      advisorModelSelection: highEffort,
    });
    expect(diffVibeTicketRoleModelDraft(saved, staged)).toEqual({
      patch: {
        builderModelSelection: claudeMax,
        advisorModelSelection: highEffort,
      },
      dirtyRoles: ["builder", "advisor"],
      dirtyCount: 2,
      isDirty: true,
    });

    // Resetting all roles only includes roles that were actually saved as overridden
    expect(diffVibeTicketRoleModelDraft(saved, buildVibeTicketRoleResetAllPatch())).toEqual({
      patch: { builderModelSelection: null },
      dirtyRoles: ["builder"],
      dirtyCount: 1,
      isDirty: true,
    });
  });
});
