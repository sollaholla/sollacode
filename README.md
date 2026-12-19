<p align="center">
  <img src="./apps/marketing/public/brand/solla-bolt.svg" alt="Solla Code logo" width="112" />
</p>

<h1 align="center">Solla Code</h1>

<p align="center">
  <b>One workspace for every coding agent you already pay for.</b><br />
  Orchestrate Codex, Claude Code, Antigravity, Cursor, Grok, Gemini, and more on your own machine — from desktop, browser, or phone.
</p>

<p align="center">
  <a href="https://github.com/sollaholla/sollacode/actions/workflows/ci.yml?query=branch%3Amain"><img alt="CI status" src="https://github.com/sollaholla/sollacode/actions/workflows/ci.yml/badge.svg?branch=main" /></a>
  <a href="https://github.com/sollaholla/sollacode/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/sollaholla/sollacode?display_name=tag&amp;include_prereleases&amp;color=C89B3C" /></a>
  <a href="./LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-C89B3C" /></a>
  <a href="#providers"><img alt="Ten provider integrations" src="https://img.shields.io/badge/providers-10-18181B" /></a>
  <a href="#clients-and-remote-access"><img alt="Desktop, web, and mobile" src="https://img.shields.io/badge/surfaces-desktop%20%C2%B7%20web%20%C2%B7%20mobile-18181B" /></a>
</p>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> &nbsp;·&nbsp;
  <a href="#vibe-kanban"><b>Vibe Kanban</b></a> &nbsp;·&nbsp;
  <a href="#see-it-in-action"><b>Demos</b></a> &nbsp;·&nbsp;
  <a href="#providers"><b>Providers</b></a> &nbsp;·&nbsp;
  <a href="./docs/README.md"><b>Docs</b></a> &nbsp;·&nbsp;
  <a href="./CONTRIBUTING.md"><b>Contributing</b></a>
</p>

<p align="center">
  <a href="./docs/media/readme/solla-code-hero.png">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./docs/media/readme/solla-code-hero.png" />
      <source media="(prefers-color-scheme: light)" srcset="./docs/media/readme/solla-code-hero-light.png" />
      <img src="./docs/media/readme/solla-code-hero.png" alt="Solla Code workspace showing a multi-provider project thread with code output, live quota bar, and project sidebar" width="1000" />
    </picture>
  </a>
</p>

Solla Code is an open-source, bring-your-own-subscription command center for coding agents. One host environment owns your projects, Git worktrees, terminals, custom agents, and artifacts — so desktop, browser, and native mobile clients always stay in sync on the same live work.

## Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Vibe Kanban</h3>
      Queue tasks on an autonomous board where Builders work in isolated Git worktrees, independent Reviewers grade changes against a target bar, and Release audits and ships approved updates.
    </td>
    <td width="50%" valign="top">
      <h3>Multi-provider &amp; Shared Mode</h3>
      Switch between 10 coding providers in one workspace, track live plan quotas, or run concurrent chats and Vibe work through a single shared Codex or Antigravity session.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>Voice orchestrator</h3>
      Talk hands-free to a workspace-wide agent that inspects threads, reads terminals, opens focused chats, and routes tasks using OpenAI Realtime or Grok Voice.
    </td>
    <td valign="top">
      <h3>Persistent terminal workspaces</h3>
      Split terminal panes live alongside chat, survive navigation and app restarts, and reconnect supported agent CLIs to their active sessions automatically.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>Custom agents &amp; collaboration</h3>
      Give named agents their own rules, memory, inbox, dashboard, and server-side schedules — plus bounded delegation with approvals routed back to your thread.
    </td>
    <td valign="top">
      <h3>Thread artifacts</h3>
      Publish revisioned interactive HTML previews, Markdown reports, images, PDFs, or structured data from any thread and inspect them from desktop, browser, or phone.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>Automatic failover &amp; recovery</h3>
      When a provider hits a rate limit, refusal, or outage, your turn pauses with full context intact — switch accounts, swap models, or resume cleanly without losing progress.
    </td>
    <td valign="top">
      <h3>Desktop, web, and mobile</h3>
      Run locally on macOS, Windows, or Linux and pair browsers or native iOS and Android apps over LAN, Tailscale, or a secure relay.
    </td>
  </tr>
</table>

## Vibe Kanban

