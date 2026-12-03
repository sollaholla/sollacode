import { ClaudeSettings } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES,
  probeClaudeCapabilities,
  mergeClaudeDiscoveredModels,
} from "./ClaudeProvider.ts";

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

it("isolates Claude capability probes without dropping workspace setting sources", () => {
  const abortController = new AbortController();
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController,
    environment: {
      HOME: "/home/user",
      ENABLE_CLAUDEAI_MCP_SERVERS: "true",
      FORCE_CODE_TERMINAL: "1",
    },
    cwd: "/workspace/project",
  });

  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.strictMcpConfig, true);
  assert.equal(options.cwd, "/workspace/project");
  assert.deepEqual(options.settingSources, [...CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES]);
  assert.deepEqual(options.allowedTools, []);
  assert.equal(options.persistSession, false);
  assert.equal(options.pathToClaudeCodeExecutable, "/usr/bin/claude");
  assert.equal(options.abortController, abortController);
  assert.equal(options.env?.HOME, "/home/user");
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
  assert.equal(options.env?.FORCE_CODE_TERMINAL, undefined);
  assert.equal(options.env?.CLAUDE_CODE_AUTO_CONNECT_IDE, "0");
  assert.equal(options.env?.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL, "1");
});

it.layer(NodeServices.layer)("Claude capability probe SDK boundary", (it) => {
  it.effect("serializes strict no-MCP options and still resolves account capabilities", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-probe-sdk-" });
      const executablePath = path.join(tempDir, "fake-claude.mjs");
      const invocationPath = path.join(tempDir, "invocation.json");
      const workspaceCwd = path.join(tempDir, "workspace");
      yield* fs.makeDirectory(workspaceCwd, { recursive: true });

      yield* fs.writeFileString(
        executablePath,
        [
          "#!/usr/bin/env node",
          'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
          'import { createInterface } from "node:readline";',
          "const args = process.argv.slice(2);",
          'const mcpConfigIndex = args.indexOf("--mcp-config");',
          "const rawMcpConfig = mcpConfigIndex >= 0 ? args[mcpConfigIndex + 1] : undefined;",
          "let mcpConfig;",
          "if (rawMcpConfig) {",
          '  const contents = existsSync(rawMcpConfig) ? readFileSync(rawMcpConfig, "utf8") : rawMcpConfig;',
          "  try { mcpConfig = JSON.parse(contents); } catch { mcpConfig = contents; }",
          "}",
          "writeFileSync(process.env.T3_PROBE_INVOCATION_PATH, JSON.stringify({",
          "  args,",
          "  cwd: process.cwd(),",
          "  connectorEnv: process.env.ENABLE_CLAUDEAI_MCP_SERVERS,",
          "  mcpConfig,",
          "}));",
          "const lines = createInterface({ input: process.stdin });",
          // Without this the stub outlives the test: readline holds the event
          // loop open, so when the runner exits the process is reparented to
          // init and lingers forever. Twenty-three of these had piled up over
          // two days of test runs, each holding ~8MB, long after their temp
          // directories were cleaned away.
          'lines.on("close", () => process.exit(0));',
          'process.stdin.on("error", () => process.exit(0));',
          'lines.on("line", (line) => {',
          "  const message = JSON.parse(line);",
          '  if (message.type === "user") process.exit(42);',
          '  if (message.type !== "control_request") return;',
          '  if (message.request?.subtype === "get_usage") {',
          "    process.stdout.write(JSON.stringify({",
          '      type: "control_response",',
          "      response: {",
          '        subtype: "success",',
          "        request_id: message.request_id,",
          "        response: {",
          "          session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 0, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },",
          '          subscription_type: "pro",',
          "          rate_limits_available: true,",
          '          rate_limits: { five_hour: { utilization: 21, resets_at: "2026-07-29T22:00:00.000Z" }, seven_day: { utilization: 43, resets_at: "2026-08-03T00:00:00.000Z" }, model_scoped: [{ display_name: "Fable", utilization: 67, resets_at: "2026-08-04T00:00:00.000Z" }] },',
          "          behaviors: { day: { request_count: 0, session_count: 0, characteristics: [], contributors: [] }, week: { request_count: 0, session_count: 0, characteristics: [], contributors: [] } },",
          "        },",
          "      },",
          '    }) + "\\n");',
          "    return;",
          "  }",
          '  if (message.request?.subtype !== "initialize") return;',
          "  process.stdout.write(JSON.stringify({",
          '    type: "control_response",',
          "    response: {",
          '      subtype: "success",',
          "      request_id: message.request_id,",
          "      response: {",
          '        commands: [{ name: "review", description: "Review changes", argumentHint: "[path]" }],',
          "        agents: [],",
          '        output_style: "default",',
          '        available_output_styles: ["default"],',
          '        models: [{ value: "opus", resolvedModel: "claude-opus-6", displayName: "Claude Opus 6", description: "Future release", supportsEffort: true, supportedEffortLevels: ["medium", "xhigh"], supportsFastMode: true }],',
          '        account: { email: "dev@example.com", subscriptionType: "pro", tokenSource: "oauth" },',
          "      },",
          "    },",
          '  }) + "\\n");',
          "});",
          "setInterval(() => {}, 1_000);",
          "",
        ].join("\n"),
      );
      yield* fs.chmod(executablePath, 0o755);

      const capabilities = yield* probeClaudeCapabilities(
        decodeClaudeSettings({ binaryPath: executablePath }),
        {
          ...process.env,
          T3_PROBE_INVOCATION_PATH: invocationPath,
          ENABLE_CLAUDEAI_MCP_SERVERS: "true",
        },
        workspaceCwd,
        { includeUsage: true },
      );

      assert.deepEqual(capabilities, {
        models: mergeClaudeDiscoveredModels(
          [],
          [
            {
              value: "opus",
              resolvedModel: "claude-opus-6",
              displayName: "Claude Opus 6",
              description: "Future release",
              supportsEffort: true,
              supportedEffortLevels: ["medium", "xhigh"],
              supportsFastMode: true,
            },
          ],
        ),
        email: "dev@example.com",
        subscriptionType: "pro",
        tokenSource: "oauth",
        apiKeySource: undefined,
        apiProvider: undefined,
        slashCommands: [
          {
            name: "review",
            description: "Review changes",
            input: { hint: "[path]" },
          },
        ],
        accountUsage: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: {
              utilization: 21,
              resets_at: "2026-07-29T22:00:00.000Z",
            },
            seven_day: {
              utilization: 43,
              resets_at: "2026-08-03T00:00:00.000Z",
            },
            model_scoped: [
              {
                display_name: "Fable",
                utilization: 67,
                resets_at: "2026-08-04T00:00:00.000Z",
              },
            ],
          },
        },
      });

      // @effect-diagnostics-next-line preferSchemaOverJson:off
      const invocation = JSON.parse(yield* fs.readFileString(invocationPath)) as {
        readonly args: ReadonlyArray<string>;
        readonly cwd: string;
        readonly connectorEnv: string;
        readonly mcpConfig: unknown;
      };
      assert.equal(invocation.cwd, yield* fs.realPath(workspaceCwd));
      assert.equal(invocation.connectorEnv, "false");
      assert.equal(invocation.args.includes("--strict-mcp-config"), true);
      assert.equal(invocation.args.includes("--mcp-config"), false);
      assert.equal(invocation.mcpConfig, undefined);

      assert.equal(invocation.args.includes("--setting-sources=user,project,local"), true);
    }).pipe(Effect.scoped),
  );
});

