import {
  EnvironmentId,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
  TurnId,
  type OrchestrationSession,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  providerCapacityRows,
  providerLimitPatch,
  providerLimits,
  sharedProviderRows,
  sharedProviderDisplay,
} from "./providerCapacity.ts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const primary = ProviderInstanceId.make("codex");
const other = ProviderInstanceId.make("codex-other");

describe("provider capacity settings", () => {
  it("selects account, model and model-specific effort without exposing an email or modifying the chat", () => {
    const driver = ProviderDriverKind.make("codex");
    const account: ServerProvider = {
      instanceId: primary,
      driver,
      displayName: "Studio",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        { slug: "basic", name: "Basic", isCustom: false, isDefault: true, capabilities: null },
        {
          slug: "plus",
          name: "Plus",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Effort",
                type: "select",
                options: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        },
      ],
    };
    const providers = [account, { ...account, instanceId: other, displayName: "work@example.com" }];
    let settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      chatMode: "shared-backend",
      providerInstanceChanges: { [other]: { driver } },
    });
    const rows = () => sharedProviderRows(settings.sharedBackend, providers);
    function change(label: string, value: string) {
      const patch = rows()[0]
        ?.fields.find((field) => field.label === label)
        ?.patch(value);
      if (!patch) throw new Error(`Missing patch for ${label}`);
      settings = applyServerSettingsPatch(settings, patch);
    }
    expect(rows()).toHaveLength(1);
    expect(JSON.stringify(rows())).not.toContain("work@example.com");
    for (const id of [primary, other]) {
      expect(sharedProviderDisplay(settings, providers, id)?.selection).toEqual({
        instanceId: primary,
        model: "basic",
      });
    }
    change("Account", other);
    expect(rows()[0]?.fields.map((field) => field.label)).toEqual(["Account", "Model", "Effort"]);
    expect(rows()[0]?.fields.at(-1)?.selected).toBe("Not supported");
    change("Model", "plus");
    expect(rows()[0]?.fields.at(-1)?.selected).toBe("High");
    change("Effort", "low");
    expect(sharedProviderDisplay(settings, providers, primary)).toMatchObject({
      title: "Codex",
      account: "Account 2",
      model: "Plus",
      selection: {
        instanceId: other,
        model: "plus",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
    });
    expect(
      sharedProviderDisplay({ ...settings, chatMode: "standard" }, providers, primary),
    ).toBeUndefined();
    expect(sharedProviderRows(settings.sharedBackend, [])[0]?.fields[0]?.selected).toBe(
      "Unavailable",
    );
    const reset = rows()[0]?.reset;
    if (!reset) throw new Error("Missing provider reset");
    settings = applyServerSettingsPatch(settings, reset);
    expect(sharedProviderDisplay(settings, providers, other)?.selection?.instanceId).toBe(primary);
    expect(settings.sharedBackend.providerSelections).toBeUndefined();
  });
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
