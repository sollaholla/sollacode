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

Only Shared Backend limits automatic turns. At startup and on changes,
`followBackgroundTurnLimits` resolves the shared provider for each saved assignment using
the same selection rule as dispatch. Each provider has its own
`backgroundTurnLimits.perProvider` slots (default six). Standard work and assignments
without a shared route use none. Each reservation records the shared provider it charged.
A change wakes the scheduler to reconsider pending work without reassigning or interrupting
active turns. Parking a chat on a question gives its slot back while preserving the thread
lease. Authentication recovery has a separate throttle in both modes.

User messages, Vibe prompts and turns resuming after a restart bypass this limit. They still
acquire the thread’s exclusive runtime lease and appear in activity counts. Board concurrency
and device resources are independent. Scheduled agent prompts and synthetic continuations,
including Vibe follow-ups, count when shared.

When the provider fills up, the scheduler marks pending work with
`WAITING_FOR_PROVIDER_CAPACITY_REASON`. The thread shell reports
`pendingWork.waitingFor: "provider-capacity"`. The claim clears the mark on admission.
`pendingWork.slotWait` names the provider, its limit, the number of holders and up to twelve
holder IDs. Clients look up the titles. The scheduler writes the detail only
when it changes. Work that is running, sleeping before a retry, or waiting for a person
outranks marked work in the shell, so the mark never explains a wait it does not cause.
`packages/client-runtime/src/state/slotWait.ts` holds the wording and the rule for when
a thread only waits for a slot.

Work in one thread runs in queue order, one piece at a time. A pending delivery
with this mark steps aside for the next explicit delivery in its thread. The held
delivery stays queued, keeps its original position, and runs once when a slot frees.
Only the Shared Backend automatic turn limit sets the mark. A running turn, sign-in,
an approval, an unanswered question or a retry still holds back everything behind it.
