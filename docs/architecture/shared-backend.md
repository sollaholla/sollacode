# Shared Backend

The [instance registry](../../apps/server/src/provider/Layers/ProviderInstanceRegistryHydration.ts) wraps every driver in a [shared conversation adapter](../../apps/server/src/provider/Layers/sharedConversation.ts). Standard mode uses each driver's regular sessions. Shared mode keeps one native conversation on the selected provider account. The context and filesystem access are shared across projects. A Solla transcript is a display and routing boundary only.

## Provider choices

`sharedBackend.providerSelections` maps a driver to an optional account, model and options. Each patch replaces one driver's whole selection. A null entry clears it. The [shared resolver](../../packages/shared/src/serverSettings.ts) checks that the assigned and target accounts belong to the same driver. Without an explicit choice, clients and dispatch resolve the primary eligible instance or the first available instance, its default or first model and High effort when supported. Standard mode ignores the map.

The composer previews the effective selection. [Turn dispatch](../../apps/server/src/orchestration/Layers/providerCommandReactor/turnDispatch.ts) resolves it again before model policy checks, session setup and handoff. The chat's saved assignment stays separate from the live session's selection so disabling sharing restores that assignment. A steer targets the existing live turn.

The [settings listener](../../apps/server/src/orchestration/Layers/providerCommandReactor/sharedBackendHandoff.ts) compares the new choices with live sessions. A changed running turn uses the ordinary settings-update handoff, guarded by its active turn ID. The command omits model selection so dispatch resolves the latest choice without persisting an override to the chat. Concurrent edits share a continuation per source turn. Background work holds the handoff. Pending approvals and questions keep their original session. A `provider.shared.turn` activity links status to the specific turn on each client.

## Dispatch and replies

