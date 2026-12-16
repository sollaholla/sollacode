# Shared Backend Chat Mode

**Shared Backend** is an app-wide **Chat Mode** in Solla Code. Instead of starting a cold, separate provider process for every thread, eligible chats on supporting providers share one warm backend session pool per provider instance and trust boundary — keeping the prompt cache hot across concurrent chats, side chats, and Git worktrees while preserving each thread's independent transcript, worktree, diff, and checkpoints.

Shared Backend is a core, app-wide Solla Code execution mode — not limited to Vibe. It works across ordinary project chats, follow-ups, side chats, delegated chats, and background workers on web, desktop, and mobile, across both local and connected remote/relay environments.

## Standard vs. Shared Backend tradeoffs

| Aspect                             | Standard (default)                           | Shared Backend                                                                                                               |
| ---------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **Session topology**               | One dedicated provider session per chat      | One warm shared pool per provider instance & trust boundary                                                                  |
| **Prompt-cache reuse**             | Isolated per chat; each new chat starts cold | High reuse across concurrent chats sharing the warm session                                                                  |
| **Concurrency & latency**          | Independent per-chat execution loops         | Up to `Backend concurrency` (`1–32`) active threads share one multiplexed loop; additional threads queue honestly for a slot |
| **Model & effort selection**       | Independently chosen per chat                | One shared model and effort per supporting provider instance (pool-scoped across all chats using that provider)              |
| **Worktrees, diffs & checkpoints** | Per-thread                                   | Per-thread (unchanged)                                                                                                       |

**When to use Shared Backend:** You run several chats or worktree tasks against the same repository and want substantial prompt-cache savings and lower token burn without cold-starting every session.

**When to stay on Standard:** You want independent per-chat models on the same provider, lowest single-turn latency without sharing an agent loop, or interactive tool-by-tool approval prompts on every chat.

## Supported providers and automatic dedicated fallback

Provider support is advertised through each provider's runtime capabilities (`runtimeCapabilities.sharedBackend`).

- **Supporting providers** (currently **Antigravity**) run eligible turns through Shared Backend pools when Chat Mode is set to **Shared Backend**.
- **Non-supporting providers** (such as Claude, Codex, Cursor, Grok, OpenCode, Deep Code, Muse Code, and Kimi Code) stay on **Dedicated** per-chat sessions automatically — you can keep using them side by side with no extra setup.
- **Automatic per-turn isolation:** Even on a supporting provider, Solla Code fails closed to a dedicated session whenever a turn requires isolation or dedicated-only capabilities:
  - Interactive approval runtime modes (`Approve actions` / `approval-required` and `Auto-accept edits` / `auto-accept-edits`), so Shared Backend never silently escalates privileges. Shared Backend runs for `Auto` and `Full access` chats.
  - Strictly isolated surfaces: the Orchestrator, custom VM agents, Agent Builder, and Vibe Reviewer, Advisor, Release, and Deploy threads.
  - Turns with image/file attachments, standalone provider slash commands, live mid-turn steering into an existing dedicated turn, pending context recovery, or threads whose [Model restrictions](./model-restrictions.md) disallow the provider's configured shared model.

## Multi-worktree compatibility

Shared Backend works seamlessly with Solla Code's Git worktree workflow on desktop, web, and mobile:

- **Stable anchor directory:** A shared backend process anchors outside ephemeral thread worktrees — at the project's main repository root (or a neutral anchor directory for non-project chats) — never inside any individual thread's temporary worktree.
- **Concurrent isolated worktrees in one pool:** Multiple threads targeting different Git worktrees of the same project share one warm pool instead of sharding cold sessions 1:1 per worktree. Each admitted turn carries its explicit per-thread `workingDirectory`, `worktreePath`, and `branch`, and the shared backend executes every read, edit, and command strictly inside that thread's own directory.
- **Per-thread Git state preserved:** Creating worktree chats, viewing branch diffs, capturing and reverting checkpoints, and cleaning up worktrees when finished all continue to operate independently per thread.

## Enabling, configuring, and disabling Shared Backend

Chat Mode settings are server-authoritative and scoped per environment (`environmentId`), so you can enable Shared Backend on one connected computer while keeping another in Standard mode.

### Switching Chat Mode

- Open **Settings → Chat Mode** (on web, desktop, or native mobile; search `chat mode`, `shared backend`, `concurrency`, or `pool` in Settings).
- Choose **Standard** or **Shared Backend**.
- **Safe draining on switch-back:** Switching from **Shared Backend** back to **Standard** never kills in-flight work. Active turns finish safely on their existing pool (`Draining on Shared Backend`), while new turns immediately start on dedicated per-chat sessions. Once the last active turn completes, the draining pool closes cleanly.

### Configuring Backend concurrency (`1–32`)

- **Backend concurrency** (`maxActiveThreads`, default `4`, range `1–32`) controls how many chats can be actively multiplexed in a pool at once.
- You can adjust it live from Settings without restarting sessions:
  - **Scaling up** immediately admits queued threads into newly opened slots.
  - **Scaling down** stops admitting new threads while currently active turns finish naturally (`drainingOverLimit`) and never aborts running turns.

### Configuring shared provider models and effort

