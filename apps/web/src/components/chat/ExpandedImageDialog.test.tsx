import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { ExpandedImageDialog } from "./ExpandedImageDialog";

const preview = {
  images: [{ src: "https://example.test/reference.png", name: "reference.png" }],
  index: 0,
};

describe("ExpandedImageDialog", () => {
  it("offers annotation in both layouts when the gallery belongs to a chat draft", () => {
    for (const fullScreenMobile of [false, true]) {
      const html = renderToStaticMarkup(
        <ExpandedImageDialog
          preview={preview}
          fullScreenMobile={fullScreenMobile}
          onClose={() => {}}
          onApplyMarkup={() => {}}
        />,
      );
      expect(html).toContain('aria-label="Annotate image"');
    }
  });
  it("uses a safe-area full-screen viewer with exactly one dismissal control", () => {
    const html = renderToStaticMarkup(
      <ExpandedImageDialog preview={preview} onClose={() => {}} fullScreenMobile />,
    );

    expect(html).toContain("data-mobile-fullscreen-image-viewer");
    expect(html).toContain("h-[100dvh]");
    expect(html).toContain("pt-safe");
    expect(html).toContain("pb-safe");
    expect(html).toContain('aria-label="Back from image preview"');
    // Reported 2026-09-18: the header carried a back arrow AND an X, both
    // wired to the same dismiss.
    expect(html).not.toContain('aria-label="Close image preview"');
    expect(html).toContain('role="dialog"');
    // The page is pinned at its initial scale, so the viewer owns pinch zoom.
    expect(html).toContain('data-zoomable-image="fit"');
    expect(html).toContain("touch-none");
    // Full-screen mobile caps the screen copy at 1024px (~4 MB vs 16 MB for 2048px)
    // to prevent iOS WebKit Jetsam across repeated lightbox opens.
    expect(html).toContain("thumbnail=1024");
    expect(html).not.toContain("thumbnail=2048");
  });

  it("retains the bounded desktop dialog presentation and centers small images above long captions", () => {
    const html = renderToStaticMarkup(
      <ExpandedImageDialog
        preview={{
          images: [
            {
              src: "https://example.test/icon.png",
              name: "very-long-generated-attachment-identifier-name-that-is-wider-than-a-small-image.png",
            },
          ],
          index: 0,
        }}
        onClose={() => {}}
      />,
    );

    expect(html).not.toContain("data-mobile-fullscreen-image-viewer");
    expect(html).toContain("max-h-[92vh]");
    expect(html).toContain("max-w-[92vw]");
    // Outer column centers the image frame above the caption so a long filename
    // never stretches the image container wider than a small image, and the
    // zoomable surface itself centers its image.
    expect(html).toContain("flex-col items-center");
    expect(html).toContain("flex items-center justify-center overflow-hidden rounded-lg");
  });

  it("places desktop gallery arrows at the left and right edges of the image stage", () => {
    const html = renderToStaticMarkup(
      <ExpandedImageDialog
        preview={{
          images: [
            { src: "https://example.test/one.png", name: "one.png" },
            { src: "https://example.test/two.png", name: "two.png" },
          ],
          index: 0,
        }}
        onClose={() => {}}
      />,
    );

    const stageIndex = html.indexOf("data-desktop-image-stage");
    const prevIndex = html.indexOf('aria-label="Previous image"');
    const imageIndex = html.indexOf('data-zoomable-image="fit"');
    const nextIndex = html.indexOf('aria-label="Next image"');
    expect(stageIndex).toBeGreaterThan(-1);
    expect(prevIndex).toBeGreaterThan(stageIndex);
    expect(imageIndex).toBeGreaterThan(prevIndex);
    expect(nextIndex).toBeGreaterThan(imageIndex);
    expect(html).not.toContain("sm:left-6");
    expect(html).not.toContain("sm:right-6");
  });
});
