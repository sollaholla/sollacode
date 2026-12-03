import { describe, expect, it } from "vite-plus/test";
import { THREAD_ARTIFACT_PRESETS, matchThreadArtifactPreset } from "./threadArtifactPresets.ts";

describe("threadArtifactPresets", () => {
  it("provides unique starter presets including live progress, kanban board, and calendar", () => {
    const ids = THREAD_ARTIFACT_PRESETS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("live-progress");
    expect(ids).toContain("kanban-board");
    expect(ids).toContain("calendar");
    for (const preset of THREAD_ARTIFACT_PRESETS) {
      expect(preset.title.trim().length).toBeGreaterThan(0);
      expect(preset.description.trim().length).toBeGreaterThan(20);
    }
  });

  it("matches an unmodified preset and clears match when customized", () => {
    const kanban = THREAD_ARTIFACT_PRESETS.find((preset) => preset.id === "kanban-board")!;
    expect(
      matchThreadArtifactPreset({
        description: kanban.description,
        title: kanban.title,
      }),
    ).toEqual(kanban);
    expect(
      matchThreadArtifactPreset({
        description: kanban.description,
        title: "",
      }),
    ).toEqual(kanban);
    expect(
      matchThreadArtifactPreset({
        description: `${kanban.description} Plus sprint velocity.`,
        title: kanban.title,
      }),
    ).toBeNull();
  });
});
