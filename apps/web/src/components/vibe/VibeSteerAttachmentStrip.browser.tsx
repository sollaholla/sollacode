import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import { centerOf, createPointer, type Point, settle } from "../../../test/browserGeometry";
import "../../index.css";
import { type VibeSteerDraftAttachment, VibeSteerAttachmentStrip } from "./vibeSteerAttachments";

const dataUrl = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#1d4ed8"/></svg>',
)}`;
const attachments = Array.from({ length: 6 }, (_, index): VibeSteerDraftAttachment => {
  const name = `mockup-${index + 1}.svg`;
  return {
    id: name,
    previewUrl: dataUrl,
    isObjectUrl: false,
    upload: { type: "image", name, mimeType: "image/svg+xml", sizeBytes: 160, dataUrl },
  };
});

function setTouchEmulation(enabled: boolean) {
  const session = cdp() as unknown as {
    send: (method: string, params: unknown) => Promise<unknown>;
  };
  return session.send("Emulation.setTouchEmulationEnabled", { enabled });
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await setTouchEmulation(true);
});

afterEach(async () => {
  await setTouchEmulation(false);
  vi.unstubAllGlobals();
});

/** Resolves when `scroller` or anything in it comes to rest, or soon after if nothing scrolls. */
function scrollRest(scroller: HTMLElement) {
  return new Promise<void>((resolve) => {
    scroller.addEventListener("scrollend", () => resolve(), { capture: true, once: true });
    setTimeout(resolve, 3_000);
  });
}

/** Drags one finger from the middle of a fresh strip and reports how far each scroller moved. */
async function swipe({ x, y }: Point) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <div data-list className="h-160 overflow-y-auto bg-background p-3">
          <div className="h-150" />
          <VibeSteerAttachmentStrip
            attachments={attachments}
            maxAttachments={10}
            compact
            onRemove={() => {}}
          />
          <div className="h-150" />
        </div>,
      ),
    );
    const list = container.querySelector<HTMLElement>("[data-list]")!;
    const strip = container.querySelector<HTMLElement>('[data-slot="vibe-steer-attachments"]')!;
    const listStart = 300;
    const positioned = scrollRest(list);
    list.scrollTop = listStart;
    await positioned;
    expect([strip.scrollTop, strip.offsetHeight, list.scrollTop]).toEqual([0, 30, listStart]);

    const pointer = await createPointer();
    const start = centerOf(strip);
    const steps = 12;
    let stripTravel = 0;
    strip.addEventListener("scroll", () => {
      stripTravel = Math.max(stripTravel, strip.scrollTop);
    });
    const finished = scrollRest(list);
    await pointer.touch("touchStart", [start]);
    for (let step = 1; step <= steps; step += 1) {
      await pointer.touch("touchMove", [
        { x: start.x + (x * step) / steps, y: start.y + (y * step) / steps },
      ]);
      await settle(16);
    }
    await pointer.touch("touchEnd", []);
    await finished;
    return {
      stripTravel,
      stripSideways: strip.scrollLeft,
      listTravel: list.scrollTop - listStart,
    };
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

it.each([320, 390, 430])(
  "keeps the card's image strip level under a finger at %ipx while the list still scrolls",
  async (width) => {
    await page.viewport(width, 640);
    // The strip only overflows its row with the enlarged touch areas a coarse pointer gets.
    expect(matchMedia("(pointer: coarse)").matches).toBe(true);

    const up = await swipe({ x: 0, y: -120 });
    const down = await swipe({ x: 0, y: 120 });
    const sideways = await swipe({ x: -120, y: -20 });
    const measured = JSON.stringify({ up, down, sideways });
    expect(
      [up, down, sideways].map((result) => result.stripTravel),
      measured,
    ).toEqual([0, 0, 0]);
    expect(up.listTravel, measured).toBeGreaterThan(60);
    expect(down.listTravel, measured).toBeLessThan(-60);
    expect(sideways.stripSideways, measured).toBeGreaterThan(60);
  },
);
