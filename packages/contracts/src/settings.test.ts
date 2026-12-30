import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { ProviderInstanceId } from "./providerInstance.ts";
import {
  ClientSettingsSchema,
  ClientSettingsPatch,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  GlobalStandingRules,
  MAX_GLOBAL_STANDING_RULES_BYTES,
  McpBridgeSettings,
  OrchestratorSettings,
  ServerSettings,
  ServerSettingsPatch,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const decodeMcpBridgeSettings = Schema.decodeUnknownSync(McpBridgeSettings);
const decodeOrchestratorSettings = Schema.decodeUnknownSync(OrchestratorSettings);

describe("ClientSettings voice transcription", () => {
  it("defaults auto-send off and accepts an explicit opt-in", () => {
    expect(decodeClientSettings({}).autoSendVoiceTranscription).toBe(false);
    expect(
      decodeClientSettingsPatch({ autoSendVoiceTranscription: true }).autoSendVoiceTranscription,
    ).toBe(true);
  });

  it("defaults contextual correction off and accepts a dedicated model", () => {
    const defaults = decodeClientSettings({});
    expect(defaults.voiceTranscriptionCorrectionEnabled).toBe(false);
    expect(defaults.voiceTranscriptionCorrectionModelSelection).toBeNull();

    const patch = decodeClientSettingsPatch({
      voiceTranscriptionCorrectionEnabled: true,
      voiceTranscriptionCorrectionModelSelection: {
        instanceId: "codex",
        model: "gpt-5.1-codex-mini",
      },
    });
    expect(patch.voiceTranscriptionCorrectionEnabled).toBe(true);
    expect(patch.voiceTranscriptionCorrectionModelSelection).toEqual({
      instanceId: "codex",
      model: "gpt-5.1-codex-mini",
    });
  });
});

describe("ClientSettings desktop agent alerts", () => {
  it("defaults off and accepts an explicit per-client opt-in", () => {
    expect(decodeClientSettings({}).agentDesktopNotificationsEnabled).toBe(false);
    expect(
      decodeClientSettingsPatch({ agentDesktopNotificationsEnabled: true })
        .agentDesktopNotificationsEnabled,
    ).toBe(true);
  });
});

describe("ClientSettings startup resume prompt", () => {
  it("is enabled by default and can be patched off", () => {
    expect(decodeClientSettings({}).showResumeThreadsOnStartup).toBe(true);
    expect(
      decodeClientSettingsPatch({ showResumeThreadsOnStartup: false }).showResumeThreadsOnStartup,
    ).toBe(false);
  });
});

describe("ServerSettings Token Optimizer", () => {
  it("defaults off and accepts an explicit beta opt-in", () => {
    expect(decodeServerSettings({}).claudeTokenOptimizerEnabled).toBe(false);
    expect(
      decodeServerSettingsPatch({ claudeTokenOptimizerEnabled: true }).claudeTokenOptimizerEnabled,
    ).toBe(true);
  });
});

describe("ServerSettings idle Claude chats", () => {
  it("compacts on return by default and keeps no chat at full history", () => {
    const settings = decodeServerSettings({});
    expect(settings.claudeIdleCompaction).toBe("onReturn");
    expect(settings.claudeIdleCompactionKeptThreadIds).toEqual([]);
  });

  it("accepts each mode and a kept-chat list, and nothing else", () => {
    expect(
      decodeServerSettingsPatch({ claudeIdleCompaction: "beforeCacheExpires" })
        .claudeIdleCompaction,
    ).toBe("beforeCacheExpires");
    expect(decodeServerSettingsPatch({ claudeIdleCompaction: "off" }).claudeIdleCompaction).toBe(
      "off",
    );
    expect(
      decodeServerSettingsPatch({ claudeIdleCompactionKeptThreadIds: ["thread-1"] })
        .claudeIdleCompactionKeptThreadIds,
    ).toEqual(["thread-1"]);
    expect(() => decodeServerSettingsPatch({ claudeIdleCompaction: "always" })).toThrow();
  });
});

describe("ServerSettings backup worktrees", () => {
  it("keeps a folder from an older settings file in use, by the built-in rule", () => {
    const settings = decodeServerSettings({ backupWorktreesDir: "/Volumes/ExternalSSD/trees" });
    expect(settings.backupWorktreesDir).toBe("/Volumes/ExternalSSD/trees");
    expect(settings.backupWorktreesEnabled).toBe(true);
    expect(settings.backupWorktreesBelowGb).toBeNull();
  });

  it.each([1, 25, 16_384, null])("accepts %s as the free-space number", (value) => {
    const patch = { backupWorktreesBelowGb: value };
    expect(decodeServerSettingsPatch(patch).backupWorktreesBelowGb).toBe(value);
  });

  it.each([0, -1, 1.5, 16_385, "25", Number.NaN])("refuses %s instead of clamping it", (value) => {
    expect(() => decodeServerSettings({ backupWorktreesBelowGb: value })).toThrow();
    expect(() => decodeServerSettingsPatch({ backupWorktreesBelowGb: value })).toThrow();
  });
});

describe("ServerSettings attachment retention", () => {
  it("defaults to releasing finished worktrees and supports opting in to retention", () => {
    expect(decodeServerSettings({}).keepVibeWorktrees).toBe(false);
    expect(decodeServerSettingsPatch({ keepVibeWorktrees: true }).keepVibeWorktrees).toBe(true);
  });
  it("defaults disposable storage cleanup on and supports disabling it", () => {
    expect(decodeServerSettings({}).automaticStorageCleanupEnabled).toBe(true);
    expect(
      decodeServerSettingsPatch({ automaticStorageCleanupEnabled: false })
        .automaticStorageCleanupEnabled,
    ).toBe(false);
  });
  it("defaults to 48 hours and accepts a configured retention window", () => {
    expect(decodeServerSettings({}).attachmentRetentionHours).toBe(48);
    expect(
      decodeServerSettingsPatch({ attachmentRetentionHours: 168 }).attachmentRetentionHours,
    ).toBe(168);
  });

  it.each([0, 8_761, 47.5])("rejects an invalid retention window: %s", (value) => {
    expect(() => decodeServerSettings({ attachmentRetentionHours: value })).toThrow();
    expect(() => decodeServerSettingsPatch({ attachmentRetentionHours: value })).toThrow();
  });
});

describe("ClientSettings word wrap", () => {
  it("defaults word wrap on", () => {
    expect(decodeClientSettings({}).wordWrap).toBe(true);
  });

  it("ignores obsolete wrapping preferences", () => {
    const decoded = decodeClientSettings({
      chatWordWrap: false,
      diffWordWrap: false,
    });

    expect(decoded.wordWrap).toBe(true);
    expect(decoded).not.toHaveProperty("chatWordWrap");
    expect(decoded).not.toHaveProperty("diffWordWrap");
  });
});

describe("ClientSettings glass opacity", () => {
  it("defaults to a readable translucent surface", () => {
    expect(decodeClientSettings({}).glassOpacity).toBe(80);
  });

  it.each([39, 101, 72.5])("rejects an invalid glass opacity: %s", (value) => {
    expect(() => decodeClientSettings({ glassOpacity: value })).toThrow();
    expect(() => decodeClientSettingsPatch({ glassOpacity: value })).toThrow();
  });

  it.each([40, 75, 100])("accepts a glass opacity within the supported range: %s", (value) => {
    expect(decodeClientSettings({ glassOpacity: value }).glassOpacity).toBe(value);
    expect(decodeClientSettingsPatch({ glassOpacity: value }).glassOpacity).toBe(value);
  });
});

describe("ClientSettings sound cues", () => {
  it("defaults cues on at full designed volume, with the dictation mute on", () => {
    const settings = decodeClientSettings({});
    expect(settings.soundCues).toBe(true);
    expect(settings.soundCueVolume).toBe(100);
    expect(settings.pushToTalkMutesSystemAudio).toBe(true);
    expect(settings.callPhoneLine).toBe(true);
  });

  it("accepts opting each one out", () => {
    expect(decodeClientSettingsPatch({ soundCues: false }).soundCues).toBe(false);
    expect(decodeClientSettingsPatch({ callPhoneLine: false }).callPhoneLine).toBe(false);
    expect(decodeClientSettingsPatch({ soundCueVolume: 0 }).soundCueVolume).toBe(0);
    expect(
      decodeClientSettingsPatch({ pushToTalkMutesSystemAudio: false }).pushToTalkMutesSystemAudio,
    ).toBe(false);
  });

  it.each([-5, 101, 62.5])("rejects an invalid cue volume: %s", (value) => {
    expect(() => decodeClientSettings({ soundCueVolume: value })).toThrow();
    expect(() => decodeClientSettingsPatch({ soundCueVolume: value })).toThrow();
  });
});

describe("ClientSettings environment identification", () => {
  it("defaults to artwork and accepts each presentation mode", () => {
    expect(decodeClientSettings({}).environmentIdentificationMode).toBe("artwork");

    for (const mode of ["artwork", "pill", "none"] as const) {
      expect(
        decodeClientSettingsPatch({ environmentIdentificationMode: mode })
          .environmentIdentificationMode,
      ).toBe(mode);
    }
  });

  it("rejects unsupported presentation modes", () => {
    expect(() => decodeClientSettings({ environmentIdentificationMode: "badge" })).toThrow();
    expect(() => decodeClientSettingsPatch({ environmentIdentificationMode: "badge" })).toThrow();
  });
});

describe("ClientSettings sidebar v2", () => {
  it("defaults the beta off with a three-day auto-settle threshold", () => {
    const settings = decodeClientSettings({});
    expect(settings.sidebarV2Enabled).toBe(false);
    expect(settings.sidebarAutoSettleAfterDays).toBe(3);
  });

  it("treats settings written before the beta had a per-channel default as unconfigured", () => {
    // The stored blob always carries `sidebarV2Enabled`, so only the companion
    // flag can distinguish "user opted out" from "never touched it".
    expect(decodeClientSettings({ sidebarV2Enabled: false }).sidebarV2ConfiguredByUser).toBe(false);
    expect(decodeClientSettings({ sidebarV2Enabled: true }).sidebarV2ConfiguredByUser).toBe(false);
  });

  it("preserves an explicit beta choice", () => {
    const settings = decodeClientSettings({
      sidebarV2Enabled: false,
      sidebarV2ConfiguredByUser: true,
    });
    expect(settings.sidebarV2Enabled).toBe(false);
    expect(settings.sidebarV2ConfiguredByUser).toBe(true);
  });

  it("carries an explicit beta opt-out through the patch the beta toggle writes", () => {
    const patch = decodeClientSettingsPatch({
      sidebarV2Enabled: false,
      sidebarV2ConfiguredByUser: true,
    });
    expect(patch.sidebarV2Enabled).toBe(false);
    expect(patch.sidebarV2ConfiguredByUser).toBe(true);
  });

  it("allows auto-settle by inactivity to be disabled", () => {
    expect(
      decodeClientSettings({ sidebarAutoSettleAfterDays: null }).sidebarAutoSettleAfterDays,
    ).toBeNull();
  });

  it.each([-1, 0, 91])("rejects an auto-settle threshold outside 1..90: %s", (value) => {
    expect(() => decodeClientSettings({ sidebarAutoSettleAfterDays: value })).toThrow();
    expect(() => decodeClientSettingsPatch({ sidebarAutoSettleAfterDays: value })).toThrow();
  });
});

describe("ServerSettings.providerInstances (slice-2 invariant)", () => {
  it("defaults to an empty record so legacy configs without the key still decode", () => {
    expect(DEFAULT_SERVER_SETTINGS.providerInstances).toEqual({});
  });

  it("decodes a fully empty config (legacy on-disk shape) without complaint", () => {
    const decoded = decodeServerSettings({});
    expect(decoded.providerInstances).toEqual({});
    // Legacy `providers` struct is still hydrated with its per-driver defaults
    // so existing call sites keep working through the migration.
    expect(decoded.providers.codex.enabled).toBe(true);
  });

  it("decodes a multi-instance map mixing first-party and fork drivers", () => {
    const decoded = decodeServerSettings({
      providerInstances: {
        codex_personal: {
          driver: "codex",
          displayName: "Codex (personal)",
          config: { homePath: "~/.codex_personal" },
        },
        codex_work: {
          driver: "codex",
          config: { homePath: "~/.codex_work" },
        },
        ollama_local: {
          driver: "ollama",
          displayName: "Ollama (local)",
          config: { endpoint: "http://localhost:11434" },
        },
      },
    });
    const personalId = ProviderInstanceId.make("codex_personal");
    const workId = ProviderInstanceId.make("codex_work");
    const ollamaId = ProviderInstanceId.make("ollama_local");

    expect(decoded.providerInstances[personalId]?.driver).toBe("codex");
    expect(decoded.providerInstances[workId]?.config).toEqual({ homePath: "~/.codex_work" });
    // Critical: a config naming a driver this build does not know about
    // (`ollama` is not in `ProviderDriverKind`) must round-trip without loss.
    // The runtime handles "driver not installed" — the schema must not.
    expect(decoded.providerInstances[ollamaId]?.driver).toBe("ollama");
    expect(decoded.providerInstances[ollamaId]?.config).toEqual({
      endpoint: "http://localhost:11434",
    });
  });

  it("rejects instance keys that violate the slug pattern", () => {
    expect(() =>
      decodeServerSettings({
        providerInstances: { "1bad": { driver: "codex" } },
      }),
    ).toThrow();
  });

  it("decodes the generic MCP bridge command fields without interpreting argv", () => {
    const decoded = decodeMcpBridgeSettings({
      command: "  /opt/example/provider-bridge  ",
      arguments: "--profile\nwork value\n*literal*",
      workingDirectory: "  /srv/workspace  ",
    });
    expect(decoded).toMatchObject({
      command: "/opt/example/provider-bridge",
      arguments: "--profile\nwork value\n*literal*",
      workingDirectory: "/srv/workspace",
    });
  });
});

describe("ServerSettings worktree defaults", () => {
  it("defaults start-from-origin on for legacy configs", () => {
    expect(decodeServerSettings({}).newWorktreesStartFromOrigin).toBe(true);
  });

  it("accepts start-from-origin updates", () => {
    expect(
      decodeServerSettingsPatch({ newWorktreesStartFromOrigin: false }).newWorktreesStartFromOrigin,
    ).toBe(false);
  });
});

describe("ServerSettings auto-compaction threshold", () => {
  it("defaults to 80 percent for legacy settings", () => {
    expect(decodeServerSettings({}).autoCompactionThresholdPercentage).toBe(80);
  });

  it.each([50, 80, 95])("accepts a whole percentage within 50..95: %s", (value) => {
    expect(
      decodeServerSettings({ autoCompactionThresholdPercentage: value })
        .autoCompactionThresholdPercentage,
    ).toBe(value);
    expect(
      decodeServerSettingsPatch({ autoCompactionThresholdPercentage: value })
        .autoCompactionThresholdPercentage,
    ).toBe(value);
  });

  it.each([49, 96, 72.5])("rejects an invalid threshold percentage: %s", (value) => {
    expect(() => decodeServerSettings({ autoCompactionThresholdPercentage: value })).toThrow();
    expect(() => decodeServerSettingsPatch({ autoCompactionThresholdPercentage: value })).toThrow();
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it("defaults all style settings for legacy configs", () => {
    const settings = decodeServerSettings({});

    expect(settings.sourceControlWritingStyle).toEqual({
      mode: "repo_conventions",
      customInstructions: "",
      followChangeRequestTemplates: true,
    });
    expect(settings.sourceControlWriterModelSelection).toBeNull();
  });

  it("trims partial style updates", () => {
    const patch = decodeServerSettingsPatch({
      sourceControlWritingStyle: {
        mode: "custom",
        customInstructions: "  Prefer concise wording.  ",
      },
    });

    expect(patch.sourceControlWritingStyle).toEqual({
      mode: "custom",
      customInstructions: "Prefer concise wording.",
    });
  });
});

describe("ServerSettingsPatch.providerInstances", () => {
  it("drops a scoped edit when decoding with the legacy patch schema", () => {
    // Before scoped mutations, the patch contained only the whole-map field.
    const legacyFields = Struct.omit(ServerSettingsPatch.fields, ["providerInstanceChanges"]);
    const decodeLegacy = Schema.decodeUnknownSync(Schema.Struct(legacyFields));
    const scopedEdit = {
      providerInstanceChanges: { claude_2: null },
    };
    expect(decodeServerSettingsPatch(scopedEdit).providerInstanceChanges).toEqual(
      scopedEdit.providerInstanceChanges,
    );
    expect(decodeLegacy(scopedEdit)).toEqual({});
  });
  it("treats providerInstances as an optional whole-map replacement", () => {
    const patch = decodeServerSettingsPatch({});
    expect(patch.providerInstances).toBeUndefined();

    const replacement = decodeServerSettingsPatch({
      providerInstances: {
        codex_personal: { driver: "codex", config: { homePath: "~/.codex" } },
      },
    });
    expect(replacement.providerInstances).toBeDefined();
    expect(replacement.providerInstances?.[ProviderInstanceId.make("codex_personal")]?.driver).toBe(
      "codex",
    );
  });

  it("preserves a fork-defined driver entry through patch decoding", () => {
    const patch = decodeServerSettingsPatch({
      providerInstances: {
        ollama_local: {
          driver: "ollama",
          config: { endpoint: "http://localhost:11434" },
        },
      },
    });
    const ollamaId = ProviderInstanceId.make("ollama_local");
    expect(patch.providerInstances?.[ollamaId]?.driver).toBe("ollama");
  });
});

describe("ServerSettingsPatch string normalization", () => {
  it("trims string settings while decoding patches", () => {
    const patch = decodeServerSettingsPatch({
      addProjectBaseDirectory: "  ~/Development  ",
      backupWorktreesDir: "  /Volumes/ExternalSSD/solla-worktrees  ",
      textGenerationModelSelection: { model: "  gpt-5.4-mini  " },
      observability: {
        otlpTracesUrl: "  http://localhost:4318/v1/traces  ",
      },
      providers: {
        codex: {
          binaryPath: "  /opt/homebrew/bin/codex  ",
          homePath: "  ~/.codex  ",
          launchArgs: "  --strict-config --enable foo  ",
        },
      },
      providerInstances: {
        codex_personal: {
          driver: "  codex  ",
          displayName: "  Codex Personal  ",
          config: { homePath: "  ~/.codex-personal  " },
        },
      },
    });

    expect(patch.addProjectBaseDirectory).toBe("~/Development");
    expect(patch.backupWorktreesDir).toBe("/Volumes/ExternalSSD/solla-worktrees");
    expect(patch.textGenerationModelSelection?.model).toBe("gpt-5.4-mini");
    expect(patch.observability?.otlpTracesUrl).toBe("http://localhost:4318/v1/traces");
    expect(patch.providers?.codex?.binaryPath).toBe("/opt/homebrew/bin/codex");
    expect(patch.providers?.codex?.homePath).toBe("~/.codex");
    expect(patch.providers?.codex?.launchArgs).toBe("--strict-config --enable foo");
    expect(patch.providerInstances?.[ProviderInstanceId.make("codex_personal")]?.driver).toBe(
      "codex",
    );
    expect(patch.providerInstances?.[ProviderInstanceId.make("codex_personal")]?.displayName).toBe(
      "Codex Personal",
    );
    expect(patch.providerInstances?.[ProviderInstanceId.make("codex_personal")]?.config).toEqual({
      homePath: "  ~/.codex-personal  ",
    });
  });

  it("trims encoded server settings values before validation", () => {
    const defaultSettings = decodeServerSettings({});
    const encoded = encodeServerSettings({
      ...defaultSettings,
      addProjectBaseDirectory: "  ~/Development  ",
      backupWorktreesDir: "  /Volumes/ExternalSSD/solla-worktrees  ",
      providers: {
        ...defaultSettings.providers,
        codex: {
          ...defaultSettings.providers.codex,
          binaryPath: "  /opt/homebrew/bin/codex  ",
          launchArgs: "  --strict-config  ",
        },
      },
    });

    expect(encoded.addProjectBaseDirectory).toBe("~/Development");
    expect(encoded.backupWorktreesDir).toBe("/Volumes/ExternalSSD/solla-worktrees");
    expect(defaultSettings.backupWorktreesDir).toBe("");
    expect(encoded.providers?.codex?.binaryPath).toBe("/opt/homebrew/bin/codex");
    expect(encoded.providers?.codex?.launchArgs).toBe("--strict-config");
  });
});

describe("orchestrator voice provider", () => {
  it("defaults to OpenAI GPT-Live so a settings file written before the field existed still works", () => {
    const decoded = decodeOrchestratorSettings({});
    expect(decoded.provider).toBe("openai");
    expect(decoded.model).toBe("gpt-live-1");
    expect(decoded.apiKeyConfigured).toBe(false);
    expect(decoded.openAiApiKeyConfigured).toBe(false);
    expect(decoded.xaiApiKeyConfigured).toBe(false);
  });

  it("keeps a configured Grok backend", () => {
    const decoded = decodeOrchestratorSettings({
      provider: "xai",
      model: "grok-voice-latest",
      voice: "eve",
    });
    expect(decoded.provider).toBe("xai");
    expect(decoded.model).toBe("grok-voice-latest");
    expect(decoded.voice).toBe("eve");
  });

  it("decodes independent write-only credentials in a settings patch", () => {
    const decoded = decodeServerSettingsPatch({
      orchestrator: {
        openAiApiKey: "sk-openai",
        xaiApiKey: "xai-secret",
      },
    });
    expect(decoded.orchestrator).toEqual({
      openAiApiKey: "sk-openai",
      xaiApiKey: "xai-secret",
    });
  });
});

describe("orchestrator silence timeout", () => {
  it("closes the microphone after 30 seconds by default", () => {
    // A realtime session bills for streamed silence, so leaving this off by
    // default would quietly charge for an idle open microphone.
    expect(DEFAULT_UNIFIED_SETTINGS.orchestrator.autoDisableOnSilence).toBe(true);
    expect(DEFAULT_UNIFIED_SETTINGS.orchestrator.silenceTimeoutSeconds).toBe(30);
  });

  it("decodes a settings file written before the option existed", () => {
    const decoded = decodeOrchestratorSettings({});
    expect(decoded.autoDisableOnSilence).toBe(true);
    expect(decoded.silenceTimeoutSeconds).toBe(30);
  });

  it("keeps a configured timeout", () => {
    const decoded = decodeOrchestratorSettings({ silenceTimeoutSeconds: 120 });
    expect(decoded.silenceTimeoutSeconds).toBe(120);
  });

  it("rejects a timeout outside the supported range", () => {
    // Zero would mean "never", which the switch already expresses; a huge value
    // defeats the point of the feature.
    expect(() => decodeOrchestratorSettings({ silenceTimeoutSeconds: 0 })).toThrow();
    expect(() => decodeOrchestratorSettings({ silenceTimeoutSeconds: 10_000 })).toThrow();
  });
});

describe("background turn limits", () => {
  it("keeps the Shared Backend limit and unrelated preferences from older files", () => {
    expect(DEFAULT_SERVER_SETTINGS.backgroundTurnLimits).toEqual({ perProvider: 6 });
    expect(
      decodeServerSettings({ backgroundTurnLimits: { global: 20 } }).backgroundTurnLimits,
    ).toEqual({ perProvider: 6 });
    expect(
      decodeServerSettings({
        backgroundTurnLimits: { perProvider: 32, global: 1 },
        agentModeAnswers: true,
      }),
    ).toMatchObject({ backgroundTurnLimits: { perProvider: 32 }, agentModeAnswers: true });
  });

  it("rejects limits below one, fractions and numbers past the maximum", () => {
    for (const patch of [{ perProvider: 0 }, { perProvider: 1.5 }, { perProvider: 33 }]) {
      expect(() => decodeServerSettingsPatch({ backgroundTurnLimits: patch })).toThrow();
    }
    expect(
      decodeServerSettingsPatch({ backgroundTurnLimits: { global: 1 } }).backgroundTurnLimits,
    ).toEqual({});
  });
});

describe("global standing rules", () => {
  const decodeRules = Schema.decodeUnknownSync(GlobalStandingRules);

  it("defaults to an empty string and trims surrounding whitespace", () => {
    expect(DEFAULT_SERVER_SETTINGS.globalStandingRules).toBe("");
    expect(decodeServerSettings({}).globalStandingRules).toBe("");
    expect(decodeRules("  Keep tests focused.  \n")).toBe("Keep tests focused.");
    expect(
      decodeServerSettingsPatch({ globalStandingRules: "  Use targeted checks.  " })
        .globalStandingRules,
    ).toBe("Use targeted checks.");
    expect(decodeServerSettingsPatch({ globalStandingRules: "" }).globalStandingRules).toBe("");
  });

  it("enforces the 16 KiB UTF-8 byte cap cleanly", () => {
    const exactAscii = "a".repeat(MAX_GLOBAL_STANDING_RULES_BYTES);
    expect(decodeRules(exactAscii)).toBe(exactAscii);

    const overAscii = "a".repeat(MAX_GLOBAL_STANDING_RULES_BYTES + 1);
    expect(() => decodeRules(overAscii)).toThrow(/16 KiB/i);
    expect(() => decodeServerSettingsPatch({ globalStandingRules: overAscii })).toThrow(/16 KiB/i);

    // 4-byte UTF-8 emoji: 4,096 chars = 16,384 bytes (fits), 4,097 chars = 16,388 bytes (rejected).
    const exactUtf8 = "😀".repeat(MAX_GLOBAL_STANDING_RULES_BYTES / 4);
    expect(decodeRules(exactUtf8)).toBe(exactUtf8);
    expect(() => decodeRules(`${exactUtf8}a`)).toThrow(/16 KiB/i);
  });
});
