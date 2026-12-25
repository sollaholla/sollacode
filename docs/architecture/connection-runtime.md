# Connection Runtime

The connection runtime is shared by the web client, in a browser or on a phone, and the desktop app.
It owns connectivity, authentication, retries, transport lifetime, cached environment data, and
environment-scoped operations.

The client mounts this runtime once at the application root. There is no
legacy connection owner or supported mixed mode.

## Ownership

Each registered environment has one scoped Effect `Context` containing focused
services:

- `EnvironmentSupervisor` owns desired state, retry scheduling, and the active
  session scope.
- `ConnectionBroker` prepares credentials and endpoints for primary, bearer,
  relay, and SSH targets. A relay target (`RelayConnectionTarget`) is an
  environment reached through another registered host's
  `/api/relay/<environment id>` route: the device authenticates as that host's
  caller (its cookie or bearer), the host signs each request with its own
  credential for the far environment, and the websocket carries a one-time
  ticket the far environment issued through the relay. Relay targets are never
  persisted. `followRelayedEnvironments` (`connection/relays.ts`) keeps them in
  step with each directly connected host's `subscribeRelayedEnvironments`
  stream; a direct registration for the same environment always wins. The
  host's own desktop app publishes its saved bearer connections with
  `relayedEnvironments.publish` (`SharesConnectionsWithHost`); the host keeps
  them in memory only (`apps/server/src/relay/`).
- `RpcSessionFactory` performs one transport attempt. It does not retry.
- `EnvironmentRpc` exposes the active session without leaking the transport.
- `EnvironmentProjectCommands` and `EnvironmentThreadCommands` construct
  orchestration commands, IDs, and timestamps.
- `EnvironmentShell` and `EnvironmentThreads` own live subscriptions and cached
  snapshots.

`EnvironmentServicesFactory` assembles that context, and `EnvironmentRegistry`
owns its scope. There is no aggregate environment runtime facade. React
components do not create connections, transports, retry loops, or RPC clients.

## Connection State

The supervisor is the only retry owner.

1. A persisted or platform registration marks an environment as desired.
2. If the device is offline, the supervisor releases the active session and
   waits without consuming retry attempts.
3. When online, the supervisor asks the broker for one prepared connection and
   asks the session factory for one RPC session.
4. Transient failures retry forever with exponential backoff capped at 16
   seconds. A session that reached `connected` and stayed up for 10 seconds
   (two heartbeats) resets the backoff, so a socket that drops after 10-30
   seconds reconnects after 1 second rather than doubling the wait each time;
   a session that closes sooner still escalates.
5. Connectivity changes, application activation, credential changes, and
   explicit user retry interrupt the current wait and trigger a fresh attempt.
6. Authentication or configuration failures remain blocked until an external
   wakeup changes the relevant input.
