import { describe, expect, it } from "vite-plus/test";

import { primaryConnectionReport } from "./DesktopPrimaryConnectionReporter.logic";

const report = (phase: Parameters<typeof primaryConnectionReport>[0]["connection"]) =>
  primaryConnectionReport({ catalogReady: true, hasPrimary: true, connection: phase });

describe("primaryConnectionReport", () => {
  it("maps each connection phase to what the desktop app acts on", () => {
    const phases = [
      "connected",
      "connecting",
      "backoff",
      "blocked",
      "offline",
      "available",
    ] as const;
    expect(phases.map((phase) => report({ phase, generation: 1 }).phase)).toEqual([
      "connected",
      "waiting",
      "waiting",
      "blocked",
      "offline",
      "offline",
    ]);
  });

  it("tells two connections apart, so a short drop still reports again", () => {
    expect(report({ phase: "connected", generation: 1 })).not.toEqual(
      report({ phase: "connected", generation: 2 }),
    );
  });

  it("waits while the connection list loads, and is offline when it has no local server", () => {
    const none = { hasPrimary: false, connection: null };
    expect(primaryConnectionReport({ catalogReady: false, ...none }).phase).toBe("waiting");
    expect(primaryConnectionReport({ catalogReady: true, ...none }).phase).toBe("offline");
    expect(report(null).phase).toBe("waiting");
  });
});
