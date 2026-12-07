// @vitest-environment happy-dom

import type { ServerProcessDiagnosticsEntry } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { AccountsAccessConfirmDialog } from "./accountsAccessGate";
import { DiagnosticsRefreshButton, StatBlock, TraceIdCell } from "./DiagnosticsPrimitives";
import { ProcessDiagnosticsTable, ProcessSignalActions } from "./DiagnosticsProcessSections";
import { ExpandableText } from "./DiagnosticsSettings";
import { HistoryProcessTable } from "./ResourceTelemetryTables";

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

  it("renders accessible, non-overlapping >=24px/44px process signal buttons in Live Processes", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSignal = vi.fn();

    const process = {
      pid: 9123,
      parentPid: 1000,
      depth: 1,
      childPids: [],
      command: "/usr/local/bin/node server-worker.mjs",
      cpuPercent: 2.5,
      rssBytes: 42 * 1024 * 1024,
      kind: "server",
    } as unknown as ServerProcessDiagnosticsEntry;

    act(() => {
      root.render(
        <ProcessSignalActions process={process} isSignaling={false} onSignal={onSignal} />,
      );
    });

    const buttons = Array.from(container.querySelectorAll("button"));
    expect(buttons).toHaveLength(2);
    const [intBtn, killBtn] = buttons;
    expect(intBtn?.getAttribute("aria-label")).toContain("Send SIGINT to");
    expect(intBtn?.getAttribute("aria-label")).toContain("(PID 9123)");
    expect(killBtn?.getAttribute("aria-label")).toContain("Force kill (SIGKILL)");
    expect(killBtn?.getAttribute("aria-label")).toContain("(PID 9123)");

    for (const btn of buttons) {
      expect(btn.className).toContain("min-h-6");
      expect(btn.className).toContain("min-w-6");
      expect(btn.className).toContain("max-md:min-h-11");
      expect(btn.className).toContain("pointer-coarse:min-h-11");
      expect(btn.className).toContain("focus-visible:ring-2");
      // Destructive adjacent INT/KILL controls must use real layout boxes, not overlapping ::after hitboxes.
      expect(btn.className).not.toContain("pointer-coarse:after:");
    }

    act(() => {
      intBtn?.click();
      killBtn?.click();
    });
    expect(onSignal).toHaveBeenNthCalledWith(1, 9123, "SIGINT");
    expect(onSignal).toHaveBeenNthCalledWith(2, 9123, "SIGKILL");

    act(() => {
      root.unmount();
    });
  });

  it("pins Kill column in Live Processes, keeps HistoryProcessTable compact, and enforces 44px mobile touch targets on diagnostics primitives", () => {
    const process = {
      pid: 9123,
      parentPid: 1000,
      depth: 0,
      childPids: [9124],
      command: "/usr/local/bin/node server-worker.mjs",
      cpuPercent: 2.5,
      rssBytes: 42 * 1024 * 1024,
      kind: "server",
    } as unknown as ServerProcessDiagnosticsEntry;

    const tableMarkup = renderToStaticMarkup(
      <ProcessDiagnosticsTable processes={[process]} signalingPid={null} onSignal={vi.fn()} />,
    );
    expect(tableMarkup).toContain("sticky right-0");
    expect(tableMarkup).toContain("max-md:size-11");

    const historyMarkup = renderToStaticMarkup(<HistoryProcessTable processes={[]} />);
    expect(historyMarkup).toContain("min-w-[860px]");

    const primitivesMarkup = renderToStaticMarkup(
      <div>
        <StatBlock label="CPU" value="1.0%" tooltip="CPU tooltip" />
        <TraceIdCell traceId="0123456789abcdef0123456789abcdef" />
        <DiagnosticsRefreshButton
          isPending={false}
          label="Refresh process diagnostics"
          onClick={vi.fn()}
        />
      </div>,
    );
    expect(primitivesMarkup).toContain('aria-label="CPU details"');
    expect(primitivesMarkup).toContain('aria-label="Copy trace ID"');
    expect(primitivesMarkup).toContain('aria-label="Refresh process diagnostics"');
    expect(primitivesMarkup.match(/max-md:size-11/g)?.length).toBeGreaterThanOrEqual(3);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(<AccountsAccessConfirmDialog open onConfirm={vi.fn()} onCancel={vi.fn()} />);
    });
    const dialogButtons = Array.from(
      document.querySelectorAll('[data-testid="accounts-access-confirm-dialog"] button'),
    );
    expect(dialogButtons.length).toBeGreaterThanOrEqual(2);
    for (const btn of dialogButtons) {
      expect(btn.className).toContain("max-md:min-h-11");
      expect(btn.className).toContain("pointer-coarse:min-h-11");
    }
    act(() => {
      root.unmount();
    });
  });
});
