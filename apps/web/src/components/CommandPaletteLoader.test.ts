import { expect, it, vi } from "vite-plus/test";

const loaded = vi.hoisted(() => vi.fn());

vi.mock("./CommandPalette", () => {
  loaded();
  return { CommandPaletteOverlay: () => null };
});

it("loads the project picker before a release can retire the open shell's chunks", async () => {
  // New Thread may be the first palette action after an installed web app resumes.
  await import("./CommandPaletteLoader");
  expect(loaded).toHaveBeenCalledOnce();
});