Turn backlogs into reviewed, merge-ready updates. Each ticket runs in its own Git worktree, gets checked by an independent Reviewer with structured verification evidence, and surfaces a single **Approve & Ship** bar once it clears your quality bar.

<p align="center">
  <a href="./docs/media/readme/vibe-board.png">
    <img src="./docs/media/readme/vibe-board.png" alt="Solla Code Vibe Kanban board showing queued, in-progress, and staged tasks with live agent status, grades, and Approve and Ship controls" width="1000" />
  </a>
</p>

## See it in action

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/media/readme/multi-provider.gif"><img src="./docs/media/readme/multi-provider.gif" alt="Switching providers and models inside the Solla Code thread composer" /></a>
      <p><b>Multi-provider threads.</b> Pick the right provider and model for each task without leaving your workspace or switching apps.</p>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/media/readme/provider-failover.gif"><img src="./docs/media/readme/provider-failover.gif" alt="Automatic account handoff banner when a primary provider reaches its usage limit" /></a>
      <p><b>Quota tracking &amp; failover.</b> Keep live usage bars in view and hand off cleanly to a backup account when a plan hits its limit.</p>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <a href="./docs/media/readme/voice-orchestrator.gif"><img src="./docs/media/readme/voice-orchestrator.gif" alt="Voice orchestrator answering a spoken question about projects in the workspace" /></a>
      <p><b>Voice orchestrator.</b> Ask about active threads, projects, or terminals out loud and get a live spoken and written response.</p>
    </td>
    <td valign="top">
      <a href="./docs/media/readme/terminal-workspaces.gif"><img src="./docs/media/readme/terminal-workspaces.gif" alt="Split terminal panes showing source code alongside live passing tests" /></a>
      <p><b>Terminal workspaces.</b> Inspect code in one pane while running tests or CLIs in another, persisted across sessions.</p>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <a href="./docs/media/readme/thread-artifacts.gif"><img src="./docs/media/readme/thread-artifacts.gif" alt="Opening a revisioned dashboard artifact beside its chat thread, expanding it, and returning to chat" /></a>
      <p><b>Thread artifacts.</b> Open live revisioned previews beside the conversation that built them, expand full-width, or share across paired devices.</p>
    </td>
    <td valign="top">
      <a href="./docs/media/readme/custom-agents.gif"><img src="./docs/media/readme/custom-agents.gif" alt="Opening a named Code Reviewer custom agent and inspecting its working rules" /></a>
      <p><b>Custom agents.</b> Configure specialized agents with persistent rules, schedules, dashboards, and inbox notifications.</p>
    </td>
  </tr>
</table>

<p align="center"><sub>Captured directly from the Solla Code client against disposable demo workspaces. Capture tooling lives in <a href="./tools/motion/README.md">tools/motion</a>.</sub></p>

## Quick start

