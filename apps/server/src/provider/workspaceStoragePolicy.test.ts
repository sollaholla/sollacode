import { expect, it } from "vite-plus/test";
import { WORKSPACE_STORAGE_POLICY } from "./workspaceStoragePolicy.ts";

it("prioritizes native layouts and separates task scratch data from deliverables", () => {
  for (const phrase of [
    "project conventions",
    "Unity",
    "Unreal",
    "Godot",
    "Minecraft",
    "web framework",
    "unknown projects",
    ".solla-cache/<task>/",
    "cache/builds/logs/captures/tmp",
    "keep deliverables in the agreed output folder",
    "another chat's active outputs",
    "Settings > Projects",
  ]) {
    expect(WORKSPACE_STORAGE_POLICY).toContain(phrase);
  }
});