it("discovers future exact IDs without guessing capabilities or storing moving aliases", () => {
  const models = mergeClaudeDiscoveredModels(
    [],
    [
      {
        value: "default",
        resolvedModel: "claude-opus-6[1m]",
        displayName: "Claude Opus 6",
        supportsEffort: true,
        supportedEffortLevels: ["low", "xhigh", "xhigh", "invalid"],
        supportsFastMode: true,
      },
      { value: "opus[1m]", resolvedModel: "claude-opus-6[1m]", displayName: "Duplicate" },
      { value: "claude-small-7", displayName: "Small 7" },
      { value: "default" },
      { value: "opus" },
      { value: "sonnet[1m]" },
      { value: " " },
      { value: "bad\nmodel" },
      null,
      "bad",
      {},
    ],
  );
  assert.deepEqual(
    models.map((model) => model.slug),
    ["claude-opus-6[1m]", "claude-small-7"],
  );
  const caps = models[0]?.capabilities?.optionDescriptors ?? [];
  assert.equal(caps[0]?.id, "effort");
  assert.deepEqual(caps[0]?.type === "select" ? caps[0].options.map((option) => option.id) : [], [
    "low",
    "xhigh",
  ]);
  assert.equal(caps[0]?.currentValue, undefined);
  assert.equal(caps[1]?.id, "fastMode");
  assert.deepEqual(models[1]?.capabilities?.optionDescriptors, []);
});

it("merges known discovery variants once, retaining the published Opus 5.5 defaults", () => {
  const models = mergeClaudeDiscoveredModels(
    [],
    [
      { value: "default", resolvedModel: "claude-opus-5-5[1m]" },
      { value: "opus[1m]", resolvedModel: "claude-opus-5-5[1m]" },
    ],
  );
  assert.equal(models.length, 1);
  assert.equal(models[0]?.slug, "claude-opus-5-5");
  assert.equal(models[0]?.name, "Claude Opus 5.5");
  assert.equal(
    models[0]?.capabilities?.optionDescriptors?.find((option) => option.id === "effort")
      ?.currentValue,
    "medium",
  );
  assert.deepEqual(mergeClaudeDiscoveredModels(models, undefined), models);
  assert.deepEqual(mergeClaudeDiscoveredModels(models, []), models);
});
