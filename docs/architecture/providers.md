# Provider architecture

Clients use the Effect RPC contracts in [`packages/contracts/src/rpc.ts`](../../packages/contracts/src/rpc.ts). User actions become orchestration commands through the shared client runtime. Clients do not call provider adapters directly. HTTP handles environment discovery, authentication, snapshots, and history; authenticated WebSocket RPC handles interactive operations and subscriptions. See [Connection runtime](./connection-runtime.md).

Built-in drivers materialize scoped provider instances for Codex, Claude, Cursor, Grok, OpenCode, Antigravity, Deep Code, Muse Code, Kimi Code, and the generic `mcpBridge` external-provider contract. The provider-instance registry owns each instance scope, so disabling, removing, or reconfiguring one instance releases only that instance’s processes and sessions.

Mid-turn human input is dispatched on a per-thread priority lane and carries the exact provider
instance and active turn it was meant to steer. The service does not resume or replace a session for
that request, and each adapter validates the target again at its native send boundary. If the target
has ended or a successor now owns the session, the adapter fails closed and orchestration re-arms the
durable queued delivery. Synthetic Agent continuations and startup auto-resume prompts stay on the
ordinary work lane. A mid-turn Grok follow-up that was already delivered into the live turn is a
steer, not later user intent: native synthetic-dispatch admission must not cancel the resume after
the auto-resume message is already in the thread. Repeated steers for the same live provider target
remain FIFO through provider-native admission, but the next steer does not wait for the previous
prompt response to finish. Grok exposes that admission boundary from its concurrent ACP prompt
runtime; providers whose send call is already an admission acknowledgement release the lane when
that call returns.

Grok background commands arrive as `_x.ai/session/update` (`task_backgrounded` / `task_completed`) or the dedicated `_x.ai/task_*` notifications. The Grok adapter maps those onto the shared `task.started` / `task.completed` stream so the right-panel task list and agent-mode continuation wait on them. Per-task stop is `_x.ai/task/kill`.

Grok provider health checks only `initialize` and `authenticate`. They do not call `session/new`, because Grok waits there for the user's own MCP servers (including npx plugins) and a hung plugin used to mark a working CLI as "ACP startup timed out". After authenticate they also call `_x.ai/billing` so Refresh on the usage pill is not stuck on a 15-minute-old snapshot. A handshake that still times out is a warning with built-in models, not a hard error.

Grok sessions bound MCP plugin startup (`GROK_MCP_STARTUP_TIMEOUT_SECS=8`) and cap `session/new` at 45s so a stuck npx server cannot freeze the GUI while `grok` in a TTY still comes up.

Grok (and other ACP agents) stream `agent_thought_chunk` before the first `agent_message_chunk`. High-effort Grok 4.6 / Grok Build can think for a long time in that gap. The adapter maps those chunks onto `reasoning_text` and a single collapsed "Thinking" activity so the chat timeline moves as soon as the TTY would, instead of sitting blank until the first spoken token.

Grok sessions run with concurrent prompts (`concurrentPrompts` on the ACP session runtime). Grok queues overlapping `session/prompt` requests itself (visible in `_x.ai/queue/changed`) and runs each at the next turn boundary; serializing them client-side left mid-turn user messages stuck inside our process. The queue notification is the admission receipt, so the UI can distinguish a locally persisted message from one Grok has actually accepted even while the prompt RPC remains open. About a second after the last waiting row is admitted — or immediately on empty-composer Enter — clients dispatch a dedicated per-thread promotion for the oldest uncovered message ID only. The adapter sends `x.ai/queue/interject` for that row, waits for its `message.delivered` read receipt, then the next row; interjecting the whole batch at once stalls Grok. The separate steer and cancellation lanes remain free to admit those targets or stop the session while promotion waits. A target must first appear in an authoritative native queue snapshot; an unrelated newer snapshot cannot prove that a not-yet-admitted target was already promoted. Promotion does not succeed when the notification is merely written or when a row merely disappears: it waits without a short wall-clock deadline for exact proof that Grok adopted the target as its running prompt or that the target's native prompt RPC was consumed successfully. A changed row version is retried once with the fresh version; an unchanged unrelated snapshot keeps waiting; a stopped session, ended native turn, failed target admission, or retained row produces a correlated terminal failure. The reactor filters IDs already covered by durable delivery or promotion activities, so a reload, process restart, or ambiguous transport retry can safely submit the same batch with a new request ID. It projects a request-correlated `provider.queue.promoted` or `provider.queue.promote.failed` terminal activity for the whole original batch so clients release only the matching lock. Stop remains separate: it sends two JSON-RPC 2.0 `session/cancel` notifications (no `id`, with `_meta.cancelTrigger: "esc"`) before interrupting in-flight prompt RPCs. Encoding cancel as a request with an empty `id` is ignored by Grok.

