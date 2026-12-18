// @vitest-environment happy-dom
import { StrictMode, useRef } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { useReleaseImageOnUnmount } from "./useReleaseImageOnUnmount";

function TestImage(props: { readonly src: string }) {
  const ref = useRef<HTMLImageElement>(null);
  useReleaseImageOnUnmount(ref, props.src);
  return <img ref={ref} src={props.src} srcSet={`${props.src} 2x`} alt="Sample" />;
}

describe("useReleaseImageOnUnmount", () => {
  let host: HTMLDivElement | null = null;

  afterEach(() => {
    host?.remove();
    host = null;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("preserves src across StrictMode remounts and clears src/srcset on true unmount", () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    act(() => {
      root.render(
        <StrictMode>
          <TestImage src="https://example.com/photo.jpg" />
        </StrictMode>,
      );
    });

    const image = host.querySelector("img");
    expect(image).not.toBeNull();
    expect(image?.getAttribute("src")).toBe("https://example.com/photo.jpg");

    act(() => {
      root.unmount();
    });

    expect(image?.isConnected).toBe(false);
    expect(image?.hasAttribute("src")).toBe(false);
    expect(image?.hasAttribute("srcset")).toBe(false);
  });
});
