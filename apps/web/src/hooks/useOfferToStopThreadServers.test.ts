import type { DiscoveredLocalServer } from "@t3tools/contracts";
import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { threadServersToOffer } from "./useOfferToStopThreadServers";

const server = (overrides: Partial<DiscoveredLocalServer>): DiscoveredLocalServer => ({
  host: "localhost",
  port: 5173,
  url: "http://localhost:5173",
  processName: "node",
  pid: 100,
  terminal: null,
  stoppable: true,
  ...overrides,
});

describe("threadServersToOffer", () => {
  it("offers the chat's own stoppable servers, from its agent or its terminals", () => {
    const chat = ThreadId.make("chat-a");
    const other = ThreadId.make("chat-b");
    const offered = threadServersToOffer(
      [
        server({ port: 1, startedByThreadId: chat }),
        server({ port: 2, terminal: { threadId: chat, terminalId: "t1" } }),
        server({ port: 3, startedByThreadId: other }),
        server({ port: 4, startedByThreadId: chat, stoppable: false }),
        server({ port: 5, startedByThreadId: chat, pid: null }),
        server({ port: 6 }),
      ],
      chat,
    );
    expect(offered.map((entry) => entry.port)).toEqual([1, 2]);
  });
});
