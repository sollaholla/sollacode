# Shared Backend Architecture

Shared Backend is Solla Code's core, app-wide provider session multiplexing architecture. It allows multiple independent Solla Code threads — across ordinary project chats, follow-ups, side chats, delegated chats, background workers, and concurrent Git worktrees — to share a single warm provider session per `(instanceId, modelSelection, trustBoundary)` while keeping every thread's transcript, directory, diffs, checkpoints, and lifecycle strictly isolated.

All server runtime code lives under [`apps/server/src/provider/sharedBackend/`](../../apps/server/src/provider/sharedBackend/) with zero coupling to Vibe or any specific provider driver. Contracts live in [`packages/contracts/src/sharedBackend.ts`](../../packages/contracts/src/sharedBackend.ts) and [`packages/contracts/src/settings/server.ts`](../../packages/contracts/src/settings/server.ts); shared client state, subscriptions, commands, and pure selectors live in [`packages/client-runtime/src/state/sharedBackend.ts`](../../packages/client-runtime/src/state/sharedBackend.ts) and [`packages/client-runtime/src/state/sharedBackendSelectors.ts`](../../packages/client-runtime/src/state/sharedBackendSelectors.ts).

## System overview

```mermaid
flowchart LR
  Clients["Web / Desktop / Mobile<br/>(client-runtime atoms & selectors)"]
  WS["WebSocket RPC<br/>sharedBackend.* & server.updateSettings"]
  PS["ProviderService<br/>(turnDispatch / sessionLifecycle)"]
  EL["SharedBackendEligibilityPolicy<br/>& TrustBoundary Resolver"]
  PM["SharedBackendPoolManager"]
  POOL["SharedBackendPool<br/>+ SharedThreadMultiplexer"]
  MCP["McpHttpServer /mcp<br/>(shared-backend-mux toolkit)"]
  HOST["SharedBackendSessionHost<br/>(e.g. AntigravityAcpSharedBackendHost)"]
  DED["Dedicated Per-Chat<br/>ProviderAdapter"]

  Clients <--> WS
  WS <--> PM
  PS --> EL
  EL -- "eligible" --> PM
  EL -- "fail-closed fallback" --> DED
  PM --> POOL
  POOL --> HOST
  HOST <--> MCP
  MCP <--> POOL
```

## Eligibility and fail-closed isolation

[`eligibility.ts`](../../apps/server/src/provider/sharedBackend/eligibility.ts) centralizes all admission, isolation, lane, and trust-boundary decisions in pure functions governed by `SharedBackendEligibilityPolicy`:

- **App-wide surface classification:** `classifySharedBackendSurface` classifies each thread as `chat`, `side-chat`, `delegated`, `vibe-worker`, `agent`, or `isolated`.
  - Default policy (`DEFAULT_SHARED_BACKEND_ELIGIBILITY_POLICY`) allows `chat`, `side-chat`, `delegated`, and `vibe-worker` (in the separate `background` lane), and isolates `vm-agent` (`allowVmAgents: false`).
  - Orchestrator, Agent Builder, and Vibe Reviewer/Advisor/Release/Deploy threads are always `isolated`.
