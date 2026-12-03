import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY,
  RIGHT_PANEL_SHEET_CLASS_NAME,
  rightPanelSheetContentInsetClassName,
} from "./rightPanelLayout.ts";

describe("responsive right panel layout", () => {
  it("docks inline for unfolded foldable landscape widths while keeping narrow portraits in a sheet", () => {
    const match = RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY.match(/max-width:\s*(\d+)px/);
    const maxSheetWidth = Number(match?.[1]);

    // Unfolded foldable portrait (e.g. 669px) and phones stay in full-viewport sheet.
    NodeAssert.equal(maxSheetWidth >= 669, true);
    // Unfolded foldable landscape (e.g. iPhone Duo 890-951px) docks side-by-side.
    NodeAssert.equal(maxSheetWidth < 890, true);
  });

  it("fills the viewport instead of leaving the conversation visible beside it", () => {
    const classes = new Set(RIGHT_PANEL_SHEET_CLASS_NAME.split(/\s+/));

    NodeAssert.equal(classes.has("h-full"), true);
    NodeAssert.equal(classes.has("w-full"), true);
    NodeAssert.equal(classes.has("max-w-none"), true);
    NodeAssert.equal(classes.has("min-w-0"), true);
    NodeAssert.equal(
      [...classes].some((className) => className.includes("88vw")),
      false,
    );
  });

  it("pads the home indicator area once, leaving side chats to their composer", () => {
    NodeAssert.equal(RIGHT_PANEL_SHEET_CLASS_NAME.includes("safe-area-inset-bottom"), false);
    NodeAssert.equal(rightPanelSheetContentInsetClassName("side-chat"), "");
    NodeAssert.equal(rightPanelSheetContentInsetClassName("preview"), "pb-safe");
    NodeAssert.equal(rightPanelSheetContentInsetClassName(null), "pb-safe");
  });
});
