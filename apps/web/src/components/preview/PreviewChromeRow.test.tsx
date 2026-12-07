import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { PreviewChromeRow } from "./PreviewChromeRow";

function renderRow(url: string, displayUrl?: string) {
  return renderToStaticMarkup(
    <PreviewChromeRow
      url={url}
      displayUrl={displayUrl}
      loading={false}
      loadProgress={0}
      canGoBack={false}
      canGoForward={false}
      refreshDisabled={false}
      onBack={() => {}}
      onForward={() => {}}
      onRefresh={() => {}}
      onSubmit={() => {}}
      onOpenInBrowser={() => {}}
    />,
  );
}

describe("preview address bar", () => {
  it("gives the open button its own layout space beside a truncated long address", () => {
    const markup = renderRow(`https://example.com/${"very-long-path/".repeat(40)}`);
    expect(markup).toContain('aria-label="Open in system browser"');
    expect(markup).toContain("truncate");
    const addon = markup.match(/class="([^"]*)" data-align="inline-end"/u)?.[1];
    expect(addon).toContain("shrink-0");
    expect(addon).not.toContain("absolute");
  });

  it.each([
    "http://localhost:3000/",
    "http://192.168.1.2:8080/",
    "https://host.tail123.ts.net/",
    "about:blank",
  ])("hides the client open action for %s", (url) => {
    expect(renderRow(url)).not.toContain('aria-label="Open in system browser"');
  });

  it("checks the actual URL instead of a friendlier display address", () => {
    expect(renderRow("http://localhost:3000/", "https://example.com/")).not.toContain(
      'aria-label="Open in system browser"',
    );
  });

  it("renders promoted DevEx actions with active states, recording control, and a small error dot", () => {
    const markup = renderToStaticMarkup(
      <PreviewChromeRow
        url="http://localhost:3000/"
        loading={false}
        loadProgress={0}
        canGoBack={false}
        canGoForward={false}
        refreshDisabled={false}
        onBack={() => {}}
        onForward={() => {}}
        onRefresh={() => {}}
        onSubmit={() => {}}
        onPickElement={() => {}}
        pickShortcutLabel="⇧⌘C"
        onToggleDeviceToolbar={() => {}}
        deviceToolbarActive
        deviceToolbarShortcutLabel="⇧⌘E"
        colorScheme="dark"
        onCycleColorScheme={() => {}}
        onToggleDiagnostics={() => {}}
        diagnosticsOpen
        diagnosticsErrorCount={120}
        diagnosticsShortcutLabel="⌥⌘J"
        onToggleDevTools={() => {}}
        devToolsOpen
        devToolsShortcutLabel="⌥⌘I"
        onCapture={() => {}}
        onRecord={() => {}}
        recording
      />,
    );

    expect(markup).toContain('aria-label="Annotate preview"');
    expect(markup).toContain('aria-label="Hide device toolbar"');
    expect(markup).toContain('aria-label="Color scheme: Dark"');
    expect(markup).toContain('aria-label="Hide console and network (120 errors)"');
    // A small dot, not a numbered badge over the icon; the count is in the label.
    expect(markup).toMatch(
      /<span data-preview-diagnostics-badge="true" class="[^"]*size-1\.5[^"]*"><\/span>/,
    );
    expect(markup).not.toContain(">99+<");
    expect(markup).toContain('aria-label="Close DevTools"');
    expect(markup).toContain('aria-label="Capture screenshot"');
    expect(markup).toContain('aria-label="Stop recording"');
    expect(markup).toContain("data-preview-recording-dot");
    expect(markup).not.toContain("animate-status-pulse");
  });

  it("provides an accessible label for the address bar and 44px mobile touch targets on nav buttons", () => {
    const markup = renderRow("https://example.com/");
    expect(markup).toContain('aria-label="Browser address or search"');
    expect(markup).toContain("max-md:size-11");
    expect(markup).not.toContain("pointer-coarse:size-8");
  });
});
