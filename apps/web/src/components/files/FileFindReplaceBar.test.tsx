import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { TooltipProvider } from "~/components/ui/tooltip";

import { FileFindReplaceBar } from "./FileFindReplaceBar";

function renderBar(overrides: Partial<React.ComponentProps<typeof FileFindReplaceBar>> = {}) {
  const props: React.ComponentProps<typeof FileFindReplaceBar> = {
    query: "alpha",
    replacement: "beta",
    caseSensitive: false,
    replaceOpen: true,
    canReplace: true,
    activeIndex: 1,
    matchCount: 5,
    truncated: false,
    focusRequestId: 1,
    focusReplace: false,
    onQueryChange: vi.fn(),
    onReplacementChange: vi.fn(),
    onToggleCaseSensitive: vi.fn(),
    onToggleReplaceOpen: vi.fn(),
    onNext: vi.fn(),
    onPrevious: vi.fn(),
    onReplaceOne: vi.fn(),
    onReplaceAll: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  return renderToStaticMarkup(
    <TooltipProvider>
      <FileFindReplaceBar {...props} />
    </TooltipProvider>,
  );
}

describe("FileFindReplaceBar", () => {
  it("renders match count, navigation controls, and replace controls when editable", () => {
    const markup = renderBar();
    expect(markup).toContain("data-file-find-replace-bar");
    expect(markup).toContain("2 of 5");
    expect(markup).toContain('aria-label="Find in file"');
    expect(markup).toContain('aria-label="Previous match"');
    expect(markup).toContain('aria-label="Next match"');
    expect(markup).toContain('aria-label="Replace with"');
    expect(markup).toContain('aria-label="Replace match"');
    expect(markup).toContain('aria-label="Replace all matches"');
    expect(markup).toContain('aria-label="Close find bar"');
  });

  it("shows truncated match indicator and hides replace controls when read-only", () => {
    const truncatedMarkup = renderBar({ matchCount: 10_000, activeIndex: 0, truncated: true });
    expect(truncatedMarkup).toContain("1 of 10000+");

    const readOnlyMarkup = renderBar({ canReplace: false, replaceOpen: true, matchCount: 0 });
    expect(readOnlyMarkup).toContain("No matches");
    expect(readOnlyMarkup).not.toContain('aria-label="Replace with"');
    expect(readOnlyMarkup).not.toContain('aria-label="Replace match"');
  });
});
