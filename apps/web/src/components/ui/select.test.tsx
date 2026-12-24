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

describe("SelectTrigger compact sizes", () => {
  it.each(["xs", "sm"] as const)("uses 12px text at every width in %s", (size) => {
    const html = renderToStaticMarkup(
      <Select defaultValue="a">
        <SelectTrigger size={size} aria-label="Mode">
          <SelectValue />
        </SelectTrigger>
      </Select>,
    );
    const trigger = /data-slot="select-trigger"[^>]*/u.exec(html)?.[0] ?? html;
    const sizes = trigger.match(
      /(?<=[\s"])(?:sm:)?text-(?:xs|sm|base|micro|caption|body)(?=[\s"])/gu,
    );

    expect(sizes).toEqual(["text-xs", "sm:text-xs"]);
  });
});
