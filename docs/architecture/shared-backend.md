# Shared Backend Architecture

Shared Backend is Solla Code's core, app-wide provider session multiplexing architecture. It allows multiple independent Solla Code threads — ordinary project chats and their follow-ups across concurrent Git worktrees (other surfaces when the eligibility policy admits them) — to share a single warm provider session per `(instanceId, modelSelection, trustBoundary)` while keeping every thread's transcript, directory, diffs, checkpoints, and lifecycle strictly isolated.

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
  HOST["SharedBackendSessionHost<br/>(AntigravityAcpSharedBackendHost or<br/>AdapterSharedBackendHost)"]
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
  - Default policy (`DEFAULT_SHARED_BACKEND_ELIGIBILITY_POLICY`) admits ordinary `chat` threads only. `side-chat`, `delegated`, `vibe-worker` and `vm-agent` stay on dedicated sessions, because a pooled turn only holds the pool's mux tools: side chats coordinate through `thread_collaboration`, delegated workers report back through collaboration tools, and a Vibe Builder must call `vibe_submit_work`. A policy that admits Vibe workers puts them in the separate `background` lane.
  - Orchestrator, Agent Builder, and Vibe Reviewer/Advisor/Release/Deploy threads are always `isolated`.
  - The classifier and the default pooled surfaces (`DEFAULT_POOLED_SHARED_BACKEND_SURFACES`) live in `@t3tools/shared/sharedBackendSurface`, so server and clients cannot drift. Clients combine them with each provider's advertised `runtimeCapabilities.sharedBackendRuntimeModes` in `isSharedBackendPoolThread` and `sharedBackendSettingsForThread` (`packages/client-runtime/src/state/sharedBackendSelectors.ts`). A chat that does not pool on its provider reads Standard mode, so the composer, chat assignments, bulk assignments and paused-chat switches leave its own model and effort alone instead of forcing the pool's.