1. The adapter starts one native session in the filesystem root with full access. It keeps a local session record for each Solla chat. The persisted cursor is a marker that tells the next session to recover from the Solla transcript. The native conversation ID never becomes an individual chat’s resume or fork target. Configured `modelSelection` (including reasoning effort and fast-mode options), compaction threshold, token optimizer, default `interactionMode`, and clean `messageText` propagate across initial start, subsequent turns, idle option changes, handoffs, and restart recovery identically to standard mode.
2. The [JSON protocol](../../apps/server/src/provider/Layers/sharedConversationProtocol.ts) carries the chat and request IDs, working directory, message, interaction mode, active request count, and image references. Each chat's scoped shell client travels with its own instructions. The host never adopts a chat's process credentials. Images reference stored files, including for pasted content. Codex also receives native local image paths. Protocol guidance explicitly gives a single active request full dedicated focus and forbids premature stopping, hyper-literal under-scoping, or unconditional `AGENT_STOP` signoffs.
3. The first request starts a native turn. Further requests steer that turn. The adapter serializes changes to the session and prompt acceptance. Which requests may join is decided by the [queue](#one-agent-one-background-job). Drivers without live steering take one request at a time. The legacy concurrency fields still decode for settings compatibility.
4. The agent sends newline-delimited JSON. Both IDs must match an outstanding request. A working or waiting report changes only that chat’s status. An update emits an assistant item. A final emits the reply and completes the logical turn immediately. The router discards raw host output, malformed frames, wrong IDs and late replies.
5. Solla checks active requests every 30 seconds and groups reminders for silent requests after 90 seconds and five minutes. Ten minutes of silence ends the stale request. When only one request is active on the shared host, active reasoning deltas and in-flight/completed native host tool calls refresh that request's liveness so deep reasoning and long-running tools do not trigger false mid-turn `statusCheck` interruptions or timeouts. If the native turn ends with missing replies, the host gets one formatting reminder before the remaining requests fail. Stopping one request leaves its siblings active. A native disconnect ends outstanding turns and lets every idle chat go (see [A replaced conversation](#a-replaced-conversation)).

### One agent, one background job

Each account has one conversation and so one running agent. [`sharedAdmission.ts`](../../apps/server/src/provider/sharedAdmission.ts) decides whose turn starts next. These rules came out of an [offline comparison](../operations/2026-12-24-shared-mode-architecture-evaluation.md) with separate sessions and with the earlier rules.

- **Background work** is any turn Solla starts by itself, told apart by its message ID: Vibe builds, reviews, releases and deploys, agents' scheduled tasks, and automatic continues in Agent mode. One such job is active at a time.
- **People join at once.** Up to six requests can be active together. A person's message goes ahead of waiting background work, but after three in a row one background turn gets its chance.
- **Waiting gives the place away.** A request that waits for a long process or an answer is parked and stops counting. Its result wakes it later.
- **New background work gets a fresh conversation** once the current one has grown by 40,000 tokens, because every call reads all of it again. The size is the one the provider reports (`thread.token-usage.updated`). Without a report, 16 tool calls count as grown. The next job waits until the active ones finish, unless only parked requests keep the conversation open. People never wait for this. If they keep the conversation open, the job joins it after 10 minutes.
- **Send now** and **Move to front** pass all of these rules, up to the six active requests.

The capacity activity tells clients the position, the limit that applies (one for a job behind another job), and `savingUsage` when the wait is on purpose.

#### Why this design

Weighted tokens and waits over seven workloads and three seeds, with a 60-minute and a 5-minute prompt cache:

|                                               | Before: six at once | Now: focused  | Separate session per chat, one at a time |
| --------------------------------------------- | ------------------- | ------------- | ---------------------------------------- |
| Weighted tokens, all work                     | 181.8 M / 182.3 M   | −4% / −4%     | −11% / −5%                               |
| Weighted tokens, Vibe builds and reviews      | 42.7 M / 42.7 M     | −8% / −8%     | −6% / −4%                                |
| Weighted tokens, eight-hour day               | 72.5 M / 72.5 M     | −7% / −7%     | −3% / −2%                                |
| Weighted tokens, four chats of a person       | 4.9 M / 4.9 M       | +4% / +4%     | −25% / −4%                               |
| Calls that only keep the design going         | 204                 | 143           | 78                                       |
| Share of input read from the cache            | 96.6% / 96.6%       | 96.1% / 96.0% | 94.3% / 93.2%                            |
| Person's wait during Vibe work, median / 90th | 102 s / 44 min      | 27 s / 119 s  | 9 min / 33 min                           |
| Refusals on a small account                   | 2 to 3              | 0             | not measured                             |

Separate sessions keep each chat's context small, but a person waits for the whole turn in front of them, and chats that return after the cache expired pay for their history again. They had to save 15% at both cache lifetimes to replace the conversation. The [evaluation](../operations/2026-12-24-shared-mode-architecture-evaluation.md) has the method, every workload, and the assumptions under which the result changes.

### What earns a prompt

Every prompt makes the provider read the whole shared conversation again, so the adapter sends one only when the agent can't already know what it says.

- **Results of the agent's own calls.** The MCP server marks each observation with the account that got the answer (`answeredTo`). When that is the running host, a failure or receipt waits 30 seconds. More work on that chat drops a failure; a receipt stays until the chat's final. Receipts also tell the agent in the tool result itself to send the final. Results that went elsewhere, process exits and answers from people still wake the host at once.
- **Native tool calls.** With several chats active, [`chatsWorkedOn`](../../apps/server/src/provider/sharedHostActivity.ts) credits a call to the chat whose working directory it names, for up to 30 minutes per call. A directory two chats share names nobody.
- **Status checks.** A check that goes out takes along chats due within the next minute. No chat is checked later than its own deadline.

### Staying on the request

The provider can compact or lose the conversation at any time, so each chat's request is also kept in Solla. [`SharedContextState`](../../apps/server/src/provider/sharedContextState.ts) holds a compact record: goal, newest steering, limits the person set, working directory, images, receipts and whether an outcome is unknown. It is saved after every change and read back at startup.

- **What counts as the goal.** [`readSharedMessage`](../../apps/server/src/provider/sharedRequestGoal.ts) takes the message as the person wrote it, without the text Solla adds around it, and decides what it means for the work before it. A `goal` replaces it. A `reply` ("yes", an answered question) keeps the goal and becomes steering. A `continue`, including Solla's own recovery messages, changes nothing.
- **What the next request takes over.** Continuing, or sending the same goal again after a failure, takes over everything. A new goal takes nothing from finished or stopped work. After a failure it keeps the person's limits and any unknown outcome. Submissions of an earlier request are listed as `earlierReceipts`, which never complete the new one.
- **Across accounts.** All accounts share one [`SharedWorkMemory`](../../apps/server/src/provider/sharedWorkMemory.ts) of each chat's last request, so a chat keeps its work when it moves. A saved row that is older than what the chat did elsewhere is ignored.
- **When a record is sent.** The adapter tracks which chats the conversation still holds. A compaction or restart clears that, and an interruption with an unknown outcome clears it for that chat. The next accepted prompt about the chat, wake-ups included, then carries its record, and the rules if those are gone. Other chats' records stay out of it. An ordinary prompt adds nothing.
- **Whose receipt it is.** The MCP server notes the running request before a tool call starts. A result that arrives after that request ended is credited to it, never to the chat's next one.
- **Results and stops that were not delivered.** If the provider refuses a wake-up, its results stay queued. A prompt about some chats leaves the results of the others in the queue. A stop the provider did not hear is named in the next prompt.
- **Replies that settle nothing yet.** A final that was begun before a follow-up arrived is shown as an update, and the request stays open. So is the first final of a Vibe chat that [says it submitted](../../apps/server/src/provider/sharedClaimCheck.ts) without a receipt: the agent is told to look at the current state and submit only if it is missing. The second final always counts.
- **When a reply began.** That is when its message began, so a provider adapter has to start a new message for the text that answers a new prompt. If a message ends halfway through a reply, the reader completes the reply from the next message and keeps the time it began.

#### A replaced conversation

A conversation is replaced after a disconnect, a model change, or once it is full. A full one is replaced when the last request ends, not when the next one arrives. Idle chats are let go at that point: they disappear from `listSessions`, so their next message goes through the ordinary recovery and brings the chat's history. For finished work the adapter shortens that history to the opening request and the newest messages, so that a fleet of returning chats does not fill the new conversation. Unfinished or stopped work brings all of it. Coming back does not install the rules again if the new conversation already has them. A message that was already on its way carries a `historyNote` instead, which points the agent to `thread_history_query`.

The [drift audit](../operations/2026-12-23-shared-mode-drift-audit.md) lists what these rules fix, what the tests prove, and what still depends on the model.

### Text the conversation already holds

The introduction and tool-client rules that the server attaches to messages are the same for every chat. [`SharedRepeatedText`](../../apps/server/src/provider/sharedRepeatedText.ts) sends each once and then a short form that points back to it. Every message still carries its own chat's client command. The short forms name the `instructions` command as the way back, and a chat whose tools differ from the earlier ones is still told to list its own. A text counts as held once the agent has answered a chat that carried it. It goes out in full again after a compaction, restart, model change or failed turn, and after 18 messages, because some providers compact without saying so. A follow-up's `activeContext` leaves out what that same message adds.

### Saving usage for people

[`sharedUsagePacing.ts`](../../apps/server/src/provider/sharedUsagePacing.ts) stops background work from _starting_ when a usage window that applies to its model is 75% used, or 90% for windows longer than six hours. Running turns, wake-ups, follow-ups and people are never held.

- The adapter keeps the newest live reading of each window and compares it with the account's stored usage. The newer one counts. An account change clears them.
- A reading holds until the window's reset, because usage doesn't fall before that. Then the turn starts by itself. A window without a reset time only counts while its reading is fresh, and then a turn is let through to get a new one.
- The chat is told once per window, also when its message is stopped and sent again. After a server restart it is told once more. **Start now** and **Send now** override the wait. Nothing fails or moves to another model or account because of pacing.
- Without usage windows there is nothing to pace by. The one-job rule still applies, and a refusal is handled as below.

### What each provider supports

| Provider    | Message into a running turn | Reports its size | Usage windows to pace by       | A chat's own session is resumed by |
| ----------- | --------------------------- | ---------------- | ------------------------------ | ---------------------------------- |
| Codex       | Yes                         | Yes              | Plan windows                   | `thread/resume` on the app server  |
| Claude      | Yes                         | Yes              | Plan windows, one per report   | A new process with `resume`        |
| Antigravity | Yes                         | Yes              | One window per group of models | Its conversation ID                |
| Grok        | Yes                         | Yes              | Plan windows                   | Its ACP session ID                 |
| Cursor      | Yes                         | No               | None                           | Its ACP session ID                 |
| OpenCode    | Yes                         | Yes              | None                           | Its session ID on the local server |
| Muse        | Yes                         | Yes              | None, spending is per session  | Its session ID                     |
| Kimi        | No                          | No               | Plan windows                   | Its ACP session ID                 |
| Deep Code   | No                          | No               | None, prepaid credit           | Its session ID                     |
| MCP bridge  | Depends on the harness      | No               | None                           | Depends on the harness             |

The last column is what separate sessions would use. Shared mode never resumes a chat's own session.

### Usage limits

Pacing leaves room but can't rule out a refusal: a running turn is never stopped, and other apps can use the same account. When the provider refuses a prompt or ends a turn with a usage limit, the adapter [holds](../../apps/server/src/provider/sharedUsageHold.ts) the conversation: requests stay open, new ones are taken in, and nothing reaches the provider. The reset time comes from the last rate-limit event or the account snapshot, and only counts as certain when the provider named the limit or its window reads 100% used. Otherwise the hold ends after 1, 5 and then 15 minutes, because the refusal may be brief throttling. A window at 95 to 99% is only believed once those three tries were refused. The same goes for a full Claude plan window while extra usage pays past it: Claude then reports the plan as `rejected` with every normal reply, and `isUsingOverage` tells the two apart. The live report decides, and the stored reading fills in when it doesn't say. A lower usage reading ends a hold early if the account had read as used up. One `missingReplies` prompt ends the hold, with recorded receipts and any message the agent never answered. Queued turns follow once it is answered. A certain reset more than six hours away, or no reset left to wait for after the tries, fails the turns with the provider's text, and the usual [recovery rules](../../apps/server/src/orchestration/Layers/providerCommandReactor/recoverySupervision.ts) apply.

The model can see content from every participating chat. Routing checks validate the destination. The model remains responsible for keeping the content of each reply relevant to that chat. Standard mode is appropriate for work that must stay separate.

See [Shared Backend settings](../user/shared-backend-mode.md) for the controls.
