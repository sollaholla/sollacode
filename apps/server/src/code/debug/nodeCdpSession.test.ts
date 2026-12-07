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

  it("rejects pending CDP requests and clears their timers immediately when the WebSocket closes unexpectedly", async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    let resolveFirstSend: (() => void) | null = null;
    const firstSendDone = new Promise<void>((resolve) => {
      resolveFirstSend = resolve;
    });
    const instances: Array<FakeWebSocket> = [];
    class FakeWebSocket {
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = FakeWebSocket.OPEN;
      private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
      constructor() {
        instances.push(this);
        queueMicrotask(() => this.emit("open", {}));
      }
      addEventListener(event: string, cb: (event: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      send() {
        // Leave CDP requests pending until the socket closes unexpectedly.
        resolveFirstSend?.();
      }
      close() {
        this.readyState = FakeWebSocket.CLOSED;
      }
      emit(event: string, payload: unknown) {
        if (event === "close") {
          this.readyState = FakeWebSocket.CLOSED;
        }
        for (const cb of this.listeners.get(event) ?? []) {
          cb(payload);
        }
      }
    }

    vi.stubGlobal("WebSocket", FakeWebSocket);
    try {
      const internal = Object.create(NodeCdpDebugSession.prototype) as {
        nextCdpId: number;
        ws: FakeWebSocket | null;
        cdpPending: Map<number, unknown>;
        currentBreakpoints: ReadonlyArray<unknown>;
        consoleEntries: Array<unknown>;
        nextConsoleId: number;
        disposed: boolean;
        status: string;
        errorMessage?: string;
        connectWebSocket: (wsUrl: string) => Promise<void>;
        setStatus: (status: string) => void;
      };
      internal.nextCdpId = 1;
      internal.cdpPending = new Map();
      internal.currentBreakpoints = [];
      internal.consoleEntries = [];
      internal.nextConsoleId = 1;
      internal.disposed = false;
      internal.status = "starting";
      internal.setStatus = (status: string) => {
        internal.status = status;
      };

      const connectPromise = internal.connectWebSocket("ws://127.0.0.1:9229/test");
      await firstSendDone;
      const ws = instances[0];
      expect(ws).toBeDefined();
      expect(internal.cdpPending.size).toBe(1);

      // Unexpected close must trigger the "close" listener -> closeWs(), rejecting pending CDP immediately.
      ws!.emit("close", {});
      await connectPromise;

      expect(internal.cdpPending.size).toBe(0);
      expect(internal.ws).toBeNull();
      expect(clearTimeoutSpy).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      clearTimeoutSpy.mockRestore();
    }
  });
});
