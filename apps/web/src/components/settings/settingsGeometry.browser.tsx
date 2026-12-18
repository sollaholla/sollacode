import { act } from "react";
import { createRoot } from "react-dom/client";
import { page } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import "../../index.css";
import { expectSeparateTargets } from "../../../test/browserGeometry";
import { Button } from "../ui/button";
import { RedactedSensitiveText } from "./RedactedSensitiveText";

it.each([320, 375, 639, 640, 641, 767, 768, 769, 840])(
  "keeps long account details and actions separate at %i",
  async (width) => {
    await page.viewport(width, 720);
    const container = document.createElement("div");
    document.body.append(container);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <div className="flex items-center gap-3 px-4">
            <div className="min-w-0 flex-1">
              <RedactedSensitiveText
                inline
                value={"LongWorkspaceName".repeat(16)}
                ariaLabel="Account label"
                revealTooltip="Reveal label"
                hideTooltip="Hide label"
              />
            </div>
            <Button>Configure</Button>
          </div>,
        ),
      );
      const buttons = Array.from(container.querySelectorAll("button"));
      expect(buttons).toHaveLength(2);
      expectSeparateTargets(buttons);
      const trigger = buttons[0]!;
      expect(trigger.getBoundingClientRect().right).toBeLessThanOrEqual(
        trigger.parentElement!.getBoundingClientRect().right,
      );
      expect(trigger.getAttribute("aria-pressed")).toBe("false");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);

it.each([44, 58])("clips invisible links under the %i px pinned search area", async (inset) => {
  const list = document.createElement("div");
  list.className = "settings-search-scroll-fade";
  list.style.setProperty("--settings-search-fade-start", inset + "px");
  const row = document.createElement("button");
  row.style.cssText = "display:block;width:100px;height:100px";
  list.append(row);
  document.body.append(list);
  try {
    const { top, left } = row.getBoundingClientRect();
    expect(document.elementFromPoint(left + 10, top + inset - 1)).not.toBe(row);
    expect(document.elementFromPoint(left + 10, top + inset + 1)).toBe(row);
  } finally {
    list.remove();
  }
});
