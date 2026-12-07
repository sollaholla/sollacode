import { describe, expect, it, vi } from "vite-plus/test";

import { NodeCdpDebugSession } from "./nodeCdpSession.ts";

describe("NodeCdpDebugSession.sendCdp", () => {
  it("clears the timeout and removes the pending entry if ws.send throws synchronously", async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    const internal = Object.create(NodeCdpDebugSession.prototype) as {
      nextCdpId: number;
      ws: { readyState: number; send: () => void };
      cdpPending: Map<number, unknown>;
      sendCdp: (method: string) => Promise<unknown>;
    };
    internal.nextCdpId = 1;
    internal.cdpPending = new Map();
    internal.ws = {
      readyState: WebSocket.OPEN,
      send: () => {
        throw new Error("socket already closed");
      },
    };

    await expect(internal.sendCdp("Debugger.enable")).rejects.toThrow("socket already closed");
    expect(internal.cdpPending.size).toBe(0);
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    clearTimeoutSpy.mockRestore();
  });
});
