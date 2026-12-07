import {
  AGENT_CALL_DELEGATION_PATH,
  AGENT_CALL_GROK_SESSION_PATH,
  AGENT_CALL_LOOKUP_PATH,
  AGENT_CALL_SESSION_HEARTBEAT_PATH,
  AGENT_CALL_SESSION_PATH,
  AGENT_CALL_SESSION_RELEASE_PATH,
  AgentCallGrokSessionStartInput,
  AgentCallLookupInput,
  AgentCallSessionStartInput,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthVmOperateScope,
  ORCHESTRATOR_LIVE_DELEGATION_PATH,
  ORCHESTRATOR_LIVE_SESSION_PATH,
  ORCHESTRATOR_LOOKUP_PATH,
  ORCHESTRATOR_REALTIME_TOKEN_PATH,
  ORCHESTRATOR_RUN_COMMAND_PATH,
  ORCHESTRATOR_THREAD_ID,
  OrchestratorLiveDelegationInput,
  OrchestratorLiveStartInput,
  OrchestratorLookupInput,
  type OrchestratorLiveWorkEvent,
} from "@t3tools/contracts";
import { HostProcessEnvironment, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http";

import * as SessionStore from "../auth/SessionStore.ts";
import * as OrchestratorCredentials from "../orchestrator/OrchestratorCredentials.ts";
import { OrchestratorLive, OrchestratorLiveError } from "../orchestrator/OrchestratorLive.ts";
import * as ReadOnlyCommand from "../orchestrator/readOnlyCommand.ts";
import { scrubServerProcessEnv } from "../process/scrubServerEnv.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AgentCallLive } from "../vm/AgentCallLive.ts";
import { sessionDeviceLabel } from "../vm/AgentCalls.ts";
import { type QuickAnswerRequest, type QuickOutcome, VoiceLookups } from "../voice/VoiceLookups.ts";
import {
  authenticateRawRouteWithScope,
  JSON_CONTROL_ROUTE_MAX_BODY_BYTES,
  readBoundedText,
} from "./auth.ts";

const decodeJsonObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const liveRouteError = (error: OrchestratorLiveError) =>
  Effect.succeed(HttpServerResponse.text(error.detail, { status: error.status }));

/** NDJSON work events, with blank keepalive lines so idle proxies keep the stream open. */
/** What the fast path made of a voice request; with none to try, the chat takes it. */
const quickWork = (request: Option.Option<QuickAnswerRequest>) =>
  Option.match(request, {
    onNone: () => Effect.succeed<QuickOutcome>({ kind: "work", alongside: false }),
    onSome: (quick) => VoiceLookups.pipe(Effect.flatMap((voice) => voice.quickAnswer(quick))),
  });

/** A lookup's JSON text, which goes straight back to the voice as a tool result. */
const lookupResponse = (text: string) =>
  HttpServerResponse.text(text, {
    contentType: "application/json",
    headers: { "cache-control": "no-store" },
  });

const liveWorkResponse = <E>(events: Stream.Stream<OrchestratorLiveWorkEvent, E>) => {
  const encoder = new TextEncoder();
  return HttpServerResponse.stream(
    events.pipe(
      Stream.map((event) => encoder.encode(JSON.stringify(event) + "\n")),
      Stream.merge(Stream.tick("15 seconds").pipe(Stream.map(() => encoder.encode("\n"))), {
        haltStrategy: "left",
      }),
    ),
    {
      contentType: "application/x-ndjson",
      headers: { "cache-control": "no-store", "x-accel-buffering": "no" },
    },
  );
};

export const orchestratorLiveRouteLayer = Layer.mergeAll(
  HttpRouter.add(
    "POST",
    ORCHESTRATOR_LIVE_SESSION_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* OrchestratorLive;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(Schema.decodeUnknownEffect(OrchestratorLiveStartInput)),
        Effect.mapError(
          () =>
            new OrchestratorLiveError({
              status: 400,
              detail: "A valid voice connection offer is required.",
            }),
        ),
      );
      return yield* service
        .start(input)
        .pipe(
          Effect.map((result) =>
            HttpServerResponse.jsonUnsafe(result, { headers: { "cache-control": "no-store" } }),
          ),
        );
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  HttpRouter.add(
    "POST",
    ORCHESTRATOR_LIVE_DELEGATION_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* OrchestratorLive;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(Schema.decodeUnknownEffect(OrchestratorLiveDelegationInput)),
        Effect.mapError(
          () =>
            new OrchestratorLiveError({
              status: 400,
              detail: "A valid voice delegation is required.",
            }),
        ),
      );
      const outcome = yield* quickWork(yield* service.quickRequest(input));
      if (outcome.kind === "answer")
        return liveWorkResponse(yield* service.spokenBeside(input, outcome.text));
      const id = yield* service.delegate(input);
      return liveWorkResponse(service.watch(id));
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  HttpRouter.add(
    "POST",
    `${ORCHESTRATOR_LIVE_SESSION_PATH}/release`,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* OrchestratorLive;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.NonEmptyString })),
        ),
        Effect.mapError(
          () => new OrchestratorLiveError({ status: 400, detail: "A session id is required." }),
        ),
      );
      yield* service.release(input.sessionId);
      return HttpServerResponse.empty({ status: 204 });
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
);

