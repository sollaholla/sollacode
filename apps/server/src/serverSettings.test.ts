import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import {
  LEGACY_ORCHESTRATOR_API_KEY_SECRET_NAME,
  ORCHESTRATOR_OPENAI_API_KEY_SECRET_NAME,
  ORCHESTRATOR_XAI_API_KEY_SECRET_NAME,
} from "./orchestrator/OrchestratorSecretNames.ts";
import * as ServerSettingsModule from "./serverSettings.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";

const decodeSettingsPatch = Schema.decodeUnknownEffect(ServerSettingsPatch);
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);
const encodeSettingsJson = Schema.encodeEffect(Schema.fromJsonString(ServerSettings));

const makeServerSettingsLayer = () =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

const makeFailingSecretStoreLayer = (cause: ServerSecretStore.SecretStoreError) =>
  Layer.succeed(
    ServerSecretStore.ServerSecretStore,
    ServerSecretStore.ServerSecretStore.of({
      get: () => Effect.fail(cause),
      set: () => Effect.void,
      create: () => Effect.void,
      getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
      remove: () => Effect.void,
    }),
  );

it.layer(NodeServices.layer)("server settings", (it) => {
  it.effect("saves a valid pair of turn limits and refuses one that contradicts itself", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const limits = service.getSettings.pipe(Effect.map((next) => next.backgroundTurnLimits));
      assert.deepEqual(yield* limits, { perProvider: 6, global: 12 });

      yield* service.updateSettings({ backgroundTurnLimits: { perProvider: 8 } });
      assert.deepEqual(yield* limits, { perProvider: 8, global: 12 });

      const before = yield* fs.readFileString(config.settingsPath);
      for (const patch of [{ global: 7 }, { perProvider: 13 }, { perProvider: 5, global: 4 }]) {
        const refused = yield* service
          .updateSettings({
            backgroundTurnLimits: patch,
            orchestrator: { openAiApiKey: "fixture-never-stored" },
          })
          .pipe(Effect.flip);
        assert.include(refused.message, "must be at least the limit per provider");
      }
      assert.deepEqual(yield* limits, { perProvider: 8, global: 12 });
      assert.strictEqual(yield* fs.readFileString(config.settingsPath), before);
      assert.isFalse((yield* service.getSettings).orchestrator.openAiApiKeyConfigured);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("keeps the backup worktrees folder through off, on and a number of its own", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const folder = "/Volumes/ExternalSSD/solla-worktrees";
      const backup = service.getSettings.pipe(
        Effect.map((next) => [
          next.backupWorktreesDir,
          next.backupWorktreesEnabled,
          next.backupWorktreesBelowGb,
        ]),
      );
      yield* service.updateSettings({ backupWorktreesDir: folder });
      assert.deepEqual(yield* backup, [folder, true, null]);
      yield* service.updateSettings({ backupWorktreesEnabled: false, backupWorktreesBelowGb: 80 });
      assert.deepEqual(yield* backup, [folder, false, 80]);
      yield* service.updateSettings({ backupWorktreesEnabled: true, backupWorktreesBelowGb: null });
      assert.deepEqual(yield* backup, [folder, true, null]);

      const settings = yield* service.getSettings;
      const shown = (showHostPaths: boolean) =>
        ServerSettingsModule.redactServerSettingsForClient(settings, { showHostPaths });
      assert.strictEqual(shown(true).backupWorktreesDir, folder);
      assert.strictEqual(shown(false).backupWorktreesDir, "");

      yield* service.updateSettings({ globalStandingRules: "Keep commits clean." });
      const withRules = yield* service.getSettings;
      assert.strictEqual(
        ServerSettingsModule.redactServerSettingsForClient(withRules, { showHostPaths: true })
          .globalStandingRules,
        "Keep commits clean.",
      );
      assert.strictEqual(
        ServerSettingsModule.redactServerSettingsForClient(withRules, { showHostPaths: false })
          .globalStandingRules,
        "",
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "saves other settings when the settings file holds a contradictory pair of limits",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          config.settingsPath,
          '{ "backgroundTurnLimits": { "perProvider": 10, "global": 4 }, "agentModeAnswers": true }',
        );
        const saved = yield* service.updateSettings({ startChatsInAgentMode: true });
        assert.isTrue(saved.agentModeAnswers);
        assert.isTrue(saved.startChatsInAgentMode);
        assert.deepEqual(saved.backgroundTurnLimits, { perProvider: 10, global: 4 });
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "keeps the previous key and removes a staged replacement when settings persistence fails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let rejectSettingsWrite = false;
        const guardedFs = {
          ...fs,
          rename: (from: string, to: string) =>
            Effect.suspend(() =>
              rejectSettingsWrite && to.endsWith("/settings.json")
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: to,
                      description: "Fixture write rejection",
                    }),
                  )
                : fs.rename(from, to),
            ),
        };
        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const config = yield* ServerConfig.ServerConfig;
          const instanceId = ProviderInstanceId.make("deepcode");
          const action = {
            action: "save",
            instanceId,
            id: "personal",
            name: "Personal",
            apiKey: "fixture-original-key",
            baseUrl: "https://api.deepseek.com",
            activate: true,
          } as const;
          yield* service.updateSettings({ providerApiKeyAccountAction: action });
          const before = yield* fs.readFileString(config.settingsPath);
          const files = yield* fs.readDirectory(config.secretsDir);
          rejectSettingsWrite = true;
          const result = yield* service
            .updateSettings({
              providerApiKeyAccountAction: { ...action, apiKey: "fixture-replacement-key" },
            })
            .pipe(Effect.result);
          assert.strictEqual(result._tag, "Failure");
          assert.strictEqual(yield* fs.readFileString(config.settingsPath), before);
          assert.deepEqual((yield* fs.readDirectory(config.secretsDir)).sort(), files.sort());
          assert.strictEqual((yield* service.getProviderApiKey(instanceId))?.apiKey, action.apiKey);
        }).pipe(
          Effect.provide(makeServerSettingsLayer()),
          Effect.provideService(FileSystem.FileSystem, guardedFs),
        );
      }),
  );

  it.effect("saves, selects, rotates and removes named API keys without exposing credentials", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const instanceId = ProviderInstanceId.make("deepcode");
      const save = (id: string, name: string, apiKey: string, activate: boolean) =>
        service.updateSettings({
          providerApiKeyAccountAction: {
            action: "save",
            instanceId,
            id,
            name,
            apiKey,
            activate,
            baseUrl: "https://api.deepseek.com",
          },
        });
      const first = yield* save("personal", "Personal", "sk-personal-1234", true);
      assert.notInclude(yield* encodeSettingsJson(first), "sk-personal");
      assert.notInclude(yield* fs.readFileString(config.settingsPath), "sk-personal");
      assert.strictEqual(
        (yield* service.getProviderApiKey(instanceId))?.apiKey,
        "sk-personal-1234",
      );
      const oldCredentialId = first.providerApiKeyAccounts?.[instanceId]?.accounts[0]?.credentialId;
      yield* save("work", "Work", "sk-work-5678", false);
      assert.strictEqual((yield* service.getProviderApiKey(instanceId))?.account.name, "Personal");
      yield* service.updateSettings({
        providerApiKeyAccountAction: { action: "select", instanceId, id: "work" },
      });
      assert.strictEqual((yield* service.getProviderApiKey(instanceId))?.apiKey, "sk-work-5678");
      const reloaded = yield* Effect.gen(function* () {
        const fresh = yield* ServerSettingsModule.ServerSettingsService;
        return yield* fresh.getProviderApiKey(instanceId);
      }).pipe(
        Effect.provide(ServerSettingsModule.layer.pipe(Layer.provide(ServerSecretStore.layer))),
      );
      assert.strictEqual(reloaded?.apiKey, "sk-work-5678");
      assert.isNull(
        yield* service.getProviderApiKey(ProviderInstanceId.make("deepcode-unrelated")),
      );
      yield* save("personal", "Personal renamed", "sk-replacement-9999", true);
      assert.strictEqual(
        yield* fs.exists(`${config.secretsDir}/provider-api-key-deepcode-${oldCredentialId}.bin`),
        false,
      );
      assert.strictEqual(
        (yield* service.getProviderApiKey(instanceId))?.apiKey,
        "sk-replacement-9999",
      );
      const renamed = yield* service.updateSettings({
        providerApiKeyAccountAction: {
          action: "save",
          instanceId,
          id: "personal",
          name: "Home",
          baseUrl: "https://api.deepseek.com",
          activate: true,
        },
      });
      assert.strictEqual(
        (yield* service.getProviderApiKey(instanceId))?.apiKey,
        "sk-replacement-9999",
      );
      assert.strictEqual(renamed.providerApiKeyAccounts?.[instanceId]?.accounts[0]?.name, "Home");
      assert.strictEqual(
        renamed.providerApiKeyAccounts?.[instanceId]?.accounts[0]?.keySuffix,
        "9999",
      );
      yield* service.updateSettings({
        providerApiKeyAccountAction: { action: "remove", instanceId, id: "personal" },
      });
      assert.isNull(yield* service.getProviderApiKey(instanceId));
      const final = yield* service.getSettings;
      assert.deepEqual(
        final.providerApiKeyAccounts?.[instanceId]?.accounts.map((item) => item.name),
        ["Work"],
      );
      assert.notInclude(
        yield* encodeSettingsJson(
          ServerSettingsModule.redactServerSettingsForClient(final, { showHostPaths: true }),
        ),
        "sk-",
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "rejects unknown accounts and endpoint changes without replacing the existing credential",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const instanceId = ProviderInstanceId.make("deepcode");
        yield* service.updateSettings({
          providerApiKeyAccountAction: {
            action: "save",
            instanceId,
            id: "one",
            name: "One",
            apiKey: "sk-original",
            activate: true,
            baseUrl: "https://api.deepseek.com",
          },
        });
        for (const action of [
          { action: "select", instanceId, id: "missing" } as const,
          {
            action: "save",
            instanceId,
            id: "one",
            name: "One",
            activate: true,
            baseUrl: "https://different.example",
          } as const,
          {
            action: "save",
            instanceId,
            id: "other",
            name: "one",
            activate: true,
            apiKey: "sk-other",
            baseUrl: "https://api.deepseek.com",
          } as const,
          {
            action: "save",
            instanceId,
            id: "other",
            name: "Other",
            activate: true,
            apiKey: "sk-other",
            baseUrl: "https://user:secret@example.com",
          } as const,
        ]) {
          const result = yield* service
            .updateSettings({ providerApiKeyAccountAction: action })
            .pipe(Effect.result);
          assert.strictEqual(result._tag, "Failure");
          assert.strictEqual((yield* service.getProviderApiKey(instanceId))?.apiKey, "sk-original");
        }
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves context when reading a provider environment secret fails", () => {
    const platformCause = PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "readFile",
      pathOrDescriptor: "provider environment secret",
      description: "Secret backend unavailable.",
    });
    const cause = new ServerSecretStore.SecretStoreReadError({
      resource: "provider environment secret",
      cause: platformCause,
    });
    const configLayer = Layer.fresh(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "t3code-server-settings-secret-failure-test-",
      }),
    );
    const settingsLayer = ServerSettingsModule.layer.pipe(
      Layer.provide(makeFailingSecretStoreLayer(cause)),
      Layer.provideMerge(configLayer),
    );

    return Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"OPENROUTER_API_KEY","value":"","sensitive":true,"valueRedacted":true}],"config":{}}}}',
      );

      const error = yield* Effect.flip(serverSettings.getSettings);

      assert.deepInclude(error, {
        _tag: "ServerSettingsError",
        operation: "read-secret",
        providerInstanceId: "codex_personal",
        environmentVariable: "OPENROUTER_API_KEY",
      });
      assert.strictEqual(error.cause, cause);
      assert.notInclude(error.message, cause.message);
    }).pipe(Effect.provide(settingsLayer));
  });

  it.effect("decodes nested settings patches", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* decodeSettingsPatch({ providers: { codex: { binaryPath: "/tmp/codex" } } }),
        {
          providers: { codex: { binaryPath: "/tmp/codex" } },
        },
      );

      assert.deepEqual(
        yield* decodeSettingsPatch({
          textGenerationModelSelection: {
            options: [{ id: "fastMode", value: false }],
          },
        }),
        {
          textGenerationModelSelection: {
            options: [{ id: "fastMode", value: false }],
          },
        },
      );
    }),
  );

  it.effect(
    "decodes legacy object-shaped textGenerationModelSelection.options from settings.json",
    () =>
      Effect.gen(function* () {
        const decoded = yield* decodeServerSettings({
          textGenerationModelSelection: {
            provider: ProviderDriverKind.make("codex"),
            model: "gpt-5.4-mini",
            options: { reasoningEffort: "low" },
          },
        });

        assert.deepEqual(decoded.textGenerationModelSelection, {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
          options: [{ id: "reasoningEffort", value: "low" }],
        });
      }),
  );

  it.effect("deep merges nested settings updates without dropping siblings", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "/usr/local/bin/codex",
            homePath: "/Users/julius/.codex",
          },
          claudeAgent: {
            binaryPath: "/usr/local/bin/claude",
            customModels: ["claude-custom"],
          },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "/opt/homebrew/bin/codex",
          },
        },
        textGenerationModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      });

      assert.deepEqual(next.providers.codex, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/codex",
        homePath: "/Users/julius/.codex",
        shadowHomePath: "",
        launchArgs: "",
        resetFeedEnabled: false,
        resetFeedHandle: "thsottiaux",
        customModels: [],
      });
      assert.deepEqual(next.providers.claudeAgent, {
        enabled: true,
        binaryPath: "/usr/local/bin/claude",
        homePath: "",
        shadowHomePath: "",
        customModels: ["claude-custom"],
        launchArgs: "",
      });
      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(
          ProviderInstanceId.make("codex"),
          DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: false },
          ],
        ),
      );
    }).pipe(
      Effect.provide(makeServerSettingsLayer()),
      Effect.provideService(HostProcessEnvironment, {}),
    ),
  );

  it.effect("stores OpenAI and Grok Voice API keys independently", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;

      const openAiOnly = yield* serverSettings.updateSettings({
        orchestrator: { openAiApiKey: "sk-openai-only" },
      });
      assert.strictEqual(openAiOnly.orchestrator.openAiApiKeyConfigured, true);
      assert.strictEqual(openAiOnly.orchestrator.xaiApiKeyConfigured, false);
      assert.strictEqual(openAiOnly.orchestrator.apiKeyConfigured, true);

      const both = yield* serverSettings.updateSettings({
        orchestrator: { xaiApiKey: "xai-grok-only" },
      });
      assert.strictEqual(both.orchestrator.openAiApiKeyConfigured, true);
      assert.strictEqual(both.orchestrator.xaiApiKeyConfigured, true);

      const switched = yield* serverSettings.updateSettings({
        orchestrator: { provider: "xai" },
      });
      assert.strictEqual(switched.orchestrator.apiKeyConfigured, true);

      const openAiSecret = yield* fileSystem.readFile(
        `${serverConfig.secretsDir}/${ORCHESTRATOR_OPENAI_API_KEY_SECRET_NAME}.bin`,
      );
      const xaiSecret = yield* fileSystem.readFile(
        `${serverConfig.secretsDir}/${ORCHESTRATOR_XAI_API_KEY_SECRET_NAME}.bin`,
      );
      assert.strictEqual(new TextDecoder().decode(openAiSecret), "sk-openai-only");
      assert.strictEqual(new TextDecoder().decode(xaiSecret), "xai-grok-only");

      const xaiOnly = yield* serverSettings.updateSettings({
        orchestrator: { openAiApiKey: "" },
      });
      assert.strictEqual(xaiOnly.orchestrator.openAiApiKeyConfigured, false);
      assert.strictEqual(xaiOnly.orchestrator.xaiApiKeyConfigured, true);
      assert.strictEqual(xaiOnly.orchestrator.apiKeyConfigured, true);

      const rawSettings = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(rawSettings, "sk-openai-only");
      assert.notInclude(rawSettings, "xai-grok-only");
    }).pipe(
      Effect.provide(makeServerSettingsLayer()),
      Effect.provideService(HostProcessEnvironment, {}),
    ),
  );

  it.effect("reads voice key presence from disk once, until a settings write changes a key", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;

      const before = yield* serverSettings.getSettings;
      assert.strictEqual(before.orchestrator.openAiApiKeyConfigured, false);

      // Keys only change through settings writes; a file appearing behind the
      // service's back is not re-read on every settings read.
      yield* fileSystem.writeFile(
        `${serverConfig.secretsDir}/${ORCHESTRATOR_OPENAI_API_KEY_SECRET_NAME}.bin`,
        new TextEncoder().encode("sk-outside"),
      );
      const remembered = yield* serverSettings.getSettings;
      assert.strictEqual(remembered.orchestrator.openAiApiKeyConfigured, false);

      yield* serverSettings.updateSettings({ orchestrator: { xaiApiKey: "xai-key" } });
      const after = yield* serverSettings.getSettings;
      assert.strictEqual(after.orchestrator.openAiApiKeyConfigured, true);
      assert.strictEqual(after.orchestrator.xaiApiKeyConfigured, true);
    }).pipe(
      Effect.provide(makeServerSettingsLayer()),
      Effect.provideService(HostProcessEnvironment, {}),
    ),
  );

  it.effect("migrates the legacy shared voice key to the selected provider", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const legacySecretPath = `${serverConfig.secretsDir}/${LEGACY_ORCHESTRATOR_API_KEY_SECRET_NAME}.bin`;
      const xaiSecretPath = `${serverConfig.secretsDir}/${ORCHESTRATOR_XAI_API_KEY_SECRET_NAME}.bin`;

      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        '{"orchestrator":{"provider":"xai"}}',
      );
      yield* fileSystem.writeFile(legacySecretPath, new TextEncoder().encode("legacy-xai-key"));

      yield* serverSettings.start;

      const settings = yield* serverSettings.getSettings;
      assert.strictEqual(settings.orchestrator.openAiApiKeyConfigured, false);
      assert.strictEqual(settings.orchestrator.xaiApiKeyConfigured, true);
      assert.strictEqual(settings.orchestrator.apiKeyConfigured, true);
      assert.strictEqual(
        new TextDecoder().decode(yield* fileSystem.readFile(xaiSecretPath)),
        "legacy-xai-key",
      );
      assert.strictEqual(yield* fileSystem.exists(legacySecretPath), false);
    }).pipe(
      Effect.provide(makeServerSettingsLayer()),
      Effect.provideService(HostProcessEnvironment, {}),
    ),
  );

  it.effect("buffers changes after a subscription is acquired but before it is consumed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const changes = yield* serverSettings.subscribeChanges;

        yield* serverSettings.updateSettings({
          providers: {
            codex: {
              binaryPath: "/usr/local/bin/codex-next",
            },
          },
        });

        const firstChange = yield* changes.pipe(Stream.runHead, Effect.timeout("1 second"));
        assert.equal(
          Option.getOrUndefined(firstChange)?.providers.codex.binaryPath,
          "/usr/local/bin/codex-next",
        );
      }),
    ).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves model when switching providers via textGenerationModelSelection", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      // Start with Claude text generation selection
      yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
          options: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-sonnet-4-6",
            [{ id: "effort", value: "high" }],
          ).options!,
        },
      });

      // Switch to Codex — the stale Claude "effort" in options must not
      // cause the update to lose the selected model.
      const next = yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "reasoningEffort", value: "high" },
          ]).options!,
        },
      });

      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
          { id: "reasoningEffort", value: "high" },
        ]),
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves custom provider instance text generation selections", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("claude_openrouter")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: { customModels: ["openai/gpt-5.5"] },
          },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claude_openrouter"),
          model: "openai/gpt-5.5",
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId: ProviderInstanceId.make("claude_openrouter"),
        model: "openai/gpt-5.5",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "uses explicit provider instance enabled state over legacy provider enabled state",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const instanceId = ProviderInstanceId.make("claude_openrouter");

        const next = yield* serverSettings.updateSettings({
          providers: {
            claudeAgent: {
              enabled: false,
            },
          },
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: { customModels: ["openai/gpt-5.5"] },
            },
          },
          textGenerationModelSelection: {
            instanceId,
            model: "openai/gpt-5.5",
          },
        });

        assert.deepEqual(next.textGenerationModelSelection, {
          instanceId,
          model: "openai/gpt-5.5",
        });
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("preserves enabled text generation selections for non-built-in drivers", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const instanceId = ProviderInstanceId.make("openrouter_text");

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("openrouter"),
            enabled: true,
            config: { customModels: ["openai/gpt-5.5"] },
          },
        },
        textGenerationModelSelection: {
          instanceId,
          model: "openai/gpt-5.5",
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId,
        model: "openai/gpt-5.5",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "preserves the source control writer selection when its provider instance is disabled",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const instanceId = ProviderInstanceId.make("codex_writer");
        const sourceControlWriterModelSelection = {
          instanceId,
          model: "gpt-5.4-mini",
        };

        yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
          },
          sourceControlWriterModelSelection,
        });

        const next = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: false,
              config: {},
            },
          },
        });

        assert.deepEqual(next.sourceControlWriterModelSelection, sourceControlWriterModelSelection);
        assert.deepEqual(
          ServerSettingsModule.resolveSourceControlWriterModelSelection(next),
          next.textGenerationModelSelection,
        );
        assert.deepEqual(
          (yield* serverSettings.getSettings).sourceControlWriterModelSelection,
          sourceControlWriterModelSelection,
        );

        const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
        assert.deepEqual(
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          JSON.parse(raw).sourceControlWriterModelSelection,
          sourceControlWriterModelSelection,
        );

        const restored = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
          },
        });
        assert.deepEqual(
          ServerSettingsModule.resolveSourceControlWriterModelSelection(restored),
          sourceControlWriterModelSelection,
        );
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("drops stale text generation options when resetting model selection", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId,
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
        },
      });

      assert.deepEqual(next.textGenerationModelSelection, {
        instanceId: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId,
        model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("allocates concurrent Claude accounts without overwriting other instance edits", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const codex = ProviderInstanceId.make("codex");
      const codexConfig = { driver: ProviderDriverKind.make("codex"), displayName: "Codex Work" };

      const [first, , second] = yield* Effect.all(
        [
          service.createClaudeAccount,
          service.updateSettings({ providerInstanceChanges: { [codex]: codexConfig } }),
          service.createClaudeAccount,
        ],
        { concurrency: "unbounded" },
      );
      assert.notEqual(first.instanceId, second.instanceId);
      const saved = yield* service.getSettings;
      const accounts = [
        saved.providerInstances[first.instanceId]!,
        saved.providerInstances[second.instanceId]!,
      ];
      assert.deepEqual(accounts.map((account) => account.displayName).sort(), [
        "Claude 2",
        "Claude 3",
      ]);
      assert.notDeepEqual(accounts[0]?.config, accounts[1]?.config);
      assert.deepEqual(saved.providerInstances[codex], codexConfig);

      const removed = yield* service.updateSettings({
        providerInstanceChanges: { [first.instanceId]: null },
      });
      assert.isUndefined(removed.providerInstances[first.instanceId]);
      assert.deepEqual(removed.providerInstances[second.instanceId], accounts[1]);
      assert.deepEqual(removed.providerInstances[codex], codexConfig);
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("replaces provider instance maps when clearing optional fields", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const codexId = ProviderInstanceId.make("codex");

      yield* serverSettings.updateSettings({
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            accentColor: "#7c3aed",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      });

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      });

      assert.deepEqual(next.providerInstances[codexId], {
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex Work",
        enabled: true,
        config: { homePath: "~/.codex" },
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("trims provider path settings when updates are applied", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "  /opt/homebrew/bin/codex  ",
            homePath: "   ",
          },
          claudeAgent: {
            binaryPath: "  /opt/homebrew/bin/claude  ",
          },
          opencode: {
            binaryPath: "  /opt/homebrew/bin/opencode  ",
            serverUrl: "  http://127.0.0.1:4096  ",
            serverPassword: "  secret-password  ",
          },
        },
      });

      assert.deepEqual(next.providers.codex, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/codex",
        homePath: "",
        shadowHomePath: "",
        launchArgs: "",
        resetFeedEnabled: false,
        resetFeedHandle: "thsottiaux",
        customModels: [],
      });
      assert.deepEqual(next.providers.claudeAgent, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/claude",
        homePath: "",
        shadowHomePath: "",
        customModels: [],
        launchArgs: "",
      });
      assert.deepEqual(next.providers.opencode, {
        enabled: true,
        binaryPath: "/opt/homebrew/bin/opencode",
        serverUrl: "http://127.0.0.1:4096",
        serverPassword: "secret-password",
        customModels: [],
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("trims observability settings when updates are applied", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        addProjectBaseDirectory: "  ~/Development  ",
        observability: {
          otlpTracesUrl: "  http://localhost:4318/v1/traces  ",
          otlpMetricsUrl: "  http://localhost:4318/v1/metrics  ",
        },
      });

      assert.equal(next.addProjectBaseDirectory, "~/Development");
      assert.deepEqual(next.observability, {
        otlpTracesUrl: "http://localhost:4318/v1/traces",
        otlpMetricsUrl: "http://localhost:4318/v1/metrics",
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("defaults blank binary paths to provider executables", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providers: {
          codex: {
            binaryPath: "   ",
          },
          claudeAgent: {
            binaryPath: "",
          },
        },
      });

      assert.equal(next.providers.codex.binaryPath, "codex");
      assert.equal(next.providers.claudeAgent.binaryPath, "claude");
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("writes only non-default server settings to disk", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const next = yield* serverSettings.updateSettings({
        addProjectBaseDirectory: "~/Development",
        observability: {
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        },
        providers: {
          codex: {
            binaryPath: "/opt/homebrew/bin/codex",
          },
          opencode: {
            serverUrl: "http://127.0.0.1:4096",
            serverPassword: "secret-password",
          },
        },
        automaticGitFetchInterval: Duration.seconds(10),
      });

      assert.equal(next.providers.codex.binaryPath, "/opt/homebrew/bin/codex");

      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      assert.deepEqual(JSON.parse(raw), {
        addProjectBaseDirectory: "~/Development",
        observability: {
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        },
        providers: {
          codex: {
            binaryPath: "/opt/homebrew/bin/codex",
          },
          opencode: {
            serverUrl: "http://127.0.0.1:4096",
            serverPassword: "secret-password",
          },
        },
        backgroundActivity: {
          schemaVersion: 1,
          profile: "custom",
          baseProfile: "balanced",
          overrides: {
            automaticGitFetchInterval: 10_000,
          },
        },
        automaticGitFetchInterval: 10_000,
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("loads a settings file that still has the retired Spark fields", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        JSON.stringify({
          addProjectBaseDirectory: "~/Development",
          sparkSummariesEnabled: false,
          sparkSummaryModelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
          sparkSummaryMaxChars: 200,
        }),
      );
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.start;
      // A file that fails to decode falls back to defaults, so a kept value is the proof.
      const loaded = yield* serverSettings.getSettings;
      assert.equal(loaded.addProjectBaseDirectory, "~/Development");
      assert.notProperty(loaded, "sparkSummariesEnabled");

      // The next save keeps the person's settings and drops the retired fields.
      yield* serverSettings.updateSettings({ startChatsInAgentMode: true });
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      assert.deepEqual(JSON.parse(raw), {
        addProjectBaseDirectory: "~/Development",
        startChatsInAgentMode: true,
      });
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect("keeps the inline value on disk when secret migration fails", () => {
    const cause = new ServerSecretStore.SecretStorePersistError({
      resource: "provider environment secret",
      cause: new Error("Secret storage unavailable"),
    });
    const secretLayer = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
        ...store,
        set: () => Effect.fail(cause),
      })),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const settingsLayer = ServerSettingsModule.layer.pipe(
      Layer.provide(secretLayer),
      Layer.provideMerge(Layer.fresh(SqlitePersistenceMemory)),
      Layer.provideMerge(
        Layer.fresh(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "t3code-inline-secret-failure-test-",
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const original =
        '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true}],"config":{}}}}';
      yield* fs.writeFileString(config.settingsPath, original);
      const error = yield* Effect.flip(
        service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [{ name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true }],
              config: {},
            },
          },
        }),
      );
      assert.equal(error.operation, "write-secret");
      assert.strictEqual(error.cause, cause);
      assert.equal(yield* fs.readFileString(config.settingsPath), original);
      const settings = yield* service.getSettings;
      assert.equal(
        settings.providerInstances[instanceId]?.environment?.[0]?.value,
        "inline-test-token",
      );
    }).pipe(Effect.provide(settingsLayer));
  });

  for (const { label, variable, expected, duplicate } of [
    {
      label: "preserves an inline secret on a redacted settings save",
      variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
      expected: "inline-test-token",
    },
    {
      label: "preserves the effective last inline secret when names are duplicated",
      variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
      expected: "last-inline-test-token",
      duplicate: true,
    },
    {
      label: "replaces an inline secret with an explicit value",
      variable: { name: "API_TOKEN", value: "replacement-test-token", sensitive: true },
      expected: "replacement-test-token",
    },
    {
      label: "clears an inline secret with an explicit empty value",
      variable: { name: "API_TOKEN", value: "", sensitive: true },
      expected: "",
    },
  ]) {
    it.effect(label, () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("codex_personal");
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.writeFileString(
          serverConfig.settingsPath,
          duplicate
            ? '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true},{"name":"API_TOKEN","value":"last-inline-test-token","sensitive":true}],"config":{}}}}'
            : '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true}],"config":{}}}}',
        );
        const initial = yield* serverSettings.getSettings;
        assert.equal(
          initial.providerInstances[instanceId]?.environment?.[0]?.value,
          "inline-test-token",
        );

        const next = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              displayName: "Renamed provider",
              environment: duplicate ? [variable, variable] : [variable],
              config: {},
            },
          },
        });
        assert.equal(next.providerInstances[instanceId]?.environment?.[0]?.value, expected);
        const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
        assert.notInclude(raw, "inline-test-token");
        assert.notInclude(raw, "replacement-test-token");

        const reloaded = yield* Effect.gen(function* () {
          const fresh = yield* ServerSettingsModule.ServerSettingsService;
          return yield* fresh.getSettings;
        }).pipe(
          Effect.provide(
            Layer.fresh(ServerSettingsModule.layer).pipe(Layer.provide(ServerSecretStore.layer)),
          ),
        );
        assert.equal(reloaded.providerInstances[instanceId]?.environment?.[0]?.value, expected);
      }).pipe(Effect.provide(makeServerSettingsLayer())),
    );
  }

  it.effect("stores sensitive provider instance environment values outside settings.json", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const instanceId = ProviderInstanceId.make("codex_personal");

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              { name: "OPENROUTER_API_KEY", value: "sk-or-secret", sensitive: true },
              { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
            ],
            config: {},
          },
        },
      });

      assert.deepEqual(next.providerInstances[instanceId]?.environment, [
        {
          name: "OPENROUTER_API_KEY",
          value: "sk-or-secret",
          sensitive: true,
          valueRedacted: true,
        },
        { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
      ]);

      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "sk-or-secret");
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      assert.deepEqual(JSON.parse(raw).providerInstances.codex_personal.environment, [
        {
          name: "OPENROUTER_API_KEY",
          value: "",
          sensitive: true,
          valueRedacted: true,
        },
        { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
      ]);

      const roundTripped = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Personal",
            environment: [
              { name: "OPENROUTER_API_KEY", value: "", sensitive: true, valueRedacted: true },
              { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
            ],
            config: {},
          },
        },
      });

      assert.equal(
        roundTripped.providerInstances[instanceId]?.environment?.[0]?.value,
        "sk-or-secret",
      );
    }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "redacts OpenCode serverPassword in client snapshots while preserving it across unrelated config edits",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const instanceId = ProviderInstanceId.make("opencode_remote");

        const saved = yield* serverSettings.updateSettings({
          providers: {
            opencode: {
              serverUrl: "http://127.0.0.1:4096",
              serverPassword: "top-secret-legacy-pw",
            },
          },
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("opencode"),
              config: {
                serverUrl: "http://127.0.0.1:4096",
                serverPassword: "top-secret-instance-pw",
              },
            },
          },
        });

        assert.equal(saved.providers.opencode.serverPassword, "top-secret-legacy-pw");
        assert.deepEqual(saved.providerInstances[instanceId]?.config, {
          serverUrl: "http://127.0.0.1:4096",
          serverPassword: "top-secret-instance-pw",
        });

        const clientView = ServerSettingsModule.redactServerSettingsForClient(saved, {
          showHostPaths: true,
        });
        assert.equal(clientView.providers.opencode.serverPassword, "");
        assert.deepEqual(clientView.providerInstances[instanceId]?.config, {
          serverUrl: "http://127.0.0.1:4096",
          serverPassword: "",
          serverPasswordRedacted: true,
        });

        // Editing serverUrl while sending back the redacted marker must keep the stored password.
        const updatedUrl = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("opencode"),
              config: {
                serverUrl: "http://127.0.0.1:4097",
                serverPassword: "",
                serverPasswordRedacted: true,
              },
            },
          },
        });
        assert.deepEqual(updatedUrl.providerInstances[instanceId]?.config, {
          serverUrl: "http://127.0.0.1:4097",
          serverPassword: "top-secret-instance-pw",
        });

        // Explicitly clearing the marker removes the password.
        const cleared = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("opencode"),
              config: {
                serverUrl: "http://127.0.0.1:4097",
              },
            },
          },
        });
        assert.deepEqual(cleared.providerInstances[instanceId]?.config, {
          serverUrl: "http://127.0.0.1:4097",
        });
      }).pipe(Effect.provide(makeServerSettingsLayer())),
  );

  it.effect(
    "deletes providerApiKeyAccounts and underlying secrets when an instance is removed",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        const instanceId = ProviderInstanceId.make("deepcode_work");

        yield* serverSettings.updateSettings({
          providerInstanceChanges: {
            [instanceId]: {
              driver: ProviderDriverKind.make("deepcode"),
              displayName: "Deep Code Work",
            },
          },
        });
        const withAccount = yield* serverSettings.updateSettings({
          providerApiKeyAccountAction: {
            action: "save",
            instanceId,
            id: "work-key",
            name: "Work",
            baseUrl: "https://api.example.com/v1",
            apiKey: "sk-deepcode-secret-value",
            activate: true,
          },
        });
        const credentialId =
          withAccount.providerApiKeyAccounts?.[instanceId]?.accounts[0]?.credentialId;
        assert.isDefined(credentialId);
        const secretKey = `provider-api-key-${instanceId}-${credentialId}`;
        assert.isTrue(Option.isSome(yield* secretStore.get(secretKey)));

        const afterRemove = yield* serverSettings.updateSettings({
          providerInstanceChanges: {
            [instanceId]: null,
          },
        });
        assert.isUndefined(afterRemove.providerInstances[instanceId]);
        assert.isUndefined(afterRemove.providerApiKeyAccounts?.[instanceId]);
        assert.isTrue(Option.isNone(yield* secretStore.get(secretKey)));

        // Recreating the same instanceId must not inherit old API keys.
        yield* serverSettings.updateSettings({
          providerInstanceChanges: {
            [instanceId]: {
              driver: ProviderDriverKind.make("deepcode"),
              displayName: "Deep Code Work",
            },
          },
        });
        assert.isNull(yield* serverSettings.getProviderApiKey(instanceId));
      }).pipe(
        Effect.provide(
          ServerSettingsModule.layer.pipe(
            Layer.provideMerge(ServerSecretStore.layer),
            Layer.provideMerge(
              Layer.fresh(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-settings-remove-api-key-",
                }),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "persists chatMode and sharedBackend settings to disk and decodes legacy settings.json defaults",
    () =>
      Effect.gen(function* () {
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const freshSettingsLayer = () =>
          ServerSettingsModule.layer.pipe(Layer.provide(ServerSecretStore.layer));

        // Legacy settings.json without chatMode or sharedBackend must decode safely.
        yield* fs.makeDirectory(pathService.dirname(settingsPath), { recursive: true });
        yield* fs.writeFileString(settingsPath, '{"enableAssistantStreaming":true}');

        const legacyLoaded = yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          return yield* service.getSettings;
        }).pipe(Effect.provide(freshSettingsLayer()));
        assert.strictEqual(legacyLoaded.enableAssistantStreaming, true);
        assert.strictEqual(legacyLoaded.chatMode, "standard");
        assert.strictEqual(legacyLoaded.sharedBackend.maxActiveThreads, 4);
        assert.strictEqual(legacyLoaded.sharedBackend.maxSubagents, 0);
        assert.deepEqual(legacyLoaded.sharedBackend.instances, {});

        const agyId = ProviderInstanceId.make("antigravity");
        const sharedChoice = {
          instanceId: agyId,
          model: "example",
          options: [{ id: "effort", value: "high" }],
        };
        yield* fs.writeFileString(
          settingsPath,
          `{
          "chatMode":"shared-backend",
          "sharedBackend":{
            "maxActiveThreads":5,
            "defaultInstanceId":"antigravity",
            "contextRotationTokens":75000,
            "instances":{"antigravity":{
              "modelSelection":{"instanceId":"antigravity","model":"legacy"},
              "maxActiveThreads":3
            }}
          }
        }`,
        );
        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const upgraded = yield* service.getSettings;
          assert.strictEqual(upgraded.chatMode, "shared-backend");
          assert.deepEqual(upgraded.sharedBackend, {
            maxActiveThreads: 5,
            maxSubagents: 0,
            instances: { [agyId]: { maxActiveThreads: 3 } },
          });
          yield* service.updateSettings({
            chatMode: "shared-backend",
            sharedBackend: {
              maxActiveThreads: 6,
              maxSubagents: 4,
              providerSelections: { [ProviderDriverKind.make("antigravity")]: sharedChoice },
              instances: {
                [agyId]: {
                  maxActiveThreads: 8,
                },
              },
            },
          });
        }).pipe(Effect.provide(freshSettingsLayer()));

        const reloaded = yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          return yield* service.getSettings;
        }).pipe(Effect.provide(freshSettingsLayer()));
        assert.strictEqual(reloaded.chatMode, "shared-backend");
        assert.strictEqual(reloaded.sharedBackend.maxActiveThreads, 6);
        assert.strictEqual(reloaded.sharedBackend.maxSubagents, 4);
        assert.deepEqual(
          reloaded.sharedBackend.providerSelections?.[ProviderDriverKind.make("antigravity")],
          sharedChoice,
        );
        assert.deepEqual(reloaded.sharedBackend.instances[agyId], {
          maxActiveThreads: 8,
        });
      }).pipe(
        Effect.provide(
          Layer.fresh(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-settings-shared-backend-",
            }),
          ),
        ),
      ),
  );
});
