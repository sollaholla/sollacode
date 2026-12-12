import { expect, it } from "vite-plus/test";

import { androidMenuBounds, MENU_MARGIN } from "./androidMenuLayout";

it.each([240, 273, 274, 275, 320, 375, 640, 768])(
  "keeps anchored actions onscreen at %i dp",
  (width) => {
    for (const anchor of [0, width / 2 - 18, width - 36]) {
      const menu = androidMenuBounds(width, anchor, 36);
      expect(menu.width).toBe(Math.min(250, width - 2 * MENU_MARGIN));
      expect(menu.left).toBeGreaterThanOrEqual(MENU_MARGIN);
      expect(menu.left + menu.width).toBeLessThanOrEqual(width - MENU_MARGIN);
      expect(menu.left).toBeLessThanOrEqual(anchor + 18);
      expect(menu.left + menu.width).toBeGreaterThanOrEqual(anchor + 18);
    }
  },
);
