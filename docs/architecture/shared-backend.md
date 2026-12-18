# Shared Backend

The [instance registry](../../apps/server/src/provider/Layers/ProviderInstanceRegistryHydration.ts) wraps every driver in a [shared conversation adapter](../../apps/server/src/provider/Layers/sharedConversation.ts). Standard mode uses each driver's regular sessions. Shared mode keeps one native conversation on the selected provider account. The context and filesystem access are shared across projects. A Solla transcript is a display and routing boundary only.

## Provider choices

`sharedBackend.providerSelections` maps a driver to an optional account, model and options. Each patch replaces one driver's whole selection. A null entry clears it. The [shared resolver](../../packages/shared/src/serverSettings.ts) checks that the assigned and target accounts belong to the same driver. Without an explicit choice, clients and dispatch resolve the primary eligible instance or the first available instance, its default or first model and High effort when supported. Standard mode ignores the map.

The composer previews the effective selection. [Turn dispatch](../../apps/server/src/orchestration/Layers/providerCommandReactor/turnDispatch.ts) resolves it again before model policy checks, session setup and handoff. The chat's saved assignment stays separate from the live session's selection so disabling sharing restores that assignment. A steer targets the existing live turn.

The [settings listener](../../apps/server/src/orchestration/Layers/providerCommandReactor/sharedBackendHandoff.ts) compares the new choices with live sessions. A changed running turn uses the ordinary settings-update handoff, guarded by its active turn ID. The command omits model selection so dispatch resolves the latest choice without persisting an override to the chat. Concurrent edits share a continuation per source turn. Background work holds the handoff. Pending approvals and questions keep their original session. A `provider.shared.turn` activity links status to the specific turn on each client.

## Dispatch and replies

1. The adapter starts one native session in the filesystem root with full access. It keeps a local session record for each Solla chat. The persisted cursor is a marker that tells the next session to recover from the Solla transcript. The native conversation ID never becomes an individual chat’s resume or fork target.
2. The [JSON protocol](../../apps/server/src/provider/Layers/sharedConversationProtocol.ts) carries the chat and request IDs, working directory, message, interaction mode and image references. Each chat's scoped shell client travels with its own instructions. The host never adopts a chat's process credentials. Images reference stored files, including for pasted content. Codex also receives native local image paths.
3. The first request starts a native turn. Further requests steer that turn. The adapter serializes changes to the session and prompt acceptance, with no account capacity gate. Only drivers without live steering wait for native completion. The legacy concurrency fields still decode for settings compatibility.
4. The agent sends newline-delimited JSON. Both IDs must match an outstanding request. A working or waiting report changes only that chat’s status. An update emits an assistant item. A final emits the reply and completes the logical turn immediately. The router discards raw host output, malformed frames, wrong IDs and late replies.
5. Solla checks active requests every 30 seconds and groups reminders for silent requests after 90 seconds and five minutes. Ten minutes of silence ends the stale request. If the native turn ends with missing replies, the host gets one formatting reminder before the remaining requests fail. Stopping one request leaves its siblings active. A native disconnect ends outstanding turns.

The model can see content from every participating chat. Routing checks validate the destination. The model remains responsible for keeping the content of each reply relevant to that chat. Standard mode is appropriate for work that must stay separate.

See [Shared Backend settings](../user/shared-backend-mode.md) for the controls.
