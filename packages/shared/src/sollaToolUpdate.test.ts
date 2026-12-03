import { describe, expect, it } from "vite-plus/test";

import {
  buildSollaToolUpdatePrompt,
  formatSollaToolUpdateChipLabel,
  parseSollaToolUpdateActivity,
  parseSollaToolUpdatePrompt,
  SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
  stripSollaToolUpdateTags,
} from "./sollaToolUpdate.ts";

describe("sollaToolUpdate", () => {
  it("formats compact chip labels for 0, 1, 2, and many tools", () => {
    expect(formatSollaToolUpdateChipLabel([])).toBe("Solla tools updated");
    expect(formatSollaToolUpdateChipLabel(["present_ship_it"])).toBe(
      "New Solla tool: present_ship_it",
    );
    expect(formatSollaToolUpdateChipLabel(["present_ship_it", "thread_artifact"])).toBe(
      "2 new Solla tools: present_ship_it, thread_artifact",
    );
    expect(
      formatSollaToolUpdateChipLabel([
        "preview_recording_start",
        "preview_recording_stop",
        "preview_wait_for_download",
      ]),
    ).toBe("3 new Solla tools");
    expect(formatSollaToolUpdateChipLabel(["present_ship_it", "present_ship_it", "  "])).toBe(
      "New Solla tool: present_ship_it",
    );
  });

  it("builds distinct schema instructions for native MCP vs shell-bridge providers", () => {
    const shellPrompt = buildSollaToolUpdatePrompt({
      tools: [
        { name: "present_ship_it", summary: "Present a Ship it launch button." },
        { name: "thread_artifact", summary: "Publish durable thread-owned previews." },
      ],
      hasShellBridge: true,
    });
    expect(shellPrompt).toContain("<solla_tool_update>");
    expect(shellPrompt).toContain("</solla_tool_update>");
    expect(shellPrompt).toContain("- `present_ship_it`: Present a Ship it launch button.");
    expect(shellPrompt).toContain("- `thread_artifact`: Publish durable thread-owned previews.");
    expect(shellPrompt).toContain("describe <tool_name>");

    const nativePrompt = buildSollaToolUpdatePrompt({
      tools: [{ name: "present_ship_it", summary: "Present a Ship it launch button." }],
      hasShellBridge: false,
    });
    expect(nativePrompt).toContain("added a new host tool");
    expect(nativePrompt).toContain("t3-code");
    expect(nativePrompt).not.toContain("[Solla host tools]");
  });

  it("strips outer tags and round-trips standalone prompts", () => {
    const prompt = buildSollaToolUpdatePrompt({
      tools: [
        { name: "present_ship_it", summary: "Show Ship it CTA." },
        { name: "thread_artifact", summary: "Publish previews." },
      ],
      hasShellBridge: false,
    });

    const stripped = stripSollaToolUpdateTags(prompt);
    expect(stripped).not.toContain("<solla_tool_update>");
    expect(stripped).not.toContain("</solla_tool_update>");
    expect(stripped).toContain("- `present_ship_it`: Show Ship it CTA.");

    const parsed = parseSollaToolUpdatePrompt(prompt);
    expect(parsed?.toolNames).toEqual(["present_ship_it", "thread_artifact"]);
    expect(parseSollaToolUpdatePrompt("Please add a new tool")).toBeNull();
  });

  it("parses persisted solla.tools.updated activities and rejects unrelated kinds", () => {
    const prompt = buildSollaToolUpdatePrompt({
      tools: [{ name: "present_ship_it", summary: "Show Ship it CTA." }],
      hasShellBridge: true,
    });
    expect(
      parseSollaToolUpdateActivity({
        kind: SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
        summary: "New Solla tool: present_ship_it",
        payload: {
          toolNames: ["present_ship_it"],
          prompt,
        },
      }),
    ).toEqual({
      label: "New Solla tool: present_ship_it",
      toolNames: ["present_ship_it"],
      prompt,
    });

    // Fallback when a persisted activity carries toolNames without a prompt body.
    const fallback = parseSollaToolUpdateActivity({
      kind: SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
      summary: "New Solla tool: present_ship_it",
      payload: { toolNames: ["present_ship_it"] },
    });
    expect(fallback?.label).toBe("New Solla tool: present_ship_it");
    expect(fallback?.prompt).toContain("`present_ship_it`");

    // Recovers tool names from payload.prompt when payload.toolNames is absent or blank-only.
    const fromPrompt = parseSollaToolUpdateActivity({
      kind: SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
      summary: "Solla tools updated",
      payload: { prompt },
    });
    expect(fromPrompt).toEqual({
      label: "New Solla tool: present_ship_it",
      toolNames: ["present_ship_it"],
      prompt,
    });
    const fromBlankNames = parseSollaToolUpdateActivity({
      kind: SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
      summary: "Solla tools updated",
      payload: { toolNames: ["   "], prompt },
    });
    expect(fromBlankNames).toEqual({
      label: "New Solla tool: present_ship_it",
      toolNames: ["present_ship_it"],
      prompt,
    });

    // Rejects malformed empty-tag / empty-summary payloads instead of showing a blank chip.
    expect(
      parseSollaToolUpdateActivity({
        kind: SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
        summary: "   ",
        payload: { prompt: "<solla_tool_update>   </solla_tool_update>" },
      }),
    ).toBeNull();

    expect(
      parseSollaToolUpdateActivity({
        kind: "tool.completed",
        summary: "Read file",
        payload: {},
      }),
    ).toBeNull();
  });
});
