import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { ColorSelector } from "./color-selector";

describe("ColorSelector accessibility", () => {
  it("renders native buttons with focus-visible rings and non-overlapping coarse touch targets", () => {
    const html = renderToStaticMarkup(
      <ColorSelector colors={["red", "blue"]} defaultValue="red" />,
    );

    expect(html).toContain("<button");
    expect(html).not.toContain('role="button"');
    expect(html).toContain("focus-visible:ring-2");
    expect(html).toContain("pointer-coarse:after:min-h-11");
    expect(html).toContain("pointer-coarse:after:min-w-11");
    expect(html).toContain("pointer-coarse:gap-5");
  });
});
