# Architecture

Solla Code is an independent fork of T3 Code. A Node.js server owns each environment's workspace access, provider processes, authentication, and durable conversation state. Web and Electron share the React client, which also runs on phones.

```mermaid
flowchart TD
  Web[Web and Electron client] --> Client[Shared client runtime]
  Client -->|HTTP and authenticated WebSocket RPC| Server[Environment server]
  Server --> Engine[Orchestration engine]
  Engine --> Store[SQLite event log and projections]
  Engine --> Workers[Provider command and checkpoint workers]
  Workers --> Providers[Provider adapters and native runtimes]
  Providers --> Ingestion[Runtime ingestion]
  Ingestion --> Engine
  Store -->|Snapshots and subscriptions| Client
```

## Connection ownership

The shared [connection runtime](./connection-runtime.md) owns environment registrations, authentication, retries, RPC sessions, and cached data. HTTP routes provide environment discovery, pairing, and history. Effect RPC provides typed operations and subscriptions over WebSocket. The contracts live in [`environmentHttp.ts`](../../packages/contracts/src/environmentHttp.ts) and [`rpc.ts`](../../packages/contracts/src/rpc.ts).

Each environment has its own connection and data scope. A connected socket does not imply that the shell or an individual thread has finished synchronizing. Clients keep those states separate and retain cached data while reconnecting. Desktop supplies platform integration and can host a bundled server; it can also connect to remote environments. See [remote architecture](./remote.md) and [remote streaming](./streaming.md).

## Commands, events, and projections

1. A client operation constructs a typed orchestration command with a command ID.
2. The [engine](../../apps/server/src/orchestration/Layers/OrchestrationEngine.ts) runs the [decider](../../apps/server/src/orchestration/decider.ts), persists domain events, and updates projections. Command receipts provide idempotency.
3. The [provider command reactor](../../apps/server/src/orchestration/Layers/ProviderCommandReactor.ts) and durable work scheduler perform provider side effects.
4. [ProviderService](../../apps/server/src/provider/Layers/ProviderService.ts) routes work to an enabled provider instance. Adapters translate between the shared runtime contract and each provider's native transport.
5. [Runtime ingestion](../../apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts) translates provider events back into orchestration commands. Clients observe the resulting shell and thread projections.

The provider transport is separate from client RPC. Codex uses its app-server protocol; other adapters use their respective SDK, ACP, HTTP, or external bridge transports. Driver registration and supported operations are described in [provider architecture](./providers.md) and the [provider index](../providers/README.md).

## Background work and Stop

Durable work obligations record queued deliveries, continuation, and recovery. Workers use scoped resources, typed receipts, and drain boundaries so tests can wait for an actual milestone rather than a timer.

Explicit Stop cancels outstanding deliveries and recovery for the thread, clears pending starts, interrupts the provider, and closes its session. The client also releases a held draft send. Late lifecycle events cannot reopen a stopped session. A new explicit send can start a fresh provider session using its persisted resume cursor. Internal provider handoffs retain their separate queued-message policy. An interrupt with `keepQueuedMessages` ends only the turn it names: queued messages stay queued, wait for that session to close, and then send. It is not a person's Stop, so continuation and recovery of later turns ignore it; readers tell the two apart with [`turnInterrupts.ts`](../../apps/server/src/orchestration/turnInterrupts.ts). The agent scheduler uses it for a run that was cancelled, expired or stopped while its prompt was being handed over.

The [checkpoint reactor](../../apps/server/src/orchestration/Layers/CheckpointReactor.ts) records hidden Git checkpoints for diff and restore. A turn can finish producing text before checkpointing and other follow-up work finish; [runtime receipts](../../apps/server/src/orchestration/Layers/RuntimeReceiptBus.ts) distinguish these milestones.

## Related systems

- [Runtime and interaction modes](./runtime-modes.md)
- [Custom-agent workspaces](./custom-agent-workspaces.md)
- [Thread artifacts](./thread-artifacts.md)
- [Resource telemetry](./resource-telemetry.md)
- [Server updates and distribution ownership](./server-updates.md)
- [Terminology and source links](../reference/encyclopedia.md)

### User delivery admission

The durable work scheduler limits automatic work to twelve active turns globally and
six per provider by default, with a separate authentication recovery throttle. Both
limits are the server setting `backgroundTurnLimits`. The provider command reactor hands
them to the scheduler at startup and on every change (`followBackgroundTurnLimits`), so
they apply to the next admission without a restart, and a lowered limit never stops a
running turn. The server refuses to save a global limit below the per-provider one; the
schema does not check the pair, because settings that fail to decode are all lost.
Explicit
user-message deliveries bypass the global and provider caps and take up no place under
them, but still acquire the thread's exclusive runtime lease and show in the active
counts. Long-running turns in other threads therefore never delay a user send, and user
sends never fill the caps for scheduled work. Turns a restart cut off (`startup-resume`)
are exempt in the same way, because they were already running side by side. Vibe board
prompts (`vibe:` message ids) are explicit deliveries too: item chats run only while
their item holds one of its board's concurrency slots, and the rest are one-off board
work. Scheduled VM-agent prompts and synthetic continuation prompts, including those of Vibe item chats, do
not receive this exemption. When the cap holds one of those deliveries, the scheduler
marks its pending obligation (`WAITING_FOR_PROVIDER_CAPACITY_REASON`), the thread shell
reports `pendingWork.waitingFor: "provider-capacity"`, and the claim that admits it
clears the mark. With the mark goes `pendingWork.slotWait`: which cap it hit (`provider`
or `global`), its size, how many threads hold a slot, and the ids of at most twelve of
them. Clients look the titles up themselves, and the scheduler writes the detail only
when it changes. Work that is running, sleeping before a retry, or waiting for a person
outranks marked work in the shell, so the mark never explains a wait it does not cause.
`packages/client-runtime/src/state/slotWait.ts` holds the wording and the rule for when
a thread only waits for a slot.

Work in one thread runs in queue order, one piece at a time. The mark is the only
exception: a pending delivery that carries it steps aside for the next explicit
delivery in its thread, which is then admitted past the caps as usual. The held
delivery stays queued, keeps its original position, and runs once when a slot frees.
Only the caps set the mark, and explicit deliveries never receive it, so work waiting
for anything else (a running turn, sign-in, an approval, an answer, or a retry) still
holds back everything behind it.
