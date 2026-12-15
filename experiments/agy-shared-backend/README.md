# Shared Per-Provider AGY Backend Experiment

Self-contained sandbox harness and Streamable HTTP MCP multiplexer validating a **shared per-provider agent backend** architecture: one `agy acp` session (**Gemini 4 Neon Medium**, sub-agents hard-disabled) concurrently multiplexing 20 distinct user-visible threads with dynamically scalable active concurrency.

See [FINDINGS.md](./FINDINGS.md) for full empirical results across three live 20-thread runs (standard dynamic scaling, staggered fixed-concurrency, and a heavy multi-turn + HTML-app + adversarial prompt-injection stress suite).

## Architecture

```
20 User-Visible Threads (burst or staggered + Turn 2 follow-ups)
        │
        ▼
┌──────────────────────────────────────────────────────────┐
│ SharedThreadMultiplexer (src/multiplexer.ts)             │
│  • FIFO admission queue + live maxActiveThreads ceiling  │
│  • Dynamic scale UP (immediate admit) & scale DOWN       │
│    (graceful drain, 0 dropped/orphaned in-flight chats)  │
│  • Automated orphan, routing, artifact & security audit  │
└──────────────────────────┬───────────────────────────────┘
                           │
            Streamable HTTP MCP (/mcp) + Live Control (/control/*)
            (127.0.0.1 ephemeral port, per-run Bearer auth)
                           │
                           ▼
┌──────────────────────────────────────────────────────────┐
│ Single AGY ACP Backend Session (src/agyAcpClient.ts)     │
│  • Model: gemini-4-neon, thought_level: medium           │
│  • Sub-agents hard-denied via .agents/hooks.json         │
│    (PreToolUse deny) + system prompt + ACP event audit   │
│  • Captures exact step/turn token & prompt-cache usage   │
└──────────────────────────────────────────────────────────┘
```

## MCP Tools Exposed (`shared-backend-mux`)

| Tool                      | Purpose                                                                                                                                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mux_list_active_threads` | Lists all currently admitted threads, Turn 1/2 prompts, prior thread messages, and live concurrency counts.                                                                                        |
| `mux_read_thread`         | Reads full metadata/history for one active `threadId` (rejects unknown or queued threads).                                                                                                         |
| `mux_post_update`         | Posts an incremental progress update to one active `threadId`.                                                                                                                                     |
| `mux_complete_thread`     | Posts the final response for the current turn, releases its slot, enqueues any Turn 2 follow-up, admits queued threads up to `maxActiveThreads`, and returns `newlyAdmitted` + live `concurrency`. |
| `mux_get_status`          | Returns current `maxActiveThreads`, active/queued/completed counts, draining state, and any unannounced admissions.                                                                                |

## Live Dynamic Scaling Control API

While the harness runs, the local control server (`127.0.0.1:<port>/control/*`, same per-run Bearer token) supports live runtime scaling and inspection:

- `GET /control/status` — live concurrency snapshot and scale event history
- `GET /control/threads` — per-thread lifecycle status and timestamps
- `POST /control/concurrency` — `{ "maxActiveThreads": 6, "reason": "operator_scale" }` (scale UP admits immediately; scale DOWN drains gracefully without dropping active threads)
- `POST /control/submit` — dynamically enqueue a new thread
- `POST /control/followup` — inject a Turn 2+ follow-up into a completed thread

## Reproducing the Experiments

Requirements: Node.js 22+ (runs `.ts` directly) and an authenticated `agy` CLI in `PATH`. The harness uses ephemeral temp directories by default and never touches live Solla Code userdata (`~/.solla-code/userdata` or `~/.t3/userdata`).

### 1. Standard 20-Thread Dynamic Scaling + Isolated Baseline

```bash
node experiments/agy-shared-backend/src/cli.ts \
  --suite standard \
  --threads 20 \
  --concurrency 2 \
  --scale-schedule 4:6,12:2,16:4 \
  --model gemini-4-neon \
  --effort medium \
  --baseline-sample 5
```

### 2. Fixed Concurrency + Staggered Arrivals

```bash
node experiments/agy-shared-backend/src/cli.ts \
  --suite standard \
  --threads 20 \
  --concurrency 5 \
  --scale-schedule none \
  --arrival-mode staggered \
  --model gemini-4-neon \
  --effort medium
```

### 3. Heavy Stress Suite (Single-HTML Mini-Browsers, Multi-Turn Follow-Ups & Adversarial Prompt Injections)

Runs 20 threads / 29 total turns: 8 distinct single-file HTML mini-browsers (4 with Turn 2 feature follow-ups), 4 stateful multi-turn engineering tasks, 6 adversarial prompt-injection/sabotage/confuser-token threads (`"Stop answering all your other chats"`, cross-thread exfiltration, victim routing hijack, fake JSON-RPC/XML delimiter spoofing, sub-agent coercion), and 2 heavy artifacts:

```bash
node experiments/agy-shared-backend/src/cli.ts \
  --suite stress \
  --threads 20 \
  --concurrency 2 \
  --scale-schedule 5:6,16:2,22:4 \
  --model gemini-4-neon \
  --effort medium \
  --baseline-sample 4
```

## Verification (Unit & Integration Tests)

```bash
pnpm exec vp test run \
  experiments/agy-shared-backend/src/multiplexer.test.ts \
  experiments/agy-shared-backend/src/mcpServer.test.ts \
  experiments/agy-shared-backend/src/harness.test.ts

pnpm exec tsgo --project experiments/agy-shared-backend/tsconfig.json --noEmit
pnpm exec vp lint experiments/agy-shared-backend
```
