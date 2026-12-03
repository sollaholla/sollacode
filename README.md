<p align="center">
  <img src="./apps/marketing/public/brand/solla-bolt.svg" alt="Solla Code gold S logo" width="120" />
</p>

<h1 align="center">Solla Code</h1>

<p align="center">
  <b>One workspace for every coding agent you already pay for.</b><br />
  Run Codex, Claude Code, Cursor, Grok, and more on a machine you control, and pick up the same work from desktop, browser, or phone.
</p>

<p align="center">
  <a href="https://github.com/sollaholla/sollacode/actions/workflows/ci.yml?query=branch%3Amain"><img alt="CI status" src="https://github.com/sollaholla/sollacode/actions/workflows/ci.yml/badge.svg?branch=main" /></a>
  <a href="https://github.com/sollaholla/sollacode/releases"><img alt="Published release" src="https://img.shields.io/github/v/release/sollaholla/sollacode?display_name=tag&amp;include_prereleases&amp;color=C89B3C" /></a>
  <a href="./LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-C89B3C" /></a>
  <a href="#providers"><img alt="Ten provider integrations" src="https://img.shields.io/badge/providers-10-18181B" /></a>
  <a href="#clients-and-remote-access"><img alt="Web, desktop, and mobile" src="https://img.shields.io/badge/surfaces-web%20%C2%B7%20desktop%20%C2%B7%20mobile-18181B" /></a>
  <a href="https://github.com/pingdotgg/t3code"><img alt="Built on T3 Code" src="https://img.shields.io/badge/built%20on-T3%20Code-6D5EF7" /></a>
</p>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> &nbsp;·&nbsp;
  <a href="#highlights"><b>Highlights</b></a> &nbsp;·&nbsp;
  <a href="#see-it-in-action"><b>Demos</b></a> &nbsp;·&nbsp;
  <a href="./docs/README.md"><b>Documentation</b></a> &nbsp;·&nbsp;
  <a href="./CONTRIBUTING.md"><b>Contributing</b></a>
</p>

<p align="center">
  <a href="./docs/media/readme/solla-code-hero.png">
    <img src="./docs/media/readme/solla-code-hero.png" alt="The Solla Code client: a project search conversation with a code answer, a sidebar of Lumen, Fieldnotes, and Orbit API threads, and two custom agents" width="1000" />
  </a>
</p>

Solla Code is an open source, bring-your-own-subscription workspace for coding agents. One environment serves the desktop app, browsers on your network, and the mobile app. Threads, terminals, agents, and artifacts live on that environment, so every connected surface shows the same work.

