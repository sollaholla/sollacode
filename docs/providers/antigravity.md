# Antigravity

Solla Code runs Google's `agy` CLI on the environment host. Install and sign in using the [official CLI instructions](https://www.antigravity.google/docs/cli/), then configure the Antigravity provider instance in Settings. Remote environments need their own installation and credentials.

The driver reads the executable version and available models from the installed CLI. Custom models can also be supplied in provider settings. Authentication is verified using the native, non-generating `agy --print /usage` command. That same command supplies the account usage bar: remaining-percent rows for Gemini versus Claude and GPT, converted to used percent with the reported weekly reset. Executable presence or a model listing is not authentication proof; a transient status-check failure remains unknown.

## Supported behavior

- Text prompts, streamed assistant output, native image attachments, and tool activity.
- Persistent `agy acp --stdio` sessions across consecutive turns, skipping per-turn startup overhead and keeping the CLI's workspace, subagents, background tasks, and conversation warm.
- In-session model, effort (`low`, `medium`, `high`, `xhigh`), and Plan mode switching via ACP `session/set_config_option` / `session/set_model` without restarting the process.
- Access mode and working folder changes on an open chat. AGY fixes both when its process starts, so Solla closes that process and the next turn starts a new one that resumes the same conversation. This works the same way for raising and lowering access:
  - The chat shows the new choice at once, and it applies from the next turn. A turn that is already running keeps the access and folder it started with until it ends, including any follow-ups that join it.
  - Background commands belong to the old process, so they are stopped, and each one's row says it stopped because the access mode or folder changed. With no turn running this happens straight away; otherwise it happens when the turn ends.
  - Choosing the mode and folder the process already has keeps it running.
