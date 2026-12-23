import { describe, expect, it } from "vite-plus/test";

import { mapPendingWork } from "./rowSchemas.ts";

const slotWait = {
  scope: "provider",
  limit: 6,
  holderCount: 2,
  providerInstanceId: "codex",
  holderThreadIds: ["chat-a", "chat-b"],
};
const held = {
  pendingWorkKind: "active-turn-recovery",
  pendingWorkState: "pending",
  pendingWorkSince: "2026-12-22T09:00:00.000Z",
  pendingWorkWaitingFor: "provider-capacity",
  pendingWorkSlotWaitJson: JSON.stringify(slotWait),
};

describe("mapPendingWork", () => {
  it("reports the limit and its holders with the wait", () => {
    expect(mapPendingWork(held)).toEqual({
      kind: "active-turn-recovery",
      state: "pending",
      since: held.pendingWorkSince,
      waitingFor: "provider-capacity",
      slotWait,
    });
  });

  it.each([null, "not json", "{}", JSON.stringify({ ...slotWait, limit: "six" })])(
    "keeps the wait and drops detail it cannot read: %s",
    (pendingWorkSlotWaitJson) => {
      const pendingWork = mapPendingWork({ ...held, pendingWorkSlotWaitJson });
      expect(pendingWork).toMatchObject({ waitingFor: "provider-capacity" });
      expect(pendingWork).not.toHaveProperty("slotWait");
    },
  );

  it("never reports holders for work that is not waiting for a slot", () => {
    expect(mapPendingWork({ ...held, pendingWorkWaitingFor: null })).not.toHaveProperty("slotWait");
  });
});
