import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import { describe, expect, it } from "vite-plus/test";
import { deepMerge } from "./Struct.ts";
import { resolveServerBackgroundActivitySettings } from "./backgroundActivitySettings.ts";
import { createModelSelection } from "./model.ts";
import {
  applyServerSettingsPatch,
  extractPersistedServerObservabilitySettings,
  isModelSelectionProviderEnabled,
  normalizePersistedServerSettingString,
  parsePersistedServerObservabilitySettings,
  resolveSourceControlWriterModelSelection,
  resolveUtilityAiModelSelection,
  sharedProviderSelection,
} from "./serverSettings.ts";

describe("serverSettings helpers", () => {
  it("keeps shared account choices within a provider and resets them independently from limits", () => {
    const codex = ProviderDriverKind.make("codex");
    const claude = ProviderDriverKind.make("claudeAgent");
    const primary = ProviderInstanceId.make("codex");
    const secondary = ProviderInstanceId.make("studio");
    const first = createModelSelection(secondary, "example", [
      { id: "reasoningEffort", value: "high" },
    ]);
    const second = createModelSelection(ProviderInstanceId.make("claudeAgent"), "alternate");
    const configured = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      providerInstanceChanges: { [secondary]: { driver: codex } },
      chatMode: "shared-backend",
      sharedBackend: {
        providerSelections: { [codex]: first, [claude]: second },
        instances: { [primary]: { maxActiveThreads: 2 } },
      },
    });
    expect(sharedProviderSelection(configured, primary)).toEqual(first);
    expect(sharedProviderSelection(configured, secondary)).toEqual(first);
    expect(sharedProviderSelection(configured, second.instanceId)).toEqual(second);
    expect(
      sharedProviderSelection({ ...configured, chatMode: "standard" }, primary),
    ).toBeUndefined();
    const invalid = applyServerSettingsPatch(configured, {
      sharedBackend: { providerSelections: { [codex]: second } },
    });
    expect(sharedProviderSelection(invalid, primary)).toBeUndefined();
    const cleared = applyServerSettingsPatch(configured, {
      sharedBackend: { providerSelections: { [codex]: null } },
    });
    expect(sharedProviderSelection(cleared, primary)).toBeUndefined();
    expect(sharedProviderSelection(cleared, second.instanceId)).toEqual(second);
    expect(cleared.sharedBackend.instances[primary]?.maxActiveThreads).toBe(2);
    const changedLimit = applyServerSettingsPatch(configured, {
      sharedBackend: { instances: { [primary]: null } },
    });
    expect(sharedProviderSelection(changedLimit, primary)).toEqual(first);
  });
  it("migrates a legacy question opt-in once and preserves later explicit choices", () => {
    const migration = { initializeAskFewerQuestions: true } as const;
    expect(DEFAULT_SERVER_SETTINGS.askFewerQuestionsEnabled).toBeUndefined();
    const enabled = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, migration);
    expect(enabled.askFewerQuestionsEnabled).toBe(true);
    expect(enabled).not.toHaveProperty("initializeAskFewerQuestions");
    const disabled = applyServerSettingsPatch(enabled, { askFewerQuestionsEnabled: false });
    expect(applyServerSettingsPatch(disabled, migration).askFewerQuestionsEnabled).toBe(false);
    expect(disabled.agentModeAnswers).toBe(DEFAULT_SERVER_SETTINGS.agentModeAnswers);
  });

  it("resolves app-owned AI work from the configured utility model", () => {
    const configured = createModelSelection(
      ProviderInstanceId.make("claudeAgent"),
      "claude-sonnet-5",
      [{ id: "effort", value: "high" }],
    );
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: configured,
    };

    expect(resolveUtilityAiModelSelection(settings)).toBe(configured);
  });

  it("normalizes optional persisted strings", () => {
    expect(normalizePersistedServerSettingString(undefined)).toBeUndefined();
    expect(normalizePersistedServerSettingString("   ")).toBeUndefined();
    expect(normalizePersistedServerSettingString("  http://localhost:4318/v1/traces  ")).toBe(
      "http://localhost:4318/v1/traces",
    );
  });

  it("extracts persisted observability settings", () => {
    expect(
      extractPersistedServerObservabilitySettings({
        observability: {
          otlpTracesUrl: "  http://localhost:4318/v1/traces  ",
          otlpMetricsUrl: "  http://localhost:4318/v1/metrics  ",
        },
      }),
    ).toEqual({
      otlpTracesUrl: "http://localhost:4318/v1/traces",
      otlpMetricsUrl: "http://localhost:4318/v1/metrics",
    });
  });

  it("parses lenient persisted settings JSON", () => {
    expect(
      parsePersistedServerObservabilitySettings(
        JSON.stringify({
          observability: {
            otlpTracesUrl: "http://localhost:4318/v1/traces",
            otlpMetricsUrl: "http://localhost:4318/v1/metrics",
          },
        }),
      ),
    ).toEqual({
      otlpTracesUrl: "http://localhost:4318/v1/traces",
      otlpMetricsUrl: "http://localhost:4318/v1/metrics",
    });
  });

  it("falls back cleanly when persisted settings are invalid", () => {
    expect(parsePersistedServerObservabilitySettings("{")).toEqual({
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
    });
  });

  it("never persists orchestrator API keys into server settings", () => {
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      orchestrator: {
        apiKey: "legacy-super-secret",
        openAiApiKey: "openai-super-secret",
        xaiApiKey: "xai-super-secret",
        enabled: true,
      },
    });

    // The key is write-only: it rides the patch so the server can move it into
    // the secret store, but settings are serialized to disk and broadcast to
    // clients, so it must not appear anywhere in the result.
    expect(JSON.stringify(next)).not.toContain("legacy-super-secret");
    expect(JSON.stringify(next)).not.toContain("openai-super-secret");
    expect(JSON.stringify(next)).not.toContain("xai-super-secret");
    expect("apiKey" in next.orchestrator).toBe(false);
    expect("openAiApiKey" in next.orchestrator).toBe(false);
    expect("xaiApiKey" in next.orchestrator).toBe(false);
    expect(next.orchestrator.enabled).toBe(true);
  });

  it("applies providerInstanceChanges without leaking the write-only field onto ServerSettings", () => {
    const sibling = ProviderInstanceId.make("codex");
    const claude2 = ProviderInstanceId.make("claudeAgent_2");
    const base = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [sibling]: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          enabled: true,
          config: { enabled: true, customModels: [] },
        },
      },
    };
    const added = applyServerSettingsPatch(base, {
      providerInstanceChanges: {
        [claude2]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude 2",
          enabled: true,
          config: { enabled: true, customModels: [], apiKey: "secret-should-not-leak-in-changes" },
        },
      },
    });

    expect(added.providerInstances[claude2]?.displayName).toBe("Claude 2");
    expect(added.providerInstances[sibling]).toEqual(base.providerInstances[sibling]);
    expect("providerInstanceChanges" in added).toBe(false);

    const removed = applyServerSettingsPatch(added, {
      providerInstanceChanges: { [claude2]: null },
    });
    expect(removed.providerInstances[claude2]).toBeUndefined();
    expect(removed.providerInstances[sibling]).toEqual(base.providerInstances[sibling]);
    expect("providerInstanceChanges" in removed).toBe(false);
  });

  it("merges orchestrator settings without dropping untouched fields", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      orchestrator: {
        ...DEFAULT_SERVER_SETTINGS.orchestrator,
        voice: "cedar",
        authority: "full" as const,
      },
    };

    const next = applyServerSettingsPatch(current, {
      orchestrator: { authority: "read-only", spokenEvents: { taskCompleted: true } },
    });

    expect(next.orchestrator.authority).toBe("read-only");
    expect(next.orchestrator.voice).toBe("cedar");
    expect(next.orchestrator.spokenEvents.taskCompleted).toBe(true);
    // Untouched sibling flags keep their defaults rather than being wiped.
    expect(next.orchestrator.spokenEvents.threadFinished).toBe(true);
  });

  it("defaults the orchestrator language and floating bubble for old settings files", () => {
    // Both fields postdate the first orchestrator release; existing settings
    // documents must decode to the safe defaults rather than fail.
    expect(DEFAULT_SERVER_SETTINGS.orchestrator.language).toBe("en");
    expect(DEFAULT_SERVER_SETTINGS.orchestrator.floatingBubble).toBe(true);

    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      orchestrator: { language: "de", floatingBubble: false },
    });
    expect(next.orchestrator.language).toBe("de");
    expect(next.orchestrator.floatingBubble).toBe(false);
    // Untouched orchestrator fields survive the patch.
    expect(next.orchestrator.voice).toBe(DEFAULT_SERVER_SETTINGS.orchestrator.voice);
  });

  it("starts provider setup unfinished and records it when finished or skipped", () => {
    // Older settings files predate setup and decode to "never finished"; the
    // landing page only offers it to environments without projects.
    expect(DEFAULT_SERVER_SETTINGS.providerSetupVersion).toBe(0);
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, { providerSetupVersion: 1 });
    expect(next.providerSetupVersion).toBe(1);
    expect(next.providers).toEqual(DEFAULT_SERVER_SETTINGS.providers);
  });

  it("defaults agentModeAutoShip to true and patches it cleanly", () => {
    expect(DEFAULT_SERVER_SETTINGS.agentModeAutoShip).toBe(true);
    const disabled = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      agentModeAutoShip: false,
    });
    expect(disabled.agentModeAutoShip).toBe(false);
    const reenabled = applyServerSettingsPatch(disabled, { agentModeAutoShip: true });
    expect(reenabled.agentModeAutoShip).toBe(true);
  });

  it("defaults remoteElevationApproval and passkeyApprovalRequired to false and patches both", () => {
    expect(DEFAULT_SERVER_SETTINGS.remoteElevationApproval).toBe(false);
    expect(DEFAULT_SERVER_SETTINGS.passkeyApprovalRequired).toBe(false);
    const enabled = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      remoteElevationApproval: true,
      passkeyApprovalRequired: true,
    });
    expect(enabled.remoteElevationApproval).toBe(true);
    expect(enabled.passkeyApprovalRequired).toBe(true);
    const disabled = applyServerSettingsPatch(enabled, {
      remoteElevationApproval: false,
      passkeyApprovalRequired: false,
    });
    expect(disabled.remoteElevationApproval).toBe(false);
    expect(disabled.passkeyApprovalRequired).toBe(false);
  });

  it("replaces text generation selection when provider/model are provided", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
        [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
        },
      }).textGenerationModelSelection,
    ).toEqual({
      instanceId: "codex",
      model: "gpt-5.4-mini",
    });
  });

  it("still deep merges text generation selection when only options are provided", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
        [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        textGenerationModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      }).textGenerationModelSelection,
    ).toEqual({
      instanceId: "codex",
      model: "gpt-5.4-mini",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: false },
      ],
    });
  });

  it("replaces text generation selection across providers without leaking stale options", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
        [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "openai/gpt-5",
        },
      }).textGenerationModelSelection,
    ).toEqual({
      instanceId: "opencode",
      model: "openai/gpt-5",
    });
  });

  it("accepts array-based text generation selection patches", () => {
    expect(
      applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "openai/gpt-5",
          options: [
            { id: "variant", value: "prod" },
            { id: "agent", value: "build" },
          ],
        },
      }).textGenerationModelSelection,
    ).toEqual({
      instanceId: "opencode",
      model: "openai/gpt-5",
      options: [
        { id: "variant", value: "prod" },
        { id: "agent", value: "build" },
      ],
    });
  });

  it("replaces source control writer selection without retaining stale options", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWriterModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
        [{ id: "reasoningEffort", value: "high" }],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        sourceControlWriterModelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "openai/gpt-5",
        },
      }).sourceControlWriterModelSelection,
    ).toEqual({
      instanceId: "opencode",
      model: "openai/gpt-5",
    });
  });

  it("clears source control writer selection with null", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWriterModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        sourceControlWriterModelSelection: null,
      }).sourceControlWriterModelSelection,
    ).toBeNull();
  });

  it("falls back from a disabled source control writer provider without clearing its selection", () => {
    const instanceId = ProviderInstanceId.make("codex_writer");
    const sourceControlWriterModelSelection = createModelSelection(instanceId, "gpt-5.4-mini");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: false,
          config: {},
        },
      },
      sourceControlWriterModelSelection,
    };

    expect(isModelSelectionProviderEnabled(settings, sourceControlWriterModelSelection)).toBe(
      false,
    );
    expect(resolveSourceControlWriterModelSelection(settings)).toBe(
      settings.textGenerationModelSelection,
    );
    expect(settings.sourceControlWriterModelSelection).toBe(sourceControlWriterModelSelection);
  });

  it("falls back from an unavailable source control writer provider", () => {
    const instanceId = ProviderInstanceId.make("missing_writer");
    const sourceControlWriterModelSelection = createModelSelection(instanceId, "missing-model");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("missing-driver"),
          config: {},
        },
      },
      sourceControlWriterModelSelection,
    };
    const unavailableProvider = {
      instanceId,
      driver: ProviderDriverKind.make("missing-driver"),
      enabled: false,
      installed: false,
      version: null,
      status: "disabled",
      auth: { status: "unknown" },
      checkedAt: "2026-07-27T00:00:00.000Z",
      availability: "unavailable",
      unavailableReason: "This provider driver is not available in this build.",
      models: [],
      slashCommands: [],
      skills: [],
    } satisfies ServerProvider;

    expect(resolveSourceControlWriterModelSelection(settings, [unavailableProvider])).toBe(
      settings.textGenerationModelSelection,
    );
    expect(settings.sourceControlWriterModelSelection).toBe(sourceControlWriterModelSelection);
  });

  it("replaces providerInstances maps so omitted instance fields are cleared", () => {
    const codexId = ProviderInstanceId.make("codex");
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex Work",
          accentColor: "#7c3aed",
          enabled: true,
          config: { homePath: "~/.codex" },
        },
      },
    };

    expect(
      applyServerSettingsPatch(current, {
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      }).providerInstances[codexId],
    ).toEqual({
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex Work",
      enabled: true,
      config: { homePath: "~/.codex" },
    });
  });

  it("stores background activity profiles as a versioned object and syncs legacy aliases", () => {
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      backgroundActivity: {
        schemaVersion: 1,
        profile: "battery-saver",
        overrides: {},
      },
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "battery-saver",
      overrides: {},
    });
    expect(next.backgroundActivityProfile).toBe("battery-saver");
    expect(Duration.toMillis(next.automaticGitFetchInterval)).toBe(0);
    expect(Duration.toMillis(next.providerHealthRefreshInterval)).toBe(
      Duration.toMillis(Duration.minutes(15)),
    );
  });

  it("turns legacy interval patches into custom background activity overrides", () => {
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      automaticGitFetchInterval: Duration.seconds(15),
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "balanced",
      overrides: {
        automaticGitFetchInterval: Duration.seconds(15),
      },
    });
    expect(resolveServerBackgroundActivitySettings(next).profile).toBe("balanced");
    expect(
      Duration.toMillis(resolveServerBackgroundActivitySettings(next).automaticGitFetchInterval),
    ).toBe(15_000);
  });

  it("preserves legacy background activity settings when applying an unrelated patch", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      backgroundActivityProfile: "performance" as const,
      automaticGitFetchInterval: Duration.seconds(7),
      providerHealthRefreshInterval: Duration.minutes(4),
    };

    const next = applyServerSettingsPatch(current, {
      sourceControlWriterModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
      ),
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "performance",
      overrides: {
        automaticGitFetchInterval: Duration.seconds(7),
        providerHealthRefreshInterval: Duration.minutes(4),
      },
    });
    expect(next.backgroundActivityProfile).toBe("performance");
    expect(Duration.toMillis(next.automaticGitFetchInterval)).toBe(7_000);
    expect(Duration.toMillis(next.providerHealthRefreshInterval)).toBe(240_000);
  });

  it("does not reactivate dormant overrides from a concrete profile", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      backgroundActivity: {
        schemaVersion: 1 as const,
        profile: "battery-saver" as const,
        overrides: {
          providerHealthRefreshInterval: Duration.seconds(5),
        },
      },
    };

    const next = applyServerSettingsPatch(current, {
      automaticGitFetchInterval: Duration.seconds(15),
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "battery-saver",
      overrides: {
        automaticGitFetchInterval: Duration.seconds(15),
      },
    });
  });

  it("prefers structured background activity settings over legacy aliases", () => {
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      backgroundActivity: {
        schemaVersion: 1,
        profile: "battery-saver",
        overrides: {},
      },
      automaticGitFetchInterval: Duration.seconds(5),
      backgroundActivityProfile: "performance",
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "battery-saver",
      overrides: {},
    });
    expect(next.backgroundActivityProfile).toBe("battery-saver");
    expect(Duration.toMillis(next.automaticGitFetchInterval)).toBe(0);
  });

  it("reconciles custom background activity back to a preset when overrides match the preset", () => {
    const custom = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      automaticGitFetchInterval: Duration.seconds(15),
    });
    const next = applyServerSettingsPatch(custom, {
      automaticGitFetchInterval: Duration.seconds(30),
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "balanced",
      overrides: {},
    });
    expect(next.backgroundActivityProfile).toBe("balanced");
    expect(Duration.toMillis(next.automaticGitFetchInterval)).toBe(30_000);
  });

  it("drops custom overrides that duplicate the base profile", () => {
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      backgroundActivity: {
        schemaVersion: 1,
        profile: "custom",
        baseProfile: "balanced",
        overrides: {
          automaticGitFetchInterval: Duration.seconds(30),
        },
      },
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "balanced",
      overrides: {},
    });
  });

  it("replaces the complete background override record", () => {
    const current = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      backgroundActivity: {
        schemaVersion: 1,
        profile: "custom",
        baseProfile: "balanced",
        overrides: {
          automaticGitFetchInterval: Duration.seconds(15),
          providerHealthRefreshInterval: Duration.minutes(3),
        },
      },
    });

    const next = applyServerSettingsPatch(current, {
      backgroundActivity: {
        overrides: {
          automaticGitFetchInterval: Duration.seconds(10),
        },
      },
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "balanced",
      overrides: {
        automaticGitFetchInterval: Duration.seconds(10),
      },
    });
  });

  it("keeps interval overrides supplied with a profile patch", () => {
    const next = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      backgroundActivityProfile: "performance",
      automaticGitFetchInterval: Duration.seconds(0),
      providerHealthRefreshInterval: Duration.minutes(4),
    });

    expect(next.backgroundActivity).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "performance",
      overrides: {
        automaticGitFetchInterval: Duration.seconds(0),
        providerHealthRefreshInterval: Duration.minutes(4),
      },
    });
  });

  it("ignores overrides attached to a concrete background profile", () => {
    const resolved = resolveServerBackgroundActivitySettings({
      ...DEFAULT_SERVER_SETTINGS,
      backgroundActivity: {
        schemaVersion: 1,
        profile: "balanced",
        overrides: {
          pauseWhenOnBattery: true,
        },
      },
    });

    expect(resolved.pauseWhenOnBattery).toBe(false);
  });

  it("guards deepMerge against prototype-pollution keys", () => {
    const patch = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"safe":"ok"}',
    ) as Record<string, unknown>;
    const merged = deepMerge({ safe: "initial" } as Record<string, unknown>, patch);
    expect(merged["safe"]).toBe("ok");
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect(Object.hasOwn(merged, "__proto__")).toBe(false);
    expect(Object.hasOwn(merged, "constructor")).toBe(false);
    expect(Object.hasOwn(merged, "prototype")).toBe(false);
  });

  it("updates the provider limit without changing other instances", () => {
    const instance = ProviderInstanceId.make("codex");
    const other = ProviderInstanceId.make("claudeAgent");
    const configured = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      chatMode: "shared-backend",
      sharedBackend: {
        maxActiveThreads: 6,
        instances: {
          [instance]: { maxActiveThreads: 2 },
          [other]: { maxActiveThreads: 8 },
        },
      },
    });
    const cleared = applyServerSettingsPatch(configured, {
      sharedBackend: { instances: { [instance]: null } },
    });
    expect(cleared.chatMode).toBe("shared-backend");
    expect(cleared.sharedBackend).toEqual({
      maxActiveThreads: 6,
      maxSubagents: 0,
      instances: { [other]: { maxActiveThreads: 8 } },
    });
    expect(configured.sharedBackend.instances[instance]?.maxActiveThreads).toBe(2);

    const withSubagentLimit = applyServerSettingsPatch(cleared, {
      sharedBackend: { maxSubagents: 4 },
    });
    expect(withSubagentLimit.sharedBackend.maxSubagents).toBe(4);
    expect(withSubagentLimit.sharedBackend.maxActiveThreads).toBe(6);

    const resetSubagentLimit = applyServerSettingsPatch(withSubagentLimit, {
      sharedBackend: { maxSubagents: 0 },
    });
    expect(resetSubagentLimit.sharedBackend.maxSubagents).toBe(0);

    // Prototype-pollution keys in sharedBackend.instances are ignored defensively.
    const hostileInstances = JSON.parse(
      '{"__proto__":{"maxActiveThreads":8},"constructor":{"maxActiveThreads":8},"prototype":{"maxActiveThreads":8}}',
    ) as NonNullable<
      NonNullable<Parameters<typeof applyServerSettingsPatch>[1]["sharedBackend"]>["instances"]
    >;
    const sanitized = applyServerSettingsPatch(cleared, {
      sharedBackend: {
        instances: hostileInstances,
      },
    });
    expect(Object.hasOwn(sanitized.sharedBackend.instances, "__proto__")).toBe(false);
    expect(Object.hasOwn(sanitized.sharedBackend.instances, "constructor")).toBe(false);
    expect(Object.hasOwn(sanitized.sharedBackend.instances, "prototype")).toBe(false);
  });
});