- Native mid-turn live steering via concurrent `session/prompt` and in-process turn cancellation via `session/cancel`, both keeping the `agy acp` server alive so AGY does not restart or inject server-restart notices into Gemini's context.
- Background task tracking across `run_command` (`local_bash`), `schedule` timers/crons (`local_monitor`), `run_workflow` (`local_agent`), and `invoke_subagent` (`local_agent`), including live subagent tool/token progress, post-turn reactive wakeups surfaced as synthetic turns, session reaper protection via `activeBackgroundTaskCount`, and per-task Stop (targeted POSIX process-group kill for background commands; warm in-process `session/cancel` fallback for timers, workflows, and subagents).
- Interactive tool approvals via ACP `session/request_permission` when not in full-access mode, with `--dangerously-skip-permissions` only when the thread explicitly selects full access. Solla's own tools are the one exception, see [Solla's tools](#sollas-tools).
- A direct MCP connection to Solla's own tools at every access mode.
- Native conversation resume via ACP `session/resume` (without history replay) when recovering after an unexpected exit, changing working directory or access mode, or resuming across restarts.
- Session shutdown via ACP `session/close` followed by graceful `stdin` closure, settling interrupted turns even under a caller timeout and escalating to forced termination only when a child ignores cancellation or graceful shutdown.

## Accounts and effort

**Switch user** in the composer account control uses AGY's native Google login. It runs a separate, scoped terminal process in an empty temporary directory, leaving existing provider turns alone. The remote/SSH login flow supplies an authorization link and code entry, so a phone can finish sign-in without opening another browser on the host. Cancellation closes only this auth process. Codes are sent directly to it and are not stored in account-switch state or emitted as tool activity.

Run `agy` on the host once to review its initial terms and optional data-sharing choices. Solla does not accept these for you; an unfinished setup fails before logging out the current account. Gemini API key mode has no Google account to switch and returns an actionable explanation. Solla confirms native login completion and rechecks `/usage` before reporting success. The status probe extracts the authenticated email from that invocation's native diagnostic log, held in a disposable directory. It publishes only the verified email, never the raw log. If the CLI omits identity, the label remains **Google account**.

The account runner selects the native Google login option (**Continue with Google** in AGY 1.5.32, **Google OAuth** in earlier builds) and recognizes the CLI code-entry prompts, including “copy the code displayed in the browser and paste it below.” A successful model listing or a mocked login is not evidence of a completed OAuth exchange.

Switch user signs out by typing `/logout` into that scoped terminal. AGY's signed-out login picker is the proof that its saved credentials are gone: the panel then leaves **Signing out** and the account card refreshes to signed out, before the new sign-in finishes. If the terminal shows no picker within 12 seconds of `/logout`, a fresh process is started with the same 12-second bound. A fresh process that still opens signed in fails at once with an error and leaves the current account signed in, so you can retry. Signed-out status probes on AGY 1.5.28+ use `agy login --status`, which answers locally. Signed out, `--print /usage` would wait on AGY's own sign-in prompt instead.

Sign-in links are captured only after the CLI finishes emitting the URL. Native terminal hyperlinks supply the full destination even when their visible label is shortened. The runner does not publish a link cut off at a subprocess-output boundary.

The model picker shows each native model family once. Its **Effort** selector includes only levels advertised by `agy models`, such as Low/Medium/High for Flash and Low/High for Pro. New selections default to High when supported. Existing saved suffixes such as `gemini-3.8-flash-low` retain Low; an explicit effort choice overrides the suffix. Native models without effort variants keep their existing names and have no invented effort controls.

The account runner and grouped model selection have focused fixture tests against the 1.1.28 command shapes. Native `--model <family> --effort <level> --print /model` resolution was checked without generating a model turn. Fixture authentication success is not proof of a real Google OAuth exchange; that final exchange still requires the account owner's sign-in and one-time CLI setup.

## Transport limits

The ACP adapter does not support provider-native fork or rollback or structured user-input prompts. Auxiliary text generation (suggested follow-ups, commit/PR writing, thread titles, voice correction, and plan refresh) runs through `agy` `stream-json` with `--disable-slash-commands`, `--json-schema`, and stdin NDJSON prompts (defaulting to `gemini-3.8-flash-low`, with POSIX `--log-file /dev/stderr` 429 fail-fast). The driver advertises these capabilities directly.

Solla passes attached images to AGY as native ACP image blocks (`type: "image"`). Mid-turn replies steer the running turn over the same `agy acp` session via concurrent `session/prompt`. AGY then ends the earlier prompt, and what it writes from there on is a new message. Stop cancels in-process via `session/cancel` without killing the process. On macOS and Linux, Solla captures AGY's native diagnostic stream (`--log-file /dev/stderr`) and ends the turn when Google explicitly rejects a model request with `RESOURCE_EXHAUSTED (429)`, instead of leaving the client showing Working throughout AGY's hidden retries. This detection does not infer rejection from a quota percentage. Windows does not yet redirect the native log and can still wait for AGY's terminal result. The prompt identifies the project directory explicitly because native command tools otherwise default to AGY's scratch directory.

## Solla's tools

When `initialize` reports `agentCapabilities.mcpCapabilities.http` (seen on 1.6.4), Solla hands `agy` its thread-scoped MCP server in `session/new` and `session/resume`. The connection needs no shell, so it works inside the sandbox `agy` puts around commands below Full access. The code is in `antigravityAdapter/hostTools.ts`. Existing CLI MCP configuration remains under the CLI's own control.

- **Credential.** Each `agy` process gets a credential of its own, which is revoked when that process ends. Its rights are the chat's: when they change, for example because the chat left Full access, `ProviderService` updates the running process's credential too. It travels only in the JSON sent to `agy`'s stdin, and Solla removes it from every line `agy` prints before reading that line.
- **Server name.** `t3-code-` and twelve random hex digits, new for each process. If a configured server already has the name Solla uses, `agy` keeps that one and renames Solla's to `<name>_<hash>`. A name that could be known in advance could therefore end up pointing at somebody else's server, including one the agent added to the project's configuration itself. `agy` also writes tool schemas to `<home>/.gemini/antigravity-cli/mcp/<name>/`, and Solla deletes that folder when the process ends. If Solla itself is killed, the folder stays behind and can be deleted.
- **Knowing it worked.** `agy` 1.6.4 answers `session/new` the same way when the server refuses, returns 401 or hangs (it gives up after about 10 seconds). Solla therefore looks at its own endpoint: a process counts as connected once its credential was given the tool list.
- **Permissions.** Below Full access `agy` asks before each MCP call. Solla answers that request with the one-time option when the call is `call_mcp_tool`, its `ServerName` is exactly the name given to that process, and the process is connected. Everything else goes to the person: any other server, a similar name, a shell command, or a request without a one-time option. Solla's own approvals for consequential actions are separate and still apply.

Without HTTP support, or when the connection failed, `agy` runs the shell client every non-native adapter is given (see [Providers](../architecture/providers.md)) with `run_command`. A process started below Full access sandboxes that command, which blocks both the client's file and the network. Its `[Solla host tools]` text then names the `BypassSandbox: true` parameter, and says that errors such as "Not logged in" or "Access is denied" can come from the sandbox. A process started with `--dangerously-skip-permissions` has no such parameter, so its text leaves this out.

The shape of the permission request was recorded from `agy` 1.6.4 with a fake model, in its default mode. A real model calling one of Solla's tools has not been tested.

## Tool activity

`packages/shared/src/antigravityTools.ts` is the one place that knows AGY's tool shapes: its tool names, the PascalCase argument keys, and the report it wraps around output (`Created At`, `Completed At`, `Command exited with code N.`, `Command output:`, and a truncation notice for long output). The runtime mapper uses it to record a command as `command_execution` with its command line and clean output, an edit as `file_change` with its path, a raster image read (`read_file` or `view_file`) as `image_view` so every client previews the picture inline, an MCP call (`call_mcp_tool`) as `mcp_tool_call` titled `<server> · <tool>`, with Solla's server shown as `t3-code`, and a call to the shell client the same way with the tool's reply read out of its JSON envelope. A command counts as one call when, read with a small quote-aware shell splitter, it does exactly one thing besides `cd`, `mkdir -p` and the client's own `describe`/`list`; a reply that was piped or redirected is kept as the filter printed it. Anything else (several calls, other commands alongside, `||`, here-documents, command substitution) stays a command. Measured against 76 stored helper commands on 2026-11-19, 41 read as a single call and the rest were scripts. Clients and snapshot projection run rows stored by older builds through the same function. It is idempotent and returns anything it does not recognise unchanged.

### Thinking

The stream carries reply text and tool calls but no thinking: the CLI's step struct has a `thinking` field, yet no frame sent one in any turn recorded after 0.1.917 started reading it. The thinking is in the transcript the CLI keeps beside each conversation, `<home>/.gemini/antigravity-cli/brain/<conversation id>/.system_generated/logs/transcript_full.jsonl`: one JSON line per finished step, appended as the turn runs, where a `PLANNER_RESPONSE` line holds that step's `thinking` (verified against 1.5.12; step numbers match the stream's `step_index`).

The adapter notes the file's size before a turn starts, reads what is appended once a second and once more as the turn ends, and publishes each thought as a folded reasoning row. Reads are bounded to 1 MiB, only complete lines are parsed, and a line longer than a read is stepped past. A thought carries its step's own start time, so it sits above what the step went on to say and do. The stream reader stays in place for a CLI build that does send thinking, and a step is never published twice.

### Live command output

The stream reports a command when it starts and again when it ends, and nothing in between. Once a command outlives the CLI's short wait, AGY writes its output as it arrives to `<home>/.gemini/antigravity-cli/brain/<conversation id>/.system_generated/tasks/task-<step index>.log` (verified against 1.5.12: the number is the step's `step_index`). While a `run_command` step is active the adapter checks that file once a second and republishes the command's row with the last lines when they change, at most every two seconds in the command's first minute and every five after.

- The path is built from the conversation id and step index Solla holds, never from text the CLI printed. The id must be a plain token and the index a non-negative integer.
- Each read takes at most the last 8 KB; the published tail is at most 14 lines and 2,000 characters, with colour codes removed.
- The running row keeps one event id and timestamp, so every update replaces it. The tail travels in `data.output` with `data.live: true`, because stored `detail` is cut to 180 characters.
- Nothing live is published after the step's `DONE` frame or once the turn is interrupted.
- A command that never gets a log (a short one, or a CLI that moves the file) simply has no live output.

The integration was exercised against `agy` 1.1.24 with `gemini-3.8-flash-low`. Two real turns through the production web client retained conversation context and returned the session to ready after each turn. The adapter also has a separate opt-in live resume test. These checks ran on macOS; they do not establish Windows runtime behavior or replace verification of a new packaged release.

## Focused verification

Run the protocol, runtime mapper, driver, and adapter test files under `apps/server/src/provider`. The adapter's live test is opt-in with `SOLLA_TEST_LIVE_AGY=1`; it invokes the installed CLI and uses a small amount of model quota. Ordinary tests use an owned fixture subprocess and do not call a model.
