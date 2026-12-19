import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { Input } from "./input";

describe("Input mobile and coarse-pointer sizing", () => {
  it.each(["default", "sm", "lg"] as const)(
    "preserves >=16px coarse font floor alongside pointer-coarse:leading-11 for size=%s",
    (size) => {
      const html = renderToStaticMarkup(<Input size={size} aria-label="Field" />);

      const controlMatch = html.match(/<span[^>]*data-slot="input-control"[^>]*>/);
      const inputMatch = html.match(/<input[^>]*data-slot="input"[^>]*>/);
      expect(controlMatch).not.toBeNull();
      expect(inputMatch).not.toBeNull();

      const controlTag = controlMatch![0];
      const inputTag = inputMatch![0];
      expect(controlTag).toContain("text-base");
      expect(controlTag).not.toContain("pointer-coarse:text-base");
      expect(controlTag).toContain("pointer-coarse:h-auto");
      expect(inputTag).toContain("pointer-coarse:text-[length:max(1rem,1em)]");
      expect(inputTag).toContain("pointer-coarse:h-11");
      expect(inputTag).toContain("pointer-coarse:leading-11");
    },
  );

  it("protects against caller h-8 and text-xs overrides on coarse pointers", () => {
    const html = renderToStaticMarkup(
      <Input className="h-8 text-xs" aria-label="Compact override field" />,
    );

    const controlMatch = html.match(/<span[^>]*data-slot="input-control"[^>]*>/);
    const inputMatch = html.match(/<input[^>]*data-slot="input"[^>]*>/);
    expect(controlMatch).not.toBeNull();
    expect(inputMatch).not.toBeNull();

    // Wrapper preserves pointer-coarse:h-auto after caller's h-8 so 44px inner input is not clipped.
    expect(controlMatch![0]).toContain("pointer-coarse:h-auto");
    // Inner input clamps to >= 16px on coarse pointers even when caller overrides wrapper to text-xs.
    expect(inputMatch![0]).toContain("pointer-coarse:text-[length:max(1rem,1em)]");
    expect(inputMatch![0]).toContain("pointer-coarse:leading-11");
  });

  it("does not shrink intentionally larger text-lg inputs on coarse pointers", () => {
    const html = renderToStaticMarkup(
      <Input className="text-lg sm:text-lg" aria-label="Large field" />,
    );

    const controlMatch = html.match(/<span[^>]*data-slot="input-control"[^>]*>/);
    const inputMatch = html.match(/<input[^>]*data-slot="input"[^>]*>/);
    expect(controlMatch).not.toBeNull();
    expect(inputMatch).not.toBeNull();

    expect(controlMatch![0]).toContain("text-lg");
    expect(controlMatch![0]).toContain("sm:text-lg");
    expect(controlMatch![0]).not.toContain("pointer-coarse:text-base");
    expect(inputMatch![0]).toContain("pointer-coarse:text-[length:max(1rem,1em)]");
    expect(inputMatch![0]).not.toContain("pointer-coarse:text-base");
  });

  it("keeps >=16px coarse font floor on inner input for unstyled and nativeInput modes", () => {
    const html = renderToStaticMarkup(<Input unstyled nativeInput aria-label="Unstyled field" />);
    const inputMatch = html.match(/<input[^>]*data-slot="input"[^>]*>/);
    expect(inputMatch).not.toBeNull();
    expect(inputMatch![0]).toContain("pointer-coarse:text-[length:max(1rem,1em)]");
    expect(inputMatch![0]).toContain("pointer-coarse:leading-11");
  });

  it("supports custom compact inputClassName on desktop while preserving coarse-pointer protections", () => {
    const html = renderToStaticMarkup(
      <Input
        size="sm"
        className="border-input/80 bg-background/90 text-xs"
        inputClassName="h-8 sm:h-7.5 px-2.5 text-xs leading-5"
        aria-label="Compact Vibe field"
      />,
    );
    const inputMatch = html.match(/<input[^>]*data-slot="input"[^>]*>/);
    expect(inputMatch).not.toBeNull();
    expect(inputMatch![0]).toContain("sm:h-7.5");
    expect(inputMatch![0]).toContain("px-2.5");
    expect(inputMatch![0]).toContain("pointer-coarse:h-11");
    expect(inputMatch![0]).toContain("pointer-coarse:text-[length:max(1rem,1em)]");
    expect(inputMatch![0]).toContain("pointer-coarse:leading-11");
  });
});
