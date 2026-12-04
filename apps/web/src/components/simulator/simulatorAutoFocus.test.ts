import { describe, expect, it } from "vite-plus/test";

import { resolveNewSimulatorSessions } from "./simulatorAutoFocus";

const phone = {
  platform: "ios" as const,
  deviceId: "UDID-1",
  deviceName: "iPhone 17 Pro",
  deviceKind: "phone" as const,
};

describe("resolveNewSimulatorSessions", () => {
  it("brings forward a simulator that appears while the chat is open", () => {
    const first = resolveNewSimulatorSessions(null, {
      threadKey: "env:thread",
      serverEpoch: "e1",
      sessions: [{ tabId: "browser" }],
    });
    expect(first.appeared).toEqual([]);
    const next = resolveNewSimulatorSessions(first.seen, {
      threadKey: "env:thread",
      serverEpoch: "e1",
      sessions: [{ tabId: "browser" }, { tabId: "sim", simulator: phone }],
    });
    expect(next.appeared).toEqual([{ tabId: "sim", simulator: phone }]);
    // Once seen, later renders leave it alone.
    const again = resolveNewSimulatorSessions(next.seen, {
      threadKey: "env:thread",
      serverEpoch: "e1",
      sessions: [{ tabId: "browser" }, { tabId: "sim", simulator: phone }],
    });
    expect(again.appeared).toEqual([]);
  });

  it("leaves simulators that were already open when the chat or server changed", () => {
    const seen = resolveNewSimulatorSessions(null, {
      threadKey: "env:a",
      serverEpoch: "e1",
      sessions: [],
    }).seen;
    const otherChat = resolveNewSimulatorSessions(seen, {
      threadKey: "env:b",
      serverEpoch: "e1",
      sessions: [{ tabId: "sim", simulator: phone }],
    });
    expect(otherChat.appeared).toEqual([]);
    const restarted = resolveNewSimulatorSessions(otherChat.seen, {
      threadKey: "env:b",
      serverEpoch: "e2",
      sessions: [{ tabId: "sim2", simulator: phone }],
    });
    expect(restarted.appeared).toEqual([]);
  });
});
