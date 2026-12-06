// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { ExpandableText } from "./DiagnosticsSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("DiagnosticsSettings ExpandableText", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders a >=24px accessible toggle button with aria-expanded and focus-visible styling", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const longText = "line 1\nline 2\nline 3\nline 4\n" + "x".repeat(200);

    act(() => {
      root.render(<ExpandableText text={longText} />);
    });

    const button = container.querySelector("button");
    expect(button).not.toBeNull();
    expect(button?.getAttribute("aria-expanded")).toBe("false");
    expect(button?.textContent).toBe("Show full error");
    expect(button?.className).toContain("min-h-6");
    expect(button?.className).toContain("focus-visible:ring-2");
    expect(button?.className).toContain("pointer-coarse:after:min-h-11");

    act(() => {
      button?.click();
    });

    expect(button?.getAttribute("aria-expanded")).toBe("true");
    expect(button?.textContent).toBe("Show less");

    act(() => {
      root.unmount();
    });
  });
});
