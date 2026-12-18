import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  sharedProviderChoices,
  sharedProviderDisplay,
  sharedProviderRows,
} from "./providerCapacity.ts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";

const primary = ProviderInstanceId.make("codex");
const other = ProviderInstanceId.make("codex-other");

describe("shared provider settings", () => {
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

  it("lists eligible shared choices without silently switching a disabled saved account", () => {
    const codexDriver = ProviderDriverKind.make("codex");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const claudePrimary = ProviderInstanceId.make("claudeAgent");
    const claudeBackup = ProviderInstanceId.make("claudeAgent-backup");
    const makeProvider = (
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      enabled = true,
    ): ServerProvider => ({
      instanceId,
      driver,
      displayName: String(instanceId),
      enabled,
      installed: true,
      version: null,
      status: enabled ? "ready" : "disabled",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "default-model",
          name: "Default",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
    });
    const codex = makeProvider(primary, codexDriver, true);
    const claudeDisabled = makeProvider(claudePrimary, claudeDriver, false);
    const claudeHealthy = makeProvider(claudeBackup, claudeDriver, true);
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      chatMode: "shared-backend",
      providerInstanceChanges: { [claudeBackup]: { driver: claudeDriver } },
      sharedBackend: {
        providerSelections: {
          [claudeDriver]: { instanceId: claudePrimary, model: "default-model" },
        },
      },
    });

    // Unknown assignment resolves no route, while sharedProviderChoices exposes eligible drivers only
    // and never silently switches Claude from its disabled saved account to claudeBackup.
    expect(
      sharedProviderDisplay(
        settings,
        [codex, claudeDisabled, claudeHealthy],
        ProviderInstanceId.make("removed-account"),
      ),
    ).toBeUndefined();
    expect(
      sharedProviderChoices(settings, [codex, claudeDisabled, claudeHealthy]).map((c) => c.driver),
    ).toEqual([codexDriver]);
    expect(sharedProviderChoices(settings, [claudeDisabled])).toEqual([]);

    // Known driver whose saved account is unavailable reports available: false and exposes alternatives.
    const unavailableWithAlt = sharedProviderDisplay(
      settings,
      [codex, claudeDisabled],
      claudePrimary,
    );
    expect(unavailableWithAlt).toMatchObject({
      driver: claudeDriver,
      available: false,
      account: "Unavailable",
    });
    expect(unavailableWithAlt?.alternatives.map((c) => c.driver)).toEqual([codexDriver]);

    // Known driver whose saved account is unavailable with zero eligible alternatives.
    const unavailableAlone = sharedProviderDisplay(settings, [claudeDisabled], claudePrimary);
    expect(unavailableAlone).toMatchObject({
      driver: claudeDriver,
      available: false,
      account: "Unavailable",
      alternatives: [],
    });

    // Valid assignment reports available: true.
    expect(sharedProviderDisplay(settings, [codex], primary)).toMatchObject({
      driver: codexDriver,
      available: true,
    });
  });
});
