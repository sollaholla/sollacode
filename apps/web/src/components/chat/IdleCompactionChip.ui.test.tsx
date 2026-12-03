// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { IdleCompactionChip } from "./IdleCompactionChip";

const chip = (overrides: Partial<Parameters<typeof IdleCompactionChip>[0]> = {}) => (
  <IdleCompactionChip
    usedTokens={512_000}
    kept={false}
    compact={false}
    disabled={false}
    onKeptChange={vi.fn()}
    {...overrides}
  />
);

describe("IdleCompactionChip", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("says the next message compacts the history, and how much", () => {
    const markup = renderToStaticMarkup(chip());
    expect(markup).toContain("Compact");
    expect(markup).toContain("512k");
    expect(markup).toContain('data-chat-composer-idle-compaction="compact"');
    expect(markup).toContain("The next message compacts 512k tokens of history first");
  });

  it("says a kept chat re-reads its full history", () => {
    const markup = renderToStaticMarkup(chip({ kept: true }));
    expect(markup).toContain("Keep");
    expect(markup).toContain('data-chat-composer-idle-compaction="keep"');
    expect(markup).toContain("The next message keeps all 512k tokens of history");
  });

  it("is the icon alone on a phone", () => {
    const markup = renderToStaticMarkup(chip({ iconOnly: true }));
    expect(markup).not.toContain(">Compact<");
    expect(markup).not.toContain(">512k<");
  });

  it("opens a menu with both choices, the current one marked, and picks the other", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const onKeptChange = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(chip({ onKeptChange })));
    await act(async () => host.querySelector("button")?.click());
    const items = Array.from(document.querySelectorAll('[role="menuitemradio"]'));
    expect(items.map((item) => item.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    expect(items[0]?.textContent).toContain("Compact first");
    expect(items[1]?.textContent).toContain("Keep full history");
    await act(async () => (items[1] as HTMLElement).click());
    expect(onKeptChange).toHaveBeenCalledWith(true);
    await act(async () => root.unmount());
  });
});
