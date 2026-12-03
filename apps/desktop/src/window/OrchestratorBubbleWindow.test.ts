import { describe, expect, it } from "vite-plus/test";

import {
  clampBubbleToArea,
  resolveBubbleDragPosition,
  resolveInitialBubblePosition,
} from "./OrchestratorBubbleWindow.ts";

describe("orchestrator bubble window geometry", () => {
  it("follows the OS cursor from the grab offset", () => {
    expect(resolveBubbleDragPosition({ x: 500.7, y: 400.2 }, { x: 20, y: 30 })).toEqual({
      x: 481,
      y: 370,
    });
  });

  it("keeps a persisted spot whose orb already sits on a live display", () => {
    // Centre lands at (1044, 644): comfortably inside, so it is returned as-is.
    expect(
      resolveInitialBubblePosition({ x: 900, y: 500 }, [{ x: 0, y: 0, width: 1920, height: 1080 }]),
    ).toEqual({ x: 900, y: 500 });
  });

  it("nudges a spot whose orb would hang off the edge back on screen", () => {
    // Saved under the old 128px window, this sat fine; the wider window reads
    // the same top-left as a centre 80px lower, which would put the orb over
    // the bottom edge. Only the axis at fault moves.
    expect(
      resolveInitialBubblePosition({ x: 1700, y: 900 }, [
        { x: 0, y: 0, width: 1920, height: 1080 },
      ]),
    ).toEqual({ x: 1700, y: 880 });
  });

  it("drops a spot that is on no display at all", () => {
    expect(
      resolveInitialBubblePosition({ x: 4000, y: 900 }, [
        { x: 0, y: 0, width: 1920, height: 1080 },
      ]),
    ).toBeNull();
  });

  it("lets the orb reach the top of the usable area, with its window past the edge", () => {
    // Work area below a 25px menu bar. The orb (radius 56) centred 144px into
    // the 288px window may sit just under the menu bar, which puts the window's
    // top above the screen: that is the spot macOS used to refuse.
    const area = { x: 0, y: 25, width: 1440, height: 875 };
    expect(clampBubbleToArea({ x: 600, y: -400 }, area)).toEqual({ x: 600, y: -63 });
    expect(clampBubbleToArea({ x: -500, y: 300 }, area)).toEqual({ x: -88, y: 300 });
    expect(clampBubbleToArea({ x: 5000, y: 5000 }, area)).toEqual({ x: 1240, y: 700 });
  });

  it("keeps the orb's centre inside an area smaller than the orb", () => {
    expect(clampBubbleToArea({ x: 0, y: 0 }, { x: 0, y: 0, width: 80, height: 80 })).toEqual({
      x: -88,
      y: -88,
    });
  });
});
