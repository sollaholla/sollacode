import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { Textarea } from "./textarea";

describe("Textarea mobile and coarse-pointer sizing", () => {
  it.each(["default", "sm", "lg"] as const)(
    "enforces 16px font sizing on coarse pointers for size=%s",
    (size) => {
      const html = renderToStaticMarkup(<Textarea size={size} aria-label="Notes" />);

      const controlMatch = html.match(/<span[^>]*data-slot="textarea-control"[^>]*>/);
      const textareaMatch = html.match(/<textarea[^>]*data-slot="textarea"[^>]*>/);
      expect(controlMatch).not.toBeNull();
      expect(textareaMatch).not.toBeNull();

      expect(controlMatch![0]).toContain("text-base");
      expect(controlMatch![0]).toContain("pointer-coarse:text-base");
      expect(textareaMatch![0]).toContain("pointer-coarse:text-base");
    },
  );

  it("keeps pointer-coarse:text-base on inner textarea when unstyled", () => {
    const html = renderToStaticMarkup(<Textarea unstyled aria-label="Unstyled notes" />);
    const textareaMatch = html.match(/<textarea[^>]*data-slot="textarea"[^>]*>/);
    expect(textareaMatch).not.toBeNull();
    expect(textareaMatch![0]).toContain("pointer-coarse:text-base");
  });
});
