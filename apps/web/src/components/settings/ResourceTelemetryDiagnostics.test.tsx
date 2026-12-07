import type { ResourceTelemetryProcess } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { ProcessActions } from "./ResourceTelemetryDiagnostics";

function makeProcess(overrides?: Partial<ResourceTelemetryProcess>): ResourceTelemetryProcess {
  return {
    identity: { pid: 4242, startTimeMs: 1_700_000_000_000 },
    parentPid: 1000,
    category: "server-child",
    name: "codex-worker",
    command: "node codex-worker.js",
    cpuPercent: 1.5,
    rssBytes: 64 * 1024 * 1024,
    ioReadBytesPerSec: 0,
    ioWriteBytesPerSec: 0,
    ...overrides,
  } as ResourceTelemetryProcess;
}

describe("ResourceTelemetryDiagnostics ProcessActions accessibility", () => {
  it("renders process-specific aria-labels, >=24px desktop and non-overlapping 44px touch target sizing, and focus rings", () => {
    const markup = renderToStaticMarkup(
      <ProcessActions process={makeProcess()} signalingKeys={new Set()} onSignal={vi.fn()} />,
    );

    expect(markup).toContain('aria-label="Send SIGINT to codex-worker (PID 4242)"');
    expect(markup).toContain('aria-label="Force kill (SIGKILL) codex-worker (PID 4242)"');
    expect(markup).toContain("min-h-6");
    expect(markup).toContain("min-w-6");
    expect(markup).toContain("max-md:min-h-11");
    expect(markup).toContain("pointer-coarse:min-h-11");
    expect(markup).not.toContain("pointer-coarse:after:");
    expect(markup).toContain("focus-visible:ring-2");
  });

  it("renders a non-interactive placeholder for non-signalable processes", () => {
    const markup = renderToStaticMarkup(
      <ProcessActions
        process={makeProcess({ category: "server" })}
        signalingKeys={new Set()}
        onSignal={vi.fn()}
      />,
    );
    expect(markup).not.toContain("<button");
    expect(markup).toContain("—");
  });
});
