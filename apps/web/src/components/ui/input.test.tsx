import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { Input } from "./input";

describe("Input mobile and coarse-pointer sizing", () => {
  it.each(["default", "sm", "lg"] as const)(
    "preserves pointer-coarse:text-base alongside pointer-coarse:leading-11 for size=%s",
    (size) => {
      const html = renderToStaticMarkup(<Input size={size} aria-label="Field" />);

      const controlMatch = html.match(/<span[^>]*data-slot="input-control"[^>]*>/);
      const inputMatch = html.match(/<input[^>]*data-slot="input"[^>]*>/);
      expect(controlMatch).not.toBeNull();
      expect(inputMatch).not.toBeNull();

      const controlTag = controlMatch![0];
      const inputTag = inputMatch![0];
      expect(controlTag).toContain("text-base");
      expect(controlTag).toContain("pointer-coarse:text-base");
      expect(inputTag).toContain("pointer-coarse:text-base");
      expect(inputTag).toContain("pointer-coarse:h-11");
      expect(inputTag).toContain("pointer-coarse:leading-11");
    },
  );

  it("keeps pointer-coarse:text-base on inner input for unstyled and nativeInput modes", () => {
    const html = renderToStaticMarkup(<Input unstyled nativeInput aria-label="Unstyled field" />);
    const inputMatch = html.match(/<input[^>]*data-slot="input"[^>]*>/);
    expect(inputMatch).not.toBeNull();
    expect(inputMatch![0]).toContain("pointer-coarse:text-base");
    expect(inputMatch![0]).toContain("pointer-coarse:leading-11");
  });
});
