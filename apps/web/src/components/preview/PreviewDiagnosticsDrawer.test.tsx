import type {
  PreviewAutomationConsoleEntry,
  PreviewAutomationNetworkEntry,
} from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { PreviewDiagnosticsDrawer } from "./PreviewDiagnosticsDrawer";

const CONSOLE_ENTRIES: ReadonlyArray<PreviewAutomationConsoleEntry> = [
  {
    level: "error",
    text: "Uncaught ReferenceError: widget is not defined",
    source: "http://localhost:3000/app.tsx:24",
    timestamp: "2026-11-21T10:00:00.000Z",
  },
  {
    level: "warning",
    text: "Slow layout shift detected",
    source: "console",
    timestamp: "2026-11-21T10:00:01.000Z",
  },
];

const NETWORK_ENTRIES: ReadonlyArray<PreviewAutomationNetworkEntry> = [
  {
    url: "http://localhost:3000/api/projects",
    method: "GET",
    status: 500,
    failed: true,
    timestamp: "2026-11-21T10:00:02.000Z",
  },
];

describe("PreviewDiagnosticsDrawer", () => {
  it("renders console entries, issue badges, Send errors button, and resize handle", () => {
    const markup = renderToStaticMarkup(
      <PreviewDiagnosticsDrawer
        pageUrl="http://localhost:3000/"
        consoleEntries={CONSOLE_ENTRIES}
        networkEntries={NETWORK_ENTRIES}
        onClear={() => {}}
        onSendToAgent={() => {}}
        onClose={() => {}}
      />,
    );

    expect(markup).toContain("data-preview-diagnostics-drawer");
    expect(markup).toContain('aria-label="Resize diagnostics drawer"');
    expect(markup).toContain("Uncaught ReferenceError: widget is not defined");
    expect(markup).toContain("Slow layout shift detected");
    expect(markup).toContain("Send errors");
    expect(markup).toContain('aria-label="Send console entry to agent"');
    expect(markup).toContain('aria-label="Clear diagnostics"');
    expect(markup).toContain('aria-label="Close diagnostics drawer"');
  });

  it("hides batch Send errors and shows an empty state when no entries exist", () => {
    const markup = renderToStaticMarkup(
      <PreviewDiagnosticsDrawer
        pageUrl="http://localhost:3000/"
        consoleEntries={[]}
        networkEntries={[]}
        onClear={() => {}}
        onSendToAgent={() => {}}
        onClose={() => {}}
      />,
    );

    expect(markup).toContain("No console messages captured yet for this tab.");
    expect(markup).not.toContain("Send errors");
  });
});
