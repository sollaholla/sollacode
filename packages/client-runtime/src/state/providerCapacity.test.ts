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

  it("exposes Fast Mode for supported Codex and Claude models and preserves or clears it on model, account, and reset transitions", () => {
    const codexDriver = ProviderDriverKind.make("codex");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const cursorDriver = ProviderDriverKind.make("cursor");
    const codexAlt = ProviderInstanceId.make("codex-alt");
    const claudePrimary = ProviderInstanceId.make("claudeAgent");
    const claudeAlt = ProviderInstanceId.make("claudeAgent-alt");
    const cursorPrimary = ProviderInstanceId.make("cursor");

    const fastCaps = (effortId: "reasoningEffort" | "effort") => ({
      optionDescriptors: [
        {
          id: effortId,
          label: "Effort",
          type: "select" as const,
          options: [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
          ],
        },
        {
          id: "fastMode",
          label: "Fast Mode",
          type: "boolean" as const,
          currentValue: false,
        },
      ],
    });
    const plainCaps = (effortId: "reasoningEffort" | "effort") => ({
      optionDescriptors: [
        {
          id: effortId,
          label: "Effort",
          type: "select" as const,
          options: [{ id: "high", label: "High", isDefault: true }],
        },
      ],
    });

    const codex1: ServerProvider = {
      instanceId: primary,
      driver: codexDriver,
      displayName: "Codex One",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          isDefault: true,
          capabilities: fastCaps("reasoningEffort"),
        },
        {
          slug: "gpt-5.4-fast-alt",
          name: "GPT-5.4 Alt",
          isCustom: false,
          capabilities: fastCaps("reasoningEffort"),
        },
        {
          slug: "gpt-plain",
          name: "GPT Plain",
          isCustom: false,
          capabilities: plainCaps("reasoningEffort"),
        },
      ],
    };
    const codex2: ServerProvider = {
      ...codex1,
      instanceId: codexAlt,
      displayName: "Codex Two",
    };
    const claude1: ServerProvider = {
      instanceId: claudePrimary,
      driver: claudeDriver,
      displayName: "Claude One",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Opus 4.6",
          isCustom: false,
          isDefault: true,
          capabilities: fastCaps("effort"),
        },
        {
          slug: "claude-haiku-plain",
          name: "Haiku Plain",
          isCustom: false,
          capabilities: null,
        },
      ],
    };
    const claude2: ServerProvider = {
      ...claude1,
      instanceId: claudeAlt,
      displayName: "Claude Two",
      models: [
        {
          slug: "claude-haiku-plain",
          name: "Haiku Plain",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
    };
    const cursor1: ServerProvider = {
      instanceId: cursorPrimary,
      driver: cursorDriver,
      displayName: "Cursor",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "cursor-fast",
          name: "Cursor Fast",
          isCustom: false,
          isDefault: true,
          capabilities: fastCaps("effort"),
        },
      ],
    };

    const providers = [codex1, codex2, claude1, claude2, cursor1];
    let settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      chatMode: "shared-backend",
      providerInstanceChanges: {
        [codexAlt]: { driver: codexDriver },
        [claudeAlt]: { driver: claudeDriver },
      },
    });
    const rowFor = (driver: ProviderDriverKind) =>
      sharedProviderRows(settings.sharedBackend, providers).find((row) => row.driver === driver)!;

    // Cursor row must not expose Codex/Claude shared Fast Mode control.
    expect(rowFor(cursorDriver).fastMode).toBeUndefined();

    // Codex starts with Fast Mode off and persists explicit boolean toggle into providerSelections.
    expect(rowFor(codexDriver).fastMode?.enabled).toBe(false);
    expect(rowFor(codexDriver).fastMode?.patch(false)).toBeUndefined();
    settings = applyServerSettingsPatch(settings, rowFor(codexDriver).fastMode!.patch(true)!);
    expect(rowFor(codexDriver).fastMode?.enabled).toBe(true);
    expect(sharedProviderDisplay(settings, providers, primary)?.selection).toEqual({
      instanceId: primary,
      model: "gpt-5.4",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ],
    });

    // Switching to another Codex model supporting fastMode preserves fastMode: true.
    settings = applyServerSettingsPatch(
      settings,
      rowFor(codexDriver)
        .fields.find((f) => f.label === "Model")!
        .patch("gpt-5.4-fast-alt")!,
    );
    expect(rowFor(codexDriver).fastMode?.enabled).toBe(true);
    expect(settings.sharedBackend.providerSelections?.[codexDriver]?.options).toEqual([
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);

    // Switching accounts on Codex preserves fastMode when target account's model supports it.
    settings = applyServerSettingsPatch(
      settings,
      rowFor(codexDriver)
        .fields.find((f) => f.label === "Account")!
        .patch(codexAlt)!,
    );
    expect(rowFor(codexDriver).fastMode?.enabled).toBe(true);
    expect(settings.sharedBackend.providerSelections?.[codexDriver]).toEqual({
      instanceId: codexAlt,
      model: "gpt-5.4-fast-alt",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ],
    });

    // Toggling Fast Mode off writes explicit fastMode: false so adapters can clear prior fast state.
    settings = applyServerSettingsPatch(settings, rowFor(codexDriver).fastMode!.patch(false)!);
    expect(rowFor(codexDriver).fastMode?.enabled).toBe(false);
    expect(settings.sharedBackend.providerSelections?.[codexDriver]?.options).toEqual([
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: false },
    ]);

    // Switching to a model without fastMode drops fastMode and hides the control.
    settings = applyServerSettingsPatch(
      settings,
      rowFor(codexDriver)
        .fields.find((f) => f.label === "Model")!
        .patch("gpt-plain")!,
    );
    expect(rowFor(codexDriver).fastMode).toBeUndefined();
    expect(settings.sharedBackend.providerSelections?.[codexDriver]?.options).toEqual([
      { id: "reasoningEffort", value: "high" },
    ]);

    // Claude supports Fast Mode on Opus 4.6, clears it when switching to an account/model without it,
    // and resets cleanly back to default off on reset.
    expect(rowFor(claudeDriver).fastMode?.enabled).toBe(false);
    settings = applyServerSettingsPatch(settings, rowFor(claudeDriver).fastMode!.patch(true)!);
    expect(rowFor(claudeDriver).fastMode?.enabled).toBe(true);
    expect(sharedProviderDisplay(settings, providers, claudePrimary)?.selection).toEqual({
      instanceId: claudePrimary,
      model: "claude-opus-4-6",
      options: [
        { id: "effort", value: "high" },
        { id: "fastMode", value: true },
      ],
    });
    settings = applyServerSettingsPatch(
      settings,
      rowFor(claudeDriver)
        .fields.find((f) => f.label === "Account")!
        .patch(claudeAlt)!,
    );
    expect(rowFor(claudeDriver).fastMode).toBeUndefined();
    expect(settings.sharedBackend.providerSelections?.[claudeDriver]).toEqual({
      instanceId: claudeAlt,
      model: "claude-haiku-plain",
    });

    // Resetting clears saved providerSelections and restores default Fast Mode off on Claude.
    settings = applyServerSettingsPatch(settings, rowFor(claudeDriver).reset!);
    expect(rowFor(claudeDriver).fastMode?.enabled).toBe(false);
    expect(settings.sharedBackend.providerSelections?.[claudeDriver]).toBeUndefined();
  });
});