- **Fail-closed fallbacks:** Any turn that does not meet eligibility routes transparently to a dedicated per-chat provider session with a typed `SharedBackendIneligibilityReason`:
  - `chat_mode_standard` (`ServerSettings.chatMode !== "shared-backend"`)
  - `provider_unsupported` (`providerCapabilities.supportsSharedBackend !== true`)
  - `runtime_mode_isolated` (`approval-required` and `auto-accept-edits` stay dedicated so interactive approvals work without privilege escalation; `full-access` and `auto` are eligible)
  - `interaction_mode_isolated`
  - `model_policy_disallows_shared_model` (per-thread `ModelAccessPolicy` blocks the provider's configured shared model)
  - `attachments_require_dedicated_session`, `standalone_slash_command`, `live_steer_requires_dedicated_session`, and `pending_context_recovery`.

## Pool keying, trust boundaries, and multi-worktree anchoring

Every eligible turn resolves a `SharedBackendTrustBoundary` and canonical `SharedBackendPoolKey`:

```text
PoolKey = (instanceId, canonicalModelSelection, trustBoundary.key)
TrustBoundary = (lane, surfaceClass, runtimeMode, interactionMode, projectId | global)
```

- **Scheduling lanes:** Interactive user chats (`lane: "interactive"`) and background workloads (`lane: "background"`) never share a trust boundary or starve each other.
- **Project isolation:** With `isolateByProject: true` (the default), distinct projects use separate pools so project context never bleeds across unrelated repositories.
- **Multi-worktree anchoring (critical invariant):** Ephemeral per-thread `worktreePath` and `cwd` are **never** included in `SharedBackendTrustBoundary.key` or `SharedBackendPoolKey`.
  - Each pool anchors its long-lived provider process at a stable, non-ephemeral `anchorCwd` — the project's main repository `workspaceRoot` (or a neutral anchor directory when a thread has no project).
  - `SharedBackendHostStartInput.allowedRoots` grants the shared session access across the project workspace root, Solla's worktrees root, any configured `backupWorktreesDir`, and admitted worktree directories.
  - Every `SharedMuxTurnSubmission` and `ActiveMuxThreadView` carries explicit per-thread `workingDirectory`, `worktreePath`, `projectWorkspaceRoot`, and `branch` fields. The shared backend prompt enforces executing every file read, file edit, and shell/git command inside the target thread's exact `workingDirectory`.
  - Solla's orchestration read model, git diffs, checkpoints, terminals, and worktree cleanup remain strictly bound to each individual thread — deleting or rotating a worktree never tears down the shared backend process anchored outside it.

## Multiplexer and scoped `shared-backend-mux` MCP capabilities

Each `SharedBackendPool` owns a `SharedThreadMultiplexer` ([`SharedThreadMultiplexer.ts`](../../apps/server/src/provider/sharedBackend/SharedThreadMultiplexer.ts)) and mints a pool-scoped Bearer credential in `McpSessionRegistry` bound strictly to the `shared-backend-mux` capability (zero access to unrelated workspace/orchestration/vibe/preview MCP tools).

Calls to `/mcp` authenticate that token through [`McpHttpServer.ts`](../../apps/server/src/mcp/McpHttpServer.ts) and [`SharedBackendMuxBroker.ts`](../../apps/server/src/provider/sharedBackend/SharedBackendMuxBroker.ts), exposing five tools in [`SharedBackendMuxToolkit`](../../apps/server/src/mcp/toolkits/sharedBackendMux/tools.ts):

| Tool                      | Purpose                                                                                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mux_list_active_threads` | Lists currently admitted threads with `prompt`, `previousMessages`, `workingDirectory`, `worktreePath`, `projectWorkspaceRoot`, `branch`, and live concurrency state.                                   |
| `mux_read_thread`         | Reads the full payload for one currently active `threadId`, returning `newlyAdmitted` threads and concurrency state.                                                                                    |
| `mux_post_update`         | Posts a non-terminal `"working"` or `"waiting"` progress update for an active `threadId` (mapped to `ProviderRuntimeEvent`s on that thread).                                                            |
| `mux_complete_thread`     | Delivers the final assistant response for an active `threadId`, releases its concurrency slot, promotes queued threads up to `maxActiveThreads`, and returns `{ newlyAdmitted, concurrency, allDone }`. |
| `mux_get_status`          | Reads live `{ maxActiveThreads, activeCount, queuedCount, completedCount, drainingOverLimit }` and any `newlyAdmitted` threads.                                                                         |

### Admission, live concurrency scaling, and routing protection

- `SharedThreadMultiplexer` maintains an active window capped at `maxActiveThreads` (`1..32`, default `4`) and a FIFO queue with 1-based `queuePosition` and `queueDepth`.
- Scaling `maxActiveThreads` up immediately promotes queued threads; scaling down marks `drainingOverLimit: true` and pauses new admissions without interrupting active turns.
- All tool calls validate pool ownership and active admission (`POOL_MISMATCH`, `UNKNOWN_THREAD`, `THREAD_NOT_ACTIVE`, `ALREADY_COMPLETED`, `THREAD_CANCELLED`, `EMPTY_RESPONSE`), rejecting cross-pool or prompt-injected completions for inactive/unknown threads.
- Cancelling a thread removes it immediately if queued, or marks it cancelled and settles its completion deferred if active, without tearing down sibling threads in the pool.

## Sub-agent hard-disable (3-layer defense in depth)

To ensure the single warm shared backend genuinely multiplexes threads itself rather than spawning nested sub-agents that defeat prompt-cache sharing and concurrency bounds, every shared backend session disables `invoke_subagent`, `define_subagent`, `manage_subagents`, `swarm`, and `run_workflow` at three layers:

1. **Ephemeral `PreToolUse` deny hook:** [`acquireNoSubagentHookWorkspace`](../../apps/server/src/provider/sharedBackend/noSubagentHook.ts) writes a scoped `.agents/hooks.json` + `.agents/deny-subagents.mjs` strictly under `<stateDir>/shared-backend-hooks/<poolId>/` (never inside any user repository or worktree) and removes it deterministically via Effect `Scope` finalization when the pool closes.
2. **Immutable system prompt rules:** [`buildSharedBackendSystemPrompt`](../../apps/server/src/provider/sharedBackend/sharedBackendPrompt.ts) embeds non-overridable rules forbidding delegation, enforcing per-thread isolation against prompt injection, and requiring explicit per-thread `workingDirectory` targeting.
3. **Host permission/tool-call enforcement:** The `SharedBackendSessionHost` intercepts tool permission requests and rejects any forbidden sub-agent/swarm/workflow tool name (including provider-qualified aliases) while emitting `onForbiddenToolAttempt`.

## Rolling context rotation and crash recovery

- **Rolling context rotation:** `SharedBackendPool` tracks cumulative `contextTokens`, `contextLimitTokens`, and `cacheHitRate` from host usage reports. When `contextTokens >= contextRotationTokens` (default `300,000`, configurable `50,000..1,000,000`) — or when a user invokes `sharedBackend.rotatePool` or switches Chat Mode back to `standard` — `SharedBackendPoolManager`:
  1. Calls `pool.beginDraining("rotating" | "draining", { extractQueued })` to stop new admissions on the outgoing pool.
  2. Migrates queued turns (preserving their completion deferreds) into a fresh successor pool on rotation.
  3. Lets all active turns in the outgoing pool finish cleanly, then closes the outgoing host and revokes its scoped MCP credential.
- **Event-driven dispatch & crash recovery:** `SharedBackendPool` uses an Effect `Queue`-driven dispatch loop (zero polling or timer sleeps). On transient crashes or unexpected exits, it retries up to `DEFAULT_MAX_CRASH_RETRIES` (2) times with a fresh `SharedBackendSessionHost` and a `recovery` dispatch prompt listing uncompleted active threads; stalled completions retry up to `DEFAULT_MAX_STALLED_CONTINUATIONS` (3) times before failing pending turns explicitly. On shutdown, the Antigravity host sends graceful `session/close` before closing stdin or tearing down the child process.

## Driver-agnostic `SharedBackendSessionHost` boundary

[`SharedBackendSessionHost`](../../apps/server/src/provider/sharedBackend/types.ts) and `SharedBackendSessionHostFactory` isolate driver protocol details from the multiplexer and pool manager:

```ts
export interface SharedBackendSessionHost {
  readonly driverKind: ProviderDriverKind;
  readonly sessionId: string;
  readonly pid: number | undefined;
  readonly sendPrompt: (
    text: string,
  ) => Effect.Effect<SharedBackendHostPromptResult, SharedBackendHostError>;
  readonly cancelTurn: Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
}
```

- **Current implementation:** [`AntigravityAcpSharedBackendHost.ts`](../../apps/server/src/provider/sharedBackend/AntigravityAcpSharedBackendHost.ts) runs one warm `agy acp --stdio` process per pool, attaches Solla's Streamable HTTP `/mcp` server via ACP `mcpServers`, maps model/effort options, streams usage/cache telemetry, and enforces sub-agent denial.
- **Adding future drivers:** Supporting Shared Backend on Claude, Codex, Cursor, Grok, or OpenCode requires only implementing a `SharedBackendSessionHostFactory`, registering it with `SharedBackendPoolManager`, and setting `supportsSharedBackend: true` in [`providerCapabilities.ts`](../../apps/server/src/provider/providerCapabilities.ts) — with no changes required in `SharedThreadMultiplexer`, `SharedBackendPool`, contracts, or client surfaces.

## Wire contracts and client runtime

- **Settings (`packages/contracts/src/settings/server.ts`):** `ServerSettings.chatMode` (`"standard" | "shared-backend"`) and `ServerSettings.sharedBackend` (`maxActiveThreads`, `contextRotationTokens`, `defaultInstanceId`, `instances[instanceId]`).
- **Live RPCs (`packages/contracts/src/rpc/sharedBackend.ts`):**
  - `sharedBackend.getStatus` — returns `SharedBackendStatusSnapshot` (`chatMode`, `pools`, `threads`, `updatedAt`).
  - `sharedBackend.subscribe` — live stream of `SharedBackendStatusSnapshot` updates.
  - `sharedBackend.setConcurrency` — live global or per-instance concurrency update (`1..32`, or `null` to clear an instance override).
  - `sharedBackend.rotatePool` / `sharedBackend.stopPool` — pool lifecycle controls scoped by `poolId` or `instanceId`.
- **Shared client runtime (`packages/client-runtime`):**
  - `createSharedBackendEnvironmentAtoms` manages per-`environmentId` subscriptions across local, remote, and relay connections, marks snapshots `stale` across reconnects, and degrades cleanly to `support: "unsupported"` when connected to an older server without `sharedBackend.*` handlers.
  - Pure selectors in `sharedBackendSelectors.ts` (`isSharedBackendChatMode`, `isProviderSharedBackendSupported`, `resolveSharedBackendModelSelection`, `resolveSharedBackendConcurrency`, `selectThreadSharedBackendState`, `selectInstanceSharedBackendSummary`, `findSharedBackendPolicyConflicts`) and Chat Mode-aware helpers in `modelSelection.ts`, `modelSelectionSync.ts`, `threadProviderAssignments.ts`, and `threadActivity.ts` keep Web, Desktop, and Mobile behavior consistent.
