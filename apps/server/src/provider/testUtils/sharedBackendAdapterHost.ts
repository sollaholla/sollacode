/**
 * Runs one Shared Backend pool dispatch through a real provider adapter, the
 * way a pool does in production: a host thread on the adapter, its events
 * handed to the host, the pool's rules and shell client on the prompt.
 */
import {
  EnvironmentId,
  SharedBackendPoolId,
  ThreadId,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { ProviderAdapterError } from "../Errors.ts";
import type { ProviderInstance } from "../ProviderDriver.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { makeAdapterSharedBackendHostFactory } from "../sharedBackend/AdapterSharedBackendHost.ts";
import {
  deliverSharedBackendHostEvent,
  isSharedBackendHostThreadId,
} from "../sharedBackend/hostThreads.ts";

export const POOL_MCP_ENDPOINT = "http://127.0.0.1:3773/mcp";
export const POOL_RULES = "POOL RULES for the shared provider session.";
export const POOL_SHELL_INSTRUCTIONS =
  "[Shared Backend pool tools] mux client [/Shared Backend pool tools]";
export const POOL_DISPATCH = "Serve the admitted threads.";

const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);

/** JSON text of a recorded provider request, for substring assertions. */
export const requestText = (value: unknown): string =>
  value === undefined ? "" : encodeJson(value);

export const runSharedBackendPoolDispatch = (input: {
  readonly adapter: ProviderAdapterShape<ProviderAdapterError>;
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly anchorCwd: string;
  readonly modelSelection: ModelSelection;
}) =>
  Effect.gen(function* () {
    // ProviderService hands host-thread events to the pool's host.
    yield* Stream.runForEach(input.adapter.streamEvents, deliverSharedBackendHostEvent).pipe(
      Effect.forkChild,
    );
    const host = yield* makeAdapterSharedBackendHostFactory({
      instanceId: input.instanceId,
      driverKind: input.driverKind,
      resolveInstance: Effect.succeed({
        instanceId: input.instanceId,
        driverKind: input.driverKind,
        enabled: true,
        adapter: input.adapter,
      } as unknown as ProviderInstance),
      createShellBridge: () => Effect.succeed(POOL_SHELL_INSTRUCTIONS),
    }).start({
      poolId: SharedBackendPoolId.make(`pool-${input.driverKind}-real`),
      instanceId: input.instanceId,
      anchorCwd: input.anchorCwd,
      allowedRoots: [input.anchorCwd],
      modelSelection: input.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      mcpServer: { name: "t3-code", url: POOL_MCP_ENDPOINT, authorizationHeader: "unused" },
      mcpCredential: {
        environmentId: EnvironmentId.make("environment-pool"),
        threadId: ThreadId.make(`shared-backend-pool:pool-${input.driverKind}-real`),
        providerSessionId: "pool-session",
        providerInstanceId: input.instanceId,
        endpoint: POOL_MCP_ENDPOINT,
        authorizationHeader: "Bearer pool-token",
        capabilities: new Set(["shared-backend-mux"]),
      },
      systemPromptAppend: POOL_RULES,
      disableSubagents: true,
    });
    const result = yield* host.sendPrompt(POOL_DISPATCH);
    yield* host.close;
    const leftOver = (yield* input.adapter.listSessions()).some((session) =>
      isSharedBackendHostThreadId(session.threadId),
    );
    return { result, hostSessionLeftOver: leftOver };
  });
