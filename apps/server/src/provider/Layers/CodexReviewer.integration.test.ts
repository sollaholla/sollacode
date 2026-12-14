// @effect-diagnostics nodeBuiltinImport:off - Local HTTP fixtures for the installed Codex app server.
import * as NodeURL from "node:url";
import * as shell from "@t3tools/shared/shell";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { VibeSubmitReviewInput } from "../../mcp/toolkits/vibe/types.ts";
import { reviewerTools } from "../../vibe/reviewerPolicy.ts";
import { makeCodexSessionRuntime } from "./CodexSessionRuntime.ts";
import {
  reviewerCatalogIntact,
  writeReviewerModelCatalog,
} from "./codexAdapter/reviewerModelCatalog.ts";
import * as protocol from "./codexSessionRuntime/protocolParams.ts";
import * as isolation from "./codexSessionRuntime/reviewerIsolation.ts";
import { reviewerAppServerArgs } from "./codexSessionRuntime/reviewerIsolation.ts";

const decodeCursor = Schema.decodeUnknownEffect(Schema.Struct({ threadId: Schema.String }));
interface ToolSpec {
  readonly type?: string;
  readonly name?: string;
  readonly description?: string;
  readonly tools?: ReadonlyArray<ToolSpec>;
}
const ToolSpec: Schema.Codec<ToolSpec> = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  tools: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<ToolSpec> => ToolSpec))),
});
const InputItem = Schema.Struct({
  type: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  call_id: Schema.optional(Schema.String),
  output: Schema.optional(Schema.Unknown),
  tools: Schema.optional(Schema.Array(ToolSpec)),
});
const decodeRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
      method: Schema.optional(Schema.String),
      params: Schema.optional(
        Schema.Struct({
          arguments: Schema.optional(Schema.Unknown),
          protocolVersion: Schema.optional(Schema.String),
          name: Schema.optional(Schema.String),
        }),
      ),
      tools: Schema.optional(Schema.Array(ToolSpec)),
      input: Schema.optional(Schema.Array(InputItem)),
    }),
  ),
);
const ExecResult = Schema.fromJsonString(
  Schema.Struct({
    names: Schema.Array(Schema.String),
    listed: Schema.Unknown,
    graded: Schema.Unknown,
  }),
);
const decodeExecResult = Schema.decodeUnknownSync(ExecResult);
const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);

const grade = {
  summary: "Background verification blocked",
  grades: [
    {
      discipline: "Testing",
      grade: "C",
      findings: "Required logs unavailable after access denial.",
    },
  ],
} satisfies VibeSubmitReviewInput;
const decodeGrade = Schema.decodeUnknownSync(VibeSubmitReviewInput);

// T3_TEST_CODEX_MODELS_CACHE and T3_TEST_CODEX_MODEL rerun this against a real
// Codex catalog cache and one of its models instead of the fixture entry.
const realCache = process.env.T3_TEST_CODEX_MODELS_CACHE;
const MODEL = (realCache && process.env.T3_TEST_CODEX_MODEL) || "example-code-model";
// Shaped like a current Codex catalog entry: code-mode only, with the fields
// that add delegation, async messaging, clock and patch tools to any session.
const cachedModel = {
  slug: MODEL,
  display_name: "Example",
  description: "Fixture model",
  default_reasoning_level: "medium",
  supported_reasoning_levels: [{ effort: "medium", description: "Medium" }],
  shell_type: "unified_exec",
  visibility: "list",
  supported_in_api: true,
  priority: 1,
  input_modalities: ["text"],
  context_window: 200000,
  max_context_window: 200000,
  effective_context_window_percent: 95,
  truncation_policy: { mode: "tokens", limit: 10000 },
  default_verbosity: "low",
  support_verbosity: true,
  default_reasoning_summary: "none",
  tool_mode: "code_mode_only",
  use_responses_lite: true,
  supports_reasoning_effort_updates: true,
  include_skills_usage_instructions: true,
  include_plugin_usage_instructions: true,
  include_apps_usage_instructions: true,
  experimental_supported_tools: [
    "request_user_input_async",
    "send_message_to_user_async",
    "clock",
    "multi_agent_v2_in_code_mode",
  ],
  multi_agent_version: "v2",
  apply_patch_tool_type: "freeform",
  supports_search_tool: true,
  model_messages: { instructions_template: "You review one fixture item." },
};

