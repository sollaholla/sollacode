// @effect-diagnostics nodeBuiltinImport:off - Local HTTP fixtures for the installed Codex app server.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { VibeSubmitReviewInput } from "../../mcp/toolkits/vibe/types.ts";
import { reviewerTools } from "../../vibe/reviewerPolicy.ts";
import { makeCodexSessionRuntime } from "./CodexSessionRuntime.ts";
import {
  reviewerAppServerArgs,
  reviewerServerOverrides,
} from "./codexSessionRuntime/reviewerIsolation.ts";

const decodeCursor = Schema.decodeUnknownEffect(Schema.Struct({ threadId: Schema.String }));
const Tool = Schema.Struct({ name: Schema.String });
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
      tools: Schema.optional(
        Schema.Array(
          Schema.Struct({
            name: Schema.optional(Schema.String),
            type: Schema.String,
            tools: Schema.optional(Schema.Array(Tool)),
          }),
        ),
      ),
    }),
  ),
);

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

function modelResponse(index: number) {
  const item =
    index % 2 === 0
      ? {
          type: "function_call",
          name: "vibe_submit_review",
          namespace: "mcp__t3_code",
          arguments: JSON.stringify(grade),
          call_id: "call_" + index,
          id: "fc_" + index,
        }
      : {
          type: "message",
          role: "assistant",
          id: "msg_" + index,
          content: [{ type: "output_text", text: "AGENT_STOP" }],
        };
  const id = "resp_" + index;
  return [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", item },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { id, status: "completed", output: [item] } },
  ]
    .map((event) => "data: " + JSON.stringify(event) + "\n\n")
    .join("");
}

async function configureServers(home: string) {
  const cwd = NodePath.join(home, "project");
  await NodeFSP.mkdir(NodePath.join(cwd, ".git"), { recursive: true });
  await NodeFSP.mkdir(NodePath.join(cwd, ".codex"));
  const marker = NodePath.join(home, "spawned");
  const script = NodePath.join(home, "fixture.cjs");
  await NodeFSP.writeFile(
    script,
    'require("node:fs").appendFileSync(process.argv[2], process.argv[3]);',
  );
  const entry = (name: string) =>
    [
      "[mcp_servers." + name + "]",
      "command=" + JSON.stringify(process.execPath),
      "args=" + JSON.stringify([script, marker, name]),
      "required=true",
      "",
    ].join("\n");
  await NodeFSP.writeFile(
    NodePath.join(home, "config.toml"),
    "[projects." +
      JSON.stringify(cwd) +
      ']\ntrust_level="trusted"\n' +
      entry("example-editor") +
      entry("example-runner"),
  );
  await NodeFSP.writeFile(NodePath.join(cwd, ".codex", "config.toml"), entry("example-project"));
  return { cwd, marker };
}

