// @effect-diagnostics nodeBuiltinImport:off - Private mkdir and directory junctions on Windows.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/unstable/process";
import type * as CodexClient from "effect-codex-app-server/client";
import { CodexAppServerRequestError } from "effect-codex-app-server/errors";
import { connectCodexAppServer } from "../CodexProvider.ts";
import { codexHomeFor } from "../codexAdapter/reviewerModelCatalog.ts";
import { prepareReviewWorkingDirectory } from "../codexAdapter/reviewWorkingDirectory.ts";
import { reviewerIsolationError, REVIEWER_DISCOVERY_LIMIT } from "./reviewerIsolation.ts";
import type { CodexSessionRuntimeOptions } from "./types.ts";

type Client = CodexClient.CodexAppServerClient["Service"];
const decodeClaims = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      "https://api.openai.com/auth": Schema.Struct({
        chatgpt_account_id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
        chatgpt_plan_type: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
      }),
    }),
  ),
);

// Compare canonical paths so a CLI wrapper ignoring CODEX_HOME cannot cause
// a login, configuration read or thread open against the wrong account.
const checkHome = (reported: string, expected: string) =>
  Effect.tryPromise({
    try: async () => {
      const [actual, requested] = await Promise.all([
        NodeFSP.realpath(reported),
        NodeFSP.realpath(expected),
      ]);
      if (NodePath.relative(actual, requested) !== "") throw new Error("Codex home mismatch");
    },
    catch: () => reviewerIsolationError("private-home"),
  });

const failed = () =>
  new CodexAppServerRequestError({
    code: -32603,
    errorMessage: reviewerIsolationError("bound-account").message,
  });

// Only the account's own Codex process handles refresh tokens and keychain
// storage. It gets no review bearer, opens no thread and exits after the RPC.
const accountLogin = Effect.fn("reviewer.accountLogin")(
  function* (
    binaryPath: string,
    cwd: string,
    environment: NodeJS.ProcessEnv,
    refreshToken: boolean,
  ) {
    const { client, initialize } = yield* connectCodexAppServer({
      binaryPath,
      cwd,
      environment,
      launchArgs:
        "-c features.plugins=false -c features.remote_plugin=false -c features.apps=false -c features.hooks=false",
      isolatedEnvironment: true,
      maxIncomingMessageLength: REVIEWER_DISCOVERY_LIMIT,
    });
    if (!environment.CODEX_HOME) return yield* failed();
    yield* checkHome(initialize.codexHome, environment.CODEX_HOME);
    const { authToken, authMethod } = yield* client.request("getAuthStatus", {
      includeToken: true,
      refreshToken,
    });
    if (!authToken || authToken.length > 65536) return yield* failed();
    if (authMethod === "apikey") return { type: "apiKey" as const, apiKey: authToken };
    if (authMethod !== "chatgpt" && authMethod !== "chatgptAuthTokens") return yield* failed();
    // Codex's external-token login needs the workspace id from the same
    // access token. Never infer the selected account from email or home name.
    const claims = yield* Effect.try({
      try: () =>
        decodeClaims(Buffer.from(authToken.split(".", 3)[1] ?? "", "base64url").toString("utf8"))[
          "https://api.openai.com/auth"
        ],
      catch: failed,
    });
    return {
      type: "chatgptAuthTokens" as const,
      accessToken: authToken,
      chatgptAccountId: claims.chatgpt_account_id,
      chatgptPlanType: claims.chatgpt_plan_type ?? null,
    };
  },
  Effect.scoped,
  Effect.timeout("20 seconds"),
  Effect.mapError(failed),
);

export const prepareReviewerHome = Effect.fn("prepareReviewerHome")(function* (
  options: CodexSessionRuntimeOptions,
  environment: NodeJS.ProcessEnv,
) {
  const cwd = options.codexCwd && prepareReviewWorkingDirectory(options.codexCwd, options.cwd);
  if (!cwd) return yield* reviewerIsolationError("project-config");
  const bound = NodePath.resolve(codexHomeFor(options.homePath, environment));
  // Codex reloads configuration inside thread/start and thread/resume. Only
  // rollout storage crosses this boundary, never config, plugins or skills.
  const home = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => NodeFSP.mkdtemp(cwd + "-home-"),
      catch: () => reviewerIsolationError("private-home"),
    }),
    (path) =>
      Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true, maxRetries: 3 })).pipe(
        Effect.catchDefect(() =>
          Effect.logWarning("Could not remove temporary Codex reviewer home."),
        ),
      ),
  );
  yield* Effect.tryPromise({
    try: async () => {
      const sessions = NodePath.join(bound, "sessions");
      await NodeFSP.mkdir(sessions, { recursive: true, mode: 0o700 });
      await NodeFSP.symlink(
        await NodeFSP.realpath(sessions),
        NodePath.join(home, "sessions"),
        NodePath.sep === "\\" ? "junction" : "dir",
      );
    },
    catch: () => reviewerIsolationError("private-home"),
  });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const accountEnv: NodeJS.ProcessEnv = { ...environment, CODEX_HOME: bound };
  for (const key of Object.keys(accountEnv)) {
    if (
      key.toUpperCase() === "T3_MCP_BEARER_TOKEN" ||
      (key !== "CODEX_HOME" && key.toUpperCase() === "CODEX_HOME")
    )
      delete accountEnv[key];
  }
  const read = (refresh: boolean) =>
    accountLogin(options.binaryPath, cwd, accountEnv, refresh).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
  const login = Effect.fn("reviewer.login")(
    function* (client: Client) {
      const initial = yield* read(false);
      if (initial.type === "chatgptAuthTokens") {
        const expected = initial.chatgptAccountId;
        yield* client.handleServerRequest(
          "account/chatgptAuthTokens/refresh",
          ({ previousAccountId }) =>
            Effect.gen(function* () {
              if (previousAccountId != null && previousAccountId !== expected)
                return yield* failed();
              const next = yield* read(true);
              if (next.type !== "chatgptAuthTokens" || next.chatgptAccountId !== expected)
                return yield* failed();
              return next;
            }),
        );
      }
      const result = yield* client.request("account/login/start", initial);
      if (result.type !== initial.type) return yield* failed();
    },
    Effect.mapError(() => reviewerIsolationError("bound-account")),
  );
  return {
    home,
    login: (client: Client, reportedHome: string) =>
      Effect.andThen(checkHome(reportedHome, home), login(client)),
  };
});
