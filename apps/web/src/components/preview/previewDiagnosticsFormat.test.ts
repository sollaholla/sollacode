import type {
  PreviewAutomationConsoleEntry,
  PreviewAutomationNetworkEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  countPreviewDiagnosticIssues,
  filterConsoleEntries,
  filterNetworkEntries,
  formatAllDiagnosticErrorsForAgent,
  formatConsoleEntryForAgent,
  formatNetworkEntryForAgent,
  isConsoleErrorLevel,
  isConsoleWarningLevel,
} from "./previewDiagnosticsFormat";

const SAMPLE_CONSOLE: ReadonlyArray<PreviewAutomationConsoleEntry> = [
  {
    level: "info",
    text: "App mounted",
    source: "http://localhost:3000/main.tsx:12",
    timestamp: "2026-11-21T10:00:00.000Z",
  },
  {
    level: "warning",
    text: "Deprecated prop used on Button",
    source: "http://localhost:3000/Button.tsx:44",
    timestamp: "2026-11-21T10:00:01.000Z",
  },
  {
    level: "error",
    text: "TypeError: Cannot read properties of undefined (reading 'id')",
    source: "http://localhost:3000/Card.tsx:88",
    timestamp: "2026-11-21T10:00:02.000Z",
  },
  {
    level: "exception",
    text: "Unhandled rejection: failed to hydrate",
    source: "console",
    timestamp: "2026-11-21T10:00:03.000Z",
  },
];

const SAMPLE_NETWORK: ReadonlyArray<PreviewAutomationNetworkEntry> = [
  {
    url: "http://localhost:3000/api/health",
    method: "GET",
    status: 200,
    failed: false,
    timestamp: "2026-11-21T10:00:00.000Z",
  },
  {
    url: "http://localhost:3000/api/items",
    method: "POST",
    status: 500,
    failed: true,
    timestamp: "2026-11-21T10:00:01.000Z",
  },
  {
    url: "http://localhost:3000/api/offline",
    method: "GET",
    status: null,
    failed: true,
    errorText: "net::ERR_CONNECTION_REFUSED",
    timestamp: "2026-11-21T10:00:02.000Z",
  },
];

describe("previewDiagnosticsFormat", () => {
  it("classifies console error and warning levels", () => {
    expect(isConsoleErrorLevel("error")).toBe(true);
    expect(isConsoleErrorLevel("EXCEPTION")).toBe(true);
    expect(isConsoleErrorLevel("assert")).toBe(true);
    expect(isConsoleErrorLevel("warning")).toBe(false);
    expect(isConsoleWarningLevel("warning")).toBe(true);
    expect(isConsoleWarningLevel("warn")).toBe(true);
    expect(isConsoleWarningLevel("info")).toBe(false);
  });

  it("counts console errors, warnings, failed network requests, and total errors", () => {
    expect(countPreviewDiagnosticIssues(SAMPLE_CONSOLE, SAMPLE_NETWORK)).toEqual({
      consoleErrorCount: 2,
      consoleWarnCount: 1,
      failedNetworkCount: 2,
      totalErrorCount: 4,
    });
  });

  it("filters console entries by severity and search query", () => {
    expect(filterConsoleEntries(SAMPLE_CONSOLE, "errors", "")).toHaveLength(2);
    expect(filterConsoleEntries(SAMPLE_CONSOLE, "warnings", "")).toHaveLength(3);
    expect(filterConsoleEntries(SAMPLE_CONSOLE, "all", "Button.tsx")).toHaveLength(1);
    expect(filterConsoleEntries(SAMPLE_CONSOLE, "errors", "hydrate")).toHaveLength(1);
  });

  it("filters network entries by failed status and search query", () => {
    expect(filterNetworkEntries(SAMPLE_NETWORK, "failed", "")).toHaveLength(2);
    expect(filterNetworkEntries(SAMPLE_NETWORK, "all", "500")).toHaveLength(1);
    expect(filterNetworkEntries(SAMPLE_NETWORK, "failed", "CONNECTION_REFUSED")).toHaveLength(1);
  });

  it("formats single console and network entries for the agent composer", () => {
    const consoleText = formatConsoleEntryForAgent(
      SAMPLE_CONSOLE[2]!,
      "http://localhost:3000/dashboard",
    );
    expect(consoleText).toContain(
      "Browser console error (http://localhost:3000/Card.tsx:88) on http://localhost:3000/dashboard:",
    );
    expect(consoleText).toContain("TypeError: Cannot read properties of undefined");

    const backtickConsoleText = formatConsoleEntryForAgent(
      {
        level: "error",
        text: "Bad fence ```js\nboom\n```",
        source: "console",
        timestamp: "2026-11-21T10:00:05.000Z",
      },
      "http://localhost:3000/",
    );
    expect(backtickConsoleText).toContain("````\nBad fence ```js\nboom\n```\n````");

    const networkText = formatNetworkEntryForAgent(
      SAMPLE_NETWORK[2]!,
      "http://localhost:3000/dashboard",
    );
    expect(networkText).toContain("Browser network failure (on http://localhost:3000/dashboard):");
    expect(networkText).toContain(
      "`GET http://localhost:3000/api/offline` → FAILED (net::ERR_CONNECTION_REFUSED)",
    );
  });

  it("formats a batch summary of errors and returns null when none exist", () => {
    expect(formatAllDiagnosticErrorsForAgent([SAMPLE_CONSOLE[0]!], [SAMPLE_NETWORK[0]!], "")).toBe(
      null,
    );

    const summary = formatAllDiagnosticErrorsForAgent(
      SAMPLE_CONSOLE,
      SAMPLE_NETWORK,
      "http://localhost:3000/",
    );
    expect(summary).toContain("Browser diagnostics from http://localhost:3000/:");
    expect(summary).toContain("Console errors (2):");
    expect(summary).toContain("Failed network requests (2):");
    expect(summary).toContain("POST http://localhost:3000/api/items → HTTP 500");
    expect(summary).toContain(
      "GET http://localhost:3000/api/offline → net::ERR_CONNECTION_REFUSED",
    );
  });
});
