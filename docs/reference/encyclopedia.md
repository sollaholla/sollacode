# Encyclopedia

This is a living glossary for Solla Code. It explains what common terms mean in this codebase.

## Table of contents

- [Project and workspace](#project-and-workspace)
- [Thread timeline](#thread-timeline)
- [Orchestration](#orchestration)
- [Provider runtime](#provider-runtime)
- [Custom agents](#custom-agents)
- [Checkpointing](#checkpointing)
- [Orchestrator voice](#orchestrator-voice)

## Concepts

### Project and workspace

#### Project

The top-level workspace record in the app. In [the orchestration contracts][1], a project has a `workspaceRoot`, a title, and one or more threads. See [workspace-layout.md][2].

#### Project action

A saved command of a project (`ProjectScript` in [the orchestration contracts][1], `scripts` on the project), run from the top bar's Actions button or a keybinding. One may be the setup action (`runOnWorktreeCreate`) and one the check (`checkBeforeDone`); in the shared Agents project each belongs to one agent chat (`ownerThreadId`). Agents read and save them with the `project_actions` MCP tool ([projectActions](../../apps/server/src/mcp/toolkits/projectActions/handlers.ts)), which the Add Action dialog's AI tab and `/action` ask for. See [project-actions.md](../user/project-actions.md).

#### Project statistics

What a project keeps and has used, for Settings → Projects: chat and turn counts, storage, and token usage per day and per provider. The server assembles it on request (`orchestration.getProjectStatistics`, [projectStatistics.ts](../../apps/server/src/orchestration/projectStatistics.ts)) from the thread storage counters, artifact sizes, the attachments directory, and turn usage activities. Clients join it onto the live project list with [projectStatistics.ts](../../packages/client-runtime/src/state/projectStatistics.ts). See [projects.md](../user/projects.md).

#### Project folder usage

A project folder's size on disk, for Settings → Projects. [ProjectFolderUsage.ts](../../apps/server/src/project/ProjectFolderUsage.ts) walks folders one at a time in a worker thread (same volume, symlinks not followed, hard links once), keeps each total for six hours, measures deepest folders first so a folder holding others reuses their totals, and on macOS without Full Disk Access leaves out the folders a walk would raise privacy prompts for. Clients subscribe with `orchestration.subscribeProjectFolders` and re-measure with `orchestration.measureProjectFolders`. See [projects.md](../user/projects.md).

#### Image thumbnails

A smaller JPEG of an image asset, asked for with `thumbnail=1` (320 pixels on the longest side) or `thumbnail=640` / `1024` / `2048` on its signed URL, made by macOS's `sips` or, elsewhere, by a worker thread for PNG and JPEG in [ImageThumbnails.ts](../../apps/server/src/assets/ImageThumbnails.ts), and cached by the file's size, modification time and size asked for. Thumbnail tiles use 320, chat message pictures 640, image previews 1024 (640 on an iPhone or iPad), and the enlarged viewer 2048 (1024 on a phone); the viewer fetches the original only when zoomed past that copy or on **View original**. A copy is never larger than its picture. Files of 96 KB or less, and images whose copy would be no smaller, get the original. Chat attachments never change under their id, so they and their copies are sent cacheable (`private, max-age=3600, immutable`) for the life of the link. See [image-previews.md](../user/image-previews.md).

#### Thread file link

A 15-minute signed URL for one file outside a thread's workspace, for devices the file viewer's cookie can't reach. The host issues it only when an assistant message in that thread names the exact path, in [ThreadAssetAuthorization.ts](../../apps/server/src/assets/ThreadAssetAuthorization.ts), and serves it under the viewer's rules, so text never renders as a document.

#### Database compaction

Rewriting an environment's `state.sqlite` without its free pages, which SQLite reuses but never returns to the disk. A person schedules it from Settings → General → Storage (`server.scheduleDatabaseCompaction`, `server.cancelDatabaseCompaction`, `server.getDatabaseStorage`); the request is a file beside the database, and the next server start runs it in [DatabaseCompaction.ts](../../apps/server/src/persistence/DatabaseCompaction.ts) before the SQLite client opens the file: exclusivity proof (leaving WAL mode), `VACUUM INTO` a copy in a worker thread ([DatabaseCompactionWorker.ts](../../apps/server/src/persistence/DatabaseCompactionWorker.ts)), `quick_check` plus schema and row-count comparison, then one rename. Launches made by the app updater carry `--solla-update-launch=` and defer it. See [storage.md](../user/storage.md#compacting-the-database).

#### Thread storage counters

`projection_thread_storage`: per-thread counts and byte sizes of stored messages and activities, kept exact by SQLite triggers on every insert, update, and delete so storage can be reported without reading gigabytes of history. Created and backfilled by [082_ProjectionThreadStorage.ts](../../apps/server/src/persistence/Migrations/082_ProjectionThreadStorage.ts); a thread's row goes with its `projection_threads` row ([083_ProjectionThreadStorageCleanup.ts](../../apps/server/src/persistence/Migrations/083_ProjectionThreadStorageCleanup.ts)).

#### Workspace root

The root filesystem path for a project. In [the orchestration model][1], it is the base directory for branches and optional worktrees. See [workspace-layout.md][2].

#### Worktree

A Git worktree used as an isolated workspace for a thread. If a thread has a `worktreePath` in [the contracts][1], it runs there instead of in the main working tree. Git operations live in [GitManager.ts][3].

#### Code IDE

The lazy-loaded `</> Code` right-panel surface (`kind: "code"` in [rightPanelStore.ts](../../apps/web/src/rightPanelStore.ts)) rendered by [CodeSurface.tsx](../../apps/web/src/components/code/CodeSurface.tsx). Built on CodeMirror 6 with per-language dynamic imports ([languageRegistry.ts](../../apps/web/src/components/code/languageRegistry.ts)), it provides a VS Code-style explorer, workspace search, outline, inline selection-to-chat references, server-backed Git blame and revision history ([CodeGitService.ts](../../apps/server/src/code/CodeGitService.ts)), built-in TypeScript plus host LSP language intelligence ([CodeLspService.ts](../../apps/server/src/code/CodeLspService.ts)), and live Node.js (V8 Inspector CDP) and Python (`bdb`) debugging ([CodeDebugService.ts](../../apps/server/src/code/CodeDebugService.ts)). See [code-ide.md](../user/code-ide.md).

### Thread timeline

#### Thread

The main durable unit of conversation and workspace history. In [the orchestration contracts][1], a thread holds messages, activities, checkpoints, and session-related state. See [projector.ts][4].

#### Turn

A single user-to-assistant work cycle inside a thread. It starts with user input and ends when follow-up work like checkpointing settles. See [the contracts][1], [ProviderRuntimeIngestion.ts][5], and [CheckpointReactor.ts][6].

#### Activity

A user-visible log item attached to a thread. In [the contracts][1], activities cover important non-message events like approvals, tool actions, and failures. They are projected into thread state in [projector.ts][4].

#### Thread image gallery

Every image a conversation shows, oldest first and each once, which the enlarged image viewer pages through. Message attachments are named `message-attachment:<id>` and work-log images by `workLogImageId` (`file:`, `attachment:`, `stored:`), so any card can open the gallery on its own image. [threadImages.ts](../../packages/client-runtime/src/state/threadImages.ts) maps each image to bytes in hand or an asset to fetch; web walks timeline entries in [timelineImageGallery.ts](../../apps/web/src/components/chat/timelineImageGallery.ts) and collects the list only when an image is opened; the viewer fetches assets as they come up. See [image-previews.md](../user/image-previews.md).

#### Follow-up suggestion

The person's likely next message, drafted in their own voice after an agent's reply and shown as ghost text that Tab accepts. The host writes it once per reply using a dedicated fast model from the chat's own provider when available (Claude Haiku, Codex's fast model, or Gemini 3.8 Flash (Low) for Antigravity — honoring the Utility AI model when targeting the same provider instance, and falling back to Utility AI otherwise), caching it by reply id and sharing one generation between every asker: see [FollowUpSuggestions.ts](../../apps/server/src/composer/FollowUpSuggestions.ts). The composer decides when it shows and how it lines up in [followUpSuggestion.ts](../../apps/web/src/components/chat/followUpSuggestion.ts). See [composer.md](../user/composer.md#suggested-follow-ups).

### Orchestration

Orchestration is the server-side domain layer that turns runtime activity into stable app state. The main entry point is [OrchestrationEngine.ts][7], with core logic in [decider.ts][8] and [projector.ts][4].

#### Aggregate

The domain object a command or event belongs to. In [the contracts][1], that is usually `project` or `thread`. See [decider.ts][8].

#### Command

A typed request to change domain state. In [the contracts][1], commands are validated in [commandInvariants.ts][9] and turned into events by [decider.ts][8].
Examples include `thread.create`, `thread.turn.start`, and `thread.checkpoint.revert`.

#### Domain Event

A persisted fact that something already happened. In [the contracts][1], events are the source of truth, and [projector.ts][4] shows how they are applied.
Examples include `thread.created`, `thread.message-sent`, and `thread.turn-diff-completed`.

#### Decider

The pure orchestration logic that turns commands plus current state into events. The core implementation is in [decider.ts][8], with preconditions in [commandInvariants.ts][9].

#### Projection

A read-optimized view derived from events. See [projector.ts][4], [ProjectionPipeline.ts][11], and [ProjectionSnapshotQuery.ts][10].

#### Projector

The logic that applies domain events to the read model or projection tables. See [projector.ts][4] and [ProjectionPipeline.ts][11].

#### Read model

The current materialized view of orchestration state. In [the contracts][1], it holds projects, threads, messages, activities, checkpoints, and session state. See [ProjectionSnapshotQuery.ts][10] and [OrchestrationEngine.ts][7].

#### Reactor

A side-effecting service that handles follow-up work after events or runtime signals. Examples include [CheckpointReactor.ts][6], [ProviderCommandReactor.ts][12], and [ProviderRuntimeIngestion.ts][5].

#### Receipt

A lightweight typed runtime signal emitted when an async milestone completes. See [RuntimeReceiptBus.ts][13].
Examples include `checkpoint.baseline.captured`, `checkpoint.diff.finalized`, and `turn.processing.quiesced`, which are emitted by flows such as [CheckpointReactor.ts][6].

#### Quiesced

"Quiesced" means a turn has gone quiet and stable. In [the receipt schema][13], it means the follow-up work has settled, including work in [CheckpointReactor.ts][6].

### Provider runtime

The live backend agent implementation and its event stream. The main service is [ProviderService.ts][14], the adapter contract is [ProviderAdapter.ts][15], and the overview is in [provider-architecture.md][16].

#### Provider

The backend agent runtime that actually performs work. Built-in drivers currently include Codex, Claude, Cursor, Grok, OpenCode, Antigravity, Deep Code, and the MCP bridge. See [ProviderService.ts][14], [ProviderAdapter.ts][15], and [CodexAdapter.ts][17].

#### Shared Backend

An [environment setting](../user/shared-backend-mode.md) that uses one full-access conversation per provider with a shared account, model and effort. The agent handles multiple requests in that conversation. [JSON replies](../architecture/shared-backend.md) identify the chat and request so Solla can display progress and final answers in the appropriate transcript. Solla keeps a compact _record_ of each chat's request (goal, steering, folder, images, receipts) and [gives it back](../architecture/shared-backend.md#staying-on-the-request) when the provider may have lost it. _Background work_ is what Solla starts by itself, such as Vibe turns: [one such job](../architecture/shared-backend.md#one-agent-one-background-job) is active per account, and _usage pacing_ holds the next one back when a usage window is nearly spent.

#### Account usage

A provider instance's quota reading (`ServerProvider.accountUsage`), refreshed by health checks and by live rate-limit events through `ProviderRegistry.recordAccountUsage`. One parser, [providerUsageWindows.ts](../../packages/shared/src/providerUsageWindows.ts), turns it into the usage bar's windows for the web and for the `workspace_orchestration` `provider_usage` MCP action ([providerUsage.ts](../../apps/server/src/mcp/toolkits/workspace/providerUsage.ts)), which also classifies each account as `ok`, `near_limit`, `exhausted`, `unknown` or `session_scoped`. Its companion `set_thread_model` lets any chat move another chat's next-turn model and effort, leaving a `thread.model-switched` activity in that chat. See [provider-usage.md](../user/provider-usage.md#agents-can-read-usage-and-move-chats).

#### Past account

An account a single-login provider was signed in to before its current one, with its plan, last usage reading and last sign-in (`ServerProvider.pastAccounts`). It is history only: it can't be selected, and its reading never enters `accountUsage`, warnings or pacing. `accountSince` marks when the current login replaced another one, also when either gives no email (such as an API key), so usage from work begun earlier isn't credited to it. Kept per provider instance in `provider-account-history.json` by [providerAccountHistory.ts](../../apps/server/src/provider/providerAccountHistory.ts), and never holds credentials. See [provider-account-switching.md](../user/provider-account-switching.md#providers-with-one-login).

#### First-run setup

The full-window screens a new environment with no projects shows on its landing page: choose which providers to turn on, install or sign in to each, set a few preferences, then a six-step welcome tour. Finishing or skipping stores `providerSetupVersion` and `welcomeTourVersion` in server settings, so each opens once per environment, not per device; only the tour's resume position is per device. See [ProviderSetup.tsx](../../apps/web/src/components/onboarding/ProviderSetup.tsx), [WelcomeFlow.tsx](../../apps/web/src/components/onboarding/WelcomeFlow.tsx), and [first-run-setup.md](../user/first-run-setup.md).

#### Devices

iOS simulators and Android emulators on the environment's machine, managed in Settings → Devices and opened live in a browser tab. The server's [DeviceManager.ts](../../apps/server/src/devices/DeviceManager.ts) drives `xcrun simctl` and serve-sim for iOS, and the Android SDK's adb, emulator, and avdmanager plus the emulator's gRPC control port for Android, served by a token-gated loopback viewer ([androidViewer.ts](../../apps/server/src/devices/androidViewer.ts)). See [devices.md](../user/devices.md).

#### Session

The live provider-backed runtime attached to a thread. Session shape is in [the orchestration contracts][1], and lifecycle is managed in [ProviderService.ts][14].

#### Runtime mode

The safety/access mode for a thread or session. In [the contracts][1], the values are `approval-required`, `auto-accept-edits`, `auto`, and `full-access`. See [runtime-modes.md][18].

#### Interaction mode

The agent interaction style for a thread. In [the contracts][1], the values are `default`, `plan`, and `agent`. See [runtime-modes.md][18].

#### Proposed plan

A plan an agent asks the person to approve (Claude's ExitPlanMode, a Codex plan item, Cursor's `create_plan`, or a `<proposed_plan>` block in Grok, Muse, Deep Code, OpenCode or Antigravity text, read by [proposedPlanBlocks.ts](../../apps/server/src/provider/proposedPlanBlocks.ts)), stored per plan with `implementedAt` and `closedAt`. The thread waits on its newest plan while both are unset; older plans are implemented, closed, or superseded. The decider settles it when the person (or the orchestrator relaying them) answers in Build or Agent; housekeeping, resumes, delegated runs and other agents never do. The person can also close it without answering (`thread.proposed-plan.close`, undone by `thread.proposed-plan.reopen`). Reverting the answering turn reopens it. One rule for every surface: [proposedPlans.ts](../../packages/shared/src/proposedPlans.ts). Not a task list.

#### Task list

The agent's progress checklist (TodoWrite, Claude Tasks, Codex update_plan, Cursor todos, a refresh), carried by `turn.plan.updated` activities despite the name. Shown in the plan panel's Tasks section, never as a proposed plan's steps. See [taskLists.ts](../../packages/shared/src/taskLists.ts).

#### Background task

Work a provider runs outside the turn that started it: a sub-agent, workflow, monitor, or backgrounded command, announced through `task.started`/`task.progress`/`task.completed` activities. Each thread summary carries `backgroundTasks`, the open tasks that reported within 30 minutes of the newest report, projected by `BackgroundTaskProjection.ts`. Clients treat the thread as working while that summary is live (`liveBackgroundTasks` in client-runtime), and when the server boots it settles every task a previous process left open. [BackgroundTaskProcesses.ts](../../apps/server/src/backgroundTasks/BackgroundTaskProcesses.ts) links each open task to its operating-system process while the provider runs, found below the chat's provider process, and compares number and start time after the restart. A task that is still running gets a new `task.started` row with `survivingProcessId`, which tells every reader that no provider session owns it; the others are closed. The chat gets one `background-tasks.restarted` activity, and its agent the same text with its next prompt. See [provider-background-tasks.md](../user/provider-background-tasks.md).

#### Turn usage

The tokens one turn used, attached to the provider's `turn.completed` event as `turnUsage` and stored as a hidden `turn.usage` activity that project statistics sum. Claude measures it as the growth in the session's cumulative `modelUsage` and `total_cost_usd` ([claudeTurnUsage.ts](../../apps/server/src/provider/claudeTurnUsage.ts)); Codex as the growth in the thread's token total across the turn ([codexTurnUsage.ts](../../apps/server/src/provider/codexTurnUsage.ts)). Other providers report none yet. Never shown in the transcript.

#### Assistant delivery mode

Controls how assistant text reaches the thread timeline. In [the contracts][1], `streaming` updates incrementally and `buffered` delivers a completed result. See [ProviderService.ts][14].

#### Auto effort

A reasoning-effort setting that picks a level per message instead of one for the whole thread, offered on Claude Fable 5.2, Fable 5.1 and Opus 5.5. A fixed set of rules chooses the level before each message ([autoEffort.ts](../../packages/shared/src/autoEffort.ts)); the agent can hold another one for the work in hand with the `set_effort` tool. The Claude adapter applies it between turns and keeps a change from discarding the prompt cache ([claudeAutoEffort.ts](../../apps/server/src/provider/claudeAutoEffort.ts)). See [Auto effort on Claude](../architecture/providers.md#auto-effort-on-claude).

#### Idle compaction

Compacting a Claude thread's history because its prompt cache has lapsed, or is about to, instead of re-reading all of it at full price. Applies over 200,000 tokens. Under "Compact when I return" the Claude adapter runs `/compact` at the start of the next turn, ahead of the message; under "Compact before the cache expires" it runs between turns, shortly before expiry. The rules are in [idleCompaction.ts](../../packages/shared/src/idleCompaction.ts). See [Idle compaction on Claude](../architecture/providers.md#idle-compaction-on-claude) and the [user guide](../user/idle-claude-chats.md).

#### Thought chunk

An ACP `agent_thought_chunk` - the model's private reasoning before it writes assistant text. Grok 4.6 and Grok Build emit these for a long stretch at high effort. The adapter keeps them out of the assistant message and surfaces one collapsed "Thinking" activity so the chat is visibly proceeding. See [GrokAdapter.ts][29] and [AcpRuntimeModel.ts][30].

#### Folded thought

Reasoning a provider marks `folded` on its reasoning item: raw model thinking (Antigravity's Gemini thinking, Deep Code's DeepSeek reasoning, Muse's reasoning) rather than words written for the reader. Ingestion keeps the flag on the `reasoning.updated` activity, and clients draw it as one **Thought** line that opens in place. See `ItemLifecyclePayload.folded` and [docs/user/model-thinking.md](../user/model-thinking.md).

#### Usage limit reset

A provider-granted credit that clears the current usage limits on demand. Codex reports earned resets over its app-server; Claude's banked resets (`cedar_ember`) are read from the Claude OAuth usage endpoint with the CLI's stored sign-in and redeemed with an idempotent request id. Both reach clients as `rateLimitResetCredits` inside the provider's account usage and are redeemed through the driver's `usageReset` capability. See [ClaudeBankedResets.ts](../../apps/server/src/provider/Drivers/ClaudeBankedResets.ts) and [provider-usage.md](../user/provider-usage.md).

#### Snapshot

A point-in-time view of state. The word is used in multiple layers, including orchestration, provider, and checkpointing. See [ProjectionSnapshotQuery.ts][10], [ProviderAdapter.ts][15], and [CheckpointStore.ts][19].

#### Agent mode countdown

In a chat in Agent mode, with Settings › Agent mode answers for you on, the server answers an open question with its recommended choice 30 seconds after it was raised ([AgentModeAnswerReactor.ts](../../apps/server/src/agentMode/AgentModeAnswerReactor.ts), book in [autoAnswerSchedule.ts](../../apps/server/src/agentMode/autoAnswerSchedule.ts)). Clients show it from `agentMode.autoAnswers.subscribe` ([agentModeAutoAnswer.ts](../../packages/contracts/src/agentModeAutoAnswer.ts)) and hold it with `agentMode.autoAnswer.hold` heartbeats while the person is on the card. Leaving Agent mode or turning the setting off cancels it. The agent hears that the answer was automatic ([agentModeAnswer.ts](../../packages/shared/src/agentModeAnswer.ts)); the timeline keeps it as a `user-input.auto-answered` record the person can change ([automaticAnswers.ts](../../packages/client-runtime/src/state/automaticAnswers.ts)). A person-only question (`ask_user_question` with `personOnly`) has no countdown. See [composer.md](../user/composer.md#approve-external-actions).

#### Vibe question tag

A Vibe Builder, Reviewer or Advisor question keeps its item in its lane. The board snapshot carries each open card as `VibeItem.openQuestions` ([vibe.ts](../../packages/contracts/src/vibe.ts)), derived from the role chats when the board is read, and the board answers it through `thread.user-input.respond`. The exception is a question a Reviewer asks after its grades are saved: the item moves on, the review records `questionLeftOpenAt`, and that chat only finishes the conversation while later rounds use a new one ([reviewerOpenQuestion.ts](../../apps/server/src/vibe/reviewerOpenQuestion.ts)). The Agent mode countdown answers a role's question only inside the safety boundary in [questionPolicy.ts](../../apps/server/src/vibe/questionPolicy.ts). See [vibe.md](../user/vibe.md#when-an-agent-asks-you).

#### Owner decision

The owner's answer to a Vibe role's question card, saved once on the item with the question and the criteria wording it was asked against (`vibe_item_decisions`, [ownerDecisions.ts](../../apps/server/src/vibe/ownerDecisions.ts)). Only answers from the owner's own surfaces count. A builder cites one as `card:<id>` in an inspection record; the server reads what the chosen option waives ([waiverWording.ts](../../apps/server/src/vibe/waiverWording.ts)) and checks the citation in [inspection.ts](../../apps/server/src/vibe/inspection.ts). See [vibe.md](../user/vibe.md#your-answer-is-the-decision).

### Custom agents

#### Custom agent

A named Agent Stack identity with one dedicated chat thread whose browser keeps persistent logins. It is not a generic provider agent or an ordinary project thread. See [the user guide](../user/custom-agents.md).

#### Session agent context

The standing text that tells a provider which custom agent it is, or that its chat is a side chat. Claude carries it in its system prompt and Codex in its developer instructions, so it is not repeated in every message; other providers get it at the top of each message. See [sessionAgentContext.ts](../../apps/server/src/provider/sessionAgentContext.ts) and [providers.md](../architecture/providers.md#standing-context-and-agent-mode-rules).

#### Browser profile

The cookies, logins, storage and cache a preview tab uses. A project's threads share one and each agent has its own, keyed by a scope hashed into a folder under `Partitions/`. `.t3-browser-profiles.json` records each folder's owner, and folders whose owner is gone are retired, then purged. See [Accounts and browser profiles](../user/accounts.md).

#### Message reply

An agent message posted with the `reply_to_message` MCP tool, linked to one of the person's
messages by `replyTo` (`messageId` and a short `excerpt`). Stored as an assistant message with no
turn (`thread.message.reply.post`), so turn-final logic never reads it. Clients count replies under
the target message. See [message-replies.md](../user/message-replies.md).

#### Tab controller

Who may act on a preview tab: absent for a tab no agent has acted on, `agent` once one has (the
page is covered and the person clicks to take over), or `user` after they take over (agent page
actions wait up to 40 seconds and are then refused with `PreviewAutomationUserInControlError`
until 30 seconds after their last input, or until they give it back). Cleared on every tab of a
chat once it and its side chats stop working, so a finished agent keeps no cover and nothing is
given back to it. Live server state on the tab snapshot, separate from the
side-chat `heldBy` marks. See [preview-tab-control.md](../architecture/preview-tab-control.md)
and [browser-tab-control.md](../user/browser-tab-control.md).

#### Credential vault

The desktop's store of saved website logins, PINs, and codes, managed in Settings → Accounts.
Each entry has a kind: a `password` fills only a password input, and a `code` (a PIN or similar)
also fills a single-line text, tel, number, or search input. Entries saved before kinds existed are
passwords. Secrets are encrypted by the operating system and are only ever decrypted in the Electron
main process, straight into an allowed field of a preview tab whose origin exactly matches the entry,
including a field inside a same-origin iframe. Agents see labels, usernames, kinds, and opaque IDs
through `preview_credentials` and fill with `preview_fill_credential`; the tab then masks that
secret in every snapshot, evaluation, and status it returns. Web and mobile
clients manage it remotely: the `previewCredentials.*` RPCs relay one list, save, or remove through
the preview automation broker to the environment's own desktop host, which registers with
`manageCredentials` (honoured only for the local desktop session). See
[BrowserCredentialVault.ts](../../apps/desktop/src/preview/BrowserCredentialVault.ts),
[RemoteCredentialVault.ts](../../apps/server/src/preview/RemoteCredentialVault.ts), and
[remote-browser-control.md](../user/remote-browser-control.md#saved-passwords-and-pins-for-agents).

#### Passkey vault

Passkeys Solla holds for sites a person turned on, in the desktop's `browser-passkeys.json` with their
private keys encrypted. A guest on such a site holds a `Passkeys` activity lease, which keeps its
debugger attached, and gets a CDP virtual authenticator again at every main-frame commit, because
Chromium keeps one per document. `WebAuthn.credential*` events are stopped before diagnostics and
kept here. See [BrowserPasskeyVault.ts](../../apps/desktop/src/preview/BrowserPasskeyVault.ts) and
[passkeyAuthenticator.ts](../../apps/desktop/src/preview/passkeyAuthenticator.ts).

#### Credential request

An agent's `preview_request_credentials` call: a durable `user-input.requested` activity carrying a
`credentialRequest` (origin read from the tab, mode `password`, `code`, `passkey`, or `person`, and the agent's
reason), which ends the turn. The card sends the secret straight to the
[credential vault](#credential-vault), `ephemeral` when not saved, and answers with only the entry's
id, so the follow-up turn tells the agent what to fill without any secret entering the thread. Agent
mode and voice calls never answer one. See
[credentialRequest.ts](../../packages/shared/src/credentialRequest.ts).

#### Media channel

The authenticated binary WebSocket at `/ws/media` used for remote-control video. An approved
session issues a single-use ticket for a publisher or subscriber; video packets travel separately
from control RPC. Viewer acknowledgements drive pacing and adaptive encoding. See
[streaming architecture](../architecture/streaming.md).

#### Remote frame stream

The browser preview's change-driven picture subscription. Viewers announce size and patch support;
the desktop sends a keyframe and changed rectangles through `preview.remoteFrames`. Viewers
that cannot draw patches request whole pictures. The last viewer leaving releases capture demand. See
[streaming architecture](../architecture/streaming.md#browser-preview).

#### Tab audio relay

How a browser tab's sound reaches a remote viewer. Viewers open `preview.tabAudioWatch` for the tab
they show; the server's relay counts listeners per tab and sends the set of listened-to tabs as
`audioDemand` to every desktop browser host that registered with `streamsTabAudio`. The desktop
window that renders the tab captures it (Chromium tab capture, then Opus via WebCodecs) only while
it is listened to and audible, and publishes 100 ms batches with `preview.tabAudioPublish`. Silence
and closed viewers send nothing. See
[TabAudioRelay.ts](../../apps/server/src/preview/TabAudioRelay.ts),
[tabAudioStreamer.ts](../../apps/web/src/components/preview/tabAudioStreamer.ts),
[tabAudioPlayback.ts](../../apps/web/src/components/preview/tabAudioPlayback.ts), and
[remote-browser-control.md](../user/remote-browser-control.md#hearing-the-tab).

#### Agent task

A durable prompt owned by one custom agent. Tasks may be manual, one-time, or recurring. The server scheduler waits for that agent's dedicated conversation rather than creating a parallel session.

#### Agent artifact

The custom agent's single output surface. It may be schedule, metrics, checklist, table, timeline,
or cards data, or an HTML/CSS web view rendered in the same opaque sandbox as a thread web artifact.
It is not a thread artifact.

#### Cross-chat message

A message one chat sends into another chat or a custom agent's chat with `workspace_consult` `ask`,
which every chat credential (including terminal agent CLIs) can call. The delivered message carries
`senderThreadId` and `senderThreadTitle`, and the clients show it on the AI side with the sender's
name; a thread opened by `ask` with a project records `createdByThreadId`, and the sidebar names that
creator. Guards: no messages into the caller's own side-chat family, the orchestrator, Agent Builder
or delegated worker threads, or a stopped agent's chat; no target already up the sender chain, and
no chain past three hops (walked from the messages each turn received); 20 asks per chat per 10
minutes; at most 10 non-archived threads created per chat. A question into a busy chat joins its
running turn, except on providers without live steering (Kimi, Deep Code, Antigravity), where it
stops that turn and runs next. In Agent mode, a turn that received another chat's message, and the
continuations after it, ask the person before `request_action_approval` passes, and tasks they add
or change wait as drafts, like delegated work. Only the orchestrator types into threads with
`workspace_orchestration` `send_to_thread`. See
[cross-thread-messages.md](../user/cross-thread-messages.md) and
[custom-agent-workspaces.md](../architecture/custom-agent-workspaces.md#cross-chat-messages).

#### Started chat

A chat another chat opened with `project_chat` `start` to do a task. The server keeps a watch row
for it (`spawned_chat_watches`: the chat, the chat that started it, and the last state reported)
and [SpawnedChatNotices.ts](../../apps/server/src/spawnedChats/SpawnedChatNotices.ts) sends the
starter one **notice** per state, once the chat has been quiet for two seconds: ended, waiting
(approval, question, plan) or blocked (failed, never started). A notice is a `thread.turn.start` into the starter with a message id beginning
`spawned-chat-notice:` and the started chat as `senderThreadId`, so the turn it starts is trusted as
another chat's message; clients fold it into a chip. The rule for reading a chat's state and the
notice text live in [spawnedChats.ts](../../packages/shared/src/spawnedChats.ts). One generation
only: a started chat cannot start others. See
[cross-thread-messages.md](../user/cross-thread-messages.md#handing-a-task-to-a-new-chat) and
[custom-agent-workspaces.md](../architecture/custom-agent-workspaces.md#started-chats-and-their-notices).

#### Agent delegation

A bounded collaboration work item whose persistent root asks a named same-environment agent or an
ephemeral worker for help. It records source, target, limits, messages, human-approval state, and a
completed result without turning the worker into another persistent root. Only agents delegate: the
root is a custom agent, acting from its own chat or one of its side chats. Other chats reach an
agent with a [cross-chat message](#cross-chat-message) instead.

A root holds three active children by default
(`VM_AGENT_DELEGATION_MAX_CHILD_DELEGATIONS`). A delegate call may lift that to
`VM_AGENT_DELEGATION_MAX_CHILD_DELEGATIONS_CEILING` (12) with `requestedMaxActiveChildren`, meant
only for when the person expressly asked for more simultaneous workers; the raised ceiling is
recorded on the new row's `effectiveLimits` and must be restated on each over-default call. The
refusal and the delegate result both spell out the slots in use by status, and admitted workers
still queue behind the environment's automatic turn limits
([composer.md](../user/composer.md#automatic-turn-limits)).

#### Ephemeral sub-agent

A short-lived delegation target created for one bounded task. It is distinct from a named custom
agent, which retains a dedicated chat after the delegation ends.

#### Agent call

A [GPT-Live](#gpt-live) voice call between the person and one custom agent, which can bring
[call participants](#call-participant) onto it or hand the person on with a
[call transfer](#call-transfer). The `AgentCall` record
([agentCall.ts](../../packages/contracts/src/agentCall.ts)) has a `direction`: `outgoing` when the
person calls, `incoming` when the agent rings. Its `reason` is `user` for outgoing calls, and
`blocker`, `question`, `approval` or `request` (agent_workspace `call_user`) for incoming ones. Its
`status` goes `ringing` → `active` → `ended`, or ends as `declined`, `missed` (an incoming ring
nobody answered within `AGENT_CALL_RING_SECONDS`), or `failed` (voice never started, including an
outgoing call that never connected).

Calls are server memory, not persisted ([AgentCalls.ts](../../apps/server/src/vm/AgentCalls.ts)).
Every device follows them with `vmAgent.calls.subscribe` (open calls plus recently ended ones) and
changes them with `vmAgent.call.place`, `vmAgent.call.decline` and `vmAgent.call.end`; clients use
`vmAgentEnvironment.calls`, `placeCall`, `declineCall` and `endCall` from
[vmAgents.ts](../../packages/client-runtime/src/state/vmAgents.ts). The device on a live call reads
its [call roster](#call-roster) with `vmAgent.call.roster` (`callRoster`) and changes who else is on
it with `vmAgent.call.addParticipant` and `vmAgent.call.removeParticipant` (`addCallParticipant`,
`removeCallParticipant`). Rings are gated by the
`orchestrator.agentCalls` setting and a saved OpenAI key, with one open call per agent, a cooldown
between automatic rings and an hourly cap on `call_user`. `call_user` works from the agent's chat,
its side chats and its delegated workers, all as the agent; any other chat asks the agent with a
[cross-chat message](#cross-chat-message).

The orchestrator rings too, through workspace_orchestration `call_user`, as the reserved caller id
`solla-orchestrator` (`packages/shared/src/orchestratorCaller.ts`). It is never a real agent: the
host resolves it from settings (`apps/server/src/vm/callAgent.ts`), the call carries the
orchestrator's voice as `callerVoice` so devices pick the right engine, and the call talks to the
orchestrator's own chat.

`vmAgent.call.end` takes `AgentCallEndInput`. A plain end settles a `ringing` or `active` call as
`ended`. With `ifRinging: true` the host ends it only while it still rings, so a device that never
connected can cancel its ring without hanging up a call another device answered. The web client
sends a plain end only for a call whose claim the host accepted, or for an explicit **End call** on
a call held elsewhere. Deleting an agent ends its open calls.

Answering is a compare-and-set claim: `POST /api/agents/call/session` (`AGENT_CALL_SESSION_PATH`)
moves the call from `ringing` to `active` and creates the GPT-Live session with the agent's persona;
a second device gets HTTP 409. `/api/agents/call/delegation` forwards what was said since the last
delegation into the agent's own chat as a user message (or as the answer to the chat's pending
question) and streams the chat's progress back as `OrchestratorLiveWorkEvent`s. With
[call participants](#call-participant) it forwards to the chats the words are for and merges their
progress into one stream.
`/api/agents/call/session/release` frees the session and ends the call; the web client also sends it
when the page is hidden for good (`pagehide`).

An `active` call holds a lease. The device on the call renews it with
`/api/agents/call/session/heartbeat` (`AGENT_CALL_SESSION_HEARTBEAT_PATH`) every
`AGENT_CALL_HEARTBEAT_SECONDS`, and delegations renew it too. A call whose lease lapses
(`AGENT_CALL_LEASE_SECONDS`) ends, so a crashed tab or a killed app leaves nothing open; a 2-hour
cap remains as a backstop. A heartbeat or delegation answered with 409 tells the client its call is
gone.

The web page `/call/$environmentId/$callId` (`agentCallRoutePath` in
[AgentCallReactor.ts](../../apps/server/src/vm/AgentCallReactor.ts)) is where call push notifications
land. See [custom-agents.md](../user/custom-agents.md#calling-an-agent) and
[web-push.md](../architecture/web-push.md).

#### Call roster

Who an [agent call](#agent-call)'s voice can transfer the person to or bring onto the call
(`AgentCallRoster`, entries `{name, threadId, vmAgentId}`). `callRoster` in
[agentCallGroup.ts](../../apps/server/src/vm/agentCallGroup.ts) builds it once when the call
connects: the host's other agents that aren't stopped and have a chat. Plain chats never join a
call (since 0.1.845). It is bounded to 30 entries and 1,500 characters of names; a
name equal to one already listed or to the called agent's (case, accents and punctuation ignored)
is dropped. The host keeps it on the call's session and never puts it in the voice's
instructions: `vmAgent.call.roster` returns it to the device holding the call once the call is
live, and that device teaches the voice the exact phrases and the names as silent instructions
(`callRosterInstructions`), resolves the names the voice transfers to or adds only against it
(`resolveSpokenNames` in [callDirectives.ts](../../apps/web/src/agentCall/callDirectives.ts)),
and fills the **Add** picker and the command palette's **Add an agent to the call...** from it. A
device that can't act on the phrases never teaches them.
See
[custom-agent-workspaces.md](../architecture/custom-agent-workspaces.md#call-transfer-and-merged-calls).

#### Call participant

A chat on an [agent call](#agent-call) besides the agent called: another agent's main chat (named
by the agent) or a regular chat (named by its title). `AgentCall.participants` holds them
(`AgentCallParticipant`, at most `AGENT_CALL_MAX_PARTICIPANTS`, 4); `vmAgent.call.addParticipant`
and `vmAgent.call.removeParticipant` change them, from the call screen's **Add** picker and remove
buttons, the command palette, or the voice saying "Adding <Name> to the call." / "Removing <Name>
from the call." (once per person, or one phrase naming several). Only an active call takes
participants. The call keeps one voice, the called agent's. `callDelegationTargets` sends the
person's latest words to the chats named in them, to everyone when they speak to the group, else
to the called agent (or to the one participant waiting on their answer). Each target gets an
ordinary transcription message with a "(Group call: …)" line (or the words as the answer to its
open question), and `mergeCallWorkEvents` speaks each
reply back as "Name: …" as soon as it lands; a participant still working when the person says
something else is followed by the next delegation, so its reply is not lost. A participant whose
chat is deleted leaves the call; the call goes on.

#### Call transfer

The voice of an [agent call](#agent-call) handing the person to another agent. When it says
"Transferring you to <Name>." as its own sentence and nothing after it, the device holding the call
resolves the name against the agents in the [call roster](#call-roster), lets the voice finish, ends
the call quietly (a plain end, no hang-up tone, no ended screen) and places a new outgoing call to
that agent from the same device. It is client-side
([AgentCallProvider.tsx](../../apps/web/src/agentCall/AgentCallProvider.tsx)); the host sees an
ended call and a new one. A `/call` page showing the old call moves to the new one. Participants stay
behind.

#### Phone line

How an [agent call](#agent-call) sounds on a device with **Phone-line calls** on (the
`callPhoneLine` client setting, default on): the agent's voice is filtered to a handset's 300 Hz to
3.4 kHz band with light compression, and while the agent works in its chat its desk (bursts of a
couple of seconds of typing, pauses, clicks) plays down the same line at the sound-cue volume,
pausing while it speaks. [phoneLine.ts](../../apps/web/src/orchestrator/phoneLine.ts).

#### Call voice

The GPT-Live voice an agent speaks with on [agent calls](#agent-call): the one chosen for it
(`VmAgent.voice`, set from the agent's **Call voice** menu or Agent Builder's `set_voice`), else one
from its character, so each agent sounds different. A Grok voice puts the agent's calls on Grok
Voice instead of GPT-Live. [agentCallVoice.ts](../../packages/shared/src/agentCallVoice.ts),
[grokCallSession.ts](../../apps/web/src/agentCall/grokCallSession.ts).

#### Sender line

The line a provider reads above a message another chat sent: `[Sent by "<title>" (thread <id>),
another chat, not the person.]` ([messageSender.ts](../../apps/server/src/orchestration/messageSender.ts)).
Never stored or shown; clients hide the senders' old "From the … chat" openings with
[senderIntroduction.ts](../../packages/shared/src/senderIntroduction.ts).

### Thread artifacts

#### Thread artifact

A named, environment-local file bundle owned by an ordinary thread. It has a stable lowercase key,
a current revision, archive state, and an isolated preview. See [the user guide](../user/thread-artifacts.md).

#### Artifact revision

An immutable version of a thread artifact with an entry path, content type, byte and file counts,
and icon provenance. An open surface remains pinned to its selected revision until the user accepts
a newer one.

#### Artifact resource

The exact thread, artifact, revision, and path descriptor exchanged for a short-lived signed URL by
the connected environment. Clients persist the identity, never the signed URL.

### Orchestrator voice

The orchestrator can speak through more than one realtime backend. These are **voice providers**, not coding-agent providers.

The same orchestrator - voice tools on the client, and the reserved orchestrator thread via the
`workspace_orchestration` MCP toolkit - can list, read, and type into thread terminals that are
already open. It does not spawn a pane. Any chat can list and read them through the same toolkit,
and list, read and type into them with `thread_terminals`. Sending into threads and interrupting
turns (`send_to_thread`, `interrupt_thread`) stay with the orchestrator, as does the toolkit's own
`write_to_terminal`. See
[orchestrator.md](../user/orchestrator.md#terminals) and [terminal-mode.md](../user/terminal-mode.md).

#### OpenAI Realtime

The original voice backend. The server mints an ephemeral client secret; the browser opens a WebRTC session to `api.openai.com`. See [OrchestratorCredentials.ts][25] and [realtimeSession.ts][26].

#### GPT-Live

OpenAI's continuous voice model (`gpt-live-1`, `OPENAI_LIVE_MODEL`) and the default OpenAI voice
model. Unlike Realtime there is no ephemeral client key: the server creates each session at
`POST https://api.openai.com/v1/live/sessions` with the saved OpenAI key and returns the WebRTC
answer to the browser. The model hands work back to the client through delegations, which the
server turns into agent work. Used by the orchestrator
([OrchestratorLive.ts](../../apps/server/src/orchestrator/OrchestratorLive.ts)) and by
[agent calls](#agent-call); the browser side is
[liveSession.ts](../../apps/web/src/orchestrator/liveSession.ts).

#### Grok Voice (xAI)

xAI's Speech-to-Speech API. The server mints an ephemeral client secret at `POST /v1/realtime/client_secrets`; the browser opens `wss://api.x.ai/v1/realtime` with the `xai-client-secret.` subprotocol and streams PCM16. Catalog and capability flags live in [orchestratorVoice.ts][27]. Setup: [orchestrator-grok-voice.md][28].

#### Preferred microphone

The microphone voice uses on one device, for [agent calls](#agent-call) and the orchestrator. The
person picks it in **Settings → Orchestrator → Microphone** or from the small arrow on a call's
**Mute** button ([MicrophoneMenu.tsx](../../apps/web/src/components/agentCall/MicrophoneMenu.tsx)).
It is kept in that browser's local storage (`solla:voice-microphone`,
[microphones.ts](../../apps/web/src/orchestrator/microphones.ts)), so each device, and the phone
app's call page, has its own. **Default** (null) follows the system microphone and switches
mid-call when it changes, such as when headphones connect. A chosen microphone that is missing
falls back to the default instead of failing the session. Each voice session reads the choice when
it opens, and a choice made during a call switches that call's microphone. See
[custom-agents.md](../user/custom-agents.md#calling-an-agent).

### Relayed environments

#### Relayed environment

An environment a device reaches through another environment it is connected to: a phone on the Mac's Tailscale address sees the Windows machine the Mac's desktop app added. The host's desktop app publishes its saved connections (`relayedEnvironments.publish`, held in memory by [RelayedEnvironments.ts](../../apps/server/src/relay/RelayedEnvironments.ts)); clients follow `subscribeRelayedEnvironments` and register a `RelayConnectionTarget`. Requests go through `/api/relay/<environment id>` ([relayRoute.ts](../../apps/server/src/relay/relayRoute.ts)), checked against the caller's session on the host and signed with the host's credential. The `shareConnectedComputers` server setting turns it off. See [remote-access.md](../user/remote-access.md).

#### Connected computer

What an agent calls a relayed environment. `workspace_consult` reaches one with the credential the host already holds, through `POST /api/consult` on that computer ([remoteRoute.ts](../../apps/server/src/mcp/toolkits/consult/remoteRoute.ts)), which applies the same limits as a local call. A chat there is recorded here under `remote:<environment id>:<depth>:<thread id>` (`makeRemoteThreadId`), so it can never pass for a local chat. See [Messages between chats](../user/cross-thread-messages.md#chats-on-connected-computers).

### Color themes

#### Named color theme

A VS Code–style palette (Dracula, Nord, Dark High Contrast, …) that replaces Solla Light or Solla Dark on web and desktop. Each entry in [colorThemes.ts](../../apps/web/src/theme/colorThemes.ts) declares a compact palette, a Shiki `syntaxTheme` and 16 ANSI colors; `deriveColorThemeVariables` expands the palette into every CSS variable, which [useTheme.ts](../../apps/web/src/hooks/useTheme.ts) applies inline on `<html>` with `data-color-theme`. The theme's `kind` drives the `.dark` class. A JSON paint cached under `t3code:color-theme-paint` lets the pre-paint script in `index.html` color the page before the bundle loads. Components read the syntax theme as `useTheme().diffThemeName`. See [appearance.md](../user/appearance.md).

### Checkpointing

Checkpointing captures workspace state over time so the app can diff turns and restore earlier points. The main pieces are [CheckpointStore.ts][19], [CheckpointDiffQuery.ts][20], and [CheckpointReactor.ts][6].

#### Checkpoint

A saved snapshot of a thread workspace at a particular turn. In practice it is a hidden Git ref in [CheckpointStore.ts][19] plus a projected summary from [ProjectionCheckpoints.ts][21]. Capture and lifecycle work happen in [CheckpointReactor.ts][6].

#### Checkpoint ref

The durable identifier for a filesystem checkpoint, stored as a Git ref. It is typed in [the contracts][1], constructed in [Utils.ts][22], and used by [CheckpointStore.ts][19].

#### Checkpoint baseline

The starting checkpoint for diffing a thread timeline. This flow is surfaced through [RuntimeReceiptBus.ts][13], coordinated in [CheckpointReactor.ts][6], and supported by [Utils.ts][22].

#### Checkpoint diff

The patch difference between two checkpoints. Query logic lives in [CheckpointDiffQuery.ts][20], diff parsing lives in [Diffs.ts][23], and finalization is coordinated by [CheckpointReactor.ts][6].

#### Turn diff

The file patch and changed-file summary for one turn. It is usually computed in [CheckpointDiffQuery.ts][20], represented in [the contracts][1], and recorded into thread state by [projector.ts][4].

#### Durable verification job

An owner-launched command for one Vibe item that keeps running across an orderly app restart. The project setting, the launch and the approval of a builder's launch request come only from the host-operator RPC (`vibe.durableJobs`, gated by `terminal:operate`). The item's builder can request a launch with an exact argv, and list, pause, resume and cancel its own jobs, through `vibe_board` `durable_jobs`. Each job runs under [durableJobSupervisor.ts](../../apps/server/src/durableJobSupervisor.ts), outside the server's process tree. On POSIX that is a separate session; on Windows the job is started through a launcher that exits at once and runs in a named job object. Its record and output live in a ledger in the state directory, described in [durableJobStore.ts](../../apps/server/src/vibe/durableJobStore.ts). After a restart, [durableJobs.ts](../../apps/server/src/vibe/durableJobs.ts) re-attaches each job by secret marker, PID and boot-qualified start time (never the executable path, which a package update can replace), and marks any job it cannot verify as lost. It reuses the Vibe process helpers but none of their sessions, so pausing an item's agent never stops a durable job. It is unrelated to the reviewer's sandboxed `vibe_verification` runner. See [vibe.md](../user/vibe.md#keep-a-verification-job-running-during-updates).

#### Criterion binding

Which Vibe acceptance criteria a verification runner receipt may be cited for. A criterion's ID is the brief's own number when every criterion has a unique one, and its position otherwise; `reviewCriteria` in [reviewCriteria.ts](../../apps/server/src/vibe/reviewCriteria.ts) decides, and migration 179 keeps tickets from before that rule on positions (`lineNumberedCriteria`). An owner command lists criterion IDs in `criteria` in `vibe-verification.json`, read when the review is checked; an ad-hoc `vibe_verification` run carries the `criteria` it was started for in its receipt and its identity. [VibeVerification.ts](../../apps/server/src/vibe/verification/VibeVerification.ts) reports each proven receipt with its binding, and `reviewBlockers` in [reviewEvidence.ts](../../apps/server/src/vibe/reviewEvidence.ts) refuses a receipt cited against any other criterion, at submission and at merge. See [vibe.md](../user/vibe.md#criterion-binding).

#### Pre-install drain

An opt-in board setting (`preInstallDrainMinutes`, 0–120, default 0) that holds a ready deploy while Vibe work on the same computer, or on a connected computer the deploy also installs on, is running, so a disruptive deploy does not cut active work short. The tracked work (internally `restartImpact`) covers open background tasks of active Builder, Advisor and Reviewer chats, and members of their process jobs whose parent has exited (`detached`, a display-only flag the scanners in [posixJobs.ts](../../apps/server/src/vibe/posixJobs.ts) and [windowsJobs.ts](../../apps/server/src/vibe/windowsJobs.ts) set and identity checks ignore). [restartImpact.ts](../../apps/server/src/vibe/restartImpact.ts) collects it with bounded SQL from projections and the process registry's snapshots, and writes `vibe-restart-impact.json` in the state directory for local install scripts to inspect. A detached process whose chat is no longer its item's current Builder, Advisor or running Reviewer carries `leftover: true`: it is listed as possibly orphaned, and `holdsDrain` keeps it from holding, extending or notifying a wait. The file carries the flag only on those rows, and the macOS and Windows install scripts print them as possibly orphaned without counting them as running jobs. The scheduler gate never blocks a pass: a per-project row in `vibe_deploy_drains` anchors the bound across restarts and newer merges, each affected chat is told once, and the deploy starts when nothing is left or the bound runs out. While one project waits, a ready deploy of another project on the host waits too, up to that drain's bound. Each attempt records how its drain ended (`deployDrain`: `off`, `cleared`, `bound` or `unavailable`, plus what was still running). `deployAlsoInstallsOn` extends the drain to connected computers: the deploying computer owns the deadline and the record, and asks each chosen one over `POST /api/vibe/connected-deploy` ([connectedDeploys.ts](../../apps/server/src/vibe/connectedDeploys.ts)) in the background; that computer lists its own work and tells its own chats. Every request of one wait carries the same `waitId`, so a chat is told once even across restarts. A computer that never answered holds for at most two minutes, one that stops answering keeps its last list until the bound, and an older version never holds. See [vibe.md](../user/vibe.md#wait-for-running-vibe-work-before-installing).

#### Priority schedule

A Vibe schedule with `priority: true`. It grants the ticket priority resource allocation (below) from the moment a run is due until it finishes. While the run is in the future, or the schedule is paused, `isVibeItemHeldBySchedule` in [vibeSchedule.ts](../../packages/shared/src/vibeSchedule.ts) holds the ticket back like any other. See [vibe.md](../user/vibe.md#scheduled-and-recurring-tickets).

#### Board blocker

The Vibe ticket that holds its board (`vibeItemHoldsBoard`): a priority merge or a failed-deploy recovery, shown as **Merge blocker** or **Deploy blocker**. While it can also run (`vibeBoardBlockerKind` in [vibe.ts](../../packages/shared/src/vibe.ts): not vetoed, not stopped by the owner, and with something to run), it is in the top tier of `vibeAllocationRank`, ahead of every other ticket for agent slots, device resource leases and merge steps. The tier is read from the live hold and never stored, so it ends with the hold. Blockers of different boards are equal, so they never pause or outrank each other. What a blocker waits for, and what is done about it, is `VibeBoardSnapshot.blockerWait`, which `describeVibeBoardHold` puts in the banner. It is not the ticket priority **Blocker**. See [vibe.md](../user/vibe.md#blockers-go-first).

#### Priority resource allocation

A lasting claim on a place ahead of ordinary work for one Vibe ticket: agent slots, device resource leases and merge steps. A ticket has it through its own flag, `VibeItem.priorityResourceAllocation`, or a priority schedule (`hasVibePriorityAllocation` in [vibeSchedule.ts](../../packages/shared/src/vibeSchedule.ts)). `isVibePriorityAllocationEligible` adds that no schedule still holds back its start. `compareVibeAllocationRank` in [vibe.ts](../../packages/shared/src/vibe.ts) orders [board blockers](#board-blocker) first, then tickets with allocation, then ticket priority, and `vibeAllocationOutranks` says which running ticket may be paused for which. `vibePlaceInLine` is the same order as one number, with an SQL twin, `placeInLine`, in [VibeStore.ts](../../apps/server/src/persistence/Layers/VibeStore.ts). The scheduler's `claim` in [VibeScheduler.ts](../../apps/server/src/vibe/VibeScheduler.ts) starts runnable board-holding blockers first, then allocated tickets, and pauses the first safe ticket from `listPriorityPauseOrder` in [VibeBoards.ts](../../apps/server/src/vibe/VibeBoards.ts) when no slot is free, or for a blocker when memory is short. `planDeviceHandover` in [hostResources.ts](../../apps/server/src/vibe/hostResources.ts) picks the smallest set of holders to pause for a device. It is separate from an item's `priority`, which orders tickets of the same kind, and from `mergePriority`, which holds the whole board. See [vibe.md](../user/vibe.md#priority-resource-allocation).

#### Fast mode

An opt-in Vibe setting that skips empirical verification. `fastMode` is a board default with a nullable per-item override (`null` inherits), resolved by `resolveVibeFastMode` in [vibe.ts](../../packages/shared/src/vibe.ts). The scheduler stamps the resolved mode on each review round (`VibeReview.fastMode`) when the round starts, and both the reviewer prompt and `reviewBlockers` in [reviewEvidence.ts](../../apps/server/src/vibe/reviewEvidence.ts) read that stamp: a fast round accepts static reviewer inspection for `[execution]` criteria and ignores required runner commands, but keeps revision binding, grades, blocking findings and `[owner]` attestation. `fastRelease` (board) makes the Merge Agent audit statically. `fastDeploy` is a per-directory deploy setting, snapshotted into the deploy execution when the deploy is approved, that makes the Deploy Agent skip optional test and verification steps. Prompts live in [vibePrompts.ts](../../apps/server/src/vibe/vibePrompts.ts). See [vibe.md](../user/vibe.md#fast-expedited-mode).

#### Skip review

An opt-in per-ticket boolean (`VibeItem.skipReview`, persisted in `vibe_items.skip_review`, omitted when false) that bypasses the Reviewer stage on Builder hand-in while remaining orthogonal to `fastMode`. In [VibeScheduler.ts](../../apps/server/src/vibe/VibeScheduler.ts), `stageSkippedReview` runs at the top of `startReview` (and via `resumeCancelledReview` for unchanged `Review next` items), enforces worktree hand-in hygiene (open question wait, untracked archives, unrequested docs screenshots, leftover commits, and `fastMode`-governed hand-in typechecks), releases host resource leases, settles Builder/Advisor chats, and transitions directly to `ready-to-release` on worktree boards (never auto-approving or auto-merging even when `releaseApproval === "auto"`) or `done` on folder-mode boards. Explicit owner merge approval (`shipRelease` or `mergeAnyway`) satisfies `mayMerge` while still enforcing checkout readability, untracked-archive, and unrequested-docs-screenshot admission checks, and unreviewed `skipReview` items never take the zero-drift fast-forward shortcut when `autoReleaseReview` is enabled. Vibe worker threads (`isVibeWorkerThreadId`) cannot enable `skipReview` through `vibe_board`. See [vibe.md](../user/vibe.md#skip-review).

#### Unanswered gate

A verification gate that did not answer within its time limit (`RUNNER_GATE_TIMEOUT_MS`, or more on a later attempt), usually because the computer is busy. `runnerGateFor` in [VibeVerification.ts](../../apps/server/src/vibe/verification/VibeVerification.ts) fails with `RunnerGateUnanswered`, which is unknown: never a pass and never a missing receipt. The scheduler catches it in one place (`stepItem`) and leaves the item in its status, with its review and round. `waitForComputer` in [VibeScheduler.ts](../../apps/server/src/vibe/VibeScheduler.ts) then asks again in the background with a growing delay and a growing time limit, at most `VIBE_RUNNER_ATTEMPTS_AT_ONCE` checks at a time, for as long as it takes. The waits live in memory ([computerWaits.ts](../../apps/server/src/vibe/computerWaits.ts)) and reach clients as `VibeItem.computerWait`; a waiting worktree item holds no agent slot or device lease. Versions before this one paused the item with attention `scheduler-timeout` and a message opening with `VIBE_COMPUTER_BUSY_PREFIX`; `isVibeComputerBusyPause` in [vibe.ts](../../packages/shared/src/vibe.ts) recognizes such a pause, and the scheduler ends it by itself (`resumeComputerBusyPause` in [VibeBoards.ts](../../apps/server/src/vibe/VibeBoards.ts)). `submitReview` saves passing grades without an answer, and the scheduler asks again before they approve anything. See [vibe-review-pauses.md](../user/vibe-review-pauses.md#when-the-computer-is-too-busy-to-check-a-review).

#### Merge resolution

The state of a reviewed Vibe item whose only remaining work is to land (`VibeItem.mergeResolution`: source, target, conflicting files, detail, `since`, optional `holdVetoedAt`). A Merge Agent kickback, a merge conflict or the requeue of a failed merge sets it, and landing, Cancel blocker, Accept or deletion clears it. While it is set, every Builder prompt is `vibeWorkerMergeResolutionPrompt` in [vibePrompts.ts](../../apps/server/src/vibe/vibePrompts.ts) and no Advisor runs. Retry, requeue and move keep it with `mergePriority` and the open merge. At hand-in, `classifyVibeMergeResolution` in [vibeGit.ts](../../apps/server/src/vibe/vibeGit.ts) proves the checkout is the passed review plus only merges of the target, whose hand edits stay inside `git merge-tree`'s conflicted files; such a checkout skips the review round and is admitted to the Merge Agent audit (never the zero-drift or direct-merge path), which receives the resolved files. The skip is refused when the passed review's proof is bound to its commit (`reviewProofBoundToCommit` in [reviewEvidence.ts](../../apps/server/src/vibe/reviewEvidence.ts), or runner receipts and required commands at that commit), and when `mergeResolution.reviewedCommit` is `null`, as after a "Retest before merge" requeue. A `mergePriority` item holds the board in every status in `VIBE_BOARD_HOLDING_STATUSES` ([vibe.ts](../../packages/shared/src/vibe.ts), mirrored by `VibeStore.activationBlocker`), and shows as **Merge blocker**, or **Deploy blocker** for a deploy recovery ([VibeBlockerTag.tsx](../../apps/web/src/components/vibe/VibeBlockerTag.tsx)). See [vibe.md](../user/vibe.md#finish-a-priority-merge).

#### Recovery hold decision

The owner's choice on a deploy-recovery or merge-priority item that holds a Vibe board: **Escalate** (start it now, optionally swapping out a running item), **Cancel blocker** (drop its recovery metadata, release membership and deploy-hold rows, leaving an ordinary queued item, or delete a capacity hold) or **Veto hold** (clear `mergePriority` and stamp `deployRecovery.holdVetoedAt`), reversed by **Reinstate**. The hold itself is `mergePriority`, so a veto releases every activation gate with no schema change, and a vetoed item is parked: pickup SQL in [VibeStore.ts](../../apps/server/src/persistence/Layers/VibeStore.ts) and the Needs-you revivals skip it. Transforms live in [holdDecisions.ts](../../apps/server/src/vibe/holdDecisions.ts), the shared refusal rules in `vibeHoldDecisionRefusal` in [vibe.ts](../../packages/shared/src/vibe.ts), and `decideHold` in [VibeBoards.ts](../../apps/server/src/vibe/VibeBoards.ts) checks `expectedFailedAt` against `deployRecovery.failedAt` (or `mergeResolution.since`) so a decision never covers a newer failure; recording that failure rebuilds the record without the veto. On a merge hold the veto stamp is `mergeResolution.holdVetoedAt`. See [vibe.md](../user/vibe.md#decide-on-a-recovery-hold). Worktree merges parked behind another item's hold give their agent slot back (`vibeMergeParkedBehindHold` in [vibe.ts](../../packages/shared/src/vibe.ts), counted by `slotHolders` in [VibeBoards.ts](../../apps/server/src/vibe/VibeBoards.ts)), so they can never fill the board and starve the queued blocker they wait on.

#### Space wait

Why a Vibe item, or its review, has not started: its new worktree does not fit on the target drive, or the project's own worktree folder is missing (`VibeItem.spaceWait`: message, `neededBytes`, `freeBytes`, and `promisedBytes` when only the room promised to other checkouts still being written is in the way, see [spacePromises.ts](../../apps/server/src/vibe/spacePromises.ts)). It is live state the scheduler sets, not a status, so the item stays queued or in review and starts by itself. The project's folder and extra reserve are `worktreesDir` and `worktreeReserveBytes` on the board. Sizing and folder checks live in [vibeStorage.ts](../../apps/server/src/vibe/vibeStorage.ts). See [vibe.md](../user/vibe.md).

#### Wait (`VibeItem.wait`)

What a ticket waits for when no person has to do anything: a message from a named chat, a time, or another ticket landing. It carries one sentence, who set it, since when, the criteria it blocks and the latest time. All three kinds share one `vibe_merge_waits` row and the `waiting-merge` status, which older clients know, and give up the agent slot and any device leases. A queued ticket stays `queued` with a row, and pickup skips it. A message for the ticket's Builder goes through `relayToBuilder` in [VibeBoards.ts](../../apps/server/src/vibe/VibeBoards.ts): one from the named chat ends the wait, any other chat's is held, and all of them are delivered once with the resume prompt. What the orchestrator posts for the person (`send_to_thread`) is held only when the ticket waits for the orchestrator. **Continue anyway** (`continueAnyway`) records an owner decision that waives the wait's criteria, as an answered question card does. Rules live in [waits.ts](../../apps/server/src/vibe/waits.ts). See [vibe.md](../user/vibe.md#waiting-for-a-chat-or-a-time).

#### Finished worktrees

Worktrees that a board's finished or cleared tickets still have on a drive that is short of space (`VibeBoardSnapshot.finishedWorktrees`, repeated on a disk [space wait](#space-wait): `count`, `bytes`, `unmeasured`). The board shows them as one line. `checkFinishedWorktrees` in [VibeBoards.ts](../../apps/server/src/vibe/VibeBoards.ts) looks for them after each disk check and maintenance pass, using free space, folder entries and sizes that were already measured. `isDriveShort` in [vibeStoragePolicy.ts](../../apps/server/src/vibe/vibeStoragePolicy.ts) says when a drive is short. Display only: it never decides what cleanup removes.

#### Kept worktree cause

What keeps a finished worktree on disk (`VibeKeptWorktreeCause` in [vibe.ts](../../packages/contracts/src/vibe.ts)), set where cleanup refuses it in [vibeGit.ts](../../apps/server/src/vibe/vibeGit.ts) or where a deploy, job or chat holds it. [worktreeReasons.ts](../../apps/web/src/components/vibe/worktreeReasons.ts) turns each cause into the words the storage dialog shows, and into whether the folder goes by itself or needs a person. A client shows a cause it doesn't know as unknown.

#### Merge after (merge hold)

A merge the owner, or a chat that manages the board, holds on purpose until other tickets land, until a time, or until someone releases it (`VibeItem.mergeAfter`: condition, reason, who set it and whether its end counts as the merge approval). It is not a status: the item builds and is reviewed as usual, then stays `ready-to-release` with no agent slot. It is stored on the item (`merge_after_json`), apart from the `vibe_merge_waits` row a Builder's own `vibe_merge_wait` uses, because an item can have both; [mergeWaits.ts](../../apps/server/src/vibe/mergeWaits.ts) settles the two in one pass and checks them together for circles. **Merge anyway** (`mergeAnyway` in [VibeBoards.ts](../../apps/server/src/vibe/VibeBoards.ts)) ends the hold and approves the merge in one write, and is refused when `expectedSetAt` is not the hold the item has now. A stopped merge records who stopped it as data. See [vibe.md](../user/vibe.md#holding-a-merge-on-purpose).

#### Contained in (contained ticket)

A mark that says another ticket's branch already has all of this ticket's work, so this one closes when that one lands. It is a `mergeAfter` condition of kind `contained`, so merges skip it and the same circle check applies, but it never counts as met: a contained ticket has nothing of its own to merge. It waits as `queued` or `ready-to-release` with no agent slot. Once the other ticket lands, `checkContainedItem` in [VibeBoards.ts](../../apps/server/src/vibe/VibeBoards.ts) asks Git through `checkVibeContainment` in [vibeGit.ts](../../apps/server/src/vibe/vibeGit.ts), outside the board's lock, and closes the ticket only if every commit, or the same change, is on the target branch. Anything else goes to Needs you, and a check that Git could not answer is repeated with a growing delay. See [vibe.md](../user/vibe.md#closing-an-item-with-the-item-that-contains-it).

#### Merge together (merge group)

Tickets the owner, or a chat that manages the board, marks to be checked as one combined state and to land in one step or not at all (`VibeItem.mergeGroup`: members, reason, who set it). It is not a status and not an approval: a passed member stays `ready-to-release` with no agent slot until every member has passed. Then one member, the lead, goes through the normal merge on behalf of all of them: it builds a commit with every member's reviewed work in a separate checkout, gets one merge check, and moves the target branch once. The group and its candidate live in `vibe_merge_groups`, with `vibe_items.merge_group_id` for membership. A marker saved just before the branch moves lets a restart tell "all landed" from "none landed". A contained ticket cannot be in a group, but the ticket that contains it can. Rules live in [mergeGroups.ts](../../apps/server/src/vibe/mergeGroups.ts), the landing in [VibeScheduler.ts](../../apps/server/src/vibe/VibeScheduler.ts). See [vibe.md](../user/vibe.md#merging-tickets-together).

#### Vibe item reset

The owner's choice to throw away a queued item's worktree, branch and chats and start over from the target branch, keeping its brief, notes, settings and queue position. `resetItem` in [VibeBoards.ts](../../apps/server/src/vibe/VibeBoards.ts) verifies that the checkout does not change during the reset using a metadata fingerprint in [vibeSavedWork.ts](../../apps/server/src/vibe/vibeSavedWork.ts) (without writing uncommitted files into Git's object store or creating a backup ref), releases the item in one transaction, and only then archives the old chats and removes the checkout and branch for good through the normal worktree cleanup, so an interrupted reset is finished by maintenance. Any legacy `refs/vibe/reset/<item>/<attempt>` refs recorded in `vibe_item_saved_work` by earlier versions stay untouched until their item is Done or deleted, when `dropSavedWork` drops them. See [vibe.md](../user/vibe.md#reset-a-queued-item).

## Practical Shortcuts

- If you see `requested`, think "intent recorded".
- If you see `completed`, think "result applied".
- If you see `receipt`, think "async milestone signal".
- If you see `checkpoint`, think "workspace snapshot for diff/restore".
- If you see `quiesced`, think "all relevant follow-up work has gone idle".

## Related Docs

- [architecture.md][24]
- [provider-architecture.md][16]
- [runtime-modes.md][18]
- [workspace-layout.md][2]

[1]: ../../packages/contracts/src/orchestration.ts
[2]: ./workspace-layout.md
[3]: ../../apps/server/src/git/GitManager.ts
[4]: ../../apps/server/src/orchestration/projector.ts
[5]: ../../apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts
[6]: ../../apps/server/src/orchestration/Layers/CheckpointReactor.ts
[7]: ../../apps/server/src/orchestration/Layers/OrchestrationEngine.ts
[8]: ../../apps/server/src/orchestration/decider.ts
[9]: ../../apps/server/src/orchestration/commandInvariants.ts
[10]: ../../apps/server/src/orchestration/Layers/ProjectionSnapshotQuery.ts
[11]: ../../apps/server/src/orchestration/Layers/ProjectionPipeline.ts
[12]: ../../apps/server/src/orchestration/Layers/ProviderCommandReactor.ts
[13]: ../../apps/server/src/orchestration/Services/RuntimeReceiptBus.ts
[14]: ../../apps/server/src/provider/Layers/ProviderService.ts
[15]: ../../apps/server/src/provider/Services/ProviderAdapter.ts
[16]: ../architecture/providers.md
[17]: ../../apps/server/src/provider/Layers/CodexAdapter.ts
[18]: ../architecture/runtime-modes.md
[19]: ../../apps/server/src/checkpointing/CheckpointStore.ts
[20]: ../../apps/server/src/checkpointing/CheckpointDiffQuery.ts
[21]: ../../apps/server/src/persistence/Services/ProjectionCheckpoints.ts
[22]: ../../apps/server/src/checkpointing/Utils.ts
[23]: ../../apps/server/src/checkpointing/Diffs.ts
[24]: ../architecture/overview.md
[25]: ../../apps/server/src/orchestrator/OrchestratorCredentials.ts
[26]: ../../apps/web/src/orchestrator/realtimeSession.ts
[27]: ../../packages/contracts/src/orchestratorVoice.ts
[28]: ../integrations/orchestrator-grok-voice.md
[29]: ../../apps/server/src/provider/Layers/GrokAdapter.ts
[30]: ../../apps/server/src/provider/acp/AcpRuntimeModel.ts
