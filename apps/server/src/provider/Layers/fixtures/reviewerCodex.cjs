// Node fixture for both account-only and thread-owning app servers.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { createInterface } = require("node:readline");
const { CODEX_HOME: home, FIXTURE_ACCOUNT: account, FIXTURE_ERROR: fault } = process.env;
const args = process.argv.slice(2);
const cwd = process.cwd();
const trace = (event) => fs.appendFileSync(path.join(account, "trace"), event + "\n");
const accountId = "example-account";
const token = (refreshed) =>
  "header." +
  Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": {
        chatgpt_account_id: fault === "switch" && refreshed ? "different" : accountId,
      },
    }),
  ).toString("base64url") +
  "." +
  (refreshed ? "new" : "old");
const send = (value) => console.log(JSON.stringify(value));
const canary = "private-canary";
const id = "saved-review";
const status = { authStatus: "unsupported", tools: {}, resources: [], resourceTemplates: [] };
let reads = 0;
let pages = 0;
let pending;
function respond(method, params) {
  switch (method) {
    case "initialize":
      return {
        userAgent: "fixture",
        codexHome: fault === "wrong-home" ? account : home,
        platformFamily: "unix",
        platformOs: "fixture",
      };
    case "getAuthStatus":
      assert.equal(home, account);
      assert.equal(process.env.T3_MCP_BEARER_TOKEN, undefined);
      trace(params.refreshToken ? "refresh" : "auth");
      return {
        authMethod: "chatgpt",
        authToken: token(params.refreshToken),
        requiresOpenaiAuth: true,
      };
    case "config/read":
      assert.equal(params.cwd, cwd);
      assert.equal(params.includeLayers, true);
      reads++;
      return {
        layers: [],
        config: { mcp_servers: { "t3-code": { enabled: true }, example: { enabled: true } } },
      };
    case "thread/start":
    case "thread/resume": {
      assert.equal(reads, 2);
      assert.equal(params.config["mcp_servers.example.enabled"], false);
      if (method === "thread/resume") assert.equal(params.threadId, id);
      // The host edits only its own config once both config/read replies have
      // been consumed, before the simulated reload in the thread open.
      fs.appendFileSync(
        path.join(account, "config.toml"),
        "\n[mcp_servers.late" + reads + process.pid + "]\ncommand='fixture'\n",
      );
      if (fs.existsSync(path.join(home, "config.toml"))) trace("spawned");
      trace(method);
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
    case "mcpServerStatus/list": {
      trace("page");
      pages++;
      if (fault === "endless" || fault === "repeat")
        return { data: [], nextCursor: canary + (fault === "repeat" ? 1 : pages) };
      if (!params.cursor)
        return {
          data: [{ ...status, name: "example", runtimeStatus: "disabled" }],
          nextCursor: "more",
        };
      assert.equal(params.cursor, "more");
      const names = JSON.parse(
        args.find((x) => x.startsWith("mcp_servers.t3-code.enabled_tools=")).split("=")[1],
      );
      return {
        data: [
          {
            ...status,
            name: "t3-code",
            runtimeStatus: "connected",
            tools: Object.fromEntries(
              names.map((name) => [name, { name, inputSchema: { type: "object" } }]),
            ),
          },
        ],
      };
    }
    case "experimentalFeature/list":
      return {
        data: args
          .filter((arg) => arg.startsWith("features."))
          .map((arg) => ({
            name: arg.split("=")[0].slice(9),
            enabled: arg.endsWith("=true"),
            defaultEnabled: true,
            stage: "stable",
          })),
      };
    case "model/list":
      return { data: [{ description: "Solla background review" }] };
    default:
      throw new Error("Unexpected method");
  }
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, params, id: requestId, result, error } = JSON.parse(line);
  if (requestId === undefined) return;
  if (requestId === "refresh") {
    if (fault === "switch") {
      assert.ok(error && !result);
      return send({ id: pending, error: { code: -1, message: canary } });
    }
    assert.equal(result.accessToken, token(true));
    return send({ id: pending, result: { type: "chatgptAuthTokens" } });
  }
  if (method === "account/login/start") {
    assert.notEqual(home, account);
    assert.equal(params.accessToken, token(false));
    assert.ok(args.includes('cli_auth_credentials_store="ephemeral"'));
    pending = requestId;
    return send({
      id: "refresh",
      method: "account/chatgptAuthTokens/refresh",
      params: { reason: "unauthorized", previousAccountId: accountId },
    });
  }
  if (method === fault) return send({ id: requestId, error: { code: -1, message: canary } });
  if (method === "config/read" && fault === "large")
    return send({ id: requestId, result: { pad: "x".repeat(512 * 1024) } });
  send({ id: requestId, result: respond(method, params) });
});
