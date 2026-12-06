import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { Select, SelectTrigger, SelectValue } from "./select";

describe("SelectTrigger touch targets", () => {
  it.each(["default", "ghost"] as const)(
    "expands %s variant hit area to 44x44 on coarse pointers",
    (variant) => {
      const html = renderToStaticMarkup(
        <Select defaultValue="a">
          <SelectTrigger variant={variant} aria-label="Mode">
            <SelectValue />
          </SelectTrigger>
        </Select>,
      );

      expect(html).toContain("pointer-coarse:after:absolute");
      expect(html).toContain("pointer-coarse:after:min-h-11");
      expect(html).toContain("pointer-coarse:after:min-w-11");
    },
  );
});
