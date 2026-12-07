import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { ComposerBannerStack, type ComposerBannerStackItem } from "./ComposerBannerStack";

const banner = (id: string): ComposerBannerStackItem => ({
  id,
  variant: "warning",
  icon: <span aria-hidden="true">!</span>,
  title: `${id} warning`,
});

describe("ComposerBannerStack", () => {
  it("keeps expanded banners in layout flow so surrounding content moves out of their way", () => {
    const markup = renderToStaticMarkup(
      <ComposerBannerStack items={[banner("front"), banner("stacked")]} />,
    );

    const expandedItems = markup.match(
      /<div data-composer-banner-stack-expanded-items="true" class="([^"]+)">/,
    );

    expect(expandedItems?.[1]).toContain("grid-rows-[0fr]");
    expect(expandedItems?.[1]).toContain("group-hover/banner-stack:grid-rows-[1fr]");
    expect(expandedItems?.[1]).toContain("z-20");
    expect(expandedItems?.[1]).not.toContain("absolute");
    expect(markup.indexOf("front warning")).toBeLessThan(markup.indexOf("stacked warning"));
    expect(markup).toContain("invisible pointer-events-none");
    expect(markup).toContain("group-focus-within/banner-stack:visible");
    expect(markup).not.toContain("will-change-");
  });

  it("does not render an expandable region for a single banner", () => {
    const markup = renderToStaticMarkup(<ComposerBannerStack items={[banner("front")]} />);

    expect(markup).not.toContain("data-composer-banner-stack-expanded-items");
    expect(markup).toContain("alert-glass");
    expect(markup).toContain('data-variant="warning"');
    expect(markup).toContain("transform:none");
    expect(markup).not.toContain("will-change:transform");
  });

  it("applies item-specific surface and action layout classes", () => {
    const markup = renderToStaticMarkup(
      <ComposerBannerStack
        items={[
          {
            ...banner("branch"),
            className: "branch-surface",
            actionClassName: "branch-actions",
            actions: <button type="button">Repair</button>,
          },
        ]}
      />,
    );

    expect(markup).toContain("branch-surface");
    expect(markup).toContain("branch-actions");
  });

  it("keeps compact banner actions on the non-wrapping header row above the description", () => {
    const markup = renderToStaticMarkup(
      <ComposerBannerStack
        items={[
          {
            id: "thread-settled:thread-1",
            variant: "info",
            icon: <span aria-hidden="true">✓</span>,
            title: "This thread is settled",
            description: "Sending a message moves it back to Threads in the sidebar.",
            actions: <button type="button">Un-settle</button>,
          },
        ]}
      />,
    );

    const headerMatch = markup.match(
      /<div class="([^"]+)" data-slot="alert-header">([\s\S]*?)<div class="flex min-w-0 flex-col gap-0\.5 ps-6">/,
    );
    expect(headerMatch?.[1]).toContain("justify-between");
    expect(headerMatch?.[1]).not.toContain("flex-wrap");
    expect(headerMatch?.[2]).toContain("This thread is settled");
    expect(headerMatch?.[2]).toContain("Un-settle");
    expect(markup).not.toContain("max-sm:w-full");
  });

  it("supports footer-on-narrow action layout for multi-button banners", () => {
    const markup = renderToStaticMarkup(
      <ComposerBannerStack
        items={[
          {
            id: "preview-download:1",
            variant: "warning",
            icon: <span aria-hidden="true">!</span>,
            title: "Browser download waiting for you",
            description: "Host wants to save file.zip.",
            actionLayout: "footer-on-narrow",
            actions: (
              <>
                <button type="button">Deny</button>
                <button type="button">Allow once</button>
              </>
            ),
          },
        ]}
      />,
    );

    expect(markup).toContain("@container/alert");
    expect(markup).toContain("@[28rem]/alert:col-start-2");
    expect(markup).toContain("@[28rem]/alert:row-start-1");
    // In narrow 1-column DOM order, description precedes actions so buttons
    // drop into a footer row instead of wedging between title and body.
    expect(markup.indexOf("Host wants to save file.zip.")).toBeLessThan(markup.indexOf("Deny"));
  });
});
