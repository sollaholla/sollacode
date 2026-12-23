import { expect, it } from "vite-plus/test";

import { agentCallTransferDetail } from "./agentCallBridge.ts";

it("names the agent a transferred call moves to", () => {
  expect(agentCallTransferDetail("agent-gregg")).toBe("transfer:agent-gregg");
});
