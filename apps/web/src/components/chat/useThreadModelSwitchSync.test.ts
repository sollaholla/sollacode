import {
  EventId,
  ProviderInstanceId,
  THREAD_MODEL_SWITCHED_ACTIVITY_KIND,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { currentModelSwitch } from "./useThreadModelSwitchSync";

const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");
const switched = {
  id: EventId.make("activity-1"),
  kind: THREAD_MODEL_SWITCHED_ACTIVITY_KIND,
  payload: {
    previousModelSelection: { instanceId: claude, model: "claude-opus-5-5" },
    modelSelection: {
      instanceId: codex,
      model: "gpt-5.6-sol",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
  },
};
const threadSelection = {
  instanceId: codex,
  model: "gpt-5.6-sol",
  options: [{ id: "reasoningEffort", value: "high" }],
};

describe("currentModelSwitch", () => {
  it("adopts a switch that is still the thread's model", () => {
    expect(currentModelSwitch([switched], threadSelection)).toEqual({
      id: EventId.make("activity-1"),
      modelSelection: threadSelection,
    });
  });

  it("leaves the composer alone once a later pick replaced the switch", () => {
    expect(
      currentModelSwitch([switched], { instanceId: claude, model: "claude-sonnet-5" }),
    ).toBeNull();
  });

  it("ignores threads nobody switched", () => {
    expect(currentModelSwitch([], threadSelection)).toBeNull();
    expect(
      currentModelSwitch(
        [{ id: EventId.make("other"), kind: "tool.completed", payload: {} }],
        threadSelection,
      ),
    ).toBeNull();
  });
});
