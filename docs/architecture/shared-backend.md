# Shared Backend

The [instance registry](../../apps/server/src/provider/Layers/ProviderInstanceRegistryHydration.ts) wraps every driver in a [shared conversation adapter](../../apps/server/src/provider/Layers/sharedConversation.ts). Standard mode uses each driver's regular sessions. Shared mode keeps one native conversation on the selected provider account. The context and filesystem access are shared across projects. A Solla transcript is a display and routing boundary only.

## Provider choices

`sharedBackend.providerSelections` maps a driver to an optional account, model and options. Each patch replaces one driver's whole selection. A null entry clears it. The [shared resolver](../../packages/shared/src/serverSettings.ts) checks that the assigned and target accounts belong to the same driver. Without an explicit choice, clients and dispatch resolve the primary eligible instance or the first available instance, its default or first model and High effort when supported. Standard mode ignores the map.

The composer previews the effective selection. [Turn dispatch](../../apps/server/src/orchestration/Layers/providerCommandReactor/turnDispatch.ts) resolves it again before model policy checks, session setup and handoff. The chat's saved assignment stays separate from the live session's selection so disabling sharing restores that assignment. A steer targets the existing live turn.

The [settings listener](../../apps/server/src/orchestration/Layers/providerCommandReactor/sharedBackendHandoff.ts) compares the new choices with live sessions. A changed running turn uses the ordinary settings-update handoff, guarded by its active turn ID. The command omits model selection so dispatch resolves the latest choice without persisting an override to the chat. Concurrent edits share a continuation per source turn. Background work holds the handoff. Pending approvals and questions keep their original session. A `provider.shared.turn` activity links status to the specific turn on each client.

## Dispatch and replies

1. The adapter starts one native session in the filesystem root with full access. It keeps a local session record for each Solla chat. The persisted cursor is a marker that tells the next session to recover from the Solla transcript. The native conversation ID never becomes an individual chat’s resume or fork target. Configured `modelSelection` (including reasoning effort and fast-mode options), compaction threshold, token optimizer, default `interactionMode`, and clean `messageText` propagate across initial start, subsequent turns, idle option changes, handoffs, and restart recovery identically to standard mode.
2. The [JSON protocol](../../apps/server/src/provider/Layers/sharedConversationProtocol.ts) carries the chat and request IDs, working directory, message, interaction mode, active request count, and image references. Each chat's scoped shell client travels with its own instructions. The host never adopts a chat's process credentials. Images reference stored files, including for pasted content. Codex also receives native local image paths. Protocol guidance explicitly gives a single active request full dedicated focus and forbids premature stopping, hyper-literal under-scoping, or unconditional `AGENT_STOP` signoffs.
3. The first request starts a native turn. Further requests steer that turn. The adapter serializes changes to the session and prompt acceptance, with no account capacity gate. Only drivers without live steering wait for native completion. The legacy concurrency fields still decode for settings compatibility.
4. The agent sends newline-delimited JSON. Both IDs must match an outstanding request. A working or waiting report changes only that chat’s status. An update emits an assistant item. A final emits the reply and completes the logical turn immediately. The router discards raw host output, malformed frames, wrong IDs and late replies.
5. Solla checks active requests every 30 seconds and groups reminders for silent requests after 90 seconds and five minutes. Ten minutes of silence ends the stale request. When only one request is active on the shared host, active reasoning deltas and in-flight/completed native host tool calls refresh that request's liveness so deep reasoning and long-running tools do not trigger false mid-turn `statusCheck` interruptions or timeouts. If the native turn ends with missing replies, the host gets one formatting reminder before the remaining requests fail. Stopping one request leaves its siblings active. A native disconnect ends outstanding turns.

### What earns a prompt

Every prompt makes the provider read the whole shared conversation again, so the adapter sends one only when the agent can't already know what it says.

- **Results of the agent's own calls.** The MCP server marks each observation with the account that got the answer (`answeredTo`). When that is the running host, a failure or receipt waits 30 seconds. More work on that chat drops a failure; a receipt stays until the chat's final. Receipts also tell the agent in the tool result itself to send the final. Results that went elsewhere, process exits and answers from people still wake the host at once.
- **Native tool calls.** With several chats active, [`chatsWorkedOn`](../../apps/server/src/provider/sharedHostActivity.ts) credits a call to the chat whose working directory it names, for up to 30 minutes per call. A directory two chats share names nobody.
- **Status checks.** A check that goes out takes along chats due within the next minute. No chat is checked later than its own deadline.

### Text the conversation already holds

The introduction and tool-client rules that the server attaches to messages are the same for every chat. [`SharedRepeatedText`](../../apps/server/src/provider/sharedRepeatedText.ts) sends each once and then a short form that points back to it. Every message still carries its own chat's client command. The short forms name the `instructions` command as the way back, and a chat whose tools differ from the earlier ones is still told to list its own. A text counts as held once the agent has answered a chat that carried it. It goes out in full again after a compaction, restart, model change or failed turn, and after 18 messages, because some providers compact without saying so. A follow-up's `activeContext` leaves out what that same message adds.

### Usage limits

When the provider refuses a prompt or ends a turn with a usage limit, the adapter [holds](../../apps/server/src/provider/sharedUsageHold.ts) the conversation: requests stay open, new ones are taken in, and nothing reaches the provider. The reset time comes from the refusal, the last rate-limit event or the account snapshot. Without one the hold ends after 1, 5 and then 15 minutes. One `missingReplies` prompt ends the hold, with recorded receipts and any message the agent never answered. Queued turns follow once it is answered. A reset more than six hours away, or a fourth refusal in a row, fails the turns with the provider's text, and the usual [recovery rules](../../apps/server/src/orchestration/Layers/providerCommandReactor/recoverySupervision.ts) apply.

The model can see content from every participating chat. Routing checks validate the destination. The model remains responsible for keeping the content of each reply relevant to that chat. Standard mode is appropriate for work that must stay separate.

See [Shared Backend settings](../user/shared-backend-mode.md) for the controls.