Solla Code is an independently maintained fork of [T3 Code](https://github.com/pingdotgg/t3code) from T3 Tools. It adds voice orchestration, persistent terminal workspaces, custom agents, collaboration, portable artifacts, and provider reliability tools on top of the upstream architecture.

## Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Voice orchestrator</h3>
      Talk to one workspace-level agent that reads threads, routes work, opens focused threads, reads terminals, and reports back. OpenAI Realtime and Grok Voice keep separate saved keys.
    </td>
    <td width="50%" valign="top">
      <h3>Persistent terminals</h3>
      Run agent CLIs or shells in split panes that survive navigation and relaunch. Supported CLIs resume their own session after a restart.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>Custom agents</h3>
      Give a named agent its own chat, rules, tasks, inbox, and dashboard. Scheduled work keeps running with the page closed.
    </td>
    <td valign="top">
      <h3>Bounded collaboration</h3>
      An agent can ask another agent for help or start a short-lived worker. Questions, approvals, and results stay visible in the thread that asked.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>Thread artifacts</h3>
      Publish revisioned web pages, Markdown, images, PDFs, or data from any chat. Signed URLs make them viewable from every authorized client.
    </td>
    <td valign="top">
      <h3>Recoverable failures</h3>
      When a provider stops a turn for a limit, refusal, or outage, the thread pauses with its context intact. You choose: resume, switch model, or switch account.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>External providers</h3>
      Connect any separately installed provider through the versioned <code>solla.provider-bridge/1</code> MCP contract.
    </td>
    <td valign="top">
      <h3>Remote-first clients</h3>
      Desktop, responsive web, and native iOS and Android clients all drive the same environment, over LAN, Tailscale, or a relay.
    </td>
  </tr>
</table>

## See it in action

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/media/readme/terminal-workspaces.gif"><img src="./docs/media/readme/terminal-workspaces.gif" alt="Two Solla Code terminal panes: one prints the search implementation, the other runs five passing Node tests" /></a>
      <p><b>Terminal workspaces.</b> Read the implementation in one pane while the other runs the project's five search tests for real.</p>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/media/readme/thread-artifacts.gif"><img src="./docs/media/readme/thread-artifacts.gif" alt="Opening revision two of the Lumen dashboard artifact beside its conversation, maximizing it, and restoring the panel" /></a>
      <p><b>Thread artifacts.</b> Open a dashboard revision beside the chat that produced it, expand it, then bring the conversation back.</p>
    </td>
  </tr>
  <tr>
    <td valign="top">
      <a href="./docs/media/readme/custom-agents.gif"><img src="./docs/media/readme/custom-agents.gif" alt="Opening the Code Reviewer agent and its saved working rules" /></a>
      <p><b>Custom agents.</b> Open the Code Reviewer agent and read the rules that define how it works.</p>
    </td>
    <td valign="top">
      <a href="./docs/media/readme/voice-orchestrator.gif"><img src="./docs/media/readme/voice-orchestrator.gif" alt="The voice orchestrator naming the projects in a demonstration workspace" /></a>
      <p><b>Voice orchestrator.</b> Ask about the workspace out loud and hear a live answer. The prompt is synthesized speech; the response is a real provider reply.</p>
    </td>
  </tr>
</table>

<p align="center"><sub>Recordings of the production client running against a disposable demonstration workspace with made-up projects. The capture scripts and their limits are documented in <a href="./tools/motion/README.md">tools/motion</a>.</sub></p>

## Quick start

**1. Install** the [Vite+ CLI](https://viteplus.dev/guide/), then clone and install dependencies:

```bash
git clone https://github.com/sollaholla/sollacode.git
cd sollacode
vp i
```

**2. Run** the server and web client:

```bash
vp run dev            # this machine only
vp run dev --share    # also reachable from your tailnet
```

**3. Open** the complete `pairingUrl` the runner prints. The token in it is required, so the bare origin is not enough.

The runner prints the real ports it chose. Each worktree keeps its state in its own gitignored `.t3` directory.

> [!TIP]
> Prefer an installer? Builds published by this fork are on [Solla Code Releases](https://github.com/sollaholla/sollacode/releases). The source in this repository can be newer than the latest published build.

> [!NOTE]
> `npx t3`, the `t3-code` Homebrew cask, and the upstream hosted services install or host **T3 Code**, not this fork. Internal names such as `@t3tools/*`, `T3CODE_*`, `t3.json`, and the `t3` executable are kept for compatibility only. See [Fork identity](./docs/reference/fork-identity.md).

## Providers

Solla Code drives provider software that is already installed and signed in on the host. Settings can install a missing CLI for you; signing in stays your own step.

| Provider                                              | Host setup                                   | Highlights                                                     |
| ----------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------- |
| [Codex](./docs/providers/codex.md)                    | Install Codex CLI, run `codex login`         | App-server protocol, approvals, usage status, session resume   |
| [Claude Code](./docs/providers/claude.md)             | Install Claude Code, run `claude auth login` | Agent SDK events, rate-limit status, approvals, session resume |
| [Cursor](https://cursor.com/cli)                      | Install Cursor CLI, run `cursor-agent login` | Agent sessions and model selection                             |
| [Grok Build](https://x.ai/cli)                        | Install Grok CLI, run `grok login`           | Thought streaming, usage status, session resume                |
| [OpenCode](./docs/providers/opencode.md)              | Install OpenCode, run `opencode auth login`  | Agent sessions, free models, model selection                   |
| [Antigravity](./docs/providers/antigravity.md)        | Install `agy` and sign in from a terminal    | Streamed tools, model discovery, native resume                 |
| [Deep Code](./docs/providers/deepcode.md)             | Install `deepcode`, add a DeepSeek API key   | Model and effort selection, native resume                      |
| [Muse Code](./docs/providers/muse.md)                 | Install `muse`, run `muse login`             | Live reasoning and tools, native steering, image input         |
| [Kimi Code](./docs/providers/kimi.md)                 | Install `kimi`, run `kimi login`             | Thinking, tools, plans, images, session resume                 |
| [MCP Provider Bridge](./docs/providers/mcp-bridge.md) | Point Settings at a trusted local bridge     | Versioned capability negotiation for external providers        |

Features turn on only when a provider's adapter or bridge advertises them. The [provider guide](./docs/providers/README.md) covers setup, limits, and verification status for each one.

## Clients and remote access

One environment stays authoritative for its projects, credentials, agents, threads, terminals, and artifacts. Clients connect to it rather than copying its state.

| Surface     | Best for                                    | Notes                                                                                                 |
| ----------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **Desktop** | Hosting and full-time local work            | Electron shell with desktop lifecycle, permissions, updates, and host integration.                    |
| **Web**     | Browsers on the LAN, Tailscale, and tunnels | The same-origin web app pairs with a server and adapts to desktop and phone layouts.                  |
| **Mobile**  | Directing work away from the desk           | Native iOS and Android clients for threads, agents, approvals, and artifacts. Terminals stay in chat. |

Remote connections use explicit pairing and environment-scoped identities. Artifact files are served through short-lived signed URLs from the owning host, so a remote browser can render an artifact without learning a private file path. Read [Remote access](./docs/user/remote-access.md) for the trust boundaries.

## Feature guide

<details>
<summary><b>Orchestrator and voice</b></summary>
<br />

The orchestrator is one pinned agent for the whole workspace. It can read and search threads, inspect projects, list terminals and read their output, send messages, type into live terminals, create threads, and rename or settle work. Higher-authority actions run only when its configured authority allows them.

Spoken and typed turns land in the same durable orchestrator thread. OpenAI Realtime uses WebRTC; Grok Voice uses WebSocket PCM audio with a short-lived client secret minted by the server, so long-lived voice keys never leave it. Read [The orchestrator](./docs/user/orchestrator.md) and [Grok Voice setup](./docs/integrations/orchestrator-grok-voice.md).

</details>

<details>
<summary><b>Terminal mode</b></summary>
<br />

Web and desktop threads switch between chat and a full terminal workspace without changing thread identity. Pane layout and sizing persist separately from the PTY session. Hidden renderers can be released while the server keeps the terminals running, and provider-specific resume records reconnect supported CLIs to the right session after a relaunch.

Chats and the orchestrator can list open panes, see which thread owns each one, read the screen, and type into them through scoped terminal tools. Read [Terminal mode](./docs/user/terminal-mode.md).

</details>

<details>
<summary><b>Agents and collaboration</b></summary>
<br />

Each custom agent has a persistent chat plus Tasks, Artifact, Inbox, and Collaborate views. Scheduling runs on the server, so it survives closed pages and restarts. Recurring work that an agent creates or materially changes stays a draft until you approve it.

Collaboration is bounded by the environment. An agent can delegate to another agent on the same host or start an ephemeral worker for a focused task, and human questions and approvals return to the thread that started the work. Read [Custom agents](./docs/user/custom-agents.md) and [Custom-agent architecture](./docs/architecture/custom-agent-workspaces.md).

</details>

<details>
<summary><b>Artifacts</b></summary>
<br />

Thread artifacts are named, revisioned bundles owned by a thread. Web bundles render in an opaque sandbox that blocks popups, downloads, forms, same-origin access, and top-level navigation. Mobile WebViews accept only the selected host's signed asset subtree.

A custom agent's Artifact Dashboard is separate: a structured schedule, metrics, checklist, table, timeline, or cards view, or an HTML/CSS page in the same sandbox. Read [Thread artifacts](./docs/user/thread-artifacts.md) and [Artifact architecture](./docs/architecture/thread-artifacts.md).

</details>

<details>
<summary><b>Provider status, approvals, and pausing</b></summary>
<br />

Provider adapters translate each provider's native events into one typed orchestration model. Health, sign-in, model availability, quota signals, approval requests, structured questions, interruptions, and completion all stay attached to their provider instance, session, and turn.

Solla Code runs the model you picked and never switches it behind your back. When a provider stops a turn, the thread pauses with its context intact and waits for your decision.

</details>

## Architecture

```mermaid
flowchart LR
    C[Web, Desktop, Mobile] -->|Typed HTTP and WebSocket contracts| S[Node.js server]
    S --> O[Event-sourced orchestration]
    O --> P[Provider adapters]
    P --> X[Codex, Claude, Cursor, Grok, OpenCode, MCP, ...]
    O --> W[Queue-backed reactors and receipts]
    O --> D[(Environment-local durable state)]
    S --> A[Signed artifact assets]
```

The server turns typed client commands into persisted events, projects the read model that clients render, and keeps provider-specific complexity behind adapter boundaries. Queue-backed reactors handle side effects such as provider commands and checkpoints, and typed receipts let orchestration and tests wait for real milestones instead of polling timers.

| Area                                                  | Location                                               |
| ----------------------------------------------------- | ------------------------------------------------------ |
| Server, WebSocket transport, providers, orchestration | [`apps/server`](./apps/server)                         |
| React web client                                      | [`apps/web`](./apps/web)                               |
| Electron desktop shell                                | [`apps/desktop`](./apps/desktop)                       |
| React Native mobile clients                           | [`apps/mobile`](./apps/mobile)                         |
| Shared wire schemas                                   | [`packages/contracts`](./packages/contracts)           |
| Shared web and mobile runtime                         | [`packages/client-runtime`](./packages/client-runtime) |
| Runtime utilities                                     | [`packages/shared`](./packages/shared)                 |

Start with the [Architecture overview](./docs/architecture/overview.md), [Connection runtime](./docs/architecture/connection-runtime.md), and [Encyclopedia](./docs/reference/encyclopedia.md).

## Documentation

<table>
  <tr>
    <td width="33%" valign="top">
      <b>Use it</b><br />
      <a href="./docs/getting-started/quick-start.md">Getting started</a><br />
      <a href="./docs/user/remote-access.md">Remote access</a><br />
      <a href="./docs/user/orchestrator.md">Orchestrator</a><br />
      <a href="./docs/user/custom-agents.md">Custom agents</a><br />
      <a href="./docs/user/terminal-mode.md">Terminal mode</a><br />
      <a href="./docs/user/thread-artifacts.md">Thread artifacts</a>
    </td>
    <td width="33%" valign="top">
      <b>Understand it</b><br />
      <a href="./docs/architecture/overview.md">Architecture overview</a><br />
      <a href="./docs/architecture/connection-runtime.md">Connection runtime</a><br />
      <a href="./docs/providers/README.md">Provider guides</a><br />
      <a href="./docs/reference/encyclopedia.md">Encyclopedia</a><br />
      <a href="./docs/reference/fork-identity.md">Fork identity</a>
    </td>
    <td width="33%" valign="top">
      <b>Ship it</b><br />
      <a href="./docs/operations/ci.md">CI operations</a><br />
      <a href="./docs/operations/release.md">Release operations</a><br />
      <a href="./CONTRIBUTING.md">Contributing</a><br />
      <a href="./docs/README.md">Full documentation index</a>
    </td>
  </tr>
</table>

## Development and quality

The CI badge reflects the latest `main` result on GitHub Actions: repository checks, tests, mobile native static analysis, and release smoke validation. See [CI operations](./docs/operations/ci.md) for the pipeline.

While developing, run the smallest focused proof for the behavior you changed:

```bash
vp test run path/to/focused.test.ts
vp lint path/to/changed.ts --report-unused-disable-directives
vp fmt --check path/to/changed.ts
```

Verify frontend changes on every affected surface. Provider-shaped changes need an explicit support decision for each provider and configured MCP bridge. Changes that cross the wire belong in `packages/contracts` and must be followed through the server, web, desktop, and mobile consumers.

## Contributing

Read [CONTRIBUTING.md](./CONTRIBUTING.md) before proposing changes. Keep each contribution focused, preserve performance and remote behavior, add a targeted regression test for backend behavior, and attach real before and after media for user-visible UI work.

For the upstream project's community and support channels, visit [T3 Code](https://github.com/pingdotgg/t3code) and the [T3 Code Discord](https://discord.gg/jn4EGJjrvv).

## Credits

Solla Code is a downstream project built on [T3 Code](https://github.com/pingdotgg/t3code), created by [T3 Tools](https://t3.codes) and its contributors. The architecture, product principles, and much of the original implementation come from that open source project. Solla-specific work builds on that foundation with gratitude and keeps attribution in the repository history and license.

Thank you to the maintainers and contributors of T3 Code, Vite+, Effect, React, Electron, React Native, and the provider ecosystems that make this project possible.

## License

This repository is licensed under the [MIT License](./LICENSE).

Copyright (c) 2026 T3 Tools Inc.
