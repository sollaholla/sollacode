import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { Textarea } from "./textarea";

describe("Textarea mobile and coarse-pointer sizing", () => {
  it.each(["default", "sm", "lg"] as const)(
    "enforces >=16px font floor on coarse pointers for size=%s",
    (size) => {
      const html = renderToStaticMarkup(<Textarea size={size} aria-label="Notes" />);

      const controlMatch = html.match(/<span[^>]*data-slot="textarea-control"[^>]*>/);
      const textareaMatch = html.match(/<textarea[^>]*data-slot="textarea"[^>]*>/);
      expect(controlMatch).not.toBeNull();
      expect(textareaMatch).not.toBeNull();

      expect(controlMatch![0]).toContain("text-base");
      expect(controlMatch![0]).not.toContain("pointer-coarse:text-base");
      expect(textareaMatch![0]).toContain("pointer-coarse:text-[length:max(1rem,1em)]");
    },
  );

  it("protects against caller text-xs overrides while preserving intentionally larger text-lg", () => {
    const compactHtml = renderToStaticMarkup(<Textarea className="text-xs" aria-label="Compact" />);
    const compactTextarea = compactHtml.match(/<textarea[^>]*data-slot="textarea"[^>]*>/);
    expect(compactTextarea).not.toBeNull();
    expect(compactTextarea![0]).toContain("pointer-coarse:text-[length:max(1rem,1em)]");

    const largeHtml = renderToStaticMarkup(
      <Textarea className="text-lg sm:text-lg" aria-label="Large" />,
    );
    const largeControl = largeHtml.match(/<span[^>]*data-slot="textarea-control"[^>]*>/);
    const largeTextarea = largeHtml.match(/<textarea[^>]*data-slot="textarea"[^>]*>/);
    expect(largeControl![0]).toContain("text-lg");
    expect(largeControl![0]).toContain("sm:text-lg");
    expect(largeControl![0]).not.toContain("pointer-coarse:text-base");
    expect(largeTextarea![0]).toContain("pointer-coarse:text-[length:max(1rem,1em)]");
    expect(largeTextarea![0]).not.toContain("pointer-coarse:text-base");
  });

  it("keeps >=16px coarse font floor on inner textarea when unstyled", () => {
    const html = renderToStaticMarkup(<Textarea unstyled aria-label="Unstyled notes" />);
    const textareaMatch = html.match(/<textarea[^>]*data-slot="textarea"[^>]*>/);
    expect(textareaMatch).not.toBeNull();
    expect(textareaMatch![0]).toContain("pointer-coarse:text-[length:max(1rem,1em)]");
  });

  it("applies min-w-0, forwards textareaClassName to the inner textarea, and preserves rows height under field-sizing: content", () => {
    const html = renderToStaticMarkup(
      <Textarea
        rows={6}
        textareaClassName="max-h-72 resize-y overflow-y-auto py-2"
        aria-label="Request"
      />,
    );
    const controlMatch = html.match(/<span[^>]*data-slot="textarea-control"[^>]*>/);
    const textareaMatch = html.match(/<textarea[^>]*data-slot="textarea"[^>]*>/);
    expect(controlMatch).not.toBeNull();
    expect(textareaMatch).not.toBeNull();

    expect(controlMatch![0]).toContain("min-w-0");
    expect(controlMatch![0]).not.toContain("max-h-72");
    expect(textareaMatch![0]).toContain("min-w-0");
    expect(textareaMatch![0]).toContain("max-h-72");
    expect(textareaMatch![0]).toContain("overflow-y-auto");
    expect(textareaMatch![0]).toContain("resize-y");
    expect(textareaMatch![0]).toContain("min-height:calc(6 * 1.5em + 1rem)");
  });

  it("leaves small rows on default min-h classes and respects explicit style.minHeight overrides", () => {
    const smallHtml = renderToStaticMarkup(<Textarea rows={2} aria-label="Short" />);
    const smallTextarea = smallHtml.match(/<textarea[^>]*data-slot="textarea"[^>]*>/);
    expect(smallTextarea).not.toBeNull();
    expect(smallTextarea![0]).not.toContain("min-height:");

    const customHtml = renderToStaticMarkup(
      <Textarea rows={6} style={{ minHeight: "200px" }} aria-label="Custom" />,
    );
    const customTextarea = customHtml.match(/<textarea[^>]*data-slot="textarea"[^>]*>/);
    expect(customTextarea).not.toBeNull();
    expect(customTextarea![0]).toContain("min-height:200px");
  });
});
