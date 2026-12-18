import { type RefObject, useEffect } from "react";

/**
 * Releases an `<img>` element's decoded backing bitmap on true unmount while
 * preserving `src` across React `<StrictMode>` simulated mount/cleanup cycles.
 * Prevents virtualized chat timelines, lightboxes, and mobile drawers from
 * accumulating decoded GPU surfaces on iOS WebKit.
 */
export function useReleaseImageOnUnmount(
  imgRef: RefObject<HTMLImageElement | null>,
  src: string | null | undefined,
): void {
  useEffect(() => {
    const image = imgRef.current;
    if (image && src && image.getAttribute("src") !== src) {
      image.setAttribute("src", src);
    }
    return () => {
      if (!image || image.isConnected) return;
      image.removeAttribute("src");
      image.removeAttribute("srcset");
    };
  }, [imgRef, src]);
}