- **Fail-closed fallbacks:** Any turn that does not meet eligibility routes transparently to a dedicated per-chat provider session with a typed `SharedBackendIneligibilityReason`:
  - `chat_mode_standard` (`ServerSettings.chatMode !== "shared-backend"`)
  - `provider_unsupported` (`providerCapabilities.supportsSharedBackend !== true`, which is every extension provider, or no host can run the thread's instance because it is missing, disabled or of another driver; `SharedBackendPoolManager.decideRoute` checks this before admitting, so the turn falls back instead of failing)
  - `runtime_mode_isolated` (`approval-required` and `auto-accept-edits` stay dedicated so interactive approvals work without privilege escalation; `full-access` and `auto` are eligible on Antigravity, and adapter-backed pools admit `full-access` only through their host's `supportedRuntimeModes`, read from `ProviderOrchestrationCapabilities.sharedBackendRuntimeModes` and advertised to clients as `runtimeCapabilities.sharedBackendRuntimeModes`, because a provider's own Auto sandbox is scoped to the session's folder while a pool works across thread worktrees outside it)
  - `interaction_mode_isolated`
  - `model_policy_disallows_shared_model` (per-thread `ModelAccessPolicy` blocks the provider's configured shared model)
  - `attachments_require_dedicated_session` (the provider's pool agent cannot open an image file, so `ProviderOrchestrationCapabilities.sharedBackendOpensImageFiles` is false, or an attached image has no saved file). Claude, Codex and Deep Code pool image turns: the mux thread view carries `attachments` (`name`, `mimeType`, and the saved copy's `path` under the attachments directory, which is one of the pool's permitted roots), and the pool agent opens each file with its own tool. Other providers send images natively, so their image turns stay dedicated.
  - `standalone_slash_command`, `live_steer_requires_dedicated_session`, and `pending_context_recovery`.
- **Binding mark:** a pooled turn writes `runtimePayload.sharedBackend: true` on the thread's session binding; any turn or session start on a dedicated adapter session writes `false`, so the binding never claims a fallen-back chat is pooled.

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

| Tool                      | Purpose                                                                                                                                                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mux_list_active_threads` | Lists currently admitted threads with `prompt`, `previousMessages`, `workingDirectory`, `worktreePath`, `projectWorkspaceRoot`, `branch`, and live concurrency state.                                                          |
| `mux_read_thread`         | Reads the full payload for one currently active `threadId`, returning `newlyAdmitted` threads and concurrency state.                                                                                                           |
| `mux_post_update`         | Posts a non-terminal `"working"` or `"waiting"` progress update for an active `threadId` (emitted on that thread as its own completed `assistant_message` item, `<turnId>:progress:<n>`, never as a `task.*` background task). |
| `mux_complete_thread`     | Delivers the final assistant response for an active `threadId`, releases its concurrency slot, promotes queued threads up to `maxActiveThreads`, and returns `{ newlyAdmitted, concurrency, allDone }`.                        |
| `mux_get_status`          | Reads live `{ maxActiveThreads, activeCount, queuedCount, completedCount, drainingOverLimit }` and any `newlyAdmitted` threads.                                                                                                |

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

- **Rolling context rotation:** `SharedBackendPool` tracks cumulative `contextTokens`, `contextLimitTokens`, and `cacheHitRate` from host usage reports. When `contextTokens` reaches `contextRotationTokens` (default `300,000`, configurable `50,000..1,000,000`), lowered to 80% of the model's context window when the provider reports one (`effectiveContextRotationTokens`, so a 200k-window model rotates before its own compaction rewrites the shared session) — or when a user invokes `sharedBackend.rotatePool` or switches Chat Mode back to `standard` — `SharedBackendPoolManager`:
  1. Calls `pool.beginDraining("rotating" | "draining", { extractQueued })` to stop new admissions on the outgoing pool.
  2. Migrates queued turns (preserving their completion deferreds) into a fresh successor pool on rotation.
  3. Lets all active turns in the outgoing pool finish cleanly, then closes the outgoing host and revokes its scoped MCP credential.
- **Event-driven dispatch & crash recovery:** `SharedBackendPool` uses an Effect `Queue`-driven dispatch loop (zero polling or timer sleeps). On transient crashes or unexpected exits, it retries up to `DEFAULT_MAX_CRASH_RETRIES` (2) times with a fresh `SharedBackendSessionHost` and a `recovery` dispatch prompt listing uncompleted active threads; stalled completions retry up to `DEFAULT_MAX_STALLED_CONTINUATIONS` (3) times before failing pending turns explicitly. On shutdown, the Antigravity host sends graceful `session/close` before closing stdin or tearing down the child process.

## Adapter-backed hosts (every built-in provider except Antigravity)

[`AdapterSharedBackendHost.ts`](../../apps/server/src/provider/sharedBackend/AdapterSharedBackendHost.ts) runs a pool's warm session through the provider instance's own adapter, so Claude, Codex, Cursor, Grok, OpenCode, Deep Code, Muse Code and Kimi pools reuse everything their dedicated sessions already do: the instance's binary, account home and environment, model and effort mapping, MCP attachment and failure text. `SharedBackendPoolManager.resolveHostFactory` picks the host per instance: Antigravity keeps its ACP host, every other instance gets an adapter host built on `ProviderInstanceRegistry`.

- **Hidden host thread.** The session runs on a thread id starting with `shared-backend-pool:` ([`hostThreads.ts`](../../apps/server/src/provider/sharedBackend/hostThreads.ts)). No chat exists for it. ProviderService's adapter event consumer hands that thread's events to the host instead of ingesting them; account-wide events (`account.rate-limits.updated`, `account.updated`, `auth.status`) still reach ProviderService so usage bars stay current. `ProviderService.listSessions` and `stopAll` never report the host thread as a chat, and `stopAll` closes pools before stopping provider sessions so a pool never restarts a host during shutdown.
- **Mux credential.** The host binds the pool's `shared-backend-mux` credential as the host thread's `McpProviderSession`. Adapters with native host tools (Claude, Codex) attach it natively. Every other provider also gets a pool-scoped shell MCP client (`createMcpShellBridge`, mux-only instructions) on each dispatch prompt, the same fallback its dedicated chats use. The client file is removed when the host closes.
- **Pool rules.** Claude reads the host profile (`readSharedBackendHostProfile`) and replaces Solla's per-chat system prompt (which names chat tools the pool credential does not grant) with the pool's rules. Codex receives them as its every-turn agent context. Providers without session instructions receive them, with the shell-bridge instructions when the provider has no native MCP, at the top of a session's first dispatch and again after the provider reports a context compaction (`thread.state.changed` to `compacted` or a `context_compaction` item). Other dispatches carry a one-line reminder (`SHARED_BACKEND_RULES_REMINDER`), so the shared context does not grow by the full rules each time. A restarted session is a new host, so recovery gets the full rules too. Only Claude and Codex report compaction today, and both carry the rules as session instructions; the other adapters' pools get the full rules again when the pool rotates (at most 80% of the context window) or restarts.
- **Project instructions.** The session starts at the pool's anchor, the project's main checkout, so the provider loads that checkout's `AGENTS.md` / `CLAUDE.md`. Thread worktrees of the same project normally carry the same files. (Antigravity runs from its hook workspace instead.)
- **Nobody watches the thread.** Approval requests are answered by the host (`acceptForSession` in `full-access`/`auto` outside plan mode, `decline` otherwise, reads always allowed); structured questions get a fixed answer telling the agent to decide from the thread's instructions or ask through `mux_complete_thread`. A dispatch that goes 15 minutes without any event from the provider is interrupted as a retryable error; any event resets the clock, so a long multiplexed dispatch is never cut off while it works.
- **Turn results.** `sendPrompt` resolves on the host thread's `turn.completed`. A failed turn keeps the provider's own error text, so threads pause for usage limits or sign-in exactly as they do on dedicated sessions; only `failureKind: "retryable-upstream"` is retried. `session.exited` is a retryable crash. Usage counts per model request as it arrives (`last*Tokens` on `thread.token-usage.updated`, which also reports the model's window), so each chat is charged when it completes mid-dispatch; a turn's own `turnUsage` total replaces those counts when it ends. Codex, OpenCode, Muse and Grok report per request; Claude, Cursor, Kimi and Deep Code report a turn's usage when it ends, so their tokens land on the chat that completes next.
- **Instance rebuilds.** An account switch or settings change rebuilds the provider instance. The host watches `ProviderInstanceRegistry` changes and ends itself as a retryable exit, so the pool restarts its session on the rebuilt adapter with the new credentials.

### Sub-agents on adapter-backed hosts

Each provider's own sub-agent tools (`sharedBackendSubagentToolsFor`: Claude `Task`/`Agent`, Codex `spawn_agent` and friends, OpenCode and Cursor `task`, Kimi `Task`/`CreateSubagent`, and `task`/`spawn_agent` for Grok, Muse and Deep Code) are named in the pool's rules. Claude also removes them from the session (`disallowedTools`). For every provider the host interrupts the dispatch as soon as a `collab_agent_tool_call` item or one of those tool names starts, and reports it through `onForbiddenToolAttempt`; the pool then re-dispatches, and repeated attempts end in its stalled-continuation limit. Claude, Codex, OpenCode, Muse and Deep Code classify sub-agent calls as `collab_agent_tool_call`; the ACP providers (Cursor, Grok, Kimi) report only a tool title, so for them the check is by name and the pool rules are the main guard.

### Verification

`AdapterSharedBackendHost.test.ts` covers the host contract for each driver and runs pool admission, per-worktree isolation, per-chat usage and Drain & Stop through a real mux MCP endpoint. Each provider's adapter test also runs one pool dispatch on the real adapter with its existing mock shell (`runSharedBackendPoolDispatch` in `provider/testUtils`): the pool endpoint or shell client reaches the provider, the rules reach the session, the dispatch ends on the adapter's own `turn.completed`, and closing the host ends the session.

### Delivery receipts

A pooled turn's `message.delivered` receipt is published when the pool agent is first shown that turn's prompt: by `mux_list_active_threads`, `mux_read_thread`, or the `newlyAdmitted` list on any other mux tool result (`onAnnounced` in `SharedThreadMultiplexer`). Admission alone is not receipt, since the agent may still be busy with other chats. The dispatch route still reports `messageDeliveryReceipts: false`, so nothing waits on the receipt; it only moves the chat's message from **Queued** to **Received** and keeps a delivered message from being carried into a later dedicated turn.

### Reactors on pooled threads

Some reactors assume a dedicated session. They ask `sharedBackendThreadCheck` (a thread counts as pooled from its first shared turn until it goes back to a dedicated session or Chat Mode returns to Standard) and adjust:

- `ProjectCheckReactor` runs the project's check after a completed pooled turn whose checkpoint diff (`thread.turn-diff-completed`, captured against that thread's worktree) lists changed files, in whichever order the diff and the turn completion arrive. Claude's native Stop hook is not on a pool session, and the pool reports no file-change items. Non-git workspaces have no checkpoint diff, so their pooled turns are not checked.
- `IdleCompactionService` skips pooled threads; their pool rotates instead.
- The provider command reactor does not carry "undelivered" earlier messages into a pooled turn, does not stop Claude monitors on `AGENT_STOP`, and does not restart a session when the model selection changes.

## Dedicated-only providers

`ServerProviderRuntimeCapabilities.sharedBackendUnsupportedReason` says why a provider stays dedicated. Today the only value is `extension-provider`: an external MCP provider bridge owns its own sessions, so Solla cannot host one shared session for it. Clients turn it into Settings copy with `describeSharedBackendUnsupportedReason`; an older server sends no reason and gets the generic sentence.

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

- **Implementations:** [`AntigravityAcpSharedBackendHost.ts`](../../apps/server/src/provider/sharedBackend/AntigravityAcpSharedBackendHost.ts) runs one warm `agy acp --stdio` process per pool, attaches Solla's Streamable HTTP `/mcp` server via ACP `mcpServers`, maps model/effort options, streams usage/cache telemetry, and enforces sub-agent denial. [`AdapterSharedBackendHost.ts`](../../apps/server/src/provider/sharedBackend/AdapterSharedBackendHost.ts) serves every other built-in provider through its adapter (above).
- **Adding a driver:** a new built-in driver gets a pool through its adapter once its adapter honours the host thread's `McpProviderSession` and `SessionAgentContext` like a chat's, its sub-agent tool names are added to `sharedBackendSubagentToolsFor`, and `supportsSharedBackend` is `true` in [`providerCapabilities.ts`](../../apps/server/src/provider/providerCapabilities.ts). An adapter that builds its own system prompt should also read the host profile, as Claude's does. A provider that cannot run a session without a chat attached needs its own `SharedBackendSessionHostFactory` in `resolveHostFactory`, or stays dedicated with a `sharedBackendUnsupportedReason`.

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

## Pooled turns and a chat's own session

- A chat that moved onto a pool can keep an idle dedicated session from an earlier turn. `ProviderService.listSessions` lists the pool's running virtual session over that idle one, so orchestration sees the pooled turn as the chat's active turn.
- `sendTurn` and `startSession` never detach a thread whose pooled turn is still active or queued. A send that has to run dedicated fails with a validation error instead, which leaves the message parked until the pooled turn ends. Stop and provider switches end the pooled turn through `interruptTurn` first.