**1. Install** the [Vite+ CLI](https://viteplus.dev/guide/), then clone and install dependencies:

```bash
git clone https://github.com/sollaholla/sollacode.git
cd sollacode
vp i
```

**2. Run** the server and web client:

```bash
vp run dev            # local machine only
vp run dev --share    # also reachable over your LAN or Tailscale
```

**3. Open** the full `pairingUrl` printed in the terminal (it includes the one-time pairing token).

Each checkout keeps its local state in its own gitignored `.t3` folder and selects open ports automatically.

> [!TIP]
> Prefer a desktop installer? Download packaged builds from [Solla Code Releases](https://github.com/sollaholla/sollacode/releases).

## Providers

Solla Code connects to provider CLIs already installed and authenticated on your host. Settings can install missing CLIs for you while sign-in stays on your machine.

| Provider                                              | Host setup                                   | Highlights                                                     |
| ----------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------- |
| [Codex](./docs/providers/codex.md)                    | Install Codex CLI, run `codex login`         | App-server protocol, Shared Mode, usage bar, approvals, resume |
| [Claude Code](./docs/providers/claude.md)             | Install Claude Code, run `claude auth login` | Agent SDK events, rate-limit status, approvals, session resume |
| [Antigravity](./docs/providers/antigravity.md)        | Install `agy` and sign in from a terminal    | Streamed tools, Shared Mode, model discovery, native resume    |
| [Cursor](https://cursor.com/cli)                      | Install Cursor CLI, run `cursor-agent login` | Agent sessions and model selection                             |
| [Grok Build](https://x.ai/cli)                        | Install Grok CLI, run `grok login`           | Thought streaming, usage status, account failover, resume      |
| [OpenCode](./docs/providers/opencode.md)              | Install OpenCode, run `opencode auth login`  | Agent sessions, free models, model selection                   |
| [Deep Code](./docs/providers/deepcode.md)             | Install `deepcode`, add a DeepSeek API key   | Model and effort selection, native resume                      |
| [Muse Code](./docs/providers/muse.md)                 | Install `muse`, run `muse login`             | Live reasoning and tools, native steering, image input         |
| [Kimi Code](./docs/providers/kimi.md)                 | Install `kimi`, run `kimi login`             | Thinking, tools, plans, images, session resume                 |
| [MCP Provider Bridge](./docs/providers/mcp-bridge.md) | Point Settings at a trusted local bridge     | Versioned `solla.provider-bridge/1` capability negotiation     |

Capabilities turn on automatically based on what each provider adapter advertises. See the [Provider guide](./docs/providers/README.md) for full setup and verification notes.

## Clients and remote access

One host environment remains authoritative for projects, credentials, threads, terminals, agents, and artifacts. Every connected client views and controls the same live state.

| Surface     | Best for                                    | Highlights                                                                                         |
| ----------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **Desktop** | Hosting and full-time local development     | Electron shell with tray/menu-bar controls, permissions, auto-updates, and deep host integration.  |
| **Web**     | Browsers on LAN, Tailscale, or tunnels      | Responsive web client served from your host with explicit token pairing and desktop/phone layouts. |
| **Mobile**  | Reviewing, steering, and approving remotely | Native iOS and Android clients for threads, Vibe boards, custom agents, approvals, and artifacts.  |

Remote clients connect through explicit pairing and environment-scoped identities, and artifacts load via short-lived signed URLs without exposing host paths. Read [Remote access](./docs/user/remote-access.md) for security details.

## Feature deep dives

<details>
<summary><b>Vibe Kanban boards</b></summary>
<br />

Vibe boards automate multi-step engineering workflows on any Git project. Each ticket runs on an isolated worktree branch (or directly in a folder), supports optional Advisor planning, undergoes independent review against a configurable target grade with verified test receipts, and merges through a dedicated Release audit. Read [Vibe boards](./docs/user/vibe.md).

</details>

<details>
<summary><b>Shared Mode &amp; provider reliability</b></summary>
<br />

Shared Mode coordinates concurrent chats and Vibe workers through one live Codex or Antigravity session so context stays unified without spinning up redundant backends. Across all providers, health, quota telemetry, approvals, structured questions, and interruptions stay typed per turn — and failed or rate-limited turns pause cleanly with context preserved. Read [Shared backend mode](./docs/user/shared-backend-mode.md) and [Provider account switching](./docs/user/provider-account-switching.md).

</details>

<details>
<summary><b>Voice orchestrator</b></summary>
<br />

The orchestrator is a single pinned workspace agent that searches threads, reads terminals, creates chats, and routes work within its configured authority. Spoken and typed turns share one durable transcript. OpenAI Realtime streams over WebRTC; Grok Voice streams PCM audio using short-lived server-minted tokens so long-lived API keys never leave your host. Read [The orchestrator](./docs/user/orchestrator.md) and [Grok Voice setup](./docs/integrations/orchestrator-grok-voice.md).

</details>

<details>
<summary><b>Terminal workspaces</b></summary>
<br />

Switch any desktop or web thread into a split terminal workspace without losing thread identity. Pane layouts persist separately from PTY sessions, background terminals stay alive when switching tabs, and supported CLIs reconnect to their native sessions on relaunch. Read [Terminal mode](./docs/user/terminal-mode.md).

</details>

<details>
<summary><b>Custom agents &amp; collaboration</b></summary>
<br />

Named custom agents come with persistent chat, Tasks, Artifact Dashboards, Inbox notifications, and server-side scheduling that runs even when every browser tab is closed. Agents can consult peers or spawn bounded workers while routing questions and approvals back to the initiating thread. Read [Custom agents](./docs/user/custom-agents.md) and [Custom-agent architecture](./docs/architecture/custom-agent-workspaces.md).

</details>

<details>
<summary><b>Thread artifacts</b></summary>
<br />

Publish named, revisioned web bundles, Markdown documents, images, PDFs, or datasets directly from chat. HTML artifacts render inside an opaque sandbox that blocks popups, forms, downloads, and top-level navigation across desktop, web, and mobile clients. Read [Thread artifacts](./docs/user/thread-artifacts.md) and [Artifact architecture](./docs/architecture/thread-artifacts.md).

</details>

## Architecture

```mermaid
flowchart LR
    C[Desktop · Web · Mobile] -->|Typed HTTP & WebSocket RPC| S[Node.js Host Server]
    S --> O[Event-Sourced Orchestration]
    O --> V[Vibe Kanban Scheduler & Receipts]
    O --> P[Provider Adapters & Shared Backend]
    P --> X[Codex · Claude · AGY · Cursor · Grok · MCP]
    O --> D[(Local Durable SQLite State)]
    S --> A[Signed Artifact & Media Assets]
```

The server turns typed commands into persisted events, projects the live read model to every connected surface, and isolates provider-specific protocols behind clean adapters. Queue-backed reactors handle side effects, checkpoints, and verification receipts deterministically.

| Package / App                                          | Role                                                          |
| ------------------------------------------------------ | ------------------------------------------------------------- |
| [`apps/server`](./apps/server)                         | Node.js server, WebSocket RPC, orchestration, Vibe, providers |
| [`apps/web`](./apps/web)                               | React & Vite+ web client                                      |
| [`apps/desktop`](./apps/desktop)                       | Electron desktop wrapper and host integration                 |
| [`apps/mobile`](./apps/mobile)                         | React Native iOS & Android clients                            |
| [`packages/contracts`](./packages/contracts)           | Shared Effect Schema wire contracts                           |
| [`packages/client-runtime`](./packages/client-runtime) | State and runtime shared across web and mobile                |
| [`packages/shared`](./packages/shared)                 | Shared pure utilities                                         |

Explore the [Architecture overview](./docs/architecture/overview.md), [Connection runtime](./docs/architecture/connection-runtime.md), and [Encyclopedia](./docs/reference/encyclopedia.md).

## Documentation

<table>
  <tr>
    <td width="33%" valign="top">
      <b>Guides</b><br />
      <a href="./docs/getting-started/quick-start.md">Quick start</a><br />
      <a href="./docs/user/vibe.md">Vibe Kanban boards</a><br />
      <a href="./docs/user/shared-backend-mode.md">Shared Mode</a><br />
      <a href="./docs/user/orchestrator.md">Voice orchestrator</a><br />
      <a href="./docs/user/custom-agents.md">Custom agents</a><br />
      <a href="./docs/user/terminal-mode.md">Terminal mode</a><br />
      <a href="./docs/user/thread-artifacts.md">Thread artifacts</a><br />
      <a href="./docs/user/remote-access.md">Remote access</a>
    </td>
    <td width="33%" valign="top">
      <b>Architecture &amp; Providers</b><br />
      <a href="./docs/architecture/overview.md">Architecture overview</a><br />
      <a href="./docs/architecture/connection-runtime.md">Connection runtime</a><br />
      <a href="./docs/architecture/shared-backend.md">Shared backend</a><br />
      <a href="./docs/providers/README.md">Provider setup guides</a><br />
      <a href="./docs/reference/encyclopedia.md">Encyclopedia</a>
    </td>
    <td width="33%" valign="top">
      <b>Operations &amp; Contributing</b><br />
      <a href="./docs/operations/ci.md">CI pipeline</a><br />
      <a href="./docs/operations/release.md">Release workflow</a><br />
      <a href="./CONTRIBUTING.md">Contributing guide</a><br />
      <a href="./docs/README.md">Full docs index</a>
    </td>
  </tr>
</table>

## Development & contributing

Run focused checks while iterating on a change:

```bash
vp test run path/to/focused.test.ts
vp lint path/to/changed.ts --report-unused-disable-directives
vp fmt --check path/to/changed.ts
```

Read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request. Keep changes scoped, add targeted regression tests for behavioral changes, and include before-and-after visuals for UI updates.

## License & attribution

Solla Code is licensed under the [MIT License](./LICENSE).

Solla Code originated as an independently maintained offshoot of [T3 Code](https://github.com/pingdotgg/t3code) by [T3 Tools](https://t3.codes) and retains internal package compatibility names documented in [Fork identity](./docs/reference/fork-identity.md). Thank you to the contributors of T3 Code, Vite+, Effect, React, Electron, React Native, and the coding-agent provider ecosystems.

Copyright (c) 2026 T3 Tools Inc.
