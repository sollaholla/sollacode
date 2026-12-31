import { describe, expect, it } from "vite-plus/test";
import { isMotionWork, motionMark } from "./motionWork.ts";

const mark = (description: string) => motionMark("Tidy the workshop", description);

describe("prohibitions in briefs and criteria", () => {
  const rule =
    "**No generic AI slop or visual churn**: Do not introduce glows, hue gradients, decorative badges/emojis, arbitrary one-off font sizes outside the app's type scale, off-grid spacing, or continuously repainting animations that tax the GPU.";
  const request = "Retime the panel animation.";

  it.each([
    rule,
    "Do not add new animations.",
    "Never introduce continuously repainting animations.",
    "No new animations",
    "Do not add glows or decorative animations.",
    "No new badges or animations.",
  ])("keeps %s as a constraint", (text) => {
    expect(mark("- " + text)).toBeUndefined();
    expect(isMotionWork(text)).toBe(false);
  });

  it.each([
    rule.replace("Do not introduce", "Introduce"),
    request + " " + rule,
    rule + " " + request,
    rule.replace("Do not", "Fix the player camera and do not"),
    rule.replace("off-grid spacing", "retime the reload animation"),
    rule.slice(0, -1) + " and smooth the panel animation.",
    rule.slice(0, -1) + " and shorten them.",
    rule + " Retime them.",
    "Do not add animations, but make them faster.",
    "Do not introduce animations that clip the wrist when reloading.",
    "No new animations, and halve animation speed.",
    "No new animations, and shorten animation timing.",
    "No new animations, and double animation speed.",
    "No new animations, and triple animation speed.",
    "No new animations, and reverse animations.",
    "No new animations, and reverse playback.",
    "Check the data. No new animations and reverse animations.",
    "Do not introduce glows or truncate animation timing.",
    "No new animations, and shorten them.",
  ])("keeps footage for %s", (text) => {
    expect(mark("- " + text)).toBe("- " + text);
    expect(isMotionWork(text)).toBe(true);
  });

  it("keeps ticket structure out of individual criteria", () => {
    expect(isMotionWork("Out of scope: the player camera")).toBe(true);
    expect(isMotionWork("No new wrist clipping.")).toBe(true);
    expect(mark(rule + "\n" + request)).toBe(request);
    expect(mark(request + "\n" + rule)).toBe(request);
    expect(isMotionWork("")).toBe(false);
  });

  it("recognizes a pronoun referring to the ban on the previous line", () => {
    const followUp = "Retime them.";
    const mixed = rule + "\n" + followUp;
    expect(mark(mixed)).toBe(followUp);
    expect(isMotionWork(mixed)).toBe(true);
    expect(mark("No new animations.\nShorten them.")).toBe("Shorten them.");
    expect(mark(rule + "\nDo not change them.")).toBeUndefined();
    expect(mark(rule + "\nCheck the data keys.\nFix them.")).toBeUndefined();
    expect(mark(rule + "\n## Acceptance criteria\n- " + followUp)).toBeUndefined();
    expect(mark(rule + "\n## Out of scope\n- " + followUp)).toBeUndefined();
  });

  it("checks the end of a long list of motion names", () => {
    const list = "Do not introduce " + "idle animations, ".repeat(10_000);
    const ban = list + "or continuously repainting animations that tax the GPU.";
    const mixed = list + "and retime the panel animation.";
    expect(mark(ban)).toBeUndefined();
    expect(isMotionWork(ban)).toBe(false);
    expect(mark(mixed)).toBe(mixed);
    expect(isMotionWork(mixed)).toBe(true);
  });
});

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
    "Rework reload animations, everything else stays the same",
    "Make reload animations smoother and everything else stays the same",
    "The reload animation needs to be faster, everything else stays as it is.",
    "New reload animation, the walk animation stays as it is",
    "Leave the walk animation unchanged - fix only the reload animation",
    "Do not touch the walk animation and fix reload animations",
    "Everything but the reload animation stays the same",
    "Keep the pose, retime reload animations, everything else unchanged",
    "Keep the reload animation as it is but faster",
    "The reload animation should not stay the same",
    "Do not remove the reload animation; fix it",
    "Do not break the reload animation when sprinting",
    "Respect reduced motion in the menu animation",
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
    "All other animations stay the same",
    "Do not change these animations",
    "Leave the walk animation alone; do not change it.",
    "### No animation changes",
    "Approved looks and animations stay as they are.",
    "Walk animations and the player camera stay as they are",
    "Do not touch the walk, idle or reload animations",
    "Do not add, change or remove animations",
    "Do not change the timing of the walk animation",
    "Make sure the walk animation stays unchanged",
    "The walk animation (approved) stays as it is",
    "Out of scope — the walk animation",
    "This ticket is not part of the animation work",
    "Nothing about the animations changes",
    "For visible motion inspect the player camera",
    "Sort the shelves",
  ])("is not set by %s", (line) => {
    expect(mark("Sort the shelves.\n" + line)).toBeUndefined();
  });

  // Requests of every shape next to protections of every shape, in both orders.
  const requests = [
    "Rework reload animations",
    "Fix the reload animation",
    "Overhaul weapon reload animations",
    "Smoother reload animations",
    "The reload animation needs to be faster",
    "Reload animations look wrong",
    "Combine the walk and idle animations",
    "Rework walk, idle and reload animations",
    "Give the player camera more weight",
  ];
  const protections = [
    "everything else stays the same",
    "all other animations remain untouched",
    "the rest stays the same",
    "the walk animation stays as it is",
    "the lights stay as they are",
    "the walk animation must not change",
    "leave the walk animation unchanged",
    "do not touch the walk animation",
    "without touching the walk animation",
    "no changes to the walk animation",
    "the player camera is out of scope",
  ];
  it.each([", ", " and ", ". ", "; ", ": ", " - ", " — ", " but "])(
    "is set by a request joined to a protection with %j",
    (joint) => {
      const lines = requests.flatMap((request) =>
        protections.flatMap((protection) => [
          request + joint + protection,
          protection + joint + request,
          `${request} (${protection})`,
        ]),
      );
      expect(lines.filter((line) => mark(line) !== line)).toEqual([]);
    },
  );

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

  it("stays quick on very long lines", () => {
    const long = "Keep the walk animation in step with every shelf, and the ".repeat(4000);
    const padded = "Fix the animation" + " ".repeat(200_000) + "on reload:";
    const colons = ": ".repeat(50_000) + "fix the animation:";
    const punctuation = "Do not add animations" + ".".repeat(50_000) + "Fix the player camera.";
    const nested = "The animation stays untouched, ".repeat(4000) + "retime the idle animation.";
    for (const line of [long, padded, colons, punctuation, nested])
      expect(mark(line)).toBe(line.trim());
  });
});