7. An involuntary session close keeps the registration and cache, then retries.
   A socket that stops delivering without closing is caught by the RPC
   heartbeat, which closes it. Only the primary environment on this machine
   (a loopback socket, the desktop renderer's own server) skips the heartbeat,
   because macOS can pause its timers while the socket stays healthy. The
   primary environment reached over the network — a phone opening the host's
   Tailscale URL — keeps it. A frame counts only once it has fully arrived,
   so one message too large for the link in that window drops the connection
   (see [Slow links](#slow-links)).
8. Explicit removal closes the session and deletes the registration,
   credentials, shell cache, and thread cache.

The UI derives `available`, `offline`, `connecting`, `reconnecting`,
`connected`, and `error` from supervisor state plus explicit data-sync state.
The presentation atom records `lostConnectionAt`, when a connected
environment last dropped, once per environment. Display-only status (sidebar
and agent rows, a conversation's retained working rows) keeps reading a
reconnecting environment as reachable until 3 seconds after that time
(`apps/web/src/hooks/useConnectionLossShown.ts`), so a row mounted mid-outage
agrees with the rest. Never-connected, offline, and failed environments show at
once. Anything that gates an action reads the live phase.
It does not infer connection health from cached data or the existence of a
transport object. An environment becomes `connected` after the socket opens and
the initial config RPC succeeds, proving that the server is responsive. Shell
and thread synchronization are independent data states. A healthy RPC
transport with a failed shell subscription is shown as connected with a
synchronization error, not as a reconnect that is not actually scheduled.

Startup waits for each registered environment's chat list
(`createAllEnvironmentShellsBootstrappedAtom` in `state/shell.ts`). One without a
list stops being waited for on its third failed attempt, or when it is blocked,
and its later retries do not bring the wait back. It is waited for again once it
connects and starts loading its list, or if it is removed and added again. If that
connection drops before the list arrives, the attempt that connected decides: on
the third or a later attempt the wait ends at once, on an earlier one it goes on.
A connection that held for 10 seconds restarts the count, so the attempts after it
are early ones again.

## Data Boundary

Finite requests, durable subscriptions, and commands are separate APIs:

- Query atoms revalidate when the RPC generation changes.
- Subscription atoms switch to replacement sessions.
- Expected subscription failures update domain sync state and wait for a
  replacement session; they do not take down a healthy transport.
- A session's scope closing ends its open streams with an interrupt, not an
  `RpcClientError`. `subscribeDynamic` treats any mix of the two as transport
  loss and waits for the next session. Failing on the interrupt ended the
  subscription for good.
- The thread subscription restarts from a fresh snapshot one second after it
  ends for any other reason, such as a defect, so "Catching up…" never needs a
  page refresh.
- A thread whose resubscribes keep going unconfirmed asks the supervisor for a
  new connection (`retryNow`) on its third stall, once per stuck episode: by then
  the socket, not the thread, is the likely fault.
- Mutations resolve the current environment runtime at execution time.
- Shell and thread snapshots are available while offline.
- Thread detail snapshots carry a bounded recent transcript plus total counts and keyset cursors;
  the client requests older pages over HTTP only when the user approaches them.
- Persisted thread snapshots retain the newest 100 messages and 200 activities, plus pending
  messages and the lifecycle rows needed for task, plan, and delivery state. Trimming only affects
  the saved copy. History cursors follow the contiguous recent window, not older pinned rows.
  Unchanged thread references, sequences, and history windows skip persistence, including on
  scope disposal. Plans and checkpoints retain their server-provided state.
- Thread cache format v3 rejects old versions and payloads above 4 Mi characters before JSON
  decoding. Invalid records are evicted; a snapshot exceeding that size is not cached. The cache
  lives in IndexedDB. This invalidates client copies only, not the owning environment's durable
  conversation history.
- Resuming a thread replays at most 256 events through the captured server head. Above that limit,
  the server sends a recent snapshot. A live subscription attached before replay delivers events
  beyond the captured head, and clients deduplicate overlapping sequences.
- A connected transport may have `empty`, `cached`, `synchronizing`, `live`, or
  failed shell and thread data independently.
- Cached shell and thread projections are never allowed to overwrite newer live
  data during a fast reconnect.
- Domain atom factories route effects through the environment registry and
  resolve the current scoped service at execution time.
- The client app owns its Atom runtime, React hooks, and feature composition.

The Promise bridge exists only at the React/Atom boundary. Runtime and business
logic remain Effect-native.

## Slow Links

A phone on cellular may get well under 1 Mbps, and the heartbeat drops a socket
after 15–20 seconds without a complete inbound message. Three rules keep it up:

- `/ws` negotiates permessage-deflate (`apps/server/src/http/boundedNodeHttpServer.ts`).
  `ws` leaves it off unless the server asks for it.
- A subscription must not resend a large value whole. `vibe.board.subscribe`
  sends the board in parts of about 128 KB before compression, then only the
  items that changed. A client that sends `patches` gets this and can resume
  from the revision it already holds after a reconnect; one that omits it still
  gets whole snapshots. The server side is `apps/server/src/vibe/boardUpdates.ts`
  and the client side `packages/shared/src/vibeBoardPatches.ts`.
- Watch one item with `itemId` rather than the whole board.

The server adds a line to `connections.ndjson` in its logs folder for every ended
RPC socket, with how long it lasted and how many bytes it carried. Many bytes over
a short life means the link was swamped; few means the signal went.

## Credential Renewal

Signed device tokens establish the session identity. The host's persisted session
row supplies the current authorization scopes for verification, WebSocket tickets,
and renewal. Renewal must not copy embedded token scopes: they can predate an added
standard capability or a deliberate restriction. Revocation remains authoritative.

## Platform Layers

The client app provides:

- network status and network-change streams;
- application lifecycle wakeups;
- cloud session credentials;
- device identity;
- platform registrations;
- persistent catalog, credential, shell, and thread stores;
- HTTP, crypto, and telemetry layers.

Platform layers adapt operating-system capabilities. They do not implement
connection policy.

## Source Boundaries

The exported subpaths are declared in [`packages/client-runtime/package.json`](../../packages/client-runtime/package.json):

- `connection` assembles registrations, discovery, the registry, and supervisors.
- `connection/catalog` and `connection/model` define persisted profiles and connection state.
- `authorization` prepares authentication; `rpc` owns sessions and RPC access.
- `environment` exposes scoped data services; `operations` constructs commands.
- `platform` declares platform capabilities and persistence contracts.
- `state/*` provides domain atoms for connections, shell, threads, terminals, and other features.
- `relay` supports relay discovery and connection preparation.

Import these explicit package subpaths. The package has no root export.

## Application Boundary

The application root mounts the shared connection application layer, creates
its own Atom runtime, and selects the domain atom factories required by that
platform.

Application code must not construct RPC clients, retry loops, or
raw orchestration commands. Persistence paths belong to the platform
registration and cache stores, with explicit migration or invalidation policy.

## Verification

Core state-machine tests use `@effect/vitest` and deterministic service layers.
Required coverage includes:

- offline startup and online wakeup;
- forever retry with the 16-second cap;
- explicit retry interrupting backoff;
- authentication wakeups;
- involuntary close and reconnect;
- explicit removal clearing all owned state;
- relay token reuse and refresh;
- progressive relay discovery;
- shell and thread cache hydration;
- durable subscriptions switching sessions;
- command metadata and idempotent queued-command metadata.
