import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationSession,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { providerCapacityRows, providerLimitPatch, providerLimits } from "./providerCapacity.ts";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const primary = ProviderInstanceId.make("codex");
const other = ProviderInstanceId.make("codex-other");

describe("provider capacity settings", () => {
  it("counts visible running turns only on the selected environment and exact provider instance", () => {
    const session: OrchestrationSession = {
      threadId: ThreadId.make("chat"),
      providerName: "codex",
      providerInstanceId: primary,
      runtimeMode: "full-access",
      activeTurnId: TurnId.make("turn"),
      status: "running",
      lastError: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(
      providerCapacityRows(
        local,
        {
          maxActiveThreads: 4,
          instances: { [other]: { maxActiveThreads: 2 } },
        },
        [
          { instanceId: primary, enabled: true, displayName: " Studio " },
          { instanceId: other, enabled: true },
          { instanceId: ProviderInstanceId.make("disabled"), enabled: false },
        ],
        [
          { environmentId: local, session },
          { environmentId: remote, session },
          { environmentId: local, session: null },
          { environmentId: local, session: { ...session, status: "ready" } },
          { environmentId: local, session: { ...session, activeTurnId: null } },
        ],
      ),
    ).toEqual([
      { instanceId: primary, label: "Studio", active: 1, override: null },
      { instanceId: other, label: "codex-other", active: 0, override: 2 },
    ]);
  });

  it("validates limits and clears only the selected override", () => {
    expect(providerLimits).toEqual(Array.from({ length: 32 }, (_, index) => index + 1));
    expect(providerLimitPatch("1")).toEqual({ sharedBackend: { maxActiveThreads: 1 } });
    expect(providerLimitPatch("32", other)).toEqual({
      sharedBackend: { instances: { [other]: { maxActiveThreads: 32 } } },
    });
    expect(providerLimitPatch("default", other)).toEqual({
      sharedBackend: { instances: { [other]: null } },
    });
    for (const invalid of ["default", "0", "33", "1.5", "NaN", "", "0x10"]) {
      expect(providerLimitPatch(invalid)).toBeUndefined();
    }
  });
});
