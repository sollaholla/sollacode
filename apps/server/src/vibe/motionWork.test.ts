import { describe, expect, it } from "vite-plus/test";
import { motionMark } from "./motionWork.ts";

const mark = (description: string) => motionMark("Tidy the workshop", description);

describe("motionMark", () => {
  it.each([
    "Fix the reload animation",
    "Fix the reload animation and leave the walk animation unchanged",
    "Fix the reload animation but keep the idle animation as it is.",
    "Leave the lighting unchanged and retime the reload animation",
    "Leave the lighting unchanged, retime reload animations",
    "Without changing the pose, retime the reload animation.",
    "Lighting is out of scope, retime reload animations",
    "Do not touch the lighting. Smooth the reload animation.",
    "Do not touch the lighting and speed up reload animations",
    "Do not change the lighting, just retime reload animations",
    "Retime the reload animation and the lights stay as they are",
    "Retime reload animations and the lights stay as they are",
    "Retime reload animations so the lights stay as they are",
    "Speed up the reload animation, not changing its pose",
    "Retime the reload animation and respect the new pose",
    "Add a reload animation that must not change the timing",
    "Never let the reload animation clip the wrist",
    "The reload animation must not touch the wrist",
    "The reload animation stays the same after switching weapons",
    "Keep the reload animation at the same speed as the sound",
    "No animation plays when reloading",
    "No more stuttering in the reload animation",
    "Unchanged animations still flicker",
    '> "Please make the reload animation smoother"',
    "- **Reload:** the animation skips its last frame",
  ])("is set by %s", (line) => {
    expect(mark("Sort the shelves.\n" + line)).toBe(line);
  });

  it.each([
    "Leave the walk, idle and reload animations unchanged",
    "- Leave the walk animation alone.",
    "Walk and idle animations stay as they are",
    "The walk animation and the idle animation stay as they are",
    "Speed up saving without touching the animations",
    "Speed up saving but leave the walk animation unchanged.",
    "Speed up saving while the walk animation stays as it is",
    "Speed up saving and the walk animation stays as it is",
    "Speed up saving with the walk animation left unchanged",
    "Do not touch the walk animation or the player camera",
    "**Do not** change the walk animation.",
    "> “Keep the walk animation as it is.”",
    "The reload animation must not change",
    "The walk animation must not be altered.",
    "The importer must not touch the animations",
    "The player camera is out of scope",
    "Out of scope: the player camera",
    "Non-goals: new animations",
    "No new animations",
    "No changes to the walk animation",
    "Preserve the walk animation",
    "For visible motion inspect the player camera",
    "Sort the shelves",
  ])("is not set by %s", (line) => {
    expect(mark("Sort the shelves.\n" + line)).toBeUndefined();
  });

  it.each([
    "## Leave alone\n- Walk animation\n\n- Player camera",
    "**Out of scope**\n- Walk animation\n  and its moving prop",
    "Leave alone:\n\n1. Walk animation\n2. Player camera",
    "**Do not touch:**\n* Walk animation",
    "The following must stay unchanged:\n- Walk animation",
    "Leave these as they are:\n- Walk animation",
    "## Out of scope\nThe walk animation has its own ticket.\n### Later\n- Player camera",
    "- Not in scope:\n  - Walk animation\n- Shelf labels",
  ])("skips what is listed under an excluding heading: %s", (section) => {
    expect(mark("Sort the shelves.\n" + section)).toBeUndefined();
  });

  it.each([
    "## Leave alone\n- Shelves\n## Work\n- Reload animation",
    "### Out of scope\n- Shelves\n## Work\n- Reload animation",
    "**Out of scope**\n- Shelves\n\n**Work**\n- Reload animation",
    "Leave alone:\n- Shelves\nThen fix this:\n- Reload animation",
    "- Leave alone:\n  - Shelves\n- Reload animation",
    "Do not touch the shelves, retime the following:\n- Reload animation",
    "While the lights stay as they are:\n- Reload animation",
    "Without changing the pose:\n- Reload animation",
    "Retime these and keep the pose unchanged:\n- Reload animation",
    "## Work\n- Reload animation",
  ])("is set by work listed outside an excluding heading: %s", (section) => {
    expect(mark(section)).toBe("- Reload animation");
  });

  it("reads the title first and the brief only above its acceptance criteria", () => {
    expect(motionMark(" Fix the reload animation ", "Add an animation")).toBe(
      "Fix the reload animation",
    );
    expect(motionMark("Leave the walk animation unchanged", "Sort the shelves")).toBeUndefined();
    expect(mark("Sort the shelves\n## Acceptance criteria\n- The animation plays")).toBeUndefined();
  });

  it("is not set for a ticket that asks for documents only", () => {
    expect(motionMark("Plan the reload animation", "Design work only.")).toBeUndefined();
  });

  it("stays quick on one very long line", () => {
    const long = "Keep the walk animation in step with every shelf, and the ".repeat(4000);
    expect(mark(long)).toBe(long.trim());
    const padded = "Fix the animation" + " ".repeat(200_000) + "on reload";
    expect(mark(padded)).toBe(padded);
  });
});