/** `{ sessionId }`, the body of the agent-call release and heartbeat routes. */
const agentCallSessionRef = HttpServerRequest.HttpServerRequest.pipe(
  Effect.flatMap((request) =>
    request.json.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
      ),
    ),
  ),
  Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.NonEmptyString }))),
  Effect.mapError(
    () => new OrchestratorLiveError({ status: 400, detail: "A session id is required." }),
  ),
);

/**
 * GPT-Live voice calls with one agent. Starting a session answers (claims) the
 * call for this device, which then keeps the call's lease with heartbeats
 * (delegations renew it too); delegations carry what was said into the agent's
 * chat and stream its progress back. Needs only vm:operate and the OpenAI key,
 * not the orchestrator.
 */
export const agentCallRouteLayer = Layer.mergeAll(
  HttpRouter.add(
    "POST",
    AGENT_CALL_SESSION_PATH,
    Effect.gen(function* () {
      const session = yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* AgentCallLive;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(Schema.decodeUnknownEffect(AgentCallSessionStartInput)),
        Effect.mapError(
          () =>
            new OrchestratorLiveError({
              status: 400,
              detail: "A valid call and voice connection offer are required.",
            }),
        ),
      );
      const deviceLabel = yield* sessionDeviceLabel(
        yield* SessionStore.SessionStore,
        session.sessionId,
      );
      return yield* service
        .start(input, deviceLabel)
        .pipe(
          Effect.map((result) =>
            HttpServerResponse.jsonUnsafe(result, { headers: { "cache-control": "no-store" } }),
          ),
        );
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  HttpRouter.add(
    "POST",
    AGENT_CALL_GROK_SESSION_PATH,
    Effect.gen(function* () {
      const session = yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* AgentCallLive;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(Schema.decodeUnknownEffect(AgentCallGrokSessionStartInput)),
        Effect.mapError(
          () => new OrchestratorLiveError({ status: 400, detail: "A valid call is required." }),
        ),
      );
      const deviceLabel = yield* sessionDeviceLabel(
        yield* SessionStore.SessionStore,
        session.sessionId,
      );
      return yield* service
        .startGrok(input, deviceLabel)
        .pipe(
          Effect.map((result) =>
            HttpServerResponse.jsonUnsafe(result, { headers: { "cache-control": "no-store" } }),
          ),
        );
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  HttpRouter.add(
    "POST",
    AGENT_CALL_DELEGATION_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* AgentCallLive;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(Schema.decodeUnknownEffect(OrchestratorLiveDelegationInput)),
        Effect.mapError(
          () =>
            new OrchestratorLiveError({
              status: 400,
              detail: "A valid voice delegation is required.",
            }),
        ),
      );
      const outcome = yield* quickWork(yield* service.quickRequest(input));
      if (outcome.kind === "answer")
        return liveWorkResponse(yield* service.spokenBeside(input, outcome.text));
      return liveWorkResponse(
        yield* service.delegate(outcome.alongside ? { ...input, alongside: true } : input),
      );
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  HttpRouter.add(
    "POST",
    AGENT_CALL_SESSION_RELEASE_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* AgentCallLive;
      const input = yield* agentCallSessionRef;
      yield* service.release(input.sessionId);
      return HttpServerResponse.empty({ status: 204 });
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  HttpRouter.add(
    "POST",
    AGENT_CALL_LOOKUP_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* AgentCallLive;
      const voice = yield* VoiceLookups;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
        ),
        Effect.flatMap(Schema.decodeUnknownEffect(AgentCallLookupInput)),
        Effect.mapError(
          () => new OrchestratorLiveError({ status: 400, detail: "A valid lookup is required." }),
        ),
      );
      const speaksFor = yield* service.speaksFor(input.sessionId);
      return lookupResponse(yield* voice.lookup(speaksFor, input.name, input.args));
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
  // The device holding the call checks in; a call whose device stops ends.
  HttpRouter.add(
    "POST",
    AGENT_CALL_SESSION_HEARTBEAT_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthVmOperateScope, {
        requireJsonContentType: true,
      });
      const service = yield* AgentCallLive;
      const input = yield* agentCallSessionRef;
      yield* service.heartbeat(input.sessionId);
      return HttpServerResponse.empty({ status: 204 });
    }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
  ),
);

/** Mints a short-lived OpenAI Realtime or Grok Voice credential without exposing the server key. */
export const orchestratorRealtimeTokenRouteLayer = HttpRouter.add(
  "POST",
  ORCHESTRATOR_REALTIME_TOKEN_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
      rejectSimpleContentTypes: true,
    });
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const settings = yield* settingsService.getSettings;

    if (!settings.orchestrator.enabled) {
      return HttpServerResponse.text("The orchestrator is disabled.", { status: 409 });
    }

    const provider = settings.orchestrator.provider;

    return yield* OrchestratorCredentials.mintRealtimeToken({
      provider,
      model: settings.orchestrator.model,
      voice: settings.orchestrator.voice,
    }).pipe(
      // The only positive record of which model a voice session actually ran
      // on. Settings are read here, at mint time, so an edit reaches the next
      // session rather than a running one — this line is what lets that be
      // checked after the fact instead of inferred.
      Effect.tap((token) =>
        Effect.logInfo("orchestrator realtime session minted", {
          provider: token.provider,
          transport: token.transport,
          model: token.model,
          voice: token.voice,
          configuredModel: settings.orchestrator.model,
          authority: settings.orchestrator.authority,
        }),
      ),
      Effect.map((token) =>
        HttpServerResponse.jsonUnsafe(
          {
            value: token.value,
            model: token.model,
            voice: token.voice,
            provider: token.provider,
            transport: token.transport,
            ...(token.expiresAt === undefined ? {} : { expiresAt: token.expiresAt }),
            ...(token.realtimeUrl === undefined ? {} : { realtimeUrl: token.realtimeUrl }),
          },
          { headers: { "cache-control": "no-store" } },
        ),
      ),
      Effect.catchTag("OrchestratorApiKeyMissingError", () =>
        Effect.succeed(
          HttpServerResponse.text("No orchestrator API key is configured.", { status: 409 }),
        ),
      ),
      Effect.catchTag("OrchestratorTokenMintError", (error) =>
        // The detail comes from the voice backend and may name the account;
        // log it, but return something generic so it does not surface in the
        // renderer. The one exception is a spent balance: that names nothing
        // sensitive, is the only thing the user can actually act on, and
        // reading as a generic failure sent them debugging the app instead of
        // their billing.
        Effect.logWarning("orchestrator realtime token mint failed", {
          provider,
          status: error.status,
          detail: error.detail,
        }).pipe(
          Effect.as(
            OrchestratorCredentials.isQuotaExhausted(error.status, error.detail)
              ? HttpServerResponse.text(
                  OrchestratorCredentials.describeMintFailure(error.detail) ??
                    OrchestratorCredentials.quotaExhaustedMessage(provider),
                  { status: 402 },
                )
              : HttpServerResponse.text("Could not start a voice session.", { status: 502 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      HttpRequestSecurityError: HttpServerRespondable.toResponse,
      ServerSettingsError: (error) =>
        Effect.logWarning("orchestrator settings unavailable", { cause: error }).pipe(
          Effect.as(HttpServerResponse.text("Settings unavailable.", { status: 500 })),
        ),
    }),
  ),
);

/**
 * Runs one command on the host and returns its output to the voice orchestrator.
 *
 * Through a shell deliberately: pipes and globs are most of what makes looking
 * around a machine practical, and refusing them pushed the model into
 * contortions that were harder to reason about than the shell itself. Read-only
 * is instructed rather than enforced — `assessCommand` blocks only the handful
 * of irreversible actions that a mis-transcribed sentence could otherwise
 * trigger.
 */
/** Runs one read-only host lookup for the orchestrator's voice. */
export const orchestratorLookupRouteLayer = HttpRouter.add(
  "POST",
  ORCHESTRATOR_LOOKUP_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope, {
      requireJsonContentType: true,
    });
    const voice = yield* VoiceLookups;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const input = yield* request.json.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        FileSystem.Size(JSON_CONTROL_ROUTE_MAX_BODY_BYTES),
      ),
      Effect.flatMap(Schema.decodeUnknownEffect(OrchestratorLookupInput)),
      Effect.mapError(
        () => new OrchestratorLiveError({ status: 400, detail: "A valid lookup is required." }),
      ),
    );
    return lookupResponse(yield* voice.lookup(ORCHESTRATOR_THREAD_ID, input.name, input.args));
  }).pipe(Effect.catchTag("OrchestratorLiveError", liveRouteError)),
);

