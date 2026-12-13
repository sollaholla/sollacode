// Copied to both CLI entry points so Node runs this fixture without a shell.
const fs = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline");
const assert = require("node:assert/strict");

const home = process.env.CODEX_HOME;
const cwd = process.cwd();
const args = process.argv.slice(2);
const names = ["example-editor", "example-runner", "example-project"];
const enabled = (name) => !args.includes("mcp_servers." + name + ".enabled=false");
const features = { plugins: false, remote_plugin: false };
for (const name of Object.keys(features)) assert.ok(args.includes("features." + name + "=false"));
if (path.basename(process.argv[1]) === "mcp") {
  assert.deepEqual(args.slice(0, 2), ["list", "--json"]);
  assert.ok(fs.existsSync(path.join(home, "config.toml")));
  assert.ok(fs.existsSync(path.join(cwd, ".codex", "config.toml")));
  if (process.env.EXTRA_NAME) names.push(process.env.EXTRA_NAME);
  console.log(JSON.stringify(names.map((name) => ({ name, enabled: true }))));
} else {
  const tools = [
    "thread_history_query",
    "thread_artifact",
    "vibe_report_progress",
    "vibe_submit_review",
  ];
  assert.ok(args.includes("mcp_servers.t3-code.enabled_tools=" + JSON.stringify(tools)));
  const status = { authStatus: "unsupported", resources: [], resourceTemplates: [], tools: {} };
  const id = "saved-review";
  function respond(method, params) {
    switch (method) {
      case "initialize":
        return {
          userAgent: "fixture",
          codexHome: home,
          platformFamily: "unix",
          platformOs: "fixture",
        };
      case "config/read": {
        assert.equal(params.cwd, cwd);
        const servers = Object.fromEntries(names.map((name) => [name, { enabled: enabled(name) }]));
        servers["t3-code"] = { enabled: true };
        if (process.env.LATE_SERVER) servers.late = { enabled: true };
        return { config: { features, mcp_servers: servers } };
      }
      case "thread/resume":
      case "thread/start": {
        fs.appendFileSync(path.join(home, "opened"), method + "\n");
        if (method === "thread/resume") assert.equal(params.threadId, id);
        if (names.some(enabled) || process.env.LATE_SERVER)
          fs.writeFileSync(path.join(home, "spawned"), "started");
        return {
          cwd,
          model: "fixture",
          modelProvider: "fixture",
          approvalPolicy: "untrusted",
          approvalsReviewer: "user",
          sandbox: { type: "readOnly", networkAccess: false },
          thread: {
            id,
            sessionId: id,
            cwd,
            cliVersion: "0.177.3",
            createdAt: 1,
            updatedAt: 1,
            preview: "",
            ephemeral: false,
            modelProvider: "fixture",
            projectId: null,
            source: "cli",
            status: { type: "idle" },
            turns: [],
          },
        };
      }
      case "mcpServerStatus/list":
        assert.equal(params.threadId, id);
        if (!params.cursor)
          return {
            data: names.map((name) => ({
              ...status,
              name,
              runtimeStatus: enabled(name) ? "connected" : "disabled",
            })),
            nextCursor: "more",
          };
        assert.equal(params.cursor, "more");
        return {
          data: [
            {
              ...status,
              name: "t3-code",
              runtimeStatus: "connected",
              tools: Object.fromEntries(
                tools.map((name) => [name, { name, inputSchema: { type: "object" } }]),
              ),
            },
          ],
        };
      case "experimentalFeature/list":
        return {
          data: args
            .filter((arg) => arg.startsWith("features.") && arg.endsWith("=false"))
            .map((arg) => ({
              name: arg.slice(9, -6),
              enabled: false,
              defaultEnabled: true,
              stage: "stable",
            })),
        };
      default:
        throw new Error("Unexpected method");
    }
  }
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { method, params, id: requestId } = JSON.parse(line);
    if (requestId !== undefined)
      console.log(JSON.stringify({ id: requestId, result: respond(method, params) }));
  });
}
