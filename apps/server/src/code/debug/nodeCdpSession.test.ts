import { describe, expect, it } from "@effect/vitest";

import { NodeCdpDebugSession } from "./nodeCdpSession.ts";

describe("NodeCdpDebugSession state notifications", () => {
  it("wakes waitForState promptly when attachToPort fails with an invalid port", async () => {
    const session = new NodeCdpDebugSession(
      "dbg-invalid-port",
      process.cwd(),
      "index.js",
      "index.js",
      [],
      [],
      process.execPath,
      0,
    );
    const start = performance.now();
    try {
      const snapshot = await session.waitForState((s) => s.status === "error", 5_000);
      const elapsedMs = performance.now() - start;
      expect(snapshot.status).toBe("error");
      expect(snapshot.errorMessage).toContain("Attach port must be between 1 and 65535");
      expect(elapsedMs).toBeLessThan(1_000);
    } finally {
      session.dispose();
    }
  });

  it("wakes waitForState promptly when dispose transitions a session to stopped", async () => {
    const session = new NodeCdpDebugSession(
      "dbg-dispose-wake",
      process.cwd(),
      "index.js",
      "index.js",
      [],
      [],
      process.execPath,
      0,
    );
    const start = performance.now();
    const waitPromise = session.waitForState((s) => s.status === "stopped", 5_000);
    session.dispose();
    const snapshot = await waitPromise;
    expect(snapshot.status).toBe("stopped");
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