// Runs inside Codex's code-mode isolate: every call goes through the real
// `exec` wrapper, Codex's tool approval and the Solla elicitation handler.
const reviewScript = [
  "const names = ALL_TOOLS.map((tool) => tool.name).sort();",
  'const listed = await tools.mcp__t3_code__thread_artifact({ action: "list" });',
  `const graded = await tools.mcp__t3_code__vibe_submit_review(${encodeJson(grade)});`,
  "text(JSON.stringify({ names, listed, graded }));",
].join("\n");

function modelResponse(index: number, item: Record<string, unknown>) {
  const id = "resp_" + index;
  return [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", item },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { id, status: "completed", output: [item] } },
  ]
    .map((event) => "data: " + encodeJson(event) + "\n\n")
    .join("");
}

/** Every tool a request offers: top-level, namespaced, and declared inside `exec`. */
function toolSurface(tools: ReadonlyArray<ToolSpec>, prefix = ""): string[] {
  return tools.flatMap((tool) => {
    const name = tool.name ?? tool.type ?? "?";
    if (tool.tools) return toolSurface(tool.tools, name + ".");
    const nested =
      name === "exec"
        ? [...(tool.description ?? "").matchAll(/^### `([^`]+)`/gmu)].map((m) => "exec>" + m[1])
        : [];
    return [prefix + name, ...nested];
  });
}

/** The script's own `text(...)` output: the last part, after Codex's status header. */
function execText(output: unknown): string {
  if (typeof output === "string") return output;
  if (!Array.isArray(output)) return "";
  const last: unknown = output.at(-1);
  return last && typeof last === "object" && "text" in last && typeof last.text === "string"
    ? last.text
    : "";
}

// Set T3_TEST_CODEX_BINARY to the installed executable. No provider login,
// external model requests or desktop tools are used.
const binaryPath = process.env.T3_TEST_CODEX_BINARY;
it.skipIf(!binaryPath)(
  "starts and resumes a real code-mode Codex reviewer with only the review tools and submits through exec",
  async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(process.cwd(), ".review-test-"));
    // Production runs a review's Codex in an empty Solla-owned directory.
    const reviewCwd = await NodeFSP.mkdtemp(NodePath.join(process.cwd(), ".review-cwd-"));
    const catalogDir = reviewCwd + "-models";
    const tmp = NodePath.join(home, "tmp");
    let incomplete = false;
    const calls: VibeSubmitReviewInput[] = [];
    const listings: unknown[] = [];
    const surfaces: string[][] = [];
    const nestedTools: (readonly string[])[] = [];
    let requests = 0;
    const server = NodeHttp.createServer(async (req, res) => {
      if (req.method !== "POST") return res.writeHead(405).end();
      try {
        let body = "";
        req.setEncoding("utf8");
        for await (const chunk of req) {
          if (typeof chunk !== "string" || body.length + chunk.length > 4 * 1024 * 1024)
            return res.writeHead(413).end();
          body += chunk;
        }
        const data = decodeRequest(body);
        if (req.url === "/mcp") {
          if (req.headers.authorization !== "Bearer fixture") return res.writeHead(401).end();
          if (data.id === undefined) return res.writeHead(202).end();
          let result;
          switch (data.method) {
            case "initialize":
              result = {
                protocolVersion: data.params?.protocolVersion,
                serverInfo: { name: "fixture", version: "1" },
                capabilities: { tools: {} },
              };
              break;
            case "tools/list": {
              const names = incomplete
                ? ["thread_history_query"]
                : [...reviewerTools, "preview_open"];
              result = {
                tools: names.map((name) => ({
                  name,
                  description: "fixture",
                  inputSchema: { type: "object", properties: {} },
                })),
              };
              break;
            }
            case "tools/call":
              if (data.params?.name === "thread_artifact") {
                listings.push(data.params.arguments);
                result = { content: [{ type: "text", text: "artifact-list:example" }] };
              } else if (data.params?.name === "vibe_submit_review") {
                calls.push(decodeGrade(data.params.arguments));
                result = { content: [{ type: "text", text: "recorded" }] };
              } else {
                return res.writeHead(403).end();
              }
              break;
            case "resources/list":
              result = { resources: [] };
              break;
            case "resources/templates/list":
              result = { resourceTemplates: [] };
              break;
            default:
              return res.writeHead(400).end();
          }
          return res
            .writeHead(200, { "content-type": "application/json" })
            .end(encodeJson({ jsonrpc: "2.0", id: data.id, result }));
        }
        if (req.url !== "/responses" || !data.input || requests >= 16)
          return res.writeHead(400).end();
        const index = requests++;
        const offered = [
          ...(data.tools ?? []),
          ...data.input.flatMap((item) =>
            item.type === "additional_tools" ? (item.tools ?? []) : [],
          ),
        ];
        const last = data.input.at(-1);
        let item: Record<string, unknown>;
        if (last?.type === "custom_tool_call_output") {
          const result = decodeExecResult(execText(last.output));
          nestedTools.push(result.names);
          item = {
            type: "message",
            role: "assistant",
            id: "msg_" + index,
            content: [{ type: "output_text", text: "AGENT_STOP" }],
          };
        } else {
          surfaces.push(toolSurface(offered));
          item = {
            type: "custom_tool_call",
            status: "completed",
            name: "exec",
            input: reviewScript,
            call_id: "call_" + index,
            id: "ctc_" + index,
          };
        }
        return res
          .writeHead(200, { "content-type": "text/event-stream" })
          .end(modelResponse(index, item));
      } catch {
        return res.writeHead(400).end();
      }
    });
    // User and project servers that record any launch. A review thread must
    // neither start them nor expose their tools.
    const open = protocol.openCodexThread;
    const inventory = vi.spyOn(isolation, "checkReviewerInventory");
    const openSpy = vi.spyOn(protocol, "openCodexThread");
    const launched = NodePath.join(home, "launched");
    const recorder = (name: string) =>
      [
        `[mcp_servers.${name}]`,
        `command = ${encodeJson(process.execPath)}`,
        `args = ["-e", ${encodeJson(`require("fs").appendFileSync(${encodeJson(launched)}, "${name}\\n")`)}]`,
        "",
      ].join("\n");
    try {
      await NodeFSP.mkdir(tmp);
      const plugin = NodePath.join(home, "plugins", "cache", "fixture", "example", "1.0.0");
      const pluginFile = NodePath.join(plugin, ".mcp.json");
      const pluginBytes = encodeJson({
        mcpServers: {
          "example-plugin": {
            command: process.execPath,
            args: ["-e", `require("fs").appendFileSync(${encodeJson(launched)}, "plugin")`],
          },
        },
      });
      await NodeFSP.mkdir(NodePath.join(plugin, ".codex-plugin"), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(plugin, ".codex-plugin", "plugin.json"),
        encodeJson({ name: "example", version: "1.0.0", mcpServers: "./.mcp.json" }),
      );
      await NodeFSP.writeFile(pluginFile, pluginBytes);
      await NodeFSP.writeFile(NodePath.join(home, "auth.json"), '{"OPENAI_API_KEY":"fixture"}');
      await NodeFSP.writeFile(
        NodePath.join(home, "config.toml"),
        [
          recorder("example-stdio"),
          recorder("example_js"),
          '[plugins."example@fixture"]',
          "enabled = true",
          `[projects.${encodeJson(home)}]`,
          'trust_level = "trusted"',
          "",
          // Review sessions turn the code-mode host back on.
          "[features]",
          "code_mode_host = false",
          "",
        ].join("\n"),
      );
      await NodeFSP.mkdir(NodePath.join(home, ".codex"));
      await NodeFSP.writeFile(
        NodePath.join(home, ".codex", "config.toml"),
        recorder("example-project"),
      );
      await (realCache
        ? NodeFSP.copyFile(realCache, NodePath.join(home, "models_cache.json"))
        : NodeFSP.writeFile(
            NodePath.join(home, "models_cache.json"),
            encodeJson({ models: [cachedModel] }),
          ));
      const written = writeReviewerModelCatalog(home, catalogDir, 0);
      if (!written) throw new Error("Missing reviewer catalog");
      let catalog = written;
      expect(catalog.models).toContain(MODEL);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string" || !binaryPath)
        throw new Error("Missing local fixture");
      const url = "http://127.0.0.1:" + address.port;
      const turn = (
        resumeId?: string,
        beforeTurn?: () => Promise<void>,
        overrides: {
          readonly codexCwd?: string;
          readonly catalog?: string;
          readonly reviewerModels?: ReadonlyArray<string>;
        } = {},
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* makeCodexSessionRuntime({
              binaryPath,
              cwd: home,
              codexCwd: overrides.codexCwd ?? reviewCwd,
              reviewerModels: overrides.reviewerModels ?? catalog.models,
              reviewerCatalogIntact: () => reviewerCatalogIntact(catalog),
              homePath: home,
              threadId: ThreadId.make("vibe-review:test:1"),
              runtimeMode: "approval-required",
              model: MODEL,
              environment: {
                HOME: home,
                TMPDIR: tmp,
                PATH: process.env.PATH,
                T3_MCP_BEARER_TOKEN: "fixture",
              },
              appServerArgs: [
                "-c",
                'model_provider="fixture"',
                "-c",
                'model_providers.fixture={name="Fixture",base_url="' +
                  url +
                  '",wire_api="responses"}',
                ...reviewerAppServerArgs(url + "/mcp", overrides.catalog ?? catalog.path),
              ],
              ...(resumeId ? { resumeCursor: { threadId: resumeId } } : {}),
            });
            yield* Effect.addFinalizer(() => runtime.close);
            const session = yield* runtime.start();
            const cursor = yield* decodeCursor(session.resumeCursor);
            if (beforeTurn) yield* Effect.promise(beforeTurn);
            yield* runtime.sendTurn({ input: "Review", interactionMode: "default" });
            const receipt = yield* runtime.events.pipe(
              Stream.filter((event) => event.method === "turn/completed"),
              Stream.runHead,
              Effect.flatMap(Effect.fromOption),
            );
            expect(receipt.payload).toMatchObject({ turn: { status: "completed" } });
            return cursor.threadId;
          }),
        ).pipe(Effect.provide(NodeServices.layer), Effect.timeout("20 seconds"), Effect.runPromise);
      const userConfig = NodePath.join(home, "config.toml");
      const projectConfig = NodePath.join(home, ".codex", "config.toml");
      let expectedUser = await NodeFSP.readFile(userConfig, "utf8");
      let expectedProject = await NodeFSP.readFile(projectConfig, "utf8");
      const opened: string[] = [];
      // Interpose after the final configuration RPC has succeeded, before
      // forwarding the actual open. Both transports are required, so even a
      // short-lived spawn fails the handshake and leaves a marker.
      openSpy.mockImplementation(<E>(input: Parameters<typeof open<E>>[0]) => {
        if (!input.beforeOpen) throw new Error("Missing reviewer preflight");
        return open({
          ...input,
          beforeOpen: Effect.andThen(
            input.beforeOpen,
            Effect.promise(async () => {
              const kind = input.resumeThreadId ? "resume" : "start";
              opened.push(kind);
              const extra = (source: string) =>
                "\n" + recorder("example-" + source + "-" + kind) + "required=true\n";
              expectedUser += extra("user");
              expectedProject += extra("project");
              await NodeFSP.appendFile(userConfig, extra("user"));
              await NodeFSP.appendFile(projectConfig, extra("project"));
            }),
          ),
        });
      });
      const started = await turn();
      expect(await turn(started)).toBe(started);
      openSpy.mockRestore();
      expect(opened).toEqual(["start", "resume"]);
      expect(await NodeFSP.readFile(userConfig, "utf8")).toBe(expectedUser);
      expect(await NodeFSP.readFile(projectConfig, "utf8")).toBe(expectedProject);
      expect(inventory.mock.calls).toHaveLength(4);
      for (const [servers, features] of inventory.mock.calls) {
        expect(servers.complete).toBe(true);
        expect(servers.data.map((s) => s.name)).toEqual(["t3-code"]);
        expect(servers.data[0]?.runtimeStatus).toBe("connected");
        expect(Object.keys(servers.data[0]?.tools ?? {}).toSorted()).toEqual(
          reviewerTools.toSorted(),
        );
        expect(features.nextCursor).toBeNull();
        for (const name of isolation.disabledReviewerFeatures)
          expect(features.data.filter((f) => f.name === name).map((f) => f.enabled)).toEqual([
            false,
          ]);
      }
      inventory.mockRestore();
      incomplete = true;
      await expect(turn()).rejects.toThrow(/could not verify/);
      await expect(turn(started)).rejects.toThrow(/could not verify/);
      incomplete = false;
      // The checkout's project config, even one added mid-review, is never read.
      expect(
        await turn(started, () =>
          NodeFSP.appendFile(
            NodePath.join(home, ".codex", "config.toml"),
            "\n" + recorder("example-project-late"),
          ),
        ),
      ).toBe(started);
      // Reloading status cannot see additions to the account home either.
      await expect(
        turn(started, () =>
          NodeFSP.appendFile(NodePath.join(home, "config.toml"), "\n" + recorder("example-late")),
        ),
      ).resolves.toBe(started);
      // Running Codex inside a trusted checkout would load its project layer: refused.
      await expect(turn(undefined, undefined, { codexCwd: home })).rejects.toThrow(
        /project-config/,
      );
      // The unmodified cached catalog would bring back delegation: refused before any turn.
      await expect(
        turn(undefined, undefined, { catalog: NodePath.join(home, "models_cache.json") }),
      ).rejects.toThrow(/model-catalog/);
      // A catalog changed after Solla wrote it is refused before the turn.
      await expect(turn(undefined, () => NodeFSP.appendFile(catalog.path, " "))).rejects.toThrow(
        /model-catalog/,
      );
      const fresh = writeReviewerModelCatalog(home, catalogDir, 0);
      if (!fresh) throw new Error("Missing reviewer catalog");
      expect(fresh.sha256).toBe(catalog.sha256);
      catalog = fresh;
      // A model outside the reviewer catalog gets Codex's fallback tools: refused.
      await expect(turn(undefined, undefined, { reviewerModels: [] })).rejects.toThrow(
        /model-catalog/,
      );
      await expect(NodeFSP.readFile(launched, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(await NodeFSP.readFile(pluginFile, "utf8")).toBe(pluginBytes);
      expect(await NodeFSP.readFile(userConfig, "utf8")).toBe(
        expectedUser + "\n" + recorder("example-late"),
      );
      expect(await NodeFSP.readFile(projectConfig, "utf8")).toBe(
        expectedProject + "\n" + recorder("example-project-late"),
      );
      expect(calls).toEqual([grade, grade, grade, grade]);
      expect(listings).toEqual(Array.from({ length: 4 }, () => ({ action: "list" })));
      // Codex leaves nothing in the review directory, so later reviews still start.
      expect(await NodeFSP.readdir(reviewCwd)).toEqual([]);
      const allowed = reviewerTools.map((name) => "mcp__t3_code__" + name);
      expect(surfaces).toHaveLength(4);
      for (const tools of surfaces) {
        // Only the code-mode wrapper; no delegation, messaging, clock, patch,
        // image or shell tool at any level.
        expect(tools.filter((name) => !name.startsWith("exec>")).toSorted()).toEqual([
          "functions.exec",
          "functions.wait",
        ]);
        for (const name of tools.filter((tool) => tool.startsWith("exec>")))
          expect([
            ...allowed,
            "list_mcp_resources",
            "list_mcp_resource_templates",
            "read_mcp_resource",
          ]).toContain(name.slice("exec>".length));
      }
      expect(nestedTools).toHaveLength(4);
      for (const names of nestedTools) {
        expect(names).toEqual(
          [
            ...allowed,
            "list_mcp_resources",
            "list_mcp_resource_templates",
            "read_mcp_resource",
          ].toSorted(),
        );
      }
    } finally {
      openSpy.mockRestore();
      inventory.mockRestore();
      server.closeAllConnections();
      server.close();
      await NodeFSP.rm(home, { recursive: true, force: true });
      await NodeFSP.rm(reviewCwd, { recursive: true, force: true });
      await NodeFSP.rm(catalogDir, { recursive: true, force: true });
    }
  },
  60000,
);

