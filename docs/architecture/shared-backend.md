# Shared Backend

A chat always owns its native provider session. The [instance registry](../../apps/server/src/provider/Layers/ProviderInstanceRegistryHydration.ts) wraps each built-in provider instance in one [turn worker](../../apps/server/src/provider/Layers/providerTurnWorker.ts). Two accounts for the same driver have separate workers.

## Provider choices

`sharedBackend.providerSelections` maps a driver to an optional account, model and options. Each patch replaces one driver's whole selection. A null entry clears it. The [shared resolver](../../packages/shared/src/serverSettings.ts) checks that the assigned and target accounts belong to the same driver. Without an explicit choice, clients and dispatch resolve the primary eligible instance or the first available instance, its default or first model and High effort when supported. Standard mode ignores the map.

The composer previews the effective selection. [Turn dispatch](../../apps/server/src/orchestration/Layers/providerCommandReactor/turnDispatch.ts) resolves it again before model policy checks, session setup and handoff. The chat's saved assignment stays separate from the live session's selection so disabling sharing restores that assignment. A steer targets the existing live turn.

The [settings listener](../../apps/server/src/orchestration/Layers/providerCommandReactor/sharedBackendHandoff.ts) compares the new choices with live sessions. A changed running turn uses the ordinary settings-update handoff, guarded by its active turn ID. The command omits model selection so dispatch resolves the latest choice without persisting an override to the chat. Concurrent edits share a continuation per source turn. Background work holds the handoff. Pending approvals and questions keep their original session. A `provider.shared.turn` activity links status to the specific turn on each client.

## Dispatch

1. The provider starts or resumes a native session with the effective account and model and the chat's working directory, access mode and tools.
2. [Turn dispatch](../../apps/server/src/provider/Layers/providerService/turnDispatch.ts) passes the send attempt to the adapter's optional admission hook. The worker queues a wakeup in arrival order when the instance is full. The caller retains the request and its cancellation scope. After a wait the admission check compares the prepared choice with current settings. A change rebuilds the request before any native send. Binding checks, context recovery and delivery receipts stay on the ordinary send path.
3. The adapter returns its native turn ID. Questions, approvals, tool calls, deltas, costs and terminal events use the existing provider stream. Steering an active turn and answering a request need no new slot.
4. A matching completion, abort, session exit or stop releases capacity. The worker handles a completion that arrives before the send returns and ignores late completions with a different turn ID. A cancelled wait or failed send also releases its place.

A worker that has to wait reports a `provider.capacity.changed` activity with the originating message ID and current limit. Admission or cancellation clears the wait with a null limit. Only a matching `message.delivered` receipt for the active turn confirms receipt to the user. These transitions stay out of the work log.

The registry subscribes to settings before reading the initial snapshot. Changes to capacity update existing workers without replacing their sessions. Standard mode admits turns without a ceiling. Switching to a lower limit lets running turns finish, including turns already running when sharing was enabled. Raising the limit wakes waiting callers in order. Removing an instance closes its worker and cancels its waiters.

## Native resources

When sharing is enabled, new Claude sessions on an instance use one [loopback HTTP listener](../../apps/server/src/provider/Layers/ClaudeTokenOptimizerProxy.ts). Each session gets an opaque route with its own upstream handler, optimizer state, callbacks and outstanding responses. Closing a session retires just its route. The last close shuts down the listener. Existing sessions keep their original transport when the setting changes.

Codex keeps its per-chat app-server and process-scoped tool configuration. Other drivers keep their native session and transport lifetimes. Sharing capacity does not imply a shared context window, prompt cache or lower token usage.

## Upgrades

[Migration 150](../../apps/server/src/persistence/Migrations/150_NativeProviderSessions.ts) removes the old routing marker. A former virtual session without a native cursor gets a one-time bounded handoff from that chat's own history. A native cursor or pending recovery takes precedence. Existing concurrency limits survive. Retired host model and context rotation settings no longer decide how a chat runs.

See [Shared Backend settings](../user/shared-backend-mode.md) for the controls.
