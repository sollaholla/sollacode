# Solla Code

Solla Code is an independently maintained fork of [T3 Code](https://github.com/pingdotgg/t3code). This repository is not the official T3 Tools distribution. Preserve upstream attribution in the license and history, but describe this product, its maintainers, downloads, and services as Solla Code.

A Node.js server coordinates coding-provider CLIs and serves a web client, which also runs on phones, and an Electron desktop client. Internal `@t3tools/*` package names, `T3CODE_*` settings, and the `t3` executable remain compatibility identifiers. See [Fork identity](docs/reference/fork-identity.md).

## Product principles

- Keep the source open and contributions understandable.
- Preserve performance: bound WebSocket payloads, avoid unnecessary renders, and avoid continuously repainting animations.
- Support local and remote environments without baking localhost into client bundles.
- Follow changes through web, desktop, and the phone layout; shared client logic belongs in `packages/client-runtime`.
- Prefer the smallest design that makes correct behavior clear. Do not add machinery without a concrete requirement.

The upstream architecture and engineering principles remain valuable; upstream adoption figures, release plans, hosted services, and maintainer identities are not claims about this fork. This app may be hosting the agent doing the work, so protect its live state and running processes.

## There is no native mobile app

We do not develop a native iOS app. Decided by the maintainer on 2026-12-22, for every agent.

- **"Mobile" and "phone" mean the web app at phone width**, usually saved to the home screen. Build it in `apps/web` and check it at 320 to 430 px.
- `apps/mobile` and `apps/spark-ios` were removed and must not come back. Do not restore them, start a simulator for them, or file work for them, even when a brief or an older document names them.
- Do not propose or start another native app.

## A small glossary

We need to be on the same page with terminology. When communicating, use this language:

- **you** means the agent reading this file and changing Solla Code.
- **we, us, and maintainers** mean the maintainers of this Solla Code fork. These are who you are talking to now.
- **user** means the person using Solla Code to direct coding agents.
- **agent** means the coding agent a user runs inside Solla Code. Depending on context, that may also include you.
- **provider** means the agent runtime or harness Solla Code talks to, such as Codex, Claude, Cursor, or OpenCode.
- **client** means the web or desktop UI.
- **mobile** means the web UI on a phone, not a native app.
- **environment** means one running T3 server and the machine, filesystem, provider credentials, and state it owns.
- **project** means an environment-local workspace record rooted at a directory.
- **thread** means the durable conversation and work history for a project.
- **turn** means one user-to-agent cycle, including follow-up work such as checkpointing.
- **Solla home** means the base data directory. Runtime state normally lives below its userdata directory.

## This repository is public

Everything committed here is published, and you read private things all day: the names of the person's projects, agents, computers and customers, their paths and addresses, and what is in their chats. None of it belongs in code, comments, tests, docs, commit messages or screenshots.

- Use made-up names in fixtures and comments: `Studio Mac`, `Acme`, `/Users/me`, `work@example.com`. Real reports get a date, not a project name.
- **Redact IPs and emails in the UI.** Never render email addresses, IP addresses, or private host addresses in plain text on screen. Either censor them with `RedactedSensitiveText` (blur + click-to-reveal confirmation) or gate the surface behind an explicit confirmation dialog (as Settings → Accounts does).
- `scripts/check-public-safety.ts` runs on commit, on push and in CI. Never skip it with `--no-verify`. If it stops you, change the text. It can't read images, so check screenshots yourself.
- When a new private name comes up that it doesn't catch, add its hash (`--hash <word>`).

## The three ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
2. **Writing to the live install.** `~/.solla-code/userdata` is the packaged app's live database; `~/.t3/userdata` can also hold a standalone server's live data, in use while you work. Reading it and copying from it are fine, and a good way to get real test data (see Test data). Never start a server against it, never open it read-write, never clean it up.
3. **Baking in origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev. Dev is single-origin and Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`. Setting them bakes localhost into the bundle and silently breaks every remote browser.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling frontend work done, walk this list and say which entries applied:

- **Entry points.** A behavior reachable from the chat view is usually also reachable from Settings, the command palette, and a keybinding. Fixing one is not fixing the feature.
- **Clients.** Web, the same web app at phone width, and desktop (wraps web, adds Electron shell/IPC). Shared logic lives in `packages/client-runtime`
- **Providers.** Codex, Claude, Cursor, Grok, and OpenCode each have an adapter. Provider-shaped features need a decision per adapter, even if the decision is "not supported here".
- **Contracts.** Anything crossing the wire is typed in `packages/contracts`. Change the schema and the server, web, and desktop all follow.
- **Reverse states.** If you added a way in, add the way out and the way to see it. Snooze needs unsnooze. Close needs reopen. A one-way door is a bug.
- **Connection modes.** Local, remote/relay, and tunnel behave differently. Multi-device and multi-environment cases are real.
- **Docs.** `docs/` mirrors this structure. Behavior changes that a user would notice belong in `docs/user/`; architecture changes in `docs/architecture/`; new vocabulary in `docs/reference/encyclopedia.md`.

## Dev servers

- `vp i` installs. Worktrees get this from the t3.json setup script; if module resolution looks broken, it probably did not run.
- Vite+ is the package named `vite-plus`, but its executable is **`vp`**. Never invoke `vite-plus` as a CLI (including `pnpm ... exec vite-plus`). Automation shells may not inherit `node_modules/.bin`; when bare `vp` is unavailable, run `pnpm exec vp ...` from the repository root.
- `vp run dev` starts server and web. In a worktree, state defaults to that worktree's gitignored `.t3`, which deliberately outranks an ambient `T3CODE_HOME` so you cannot land on shared state by accident. An explicit `--home-dir` still wins.
- Ports derive from the worktree path and are stable across restarts, but read the real ones from the `[dev-runner]` line since occupied ports shift.
- Sharing over the tailnet is three steps: run `vp run dev --share` in the background, wait for the `pairingUrl:` line in its output, paste that full URL (token included) in your reply. Do not wire up `tailscale serve` by hand for this, and do not open the URL yourself.
- The web app requires pairing. Hand over the pairing URL, not the bare origin. A URL without its token is useless to whoever you gave it to. If the token got consumed, mint a fresh one with `node apps/server/src/bin.ts auth pairing create --base-dir <same-base-dir> --base-url <web-origin>` — note it carries standard scopes, while the startup URL carries admin scopes (needed for Settings → Connections management).
- Stop what you started, by the PID you tracked. See rule 1.

## Test data

An empty database is a bad test. Seed your worktree's `.t3` with a copy of real data instead of pointing at live state:

- Copy from `~/.solla-code/userdata` (packaged desktop), `~/.t3/userdata` (standalone server), or `~/.t3/dev`, after confirming which source is relevant. Worktree state lives at `<worktree>/.t3/userdata`.
- Snapshot the database with `VACUUM INTO`, which is safe even while a server has the source open and yields one consistent file:

  ```bash
  mkdir -p .t3/userdata
  rm -f .t3/userdata/state.sqlite*  # VACUUM INTO refuses to overwrite
  bun -e "new (require('bun:sqlite').Database)(process.env.HOME + '/.solla-code/userdata/state.sqlite', { readonly: true }).run(\"VACUUM INTO '.t3/userdata/state.sqlite'\")"
  ```

  A plain `cp` is only safe when no server has the source open, and must bring the `-wal` and `-shm` siblings along. A live file copy is a corrupt copy.

- Bring `secrets` and `settings.json` only if the flow under test needs them.
- Copy in, never symlink. Data flows one way: into your sandbox, never back out.

## Verifying

- Smallest proof that the change works. `vp test run <files>` for the tests you touched, targeted lint and typecheck for the scope you changed.
- **Do not run repo-wide checks.** No `vp check`, no `vp run -r test`, no `vp run -r typecheck` unless I ask. CI owns the full suite.
- Backend behavior changes ship with focused tests for that behavior.
- The server is event-sourced and its async flows emit typed receipts. Wait on receipts and worker drains, never on sleeps or polling. A test that needs a timeout to pass is wrong.
- Upon request, user-visible frontend changes should get one integrated pass in a real client with `test-t3-app`, at phone width too when the change shows there. The primary agent does this once after integrating. Subagents do not launch their own dev servers. Ask permission before doing computer use or spinning up browsers.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- Conventional commit titles, plain language: `fix(web): new threads no longer spike CPU`.
- Body: the problem in a sentence or two, then how you fixed it. End with the model and harness that did the work.
- **Rebase onto latest main before opening.** Stale branches conflict and burn a review round.
- UI changes need before/after images. Motion or timing needs a short video.
- One concern per PR. If the description says "also", split it.
- When babysitting: poll checks and comments newer than the last push, verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new. Stop when the bots are green on the latest commit.

## How it works

Clients send typed WebSocket requests. The server turns them into _commands_, a pure _decider_ turns commands into persisted _events_, and a _projector_ derives the read model the UI renders. Provider CLIs run as subprocesses; per-provider _adapters_ translate their native protocols into orchestration events. Side effects run in queue-backed _reactors_ that emit _receipts_ when milestones land. Each turn ends with a _checkpoint_, a hidden git ref, so the app can diff and restore.

Full glossary with file links: `docs/reference/encyclopedia.md`

## Where code lives

- `apps/server` - WebSocket, orchestration, providers, checkpointing. Effect-heavy: read `docs/operations/effect-fn-checklist.md` before writing Effect code.
- `apps/web` - React/Vite UI. `apps/desktop` wraps it, `apps/marketing` is the site.
- `packages/contracts` - Effect/Schema contracts. Schema only, no runtime logic.
- `packages/shared` - shared runtime utils, subpath exports, no barrel.
- `packages/client-runtime` - client state and logic with no UI in it.

## Taste

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Inferred types over annotations. `any` is the enemy.
- Comments describe how a thing is used, and move when the code moves. To be used mostly to describe functions, not to annotate every line of behavior.
- Our users drive agents all day and notice a dropped frame, a lying spinner, and a stale label. No continuously repainting animations; they peg the GPU on high-refresh displays.
- **Keep compact controls visually proportional on mobile and touch.** Never inflate the visible border, background, or layout box of compact buttons, tag chips, removable pills, badges, or inline controls to 44px (`min-h-11`, `h-11`, `min-w-11`, `size-11`) to satisfy a touch-target or accessibility check. Keep visual chrome crisp and aligned with adjacent badges/controls; when a tiny standalone icon needs a larger hit area on coarse pointers, use a non-bloating pseudo-element hit target (as `Button` already does via `pointer-coarse:after:`) without distorting layout or crowding neighboring controls.
- **Lock single-row horizontal strips to horizontal-only scrolling.** In CSS, setting `overflow-x-auto` alone forces computed `overflow-y` from `visible` to `auto`, turning tab bars, filter rails, attachment strips, and status strips (such as the device pool bar) into 2D free-scrollers that bounce or scroll vertically. Every single-row horizontal scroller MUST pair `overflow-x-auto` with `overflow-y-hidden overscroll-x-contain overscroll-y-none touch-pan-x` (and `flex-nowrap`), and any drag/reorder interaction on it must pin transforms to `y: 0`. Exception: a strip inside a vertically scrolling page or list may leave out `overscroll-y-none` and `touch-pan-x`, because either one stops a vertical swipe that starts on the strip from scrolling the page.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.

## Additional tips

- Desktop builds can run concurrently: a Mac and a Windows build take turns only for their short build phase, then package in parallel. Give each its own `--output-dir` (`release/mac/`, `release/win/`). See [Running desktop builds at the same time](docs/reference/scripts.md#running-desktop-builds-at-the-same-time).

- Don't verify with browsers or computer use unless the user explicitly agrees or requests it.
- Security is important, but should not be over-indexed on, especially for dev mode/maintainer-only features.