// Set T3_TEST_CODEX_BINARY to the installed executable. No provider login,
// external model requests or desktop tools are used.
const binaryPath = process.env.T3_TEST_CODEX_BINARY;
it.skipIf(!binaryPath)(
  "starts and resumes a real Codex reviewer with only background tools and submits grades",
  async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(process.cwd(), ".review-test-"));
    const tmp = NodePath.join(home, "tmp");
    let incomplete = false;
    const calls: VibeSubmitReviewInput[] = [];
    const surfaces: string[][] = [];
    const server = NodeHttp.createServer(async (req, res) => {
      if (req.method !== "POST") return res.writeHead(405).end();
      try {
        let body = "";
        req.setEncoding("utf8");
        for await (const chunk of req) {
          if (typeof chunk !== "string" || body.length + chunk.length > 1024 * 1024)
            return res.writeHead(413).end();
          body += chunk;
        }
        const data = decodeRequest(body);
        if (req.url === "/mcp") {
          if (req.headers.authorization !== "Bearer fixture") return res.writeHead(401).end();
          if (data.id === undefined) return res.writeHead(202).end();
          const method = data.method;
          let result;
          switch (method) {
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
              if (data.params?.name !== "vibe_submit_review") return res.writeHead(403).end();
              calls.push(decodeGrade(data.params.arguments));
              result = { content: [{ type: "text", text: "recorded" }] };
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
            .end(JSON.stringify({ jsonrpc: "2.0", id: data.id, result }));
        }
        if (req.url !== "/responses" || !data.tools || surfaces.length >= 8)
          return res.writeHead(400).end();
        const index = surfaces.length;
        surfaces.push(
          data.tools.flatMap((t) =>
            t.tools ? t.tools.map((child) => t.name + "." + child.name) : [t.name ?? t.type],
          ),
        );
        return res
          .writeHead(200, { "content-type": "text/event-stream" })
          .end(modelResponse(index));
      } catch {
        return res.writeHead(400).end();
      }
    });
    try {
      const cwd = NodePath.join(home, "project");
      await NodeFSP.mkdir(cwd);
      await NodeFSP.mkdir(tmp);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string" || !binaryPath)
        throw new Error("Missing local fixture");
      const url = "http://127.0.0.1:" + address.port;
      const turn = (resumeId?: string, legacy = false) =>
        Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* makeCodexSessionRuntime({
              binaryPath,
              cwd,
              homePath: home,
              threadId: ThreadId.make("vibe-review:test:1"),
              runtimeMode: "approval-required",
              model: "gpt-5.4",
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
                ...(legacy ? ["-c", "mcp_servers={}", "-c", "plugins={}"] : []),
                ...reviewerAppServerArgs(url + "/mcp"),
              ],
              ...(resumeId ? { resumeCursor: { threadId: resumeId } } : {}),
            });
            yield* Effect.addFinalizer(() => runtime.close);
            const session = yield* runtime.start();
            const cursor = yield* decodeCursor(session.resumeCursor);
            yield* runtime.sendTurn({ input: "Review", interactionMode: "agent" });
            const receipt = yield* runtime.events.pipe(
              Stream.filter((event) => event.method === "turn/completed"),
              Stream.runHead,
              Effect.flatMap(Effect.fromOption),
            );
            expect(receipt.payload).toMatchObject({ turn: { status: "completed" } });
            return cursor.threadId;
          }),
        ).pipe(Effect.provide(NodeServices.layer), Effect.timeout("10 seconds"), Effect.runPromise);
      // Create a persisted rollout with the old overrides on a clean home.
      // Restart with both layers populated, retaining the original provider id.
      const legacy = await turn(undefined, true);
      const { marker } = await configureServers(home);
      const overrides = await reviewerServerOverrides(binaryPath, cwd, {
        CODEX_HOME: home,
        HOME: home,
        TMPDIR: tmp,
        PATH: process.env.PATH,
      }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
      expect(overrides.filter((arg) => arg !== "-c").toSorted()).toEqual([
        "mcp_servers.example-editor.enabled=false",
        "mcp_servers.example-project.enabled=false",
        "mcp_servers.example-runner.enabled=false",
      ]);
      expect(await turn(legacy)).toBe(legacy);
      const started = await turn();
      expect(await turn(started)).toBe(started);
      incomplete = true;
      await expect(turn()).rejects.toThrow(/could not verify/);
      await expect(turn(started)).rejects.toThrow(/could not verify/);
      await expect(NodeFSP.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
      expect(calls).toEqual([grade, grade, grade, grade]);
      expect(surfaces).toHaveLength(8);
      for (const tools of surfaces) {
        expect(tools.toSorted()).toEqual(
          [
            "list_mcp_resources",
            "list_mcp_resource_templates",
            "read_mcp_resource",
            "message_user.request_user_input",
            "view_image",
            ...reviewerTools.map((name) => "mcp__t3_code." + name),
          ].toSorted(),
        );
      }
    } finally {
      server.closeAllConnections();
      server.close();
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  },
  30000,
);

it("isolates a reviewer across process restarts and rejects late servers before thread open", async () => {
  const home = await NodeFSP.mkdtemp(NodePath.join(process.cwd(), ".review-test-"));
  try {
    const { cwd, marker } = await configureServers(home);
    await NodeFSP.writeFile(NodePath.join(cwd, "package.json"), '{"type":"commonjs"}');
    for (const entry of ["mcp", "app-server"]) {
      await NodeFSP.copyFile(
        new URL("./fixtures/reviewerCodex.cjs", import.meta.url),
        NodePath.join(cwd, entry),
      );
    }
    const start = (resumeId?: string, extraEnv: NodeJS.ProcessEnv = {}) =>
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* makeCodexSessionRuntime({
            binaryPath: process.execPath,
            cwd,
            homePath: home,
            environment: {
              HOME: home,
              PATH: process.env.PATH,
              ...extraEnv,
            },
            threadId: ThreadId.make("vibe-review:test:1"),
            runtimeMode: "approval-required",
            appServerArgs: reviewerAppServerArgs("https://example.invalid/mcp"),
            ...(resumeId ? { resumeCursor: { threadId: resumeId } } : {}),
          });
          yield* Effect.addFinalizer(() => runtime.close);
          const session = yield* runtime.start();
          return (yield* decodeCursor(session.resumeCursor)).threadId;
        }),
      ).pipe(Effect.provide(NodeServices.layer), Effect.timeout("5 seconds"), Effect.runPromise);
    const started = await start();
    expect(await start(started)).toBe(started);
    await expect(start(started, { LATE_SERVER: "1" })).rejects.toThrow(
      /ReviewerIsolationError: Codex could not verify exclusive/,
    );
    for (const name of ["secret.injected", "t3-code", "example-editor", "x".repeat(129)]) {
      await expect(start(started, { EXTRA_NAME: name })).rejects.toMatchObject({
        _tag: "ReviewerIsolationError",
        message: expect.stringMatching(
          /^ReviewerIsolationError: Codex could not verify (unique, safe MCP override names|exclusive ownership of t3-code)\.$/,
        ),
      });
    }
    expect(await NodeFSP.readFile(NodePath.join(home, "opened"), "utf8")).toBe(
      "thread/start\nthread/resume\n",
    );
    await expect(NodeFSP.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
});