export const orchestratorRunCommandRouteLayer = HttpRouter.add(
  "POST",
  ORCHESTRATOR_RUN_COMMAND_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthTerminalOperateScope, {
      requireJsonContentType: true,
    });
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const settings = yield* settingsService.getSettings;
    if (!settings.orchestrator.enabled) {
      return HttpServerResponse.text("The orchestrator is disabled.", { status: 409 });
    }

    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawTextOption = yield* readBoundedText(request, JSON_CONTROL_ROUTE_MAX_BODY_BYTES).pipe(
      Effect.option,
    );
    if (Option.isNone(rawTextOption)) {
      return HttpServerResponse.text("Request body is too large.", { status: 413 });
    }
    const parsedBody = decodeJsonObject(rawTextOption.value);
    if (Option.isNone(parsedBody)) {
      return HttpServerResponse.text("Invalid JSON request body.", { status: 400 });
    }
    const payload = parsedBody.value;
    const command = typeof payload.command === "string" ? payload.command : "";
    const cwd = typeof payload.cwd === "string" && payload.cwd.length > 0 ? payload.cwd : undefined;

    const verdict = ReadOnlyCommand.assessCommand(command);
    if (!verdict.ok) {
      // 200 with a refusal rather than an error status: this is an answer the
      // model has to relay, not a transport failure it should retry.
      return HttpServerResponse.jsonUnsafe({ refused: true, reason: verdict.reason });
    }

    // Constructed here rather than taken from context: this is the only route
    // that runs a process, and threading the service through the whole server
    // layer graph for it made every unrelated bootstrap require it too.
    const runner = yield* ProcessRunner.make();
    const platform = yield* HostProcessPlatform;
    const hostEnv = yield* HostProcessEnvironment;
    const windows = platform === "win32";

    return yield* runner
      .run({
        command: windows ? "cmd" : "/bin/sh",
        args: windows ? ["/c", command] : ["-lc", command],
        ...(cwd === undefined ? {} : { cwd }),
        env: scrubServerProcessEnv(hostEnv),
        extendEnv: false,
        timeout: Duration.millis(ReadOnlyCommand.COMMAND_TIMEOUT_MS),
        maxOutputBytes: ReadOnlyCommand.COMMAND_MAX_OUTPUT_BYTES,
        outputMode: "truncate",
        timeoutBehavior: "timedOutResult",
      })
      .pipe(
        Effect.map((result) =>
          HttpServerResponse.jsonUnsafe({
            refused: false,
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.code,
            timedOut: result.timedOut,
            truncated: result.stdoutTruncated || result.stderrTruncated,
          }),
        ),
        // A command that fails is a normal outcome to report, not a route
        // error: the model needs the message so it can say what went wrong.
        Effect.catch((cause) =>
          Effect.logWarning("orchestrator command failed", { cause }).pipe(
            Effect.as(
              HttpServerResponse.jsonUnsafe({
                refused: false,
                stdout: "",
                stderr: "The command could not be run.",
                exitCode: null,
                timedOut: false,
                truncated: false,
              }),
            ),
          ),
        ),
      );
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      HttpRequestSecurityError: HttpServerRespondable.toResponse,
      ServerSettingsError: (error) =>
        Effect.logWarning("orchestrator settings unavailable", { cause: error }).pipe(
          Effect.as(HttpServerResponse.text("Settings unavailable.", { status: 500 })),
        ),
    }),
  ),
);