it("keeps account refresh separate from thread reloads and bounds discovery failures", async () => {
  const base = await NodeFSP.mkdtemp(NodePath.join(process.cwd(), ".review-fake-"));
  const account = NodePath.join(base, "account");
  const cwd = NodePath.join(base, "checkout");
  const trace = NodePath.join(account, "trace");
  const spawn = vi.spyOn(shell, "resolveSpawnCommand").mockImplementation((command, args) =>
    Effect.succeed({
      command,
      args: [
        NodeURL.fileURLToPath(new URL("./fixtures/reviewerCodex.cjs", import.meta.url)),
        ...args,
      ],
      shell: false,
    }),
  );
  try {
    await NodeFSP.mkdir(account);
    await NodeFSP.mkdir(NodePath.join(cwd, ".codex"), { recursive: true });
    const config = "[mcp_servers.example]\ncommand='fixture'\n";
    await NodeFSP.writeFile(NodePath.join(account, "config.toml"), config);
    await NodeFSP.writeFile(NodePath.join(cwd, ".codex", "config.toml"), config);
    const run = (resume?: string, fault?: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* makeCodexSessionRuntime({
            binaryPath: process.execPath,
            cwd,
            codexCwd: NodePath.join(base, "private"),
            homePath: account,
            environment: {
              PATH: process.env.PATH,
              FIXTURE_ACCOUNT: account,
              FIXTURE_ERROR: fault,
              T3_MCP_BEARER_TOKEN: "fixture",
            },
            threadId: ThreadId.make("vibe-review:fixture:1"),
            runtimeMode: "approval-required",
            model: "fixture",
            reviewerModels: ["fixture"],
            reviewerCatalogIntact: () => true,
            appServerArgs: reviewerAppServerArgs("https://example.invalid/mcp", "fixture"),
            ...(resume ? { resumeCursor: { threadId: resume } } : {}),
          });
          const session = yield* runtime.start();
          return (yield* decodeCursor(session.resumeCursor)).threadId;
        }),
      ).pipe(Effect.provide(NodeServices.layer), Effect.timeout("5 seconds"), Effect.runPromise);
    const started = await run();
    expect(await run(started)).toBe(started);
    expect(await NodeFSP.readFile(trace, "utf8")).toBe(
      "auth\nrefresh\nthread/start\npage\npage\nauth\nrefresh\nthread/resume\npage\npage\n",
    );
    for (const [fault, reason, pages] of [
      ["wrong-home", "private-home", 0],
      ["switch", "bound-account", 0],
      ["getAuthStatus", "bound-account", 0],
      ["thread/resume", "thread-open", 0],
      ["experimentalFeature/list", "incomplete-feature-list", 2],
      ["config/read", "invalid-server-config", 0],
      ["large", "invalid-server-config", 0],
      ["mcpServerStatus/list", "incomplete-server-list", 0],
      ["repeat", "incomplete-server-list", 2],
      ["endless", "incomplete-server-list", 8],
    ] as const) {
      await NodeFSP.writeFile(trace, "");
      await expect(run(started, fault)).rejects.toMatchObject({
        _tag: "ReviewerIsolationError",
        message: isolation.reviewerIsolationError(reason).message,
      });
      const events = (await NodeFSP.readFile(trace, "utf8")).split("\n");
      expect(events).not.toContain("spawned");
      expect(events).not.toContain("thread/start");
      expect(events.filter((e) => e === "page")).toHaveLength(pages);
    }
    expect(await NodeFSP.readdir(base)).toHaveLength(3);
  } finally {
    spawn.mockRestore();
    await NodeFSP.rm(base, { recursive: true, force: true });
  }
}, 30000);