- Under **Settings → Chat Mode**, pick the **Shared model** and **Effort / configuration** for each supporting provider instance. On web and desktop you can also give a provider its own slot limit.
- All chats routed to that provider instance in Shared Backend mode use that single shared model and effort so the pool's prompt cache stays intact.
- If any chat has [Model restrictions](./model-restrictions.md) that block the chosen shared model, Settings and the chat composer display a conflict warning so you can either update the restrictions or route that chat to an allowed provider.

### Applying provider changes

Changes to a provider's shared model, effort, or slot limit are **staged**. Nothing changes until you press **Apply**.

- A provider with staged changes shows an **Unapplied** badge, and the changed controls are outlined.
- Under the card, a preview says who the change reaches, for example **12 chats will switch to Gemini 4 Neon · High**. It also says what happens to working chats: a chat in the middle of a turn finishes that turn on the current model, and idle chats switch on their next turn. A slot-only change moves no chat to a new model; more slots start queued turns right away, and fewer slots let working turns finish before the rest queue.
- The preview lists up to 10 chats by title, with any email, address or home path in a title hidden. Each title opens that chat. **Show all** pages through the rest, 50 at a time, so the list stays quick with hundreds of chats.
- The preview counts open chats on that provider that run on the shared pool, plus any chat the pool is serving right now. It leaves out chats that always get their own session: approval runtime modes, isolated surfaces such as the Orchestrator and agents, and chats whose model restrictions block the new model. A single turn with attachments or a slash command still runs on its own session; that is decided turn by turn.
- **Apply** saves every staged change as one update. **Discard** returns to the saved values. Each provider card also has its own **Discard**.
- **Reset** next to _Shared Backend providers_ stages the provider defaults (default model, default slot limit). You still apply or discard it.
- Leaving the Providers settings page with staged changes, including switching to another Settings tab, asks whether to apply them, discard them, or keep editing. Switching Chat Mode to Standard asks the same first. Reloading or quitting the app drops staged changes without applying them.
- In Standard mode nothing is listed, because no chat runs on a shared pool.

These controls apply right away:

- **Chat Mode** and **Backend concurrency**. Backend concurrency is also in the chat header and the command palette. It changes capacity only, not any chat's model.
- **Rotate** and **Drain & Stop** act on the live pool. Both ask first and show how many chats they reach, including how many are mid-turn.
- In the composer model menu, **Change shared model** stages the new model, then shows the affected-chat count and waits for **Apply**. Changing a shared provider's effort from the composer asks for confirmation with the same count. The native mobile composer keeps its existing confirmation.

### Live pool status and rolling session rotation

- **Live status summary:** Settings displays live active and queued thread counts, active worktree count, context token usage, and prompt-cache hit rate (when reported by the provider) per environment and per provider instance.
- **Automatic rolling rotation:** When a warm pool's accumulated context crosses the server's `contextRotationTokens` threshold (default `300,000` tokens; configurable from `50,000` to `1,000,000`), Solla Code stops admitting new work to the aging pool, migrates queued threads to a fresh successor pool, lets active turns finish cleanly, and closes the old process.
- **Manual Rotate pool:** Select **Rotate pool** in Settings at any time to trigger the same safe rolling handoff on demand without interrupting running turns. Settings first shows how many chats the rotation reaches and asks you to confirm.

## Model selector, Chat assignments, and queue indicators

### Composer model selector & options

- **Standard mode** is unchanged.
- **Shared Backend mode:**
  - The composer model pill displays the active provider's shared model alongside a compact status badge: e.g. `Shared · 2/4` (active/max), `Shared · 2/4 · +1q` (with queued threads), `Shared · Rotating`, or `Dedicated` for non-supporting providers.
  - Opening the model menu and choosing another supporting provider routes this chat to that provider's shared backend immediately without altering the pool model.
  - Picking a model marked **Shared model · updates all chats** under a supporting provider, or changing a supporting provider's effort/configuration from the composer, presents clear pool-scoped labeling and confirmation so you know the update applies to all chats using that provider instance.
  - Non-supporting providers keep normal per-chat model and effort selection.
- **Chat header pool status:** the header shows the same badge. On a phone, or the web app saved to your home screen, it shrinks to the pool icon plus counts (for example `2/4 +1q`), and the full text stays in its accessible label. A pool error shows at most two lines, with any host, IP address or email hidden until you tap to reveal it.
- **Chat assignments (`Settings → Providers → Chat assignments`):** Switching a chat's provider or account in Shared Backend mode routes supporting providers straight to their shared model and labels each row **Shared** vs **Dedicated** (while locking per-chat model/effort divergence on supporting providers so you edit the pool model in **Settings → Chat Mode**).

### Honest queued-for-slot indicators and Stop/Cancel

- When all concurrency slots in a pool are occupied, additional turns wait in FIFO order and display an honest status pill above the composer — for example **`Queued #2 of 3 on Shared Backend`** (or **`Draining on Shared Backend`** during a rotation or mode switch).
- **Stop / Cancel stays responsive while queued:** Pressing **Cancel** on the queue pill or the composer's **Stop** button immediately removes the queued thread from the pool (or interrupts it if already admitted) without affecting other threads sharing the pool.

## See also

- [Composer](./composer.md)
- [Provider usage and resets](./provider-usage.md)
- [Model restrictions](./model-restrictions.md)
- [Shared Backend architecture](../architecture/shared-backend.md)