Grok models advertise reasoning-effort levels in ACP model metadata (`_meta.supportsReasoningEffort` / `reasoningEfforts`). Because health checks skip `session/new`, discovery reads the catalog from the `initialize` response `_meta.modelState` (which mirrors ACP's `SessionModelState`) and maps the levels onto the standard `effort` model-option descriptor so the composer shows the same dropdown as other providers, and the adapter applies a selection through `session/set_model` with `_meta.reasoningEffort` (confirmed back by a `model_changed` notification). `session/set_config_option` does not exist on Grok.

Deep Code runs `deepcode --exec --prompt` per turn and resumes with `--resume <sessionId>` after reading `~/.deepcode/projects/<projectCode>/sessions-index.json`. Model and effort ride on `DEEPCODE_MODEL` / `DEEPCODE_REASONING_EFFORT`. The CLI prints the final assistant reply only; there is no streamed tool protocol, and exec cannot confirm permission prompts.

Claude sessions reach the API through a private route on a loopback relay
(`ClaudeTokenOptimizerProxy`). [Shared Backend](./shared-backend.md) lets sessions on one
provider instance reuse the listener while keeping request state separate. Claude Code keys first-party behavior off `ANTHROPIC_BASE_URL`: native 1M windows
for models without a `[1m]` id, honoring `autoCompactWindow`, and deferring MCP tools behind tool
search. `claudeSessionProxyEnvironment` (`packages/shared/src/claudeEnvironment.ts`) therefore sets
`_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1` when the relay's upstream is unset or
`https://api.anthropic.com`. It is never set for gateways or when any `CLAUDE_CODE_USE_*` provider
mode is on; those flags are read with the CLI's own boolean rules.
On server startup and before applying provider overrides, `restoreInheritedClaudeEnvironment`
strips the relay tags and first-party flag. When `ANTHROPIC_BASE_URL` matches the tagged relay,
it restores the original upstream or unsets the URL for the default API. An untagged URL can
be a user-configured gateway, so a loopback address alone is insufficient to discard it.
The relay passes `defer_loading` tools and non-text
`tool_result` blocks, such as `tool_reference`, through unchanged. The window applies to resumed
sessions too, but Claude Code latches a resumed conversation's declared tools, so a session that
started without tool search keeps sending every MCP schema; only new sessions defer them.

## External MCP provider driver

`mcpBridge` launches one user-configured local executable per enabled provider instance with the official MCP TypeScript SDK `StdioClientTransport`. All Solla threads for that instance are multiplexed over the one stdio process, but every application operation includes an explicit Solla thread/session ID. MCP supplies transport and JSON-RPC; `solla.provider-bridge/1` is Solla’s separately versioned provider lifecycle and event contract.

The driver validates the external descriptor before use, maps and validates ordered events, deduplicates external event IDs, then stamps Solla driver/instance/thread identity. A stale event cursor triggers `thread_read` resynchronization. Descriptor capabilities decide whether model switching happens in-session or by rotating the provider session; they also gate turn/task stop, auxiliary text generation, rollback, and fork behavior. See [External MCP provider bridges](../providers/mcp-bridge.md).

## Client transport

Provider maintenance owns one request per provider instance and serializes commands
by the driver's package-manager lock key. Interruption publishes a terminal action
state before releasing the instance, including when the request is still queued or
verifying the installed version. A rejected duplicate request cannot clear the active
request's state. Settings keeps its local request guard in a ref and mirrors it into
React state, so batched rendering cannot mark a request pending without starting it.

The shared `EnvironmentSupervisor` owns retries and the active session. `RpcSessionFactory` establishes one connection attempt, while shell and thread services own their subscriptions and caches. Transport readiness and data synchronization are separate states. See [Connection runtime](./connection-runtime.md) for ownership and failure behavior.

## Server-side orchestration layers

Provider runtime events flow through queue-based workers:

1. **ProviderRuntimeIngestion** - consumes provider runtime streams, emits orchestration commands
2. **ProviderCommandReactor** - reacts to orchestration intent events, dispatches provider calls
3. **CheckpointReactor** - captures git checkpoints on turn start/complete, publishes runtime receipts

The workers expose drain and receipt boundaries for deterministic test synchronization. Explicit Stop cancels pending work before provider teardown; late runtime notifications cannot reopen a stopped session.

Provider handoffs fence teardown by the outgoing provider instance and session creation time. When
switching providers or rotating to a fresh session for a model switch, Solla first checks whether
the outgoing provider supports auxiliary text generation, is authenticated/ready, and still has
remaining usage quota (and did not just end on a refusal or quota/auth error). When eligible, the
outgoing provider authors a structured, read-only handoff prompt embedded as `authoredHandoff`
inside the bounded `t3.provider-handoff` payload; when the outgoing provider is out of usage,
unsupported, unhealthy, or fails/times out during generation, Solla falls back transparently to
the deterministic persisted context digest. The
outgoing control action conditionally releases only the projection it observed and preserves the
replacement delivery. A replacement that starts during the interrupt therefore retains its working
status, work obligation, and MCP credential. A failed native resume gets a new MCP credential before
the fresh fallback is spawned. Explicit Stop also checks live adapters when the projected chat status
is already stopped, so a disconnected chat cannot leave its CLI running unnoticed.

Startup recovery messages have one dispatcher: the durable work scheduler. The ordinary
turn-request worker only wakes it; processing that same synthetic message as live steering can
interrupt the recovery turn that the scheduler just started. Exhausted recovery retries leave a
durable session error explaining why automatic resumption paused.

A fork copies its parent's provider conversation on the reactor's event worker. The scheduler
delivers the fork's first message independently and can claim it during the copy. So the reactor
registers the pending fork when `thread.forked` arrives, before the event is queued. Until the fork
handler settles:

- the `active-turn-recovery` handler hands its claim back with a sleeping reason;
- `ensureSessionForThread` waits on the pending fork, for up to two minutes.

Settling makes handed-back deliveries due and wakes the scheduler. If a turn still wins the race,
neither side overwrites it. The fork handler skips its session write when the session is running
or has an active turn. `forkSessionBinding` returns a live target session instead of binding the
copy over it, both before and after the copy.

Runtime ingestion rejects lifecycle events from an outgoing provider or provider instance once
its replacement owns the session. It also rejects an exit generated before the current session
and conditionally writes against the session it read, so queued teardown cannot overwrite a
concurrent handoff. Rejected exits do not clear the replacement's buffered turn state.

## "No response requested." on Claude

Claude Code writes the assistant line "No response requested." (model `<synthetic>`, no API call) after an interrupted message whenever it resumes a session whose transcript ends on that message. Solla resumes a Claude session every time the chat's model or effort changes, and a settings change interrupts the running turn first, so changing effort mid-turn leaves one of these lines in the history each time. The model reads them as its own replies: on 2026-11-10 two quick effort changes left two in a row, and the model then answered "Settings updated: … continue the current task" with "No response requested." itself and stopped until the person typed "Resume". Every Claude session's fixed system text now includes `CLAUDE_INTERRUPTED_REPLY_NOTE` (ClaudeAdapter), which says those lines come from Claude Code and that the model must answer the newest message. The CLI also uses the same text for one rate-limit error path.

## Auto effort on Claude

A Claude thread whose effort is `auto` runs each message at a level chosen for it. Three pieces make that work, and the third is what makes it save money instead of costing it.

**Choosing.** `chooseAutoEffort` in `packages/shared/src/autoEffort.ts` is a pure function of the message text, attachment count, interaction mode, the level of the work in hand and the agent's standing request. It runs in `sendTurn`, never for a message steered into a running turn, and never calls a model. It judges `messageText`, the message as it was written, which the command reactor passes beside the provider input: by the time `input` reaches the adapter it also carries agent rules, side-chat context and host tool instructions, and judging that put a custom agent on Extra High on every turn (seen live on 0.1.838 to 0.1.840). The agent's request comes from `set_effort`, a tool the session's in-process MCP bridge answers itself (`ClaudeMcpLocalTool`), so only Auto sessions list it and no other provider sees it.

**Applying.** The level is set with the SDK's `applyFlagSettings({ effortLevel })` before the prompt is queued. The provider takes a new level only with the next user message, which is why a level cannot change mid-turn.

**Keeping the cache.** Ground truth from Claude Code 2.1.322 against a local mock: on Fable 5.2, Fable 5.1 and Opus 5.5 a changed level is sent as an effort-only `system` message after the next user message (`{"role":"system","content":[],"output_config":{"effort":"low"}}`), and earlier ones stay in the transcript, including across a resume. That form leaves the prompt cache alone. The CLI also rewrites the request's own top-level `output_config.effort`, and a change there restarts the cache. Opus 5 and older get only the top-level change, so Auto is not offered on them.

The session’s relay handler therefore holds the top-level value of an Auto session at a constant (`pinClaudeRequestEffort`), but only on requests whose conversation carries an effort message. A request without one is forwarded untouched, because there the top-level value is the only one.

Two guards cover what cannot be tested without spending provider quota. The adapter lowers a level through a warm cache only after the relay has seen a request that carries effort in the conversation. And it judges the first request after a change by its `cache_read_input_tokens`: if a conversation of 100,000 tokens or more read back under 70 percent of the previous prompt within four minutes, the model is recorded as restarting the cache and levels are no longer lowered while the cache is warm. Raising is always allowed, since thinking harder about hard work is worth a rewrite and thinking less about one message is not. Both outcomes are logged (`claude.auto-effort.change-kept-cache`, `claude.auto-effort.change-restarted-cache`), and every turn logs its level and reason (`claude.auto-effort.turn`).

The resume cursor stores the level of the work in hand, so a restarted session starts at the level its transcript ended on.

## Idle compaction on Claude

A Claude request refreshes the conversation's prompt cache for a fixed time: an hour on a subscription, five minutes on an API key. The adapter learns which from `usage.cache_creation` and stamps every context reading (`thread.token-usage.updated`) with `promptCacheExpiresAt`, counted from the start of the session's last main-conversation request, not from the end of its reply. The reading is stored as a `context-window.updated` activity, so the server, the composer and a restarted process all judge from the same durable figure. The rules are pure functions in `packages/shared/src/idleCompaction.ts`.

**Before the next message.** `buildSendTurnRequestForThread` in the command reactor sets `compactBeforeSend` on a new turn when the thread runs on Claude, its newest reading is at least 200,000 tokens, the cache has lapsed, the setting is not off, and the thread is not on the kept list. Steers, and turns that start a fresh session from a digest, never get it. Every entry point goes through that function, so a person's message, a scheduled agent task and a message from another chat are treated alike.

The adapter then runs `/compact` inside that turn. Ground truth from Claude Code 2.1.322 against a mock: the command emits `status: compacting`, a `status` carrying `compact_result` (and `compact_error` when it failed or was interrupted), a `compact_boundary` when it compacted, a synthetic assistant note when it did not, and a `result` with `num_turns: 0`. A prompt queued behind the command runs after it even when the command was interrupted. So the adapter does not queue the message behind the command: it holds the message (`ClaudeCompactionStep`), swallows the command's own note and result, and hands the message to the SDK only when the command is over and the turn is still live. The message is built at that point, so it carries the reminder that the history is now a summary. A turn stopped while compacting ends as interrupted with its message undelivered, and `sendTurn` fails, which leaves delivery bookkeeping truthful: `message.delivered` is only ever emitted when the SDK takes the prompt.

**Before the cache expires.** `IdleCompactionService` watches provider runtime events. On a Claude `turn.completed` it sets one in-memory timer per thread for a few minutes before the newest reading's expiry; a later `turn.started` cancels it. When it fires, and the thread is still idle in the read model, it calls `ProviderService.compactIdleSession`, which brings a reaped session back from its cursor and has the adapter run the same step between turns. No turn is started and no message is appended, deliberately: a server-dispatched `/compact` turn would have to be special-cased everywhere a synthetic prompt is (Agent-mode continuation, AGENT_STOP, notifications), and a compaction is not a turn of the conversation. It only runs for hour-long caches; with a five-minute cache it would compact after every short pause.

Both forms tag the `thread.state.changed` detail with `idleCompaction`, which ingestion turns into the row's label.

Not verified against the live API, since tests may not spend provider quota: that compacting just before expiry is billed as a cache read. The adapter logs `claude.idle-compaction.started` and `.finished` with the outcome, and the reactor logs `provider.idle-compaction.before-send`.

## Antigravity ACP sessions

The Antigravity driver discovers models through `agy models` and keeps one long-lived `agy acp --stdio` JSON-RPC subprocess per active session. Model, effort (`thought_level`), and mode (`plan`, `auto`, `accept-edits`, `default`) switches apply in-session via `session/set_config_option` / `session/set_model` without restarting the process. Mid-turn replies steer the active turn via concurrent `session/prompt` (tracking `promptsInFlight` so the turn settles only after the final in-flight prompt finishes), and `interruptTurn` sends `session/cancel` in-process while keeping the warm server alive — avoiding the process kills that caused `agy` to inject server-restart notices into Gemini's context. The native session ID is retained as the resume cursor so unexpected exits, access-mode switches, or server restarts resume via `session/resume` without history replay. Tool updates flow through `normalizeAntigravityToolPayload`, `agent_thought_chunk` streams folded reasoning (with `transcript_full.jsonl` fallback when omitted), and `session/request_permission` routes through `respondToRequest`, except for a tool on Solla's own server.

Background `run_command` (`local_bash`), `schedule` (`local_monitor`), `run_workflow` (`local_agent`), and `invoke_subagent` (`local_agent`) tasks are tracked at the session level so they survive turn boundaries, report `activeBackgroundTaskCount` to prevent premature idle reaping, and emit `task.started` / `task.progress` / `task.completed` onto the shared background-task pipeline (including Agent-mode continuation deferral). When `agy acp` finishes a background task after `session/prompt` has resolved and reactively wakes Gemini up, the adapter updates the background tool row without dropping events and opens a synthetic reactive turn (`turn.started` -> streamed updates -> settled `turn.completed`). `stopTask` kills a uniquely matched POSIX descendant process group for a single background command or falls back to warm in-process `session/cancel` for timers, workflows, and subagents. Stopping a session sends `session/close` and closes `stdin` gracefully, escalating to forced teardown only if a child ignores cancellation or shutdown. See [Antigravity](../providers/antigravity.md).

## Kimi Code over ACP

Kimi (`kimi acp`) uses the shared ACP session runtime but is configured entirely through session config options: `model`, `thinking` (category `thought_level`), and `mode` (`default`, `plan`, `auto`, `yolo`). The adapter writes only values the session advertises. It declares `liveSteering: "unsupported"` because Kimi rejects `session/prompt` while its turn runs (`turn.agent_busy`).

Kimi sends three different requests through `session/request_permission`, distinguishable only by option id. AskUserQuestion uses `q0_opt_<n>` and `q0_skip`. ExitPlanMode uses `plan_*` options and carries the plan as text content. Tool approvals use `approve_once`, `approve_always`, and `reject`. Question answers and plan choices are all tagged `allow_once`, so the adapter classifies before applying any access mode, and answers approvals by option _kind_: Kimi rejects any id it does not know, including the shared helper's `allow-once`.

A JSON-RPC error from a real CLI decodes as a defect (Effect's JSON-RPC serializer keeps only its message), not as a typed `AcpRequestError`. Kimi's "Authentication required" is therefore recognised in both forms. See [Kimi Code](../providers/kimi.md).

## Host tools for every provider

`ProviderService` issues each session a thread-scoped MCP credential and prepares a private shell client before the adapter starts. The client lives at one path per thread (`mcp-tools/thread-<id>.cjs`), rewritten with each session's credential, so instructions a provider already holds keep working after its session is replaced. An adapter that declares `nativeHostTools` (Claude and Codex, both confirmed from recorded tool calls) never receives the client instructions because its session already receives Solla's MCP `initialize` instructions and native tool catalog. Other adapters, including those that also hand their runtime Solla's server, receive the compact `[Solla host tools]` client block on every turn at the final dispatch boundary, after routing or recovery has selected the active session, because none of them reports compaction and a single copy could be summarized away with their only route to the tools. On the first non-slash turn of a thread's session on an unintroduced non-native provider (initial start, provider switch, or fresh unresumed fallback), `ProviderService` also appends `<solla_initialization>` carrying the thread-scoped Solla MCP instructions and an explicit tool-schema discovery reminder (`list` / `describe`), then persists the introduced provider instance in `provider_session_runtime.runtime_payload_json` so subsequent turns and resumed sessions do not repeat it. Alongside `sollaIntroducedProviders`, `ProviderService` tracks `sollaKnownToolsByProvider` from the canonical thread-scoped MCP tool catalog (`apps/server/src/mcp/McpToolCatalog.ts`). Initial turns, fresh provider/model handoffs, and context-recovery resets record the full current tool set as the session baseline without emitting a delta. When an existing or resumed session later gains newly added Solla MCP tools (or newly granted capabilities) on any provider — native or shell-bridge — `ProviderService` computes the exact delta against `sollaKnownToolsByProvider`, appends a concise `<solla_tool_update>` notice to that turn, updates the persisted tool snapshot only after provider acceptance, and lets `ProviderCommandReactor` project a `solla.tools.updated` activity that Web, Desktop, and Mobile collapse to an expandable chip in the chat timeline. The shell client also exposes `instructions` to print live MCP `initialize.instructions` on demand. Standalone provider slash commands are sent unchanged and never mark a provider as introduced or consume a pending tool delta. Session replacement and teardown revoke the credential and remove the helper file.

Antigravity can connect to Solla's server too, but its CLI doesn't say whether it did. Its adapter issues each process an additional credential, whose capabilities follow the chat's (`followsChat`), and rewrites the client block as it sends the prompt, when it knows which process will read it: a process whose credential was given the tool list (`McpSessionRegistry.hasListedTools`) gets the name of its server in place of the client, and any other keeps the client, with a note about Antigravity's sandbox below Full access. See [Antigravity](../providers/antigravity.md#sollas-tools).

### How long one tool call may take

`vibe_verification`, `vibe_submit_work` and `workspace_consult` can hold a call open for up to 240 seconds. A client that gives up first throws the answer away, so each connection is set up for its client's limit. All the numbers, and the two request headers below, are in `apps/server/src/mcp/toolWaits.ts`.

- **Solla can raise the limit:** it allows 285 seconds, the longest wait plus a 45-second margin.
- **Solla can't raise it:** the connection sends `x-solla-tool-call-limit-ms`. The endpoint shortens a longer wait to 20 seconds under that limit, default waits included, so the call answers "still running" with its receipt or thread id.
- **A raised limit must not let a hung tool run longer:** the connection also sends `x-solla-tool-call-usual-ms`. The endpoint ends any call that did not ask to wait at that time, with the MCP timeout error (`-32001`), and interrupts the tool.

The headers go on the request, not the credential, because a provider's own MCP client and the shell client can share one credential and have different limits.

| Client                                                                             | Limit on one tool call                                                                    | Where that comes from                                                                                                                                             | What Solla does                                |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Claude                                                                             | 60 s, the MCP SDK default in Solla's own proxy                                            | `ClaudeMcpSdkProxy.ts`                                                                                                                                            | Raises it for each call that waits             |
| Codex                                                                              | 300 s in 0.150 to 0.179, 120 s in 0.115 to 0.140, 60 s in 0.100 and older                 | `DEFAULT_TOOL_TIMEOUT` in its source. A mock tool on 0.179 confirmed that `tool_timeout_sec` applies                                                              | Sets 285 s                                     |
| Cursor (ACP)                                                                       | 60 s, fixed. Progress messages don't extend it                                            | Cursor staff on its forum, topics [163925](https://forum.cursor.com/t/163925) and [160548](https://forum.cursor.com/t/160548), latest 2026-10-02. Not tested here | Shortens waits to 40 s                         |
| Grok                                                                               | 6000 s                                                                                    | `tool_timeout_sec` in the guide it ships (`07-mcp-servers.md`), checked in 1.0.70. Written for configured servers and assumed for ACP ones                        | Nothing needed                                 |
| OpenCode 1.15.11 and later 1.x                                                     | 60 s, the MCP SDK default. The `timeout` on an added server is used                       | `packages/opencode/src/mcp/index.ts` in each release tag                                                                                                          | Sets 285 s, and ends hung calls at 60 s        |
| OpenCode 1.14.19 to 1.15.10, 2.x, or an unknown version                            | 60 s. Up to 1.15.10 the `timeout` on an added server is ignored. 2.x has not been checked | Same file                                                                                                                                                         | Shortens waits to 40 s                         |
| Muse                                                                               | 300 s, but `muse serve` may move a call to the background at 240 s                        | Schema text in the 1.5.5 binary. Not tested. It has a setting for this, marked experimental, so Solla does not use it                                             | Shortens waits to 220 s                        |
| Antigravity                                                                        | Unknown. The CLI has a limit on MCP calls but doesn't document it                         | A timeout message in the 1.6.4 binary. Not measured, so Solla assumes the usual 60 s                                                                              | Shortens waits to 40 s                         |
| Shell client (Antigravity, Kimi, Deep Code, and any provider without native tools) | 180 s                                                                                     | `McpShellBridge.ts`                                                                                                                                               | Allows 285 s, and ends hung calls at 180 s     |
| `mcpBridge` providers                                                              | Unknown, since the external program owns its client                                       | [External MCP provider bridges](../providers/mcp-bridge.md)                                                                                                       | Asks authors to allow 285 s or send the header |
| Agent CLIs started in a terminal                                                   | Each CLI's own                                                                            | They read their own config                                                                                                                                        | Nothing                                        |

The shell client also depends on the provider's shell tool. Kimi (2.3.1) moves a command to the background after 60 seconds by default and Antigravity soon after it starts, and both report the output later. Deep Code allows 10 minutes. OpenCode ends a command at 120 seconds unless told otherwise, so its adapter declares `shellCommandLimitMs` and waits through its shell client are shortened to 100 seconds. That matters most with an external `serverUrl`, where the shell client is the only route.

Two side effects to know about:

- On Codex older than 0.150, a hung tool now fails at 285 seconds instead of 60 or 120.
- OpenCode uses `timeout` for connecting as well. Solla waits at most 30 seconds for `mcp.add`, then starts the session, and the agent has the shell client until the connection is made.

When a provider changes its limit, change its number in `toolWaits.ts` and the row here. For a new adapter, find the limit first, then raise it or send the header.

## Standing context and Agent-mode rules

A custom agent's identity and purpose, and a side chat's guard, are fixed for the thread (`sessionAgentContext.ts`). Adapters that declare `sessionAgentContext` carry them in session instructions instead of each message: Claude puts them in its system prompt when the session starts (`session-start`), and Codex adds them to the collaboration-mode developer instructions on every turn, which Codex records only when they change and again after compaction (`every-turn`). When the context changes mid-session (a renamed agent, a promoted side chat) a `session-start` adapter gets it on the message until its session restarts. Every other adapter gets it at the top of each message, with the browser policy included. An agent's AGENTS.md overflow notice still goes on the message, and only while it applies. Sessions are reaped after 30 idle minutes, so before this change a custom agent's chat re-sent about 12 KB of identity text, plus the shell-client instructions under a new path, on most turns.

The Agent-mode continue message is one line. Adapters that declare `agentModeRulesInSession` hold the completion contract (`AGENT_MODE_RULES`) in their session instructions; for the rest `ProviderService` swaps in the full-text message (`AGENT_CONTINUE_PROMPT_WITH_RULES`). Turns that fail without a reply leave their prompts in the provider's history, so a run of failed nudges used to stack up the full text and the agent context on each one.

Claude Code keeps only about the first 4,096 characters of an MCP server's instructions. `ClaudeMcpSdkProxy` drops the browser policy from Solla's server instructions, since the policy is already in Claude's system prompt, so the action-approval rule after it reaches the model.

A new provider integration must verify authenticated tool discovery and a history call through its actual runtime, as well as fresh start, resume, and failed-resume fallback. Configuration acceptance is not proof of access: Muse 1.2.1 accepts MCP settings without granting the native capability. Common service tests cover fallback injection independently of adapter-specific configuration, and the real Muse probe exercises the provider's shell tool against an isolated MCP server.

Access-mode acceptance must also exercise a real filesystem operation in a disposable workspace,
including a restricted countercheck. Approval mode and sandbox posture are separate controls:
Muse fixes its sandbox when `muse serve` starts, so changing session approval mode alone cannot
implement Full access. Its adapter owns a scoped host per thread, starts Full access with the
matching sandbox flag, and replaces the host when that grant changes. A dead host invalidates
the session and emits a recoverable exit; restarting resumes its saved cursor. New adapters
must verify host-exit recovery and permission downgrade as well as successful initial startup.

Codex shows why a countercheck needs a destructive command. Its `never` approval policy refuses
commands it rates dangerous, such as a recursive delete, even with no sandbox, because nobody can
be asked. Full access therefore uses a `granular` policy, and the session accepts each request
itself. That policy also raises one approval per MCP tool call, which the session accepts too,
while a question from an MCP server still reaches the person.

Claude Code defers MCP tool schemas behind its `ToolSearch` tool: the model is given tool names, and a schema enters the request only after the model looks the tool up. `ClaudeMcpSdkProxy` therefore forwards Solla's tool list unmarked. A tool that must be in every request can carry `anthropic/alwaysLoad` in its own metadata, and a session's local tools (`ClaudeMcpLocalTool`, such as `set_effort`) are always loaded. Because a deferred tool shows the model only its name, anything the agent must know before it has loaded a tool, such as when to call `request_action_approval`, belongs in the server instructions or the agent context, not only in the tool description. Measured against a mock on Claude Code 2.1.322: with every tool marked always-load a request carried 43 tool definitions (110 KB); unmarked it carries 12 (30 KB), and a deferred tool is found with `ToolSearch`, referenced by a `tool_reference` block, and then executes through the in-process bridge as before.

## Muse activity and terminal ordering

Muse's session lifecycle notifications can continue even when a saved session cannot materialize a live view sidecar. In that mode, view/page is authoritative for transcript delivery and is read through the catalog host, which never loads or owns the thread session. A successful page response from the owning host can still be a stale loaded view. The read-only host must not resume, admit a turn, or acquire the session writer lease. A live terminal is not proof that earlier assistant items have reached Solla. It must not advance the transcript cursor past unread items or stop reconciliation before the final snapshot is delivered.

Provider acceptance must cover the complete lifecycle: admission, intermediate activity, final assistant snapshot, terminal receipt, and settled client state. Include a terminal arriving before a paged final, a terminal during an outstanding page, replay overlap, a frozen owning-host view with advancing durable output, and a failed page. Seeing a working timer or one tool result is insufficient evidence of completed-message delivery.
