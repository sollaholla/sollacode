# Vibe boards on a phone

For licensed suites, see [optional attested CI evidence](vibe-attested-ci.md).

Open **Vibe** in the sidebar. When space is tight, the project count, token total and computer storage controls move below the title. Refresh stays in the header.

Select a project to open its board. On phones, the board header stays on a single row with navigation, project name, a tappable status indicator light (tap to open a compact status details popover), and a top-right three-dots (**Board menu**) button containing primary actions, board settings, project tools, and host status. Scroll the board vertically to reach its notices, column tabs, and items.

Tap a column tab to see its items, or tap a card to open the full item. Long branch names wrap in the **Ready to release** banner inside item details, and wide Markdown tables and unwrapped code scroll inside the item.

## When the board's computer is hard to reach

A board loads from the computer that runs the project. If that computer is unreachable, the page shows **Reconnecting to _computer_…** instead of **Loading Vibe board…**. It appears when the connection has been down for 3 seconds, or when the link dropped and the board still has not arrived 10 seconds after you opened it. A computer that has stopped retrying shows **Couldn't connect** at once. If the computer stays connected but has not sent the board after 10 seconds, the page says **Still waiting for _computer_** instead. **Retry** asks for the board again and reconnects only if the link is down, so it never cuts a working connection. **Connections** opens the connection settings. The message stays until the board arrives, so it does not flicker while the link comes and goes.

A board that has already loaded stays on screen when the connection drops. After 3 seconds an amber **Out of date** chip appears beside the board status (an icon-only chip on phones). Tap it for details and **Retry**. Reconnecting alone does not clear it. It changes to **Up to date** when the computer sends the next board, then disappears after 4 seconds.

The **Vibe** overview behaves the same way for each computer. A line under the header names the computer and offers **Retry**. Cards show **Reconnecting** instead of **Loading**, and a small amber icon marks statuses that may be out of date.

## When all workers are busy

Automatic pickup counts items in progress, in review, and merging. A pending reviewer edit decision or blocked review or release commit also holds a slot. At or above the board or host limit, queued items keep their order and use no provider retries. One free slot admits one eligible item. Switching builder models can also resume a paused item once a slot is available.

**The builder exhausted its provider retries** means the provider never confirmed a turn for that prompt. Open the builder chat to check the delivery error. The warning alone does not identify the cause.

If the builder folder disappears, retry the item from Vibe. Vibe keeps the chat, restores the missing worktree from the surviving branch or recorded base, and asks the builder to reconstruct lost edits from thread history. Uncommitted edits may be unrecoverable. If the checkout is locked or ownership is uncertain, the item pauses for inspection.

If a previously working builder exhausts two consecutive prompts without a reply, **Retry now** and **Move to end of queue** can start a fresh builder chat at the next pickup. Both respect the queue and worker limits. Vibe checks for pending work and late delivery first. The new chat gets the same checkout, unfinished changes, item brief, attachments and open review findings. The earlier chat keeps its history. If the fresh builder also fails, check its delivery error and the selected account and model before retrying.

## When an agent takes time to start

The board keeps an item in progress while its chat is starting or waiting for an automatic retry. Previously, Vibe treated a missing provider turn ID as a lost prompt after two minutes, even when the server was still delivering it. Vibe now checks delivery for that specific message before resending it.

**Queued for Codex** means the server has the prompt. While a fresh builder waits for its first turn, the timeline keeps the queue label and hides **Working**. If the server temporarily cannot read the builder chat, it retries the same delivery up to eight total attempts. Stopping the chat cancels the delivery. A model change alone cannot restart a stopped prompt.

If a resumed prompt says **Not sent**, open **Needs you** in Vibe and choose **Retry now**. Vibe checks for a late provider acknowledgement before sending another prompt. You can keep working in the same checkout without deleting any messages. Deleted messages stay deleted.

If a local builder worker times out and closes before accepting the prompt, Solla automatically retries once with the same message.

If the builder cannot start after recovery ends, open the item under **Needs you**, check its chat for the provider error, and retry the item. The startup warning clears when the board confirms recovery, including after reconnecting.

## Ask fewer questions

Turn on **Ask fewer questions** on a regular Codex or Claude question card. The choice applies to the connected environment. The web and desktop apps carry an existing opt-in over to each connected environment that has no saved choice. An explicit opt-out on another computer stays off. Turn it off on the same kind of card to stop adding the guidance to future turns.

The switch adds a note to your answer. Solla also sends the current preference to Vibe Builders across providers when they start or resume work. If generated exports are missing from a worktree, Builders are asked to check compatible files in the same project's primary checkout read-only before asking you to stage anything. All writes stay in the assigned worktree.

This guides the agent’s decisions. It grants no access and leaves approval prompts, sandbox rules and Agent mode answers unchanged. If permitted alternatives fail, the Builder should ask once and name the access or decision it still needs.

## When an agent asks you

Builder, Reviewer and Advisor chats run in Agent mode, but **Agent mode answers for you** never answers their questions or approves their action requests. (A chat in Full access still approves its own action requests, as it does everywhere.) Those decisions are yours (accept, pause, grant access), so the card waits for you. A Builder waiting on you does not hand in: no review round starts while its question is open.

If a Builder's, Reviewer's or Advisor's question is still open after two minutes, the item moves to **Needs you** with the question shown on the card, and its slot goes to the next queued item. Answer the question via its card, by replying directly in that chat, or with **Steer** on the card, and the item goes back to where it left off: a Builder or Advisor keeps working, and a review continues in the same round. A hand-in made before the question still counts. If the question closes without an answer (after a restart, say), the item also goes back, and the usual checks pick up from there. While the item waits there is no setting to keep its slot.

## Quick Start, Stop & Reordering

- **Start / Swap any queued item**: Every queued card (and its detail panel) offers a compact **Start** button even when **Auto** dequeue is enabled. When an agent slot is open, **Start** launches the item immediately; when all concurrency slots are busy, **Start** (or dragging a queued card onto **In progress**) lets you atomically swap with an active **In progress** or **In review** item, pausing and returning it to the front of the queue without having to drag items to the top first.
- **Board-level Steer**: Use the **Steer** button in the Vibe board bar (or inside the top-right **Board menu** on phones) to submit board-wide operational requests such as cleaning up outdated tickets, merging duplicates, or reprioritizing queued work. Submitting launches a dedicated project-scoped steering chat with full `vibe_board` management access and displays a live **Steering** status bar with a clickable **Steering chat** link and **Stop** control across connected clients and reloads. Once the steering run finishes, errors, or stops, the **Steering** status clears automatically while the **Steering chat** link stays reachable (in the board summary bar, mobile board menu, and Steer dialog) so you can open the thread directly to add follow-up instructions.
- **Inline Steer on any active or queued ticket**: Active, `Needs you`, and `Queue` ticket cards (and their detail panel headers) include a compact **Steer** button that opens an inline steering composer directly on the board without navigating away to the chat. On items with a running or paused worker chat (`In progress`, `In review`, `Needs you`), submitting delivers the steering instruction directly to the item's builder thread (steering the active turn or starting a follow-up turn just like in-chat steering). On **Queue** items (or items waiting on initial Advisor guidance before the builder starts), submitting saves the steering note onto the item so the builder receives it when work starts. Completed, `Ready to release`, `Merging`, cancelled, and checkout-paused items hide **Steer** so approved or frozen checkouts are not mutated unexpectedly. Press **Enter** (or **Cmd/Ctrl+Enter**) to send, **Shift+Enter** for a newline, and **Escape** to cancel.
- **Stop without racing Auto**: Every **In progress** and **In review** card offers a compact **Stop** button (alongside **Return to queue** in item details and dragging back to **Queue**). When **Auto** dequeue is on, stopping an active item switches dequeue to **Manual** while keeping the board running so Auto does not immediately launch an unwanted item from the top of the queue, with a one-click **Re-enable Auto** toast action whenever you are ready to resume automatic dequeue.
- **Smooth drag-and-drop**: Dragging a card floats its preview in a top-level overlay above all board columns and headers, and queue reorders apply immediately without snapping back while the server update finishes.
- **Active Auto-route visibility**: In-flight **Auto-route** intake chats appear at the top of the **Queue** column with live routing status, a direct **Open chat** link to jump into the triage thread, and a **Cancel** action to interrupt the request cleanly. Cards clear automatically once routing finishes or is cancelled, without affecting regular queue ordering or counts.

Tap **Filter** to narrow the board by type, priority, or tag. The pencil beside a label opens its editor, where you can also merge a legacy tag into one of the board's curated tags. Saving a new name for an active tag keeps that filter selected. Close the editor to return to the filter sheet.

## Curated agent tags

Vibe agents (Auto intake, Auto-tag, and `vibe_board` MCP calls) pick tags strictly from the board's curated tag list, which defaults to `ui`, `ux`, `mobile`, `backend`, `api`, `auth`, `data`, `infra`, `testing`, and `security` (separate from **Type** and **Priority**). Open **Manage** in the tag filter bar or **Manage tags** in board settings to customize the allowed tags for domain-specific projects, promote legacy tags into the curated list, or consolidate legacy tags with AI. Existing items with legacy tags continue to render, filter, and edit normally.

On phones, all board actions (**New item**, **Pause/Resume**, **Release**, **Steer board**, **Filter**, and **Auto-tag**), board settings (**Concurrent agents**, **Target grade**, **Auto-dequeue**, and **Models & settings**), project tools, and host status are consolidated into the top-right three-dots (**Board menu**) popover, keeping the mobile header to a single row beside the tappable status light.

On desktop, the top header stays focused on project identity, status, host vitals, project tools, and primary workflow actions (**Release**, **Pause/Resume**, **New item**), while the compact configuration and utility bar below groups **Models**, **Concurrent agents**, **Target grade**, and live provider usage on the left with **Steer**, **Steering chat**, **Auto-tag**, and **Filter** on the right (keeping both settings—including the **Worktrees** / **Shared folder** workspace mode indicator—and tag filter drawers collapsed by default and surfacing a slim active-filter chip strip with one-click **Clear** whenever filters are active).

In **Models and board settings**, choose **Codex** to preview GPT-6.3 Astra on the Standard service tier for all five roles. Advisor uses high reasoning effort. Builder, Reviewer, Release and Deploy use medium. Deploy keeps its own selection if you change Release later. If Astra is unavailable, Vibe uses a fallback from the Codex catalog. Choose **Apply all** to save the changes or **Revert** to keep your current settings.

## Review rounds & automatic releases

Automated reviewers work in the background with **Full access** inside their own disposable detached review worktree checked out at the exact reviewed commit (automatically deleted when the review completes). Reviewers can run any tests, linters, builds, scripts, or remote/SSH checks needed inside their disposable review worktree and have access to standard Solla MCP tools (including read-only `vibe_board` inspection, read-only `thread_artifact`, history, collaboration, terminals, and preview), while workflow guardrails prevent mutating board/release settings, self-approving/shipping releases, or modifying builder artifacts. If a reviewer modifies the **Builder's** worktree instead of its own disposable review worktree, Vibe immediately pauses execution for user review. All providers (Codex, Claude, Antigravity, Cursor, OpenCode) run reviewers natively without requiring a separate Codex virtual environment.

A reviewer works in the background and never takes over your desktop. Reviewer, Advisor, Release, and Deploy threads can inspect board state and release history through read-only `vibe_board` actions, but cannot mutate board settings, items, or releases. Use **Stop** to halt the review itself.

A reviewer must independently check every acceptance criterion on the current revision and record the steps, result and artifact reference. Use a **## Acceptance** section with one criterion per line. Nested headings group checks. Without an acceptance section Vibe uses the description lines (up to the check limit) or falls back to the item title, preserving any explicit `[owner]` criteria. A failed, skipped, missing or unavailable check blocks approval. Review notes identify what to retest. If a folder has no verifiable Git snapshot, even a passing grade stops at **Needs you**. Inspect the files and choose **Accept** to finish manually, or initialize Git with a commit and retry. A changed checkout needs fresh verification, even after you choose **Resume anyway**.

**Inspection or execution.** The reviewer runs execution checks (`kind: "execution"`) for behavior, test, build, or runtime criteria and uses `kind: "inspection"` only for genuinely static checks (docs, diffs, code structure). Prefix a criterion with `[execution]` (or `[runtime]`) to make execution server-enforced on that line, or `[inspection]` to mark a static check explicitly; Solla does not guess requirements from English prose keywords.

Reading a diff, matching blob IDs or reading someone else's test log is **inspection**. Review cards and notes show each reported kind, source and status. Older checks with no kind count at most as inspection. Runtime criteria (`[execution]`) pass when the reviewer runs the check directly in its disposable review worktree (`source: "reviewer"`, `kind: "execution"`, `status: "passed"` with exact command, observed output, and commit/log reference — labeled **Execution (reviewer)**), or with a matching [attested CI receipt](vibe-attested-ci.md) or `source: "runner"` verification receipt when configured. Builder reports (`source: "builder"`) never count. Report unavailable checks with a below-target grade and retest steps. Manual acceptance remains a separate decision.

**Owner-attested criteria.** When a check can only be run by you outside the sandbox—for example a visual pass in a licensed GPU engine—mark that criterion line explicitly with `[owner]` or `[owner-attested]` (such as `- [owner] Run the level in the engine and verify no holes`). Vibe never infers `owner` from wording or from a parent heading, and `[owner]` takes priority over `[execution]`. During review, the reviewer still grades the code by inspection and checks any `execution` criteria from receipts as usual, leaves `[owner]` criteria out of every grade (including **Testing**), and lists them as **awaiting owner attestation**. No reviewer, verification runner, or attested CI check can satisfy an `[owner]` criterion: citing any check against one is rejected with a specific reason at both review submission and release. An item whose criteria are all `[owner]` still gets a full code review, and owner attestation never stands in for review findings.

When every non-owner criterion meets the target grade and only `[owner]` criteria remain, the item moves to **Needs you** once (**Awaiting attestation**) with the outstanding criteria named, without starting another Builder or Review round. Open the item, verify each listed criterion yourself, and attest it with a short note explaining what you ran and the result (or choose **Send back to Builder** or **Accept**). Solla records who attested, when, the reviewed commit (or checkout fingerprint for folder items), and your note in the review evidence and shows it on the review card. Attesting the last outstanding criterion resumes the item from its passed review straight to Release or **Staged** without running another agent round. Each attestation is bound to that reviewed commit and the criterion wording: a re-review of the same commit keeps it, while a new Builder commit or reworded criterion clears it so the new revision must be attested again. Vibe worker, reviewer, advisor, and release chats cannot attest criteria—a worker filing a follow-up item may mark criteria `[owner]`, which simply routes the item to you sooner. A regular (non-Vibe) chat can relay your attestation via `vibe_board` `attest_criterion` when you tell it what you ran and observed.

**Unavailable-environment waiver.** When all code checks pass at or above the target grade with zero code defects, zero failed checks, and every locally runnable check passing, a reviewer may waive a criterion that genuinely requires an OS, physical device/hardware, or external environment unavailable from the host server (with no reachable SSH host, runner, or attested CI), submitting `source: "reviewer"`, `status: "waived"` with the unavailability reason and local proof citations. `[owner]` criteria, required `vibe-verification.json` runner commands, and servers with attested CI configured can never be waived, and review cards label waived checks transparently as **Waived**.

For genuinely visual, UI, or 2D/3D art changes, the reviewer independently captures and inspects rendered output (including matched before/after comparisons for visual quality improvements) and records captures in `evidence.checks` (and optionally `evidence.graphics`). Non-visual code that merely mentions words like `mesh`, `3D`, or `texture` is never forced through graphics capture gates. Builder screenshots alone cannot pass. The full evidence is available in the board tool's item detail.

If the reviewer cannot start, Vibe waits for pending delivery and checks for a late start. For a temporary failure, it retries up to twice in the same review round, keeping the checkout and prior findings. A late start clears the warning without sending another prompt. If the reviewer is refused by the provider, needs sign-in or runs out of retries, **Needs you** explains what to fix. Choose **Retry now** to continue the same round.

If a reviewer is interrupted before submitting grades, Vibe waits for the chat to settle. When it can verify the interrupted prompt and finds no stop request or conflicting work, it can resume the same review up to twice. A stop request pauses the review. If Vibe cannot safely resume or runs out of retries, open **Needs you**, check the reviewer chat, and choose **Retry now**. The builder can then verify and resubmit the work for review.

Review rounds run up to the board's **Max review rounds** limit (`reviewRoundLimit`). If an item hits the limit, or fails solely on unavailable/unattested verification evidence on a host without attestation or on an unchanged commit, Vibe pauses it in **Needs you** instead of looping indefinitely; choose **Retry** to grant additional rounds or **Accept** to ship an eligible reviewed snapshot as-is. A finding counts as verification-only only when the reviewer tags it `[Blocker - verification only]` (or `[Major - verification only]`) at the start of a line and cites criteria, such as `C2`, whose execution checks are marked unavailable. The reviewer prompt asks for exactly this form. Untagged prose never stops the loop, however it is worded, and neither does a tag without a criterion, a failed check, any plain `[Blocker]` or `[Major]`, or a below-target grade with no blocker; the round limit is the backstop for those. The tag cannot make anything pass: the cited checks stay unavailable, so approval stays blocked. A host counts as having a runner path whenever `vibe_verification` can run there, including ad-hoc sandboxed runs with no configured commands, and attested CI counts once the server is configured for it, even before its first receipt. **Accept** is hidden when it does not apply (queued, already merging or staged/completed, staged in Release, merge-blocked other than a **Retest before release** pause, setup/low-disk errors, or paused for a reviewer-edit decision) and disabled with a reason while a board-level blocker or interrupt hold is active. Review snapshots from before or at a merge conflict, failed deploy or failed release check cannot be accepted; once a new review round completes after the fix, that newer review can be accepted normally. Clicking **Accept** always opens a confirmation explaining the exact snapshot or worktree action, whether the item will queue for **Auto-merge** or stage in **Release**, and confirming that active merges, deployments, and other queued items will not be interrupted. On reused reviewer chats, Round 2+ keeps the initial discipline list locked and checks prior findings and the revision diff, then verifies the full acceptance list again.

Boards default to **Auto-merge** (`releaseApproval: "auto"`), so passed worktree items enter the Release workflow automatically (switch a board to **Manual release** anytime to hold passed items on their worktrees until you approve and ship them). Under **Auto-merge** (and for owner-accepted items), if the target branch has not moved since the reviewed or accepted commit on the same base branch, Vibe fast-forwards directly without running an extra Release Agent audit pass (and leaves the release-history version badge unset). If a reviewed worktree has no net changes against the target branch (already merged or identical tree), Vibe marks the item complete, cancels the empty release, and skips deployment cleanly. Whenever the target branch has moved, the item targets a different branch, or you ship a release manually, the full Release Agent audit still runs. Unless you supply an explicit **Version** override, Vibe gives the Release Agent the latest shipped release version on that repository and branch and enforces monotonic version advancement so consecutive releases do not reuse an already-shipped version label.

If the Release Agent sends an item back for changes, approving it again for the same repository and branch reuses its open release. Omit the version or enter the same one. A conflicting version leaves the batch staged. Cancelling the automatic deploy stays in effect. Release History keeps older duplicate entries and their attempts. A queued duplicate shows which newer release superseded it, even if that newer deploy fails.

## Verification runner

In addition to running commands directly inside its disposable review worktree, a reviewer can use the verification runner (`vibe_verification`) to run commands in an isolated sandbox on the exact commit under review (without touching the item's worktree). On **Windows** (Codex MXC sandbox) and **macOS** (Codex Seatbelt sandbox), boards running in **Full access** mode automatically support ad-hoc reviewer verification checks via `vibe_verification` (`argv`) with no `vibe-verification.json` required—Solla discovers and hashes the host's `codex` and `git` binaries outside the checkout, links repository `node_modules` read-only with workspace packages rewritten into the exact reviewed snapshot, bans shells/script hosts, and issues Solla-attested receipts. You can also define explicit pinned commands in `vibe-verification.json` (which still takes precedence and allows `required: true`, custom `readRoots`, or `unsupported` entries).

To configure explicit commands, create `vibe-verification.json` in the Solla state directory (`~/.solla-code/userdata` for the desktop app, `%USERPROFILE%\.solla-code\userdata` on Windows). `sha256` pins accept uppercase or lowercase hex, and `resultFiles` is optional (defaults to `[]`). Example for a Windows project:

```json
{
  "version": 1,
  "projects": [
    {
      "repositoryRoot": "D:/Projects/Example",
      "codex": {
        "path": "C:/Users/me/.codex/packages/standalone/current/codex.exe",
        "sha256": "<sha256 of that file>"
      },
      "git": {
        "path": "C:/Program Files/Git/mingw64/bin/git.exe",
        "sha256": "<sha256 of that file>"
      },
      "readRoots": ["C:/ProgramData/miniconda3"],
      "commands": [
        {
          "id": "planner-tests",
          "argv": [
            "C:/ProgramData/miniconda3/python.exe",
            "-I",
            "-B",
            "-m",
            "unittest",
            "discover",
            "-s",
            "Tools/Tests"
          ],
          "includeRoots": ["Tools"],
          "timeoutSeconds": 900,
          "resultFiles": [],
          "captureStdout": true,
          "summary": "python-unittest",
          "criteria": ["C1"],
          "required": true
        },
        {
          "id": "editor-playmode",
          "argv": ["D:/Editor/Example/Editor.exe"],
          "timeoutSeconds": 60,
          "unsupported": "Needs a licensed GPU editor"
        }
      ]
    }
  ]
}
```

Fields, and whether each is required:

| Field                                                            | Required | Notes                                                                                      |
| ---------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------ |
| `version`                                                        | Required | Always `1`.                                                                                |
| `projects`                                                       | Required | Up to 32 entries.                                                                          |
| `repositoryRoot`                                                 | Required | Absolute path to the repository (with a drive letter on Windows).                          |
| `codex.path`, `codex.sha256`                                     | Required | The pinned Codex executable.                                                               |
| `git.path`, `git.sha256`                                         | Required | The pinned Git executable.                                                                 |
| `readRoots`                                                      | Optional | Up to 16 absolute folders.                                                                 |
| `env`                                                            | Optional | Up to 32 variables.                                                                        |
| `limits`                                                         | Optional | Each limit is optional too.                                                                |
| `commands`                                                       | Required | 1 to 32 entries.                                                                           |
| `commands[].id`                                                  | Required | Lowercase letters, digits and `-`, unique per project.                                     |
| `commands[].argv`                                                | Required | 1 to 64 arguments.                                                                         |
| `commands[].timeoutSeconds`                                      | Required | 1 to 14,400.                                                                               |
| `commands[].includeRoots`                                        | Optional | Absent copies the whole tree.                                                              |
| `commands[].resultFiles`                                         | Optional | Absent means `[]`, and counts as the same command as `[]`, so earlier receipts stay valid. |
| `commands[].criteria`                                            | Optional | Acceptance criterion IDs (such as `C1`) a passed receipt proves; absent proves none.       |
| `commands[].captureStdout`, `summary`, `required`, `unsupported` | Optional |                                                                                            |

Any other key makes the file invalid.

- `codex.path` must be the native Codex executable (not an npm `.cmd` shim). `sha256` pins it; a different binary makes runs **unsupported**. Get the hash with `certutil -hashfile <path> SHA256` or `(Get-FileHash <path>).Hash` in PowerShell on Windows, or `shasum -a 256 <path>` on macOS. Pins are accepted in uppercase or lowercase and treated the same.
- `git.path` is the native Git 2.44 or newer that reads the repository's objects, also pinned by `sha256`. On Windows use `mingw64/bin/git.exe` in the Git install, not the `cmd/git.exe` launcher. Both run on the host before the sandbox exists, so neither may be installed inside the reviewed repository or an item's checkout; such a layout blocks approvals. Solla never runs a git found on `PATH` for the runner, and runs never read the repository's own Git config, hooks or refs. (The settings check below reads `HEAD` and its ref, but no config.)
- `argv[0]` must be an absolute program. Shells and script hosts (`cmd`, PowerShell, `sh`, `bash`, `.bat`, `.ps1`, …) are refused. `{output}` and `{tmp}` (whole arguments, or followed by `/name`) become the run's output and temp directories. Result files are read from `{output}`.
- `includeRoots` copies only those repository folders, and the receipt says the snapshot is **partial**. Without it the whole committed tree is copied. Limits (`maxFiles`, `maxSnapshotBytes`, `diskReserveBytes`, `memoryReserveBytes`, `maxOutputBytes`, `maxResultBytes`) are checked before anything is written. Planning also stops after twice `maxFiles` tree entries, directories included.
- `readRoots` are folders commands may read, such as an interpreter. `env` sets the only extra environment variables commands get; your own environment, tokens and credentials are not passed. It cannot set, in any letter case, the variables the runner sets itself: `PATH`, `SystemRoot`, `windir`, `SystemDrive`, `HOME`, `USERPROFILE`, `TEMP`, `TMP`, `TMPDIR`, `CODEX_HOME` and `LOCALAPPDATA`.
- `required: true` blocks approval until a passed receipt for that command exists at the reviewed commit. A reviewer's description can never replace it.
- `criteria` lists the acceptance criteria, by ID (`C1`, `C2`, … in the order the item's acceptance section lists them), that a passed receipt of the command proves. See [Criterion binding](#criterion-binding).
- `unsupported` declares a command that cannot run in the sandbox, such as one needing a licensed GPU editor. It always reports **unsupported**.

### Criterion binding

A runner receipt proves only the criteria its command is bound to, the way an attested CI receipt names its criterion. A reviewer citing a passed lint receipt against "a saved draft survives a power cycle" is refused, at submission and again at release, with the receipt, its command, the criteria it is bound to and the criterion it was cited for.

- **Owner commands** are bound by `criteria` in `vibe-verification.json`. A command without `criteria` proves no criterion: its receipts still satisfy `required`, but a reviewer cannot cite them. Configurations written before binding existed need `criteria` added before their receipts count as evidence again. The binding is read when Solla checks the review, so adding or changing `criteria` does not invalidate existing receipts or need a rerun.
- **Ad-hoc checks** take `criteria` with `argv`, fixed when the run starts and recorded in its receipt. A receipt is reused only for the same command and criteria; a run for other criteria is a separate run. Ad-hoc receipts from before binding prove no criterion. The reviewer still chooses an ad-hoc command and its criteria, so this binding makes the claim explicit and per criterion; it does not show the command tests what the criterion describes. When that matters, configure owner commands with `criteria`.
- Criterion IDs are positions in each item's acceptance list, and `vibe-verification.json` applies to every item in a repository. `"criteria": ["C1"]` therefore binds the command to the first criterion of every item. Bind a command to an ID only when it proves that criterion in every item, for example when your briefs always list "The test suite passes" first.

### Check your runner settings

Ask a chat you own (not a Vibe worker or reviewer chat) to run `vibe_board` with `action: "check_verification_config"`. It reads `vibe-verification.json` and reports, for each project:

- whether the file parses. An invalid file names the failing setting and what it expects, for example `projects[0].commands[0].resultFiles: expected a list` or `projects[0].codex.sha256: expected a sha256 of 64 hex digits`. The same reason appears in the approval blocker and in the reviewer's `vibe_verification` listing. Reasons never quote the file's values. Only Solla's own setting names are spelled out; an unknown key or an `env` variable name shows as `[…]`.
- whether `repositoryRoot` resolves to a folder, and whether Solla's state folder is inside it.
- whether the pinned Codex and Git exist, match their `sha256`, sit outside the repository, and report a version. A mismatched hash shows the file's actual hash, so you can update the pin.
- for each command, whether `argv[0]` exists and is an accepted program, and whether each `includeRoots` entry exists at the repository's current HEAD.
- whether this host can run sandboxed verification commands at all (Windows with MXC or macOS with Seatbelt).

The check runs nothing in a sandbox and starts no command. The only programs it starts are `codex --version` and Git's version, each only after its hash matched, the same way a run starts them. It reads the repository's HEAD from `.git` without running Git and never reads the repository's config.

Each run copies the commit from Git objects (never your working tree). Git reads only the repository's `.git/objects` store, never its config, hooks or refs, and an object store containing links or alternate stores is refused. Git's memory is capped while it reads objects, so a repository may need `git repack` if a small file is stored as a change to a much larger one. The store is checked before every run and listing; one holding more than 500,000 files needs `git gc` first. Every commit, tree and file is checked against its object id. The run refuses links, submodules and unsafe or colliding names (including names that differ only in case and `~1`-style short names), then proves the sandbox before running: the command can read and write its own directory but not a canary outside it or the shared temp folder, and has no network. Commands run on **Windows** in Codex's unelevated MXC sandbox (kill-on-close job without breakaway) and on **macOS** in Codex's Seatbelt sandbox (with no network and writes confined to the run directory). Each run gets its own empty `LOCALAPPDATA` (Windows), temp and home folders; your profile is never used. The sandbox refuses writes outside the run directory and has no network, and the snapshot holds only the committed files you include (plus read-only projected `node_modules` for ad-hoc checks). Tests that need network or host writes fail there whatever the code does, so cover those with other evidence. There is no elevated fallback. The command runs with a time limit and bounded output, and anything it started is stopped when it ends. Disk is guarded on all hosts (default 8 GiB reserve); free-memory reserve (default 2 GiB) applies on Windows by default (macOS counts reclaimable cache as used memory) and can be configured via `limits.memoryReserveBytes`. Neither Codex's sandbox nor Solla limits how much memory or how many processes a command uses before that.

The runner treats everything stored in the repository, and everything a command does inside the sandbox, as hostile. It does not defend against another program already running as your user on the host, which could change Solla's own state directly. If Solla's state folder is inside the reviewed repository or an item's checkout (for example a development server started there), approvals for that repository wait, because nothing in that folder can be trusted. Result files may not be named `stdout.txt` or `stderr.txt`, or differ only in letter case.

The receipt records the commit and tree, snapshot kind, sandbox version and hash, the program's hash, the self-test, exit status, unit test counts, and a hash of every result file. A receipt only counts for its exact commit and the current command definition, and only with exit 0. Skipped, failing or uncounted unit tests do not count. A passed receipt for the same commit is reused instead of rerunning. The reviewer's tool also shows which paths changed since the command last passed, so a docs-only follow-up is easy to see, but an older commit's receipt never satisfies a newer one. Runs in progress when Solla stops are marked **interrupted**. After every run Solla keeps the newest 500 finished receipts and at most 2 GiB of their result files, and removes older ones. Runs in progress are never removed.

## Active deployments

The top of **Staged** shows how many deployments are queued or running, even when the board is paused or filters hide all cards. Select **Open deployments** to go straight to **Release → Deploy**. Active deployments appear first, including retries of older releases. The banner disappears automatically when the last deployment succeeds, fails, or is cancelled. On worktree boards, the **Staged** header also includes direct **Auto-merge** / **Manual release** and **Auto-deploy** / **Manual deploy** toggle chips alongside the target branch, matching the **Queue** header's **Auto-dequeue** / **Manual dequeue** toggle chip.

When the board uses **manual deploy** mode with deployment configured and a newer shipped release lands, the top of **Staged** also shows a compact **Ready to deploy** card with the release version and a direct **Deploy** button (or **Approve deploy** when approval is required). Selecting it queues that release's Deploy Agent directly and transitions into the active deployment status once started.

On phones, project actions, Git, Pause or Resume, and **New** sit beside the project title. Board status and host vitals stay together below it. **Release**, **Filter**, board settings, and **Auto-tag** move together to another row when space is tight.

## Failed deployments

When a code or rollout deploy fails (`build`, `tests`, `artifact`, `rollout`, `verification`, or `other`), Vibe interrupts Builders, Advisors, and Reviewers on the same board and moves their items back to **Queue**. Work already merging can finish. The board names the blocker and holds new starts and automatic resumptions while the interrupted chats stop and the blocker is resolved. Refusals from MCP and board actions (starting, retrying, shipping, or sending back another item) name the holding item and how to release the hold. When the Release Agent requests changes on a release member, the item returns to **In progress** as a priority merge and its open release changes from **Shipping…** to **Changes requested** until the member resumes merging (returning to **Shipping…**) or is moved back to **Queue** (releasing the priority-merge hold and settling its release membership as cancelled). Items that are already **Merging** or fixing a merge-priority blocker cannot be accepted as-is (nor can their prior review rounds) until the fix passes review and finishes merging. Accepting another item while a priority merge holds the board still succeeds and queues that item's merge automatically behind the holding item, naming the holding item in its activity note and MCP response. If a provider stop cannot be confirmed, the hold banner links the affected chat(s) and offers **Confirm stopped & release hold** once you have verified they stopped. Check **Activity** on a paused item for the reason.

One scheduler on each computer advances every board on it, one step at a time. If a step is still running after 15 minutes, every board on that computer and the Vibe overview show a red **Vibe has been stuck** banner. It says since when and what the step was working on: an item on this board by its title, a deploy of this board, an item or deploy on another board, reading the boards, queued starts, Needs you checks or chat tidying. While it shows, nothing on that computer moves: hand-ins wait for review, queued items wait for a slot, and merges and deploys wait. The banner clears by itself once the step finishes. If it stays, restart Solla on that computer; a fresh start picks up where the boards left off. The server log repeats a `vibe.scheduler.stalled` warning every 10 minutes while it lasts.

When a deploy fails due to host configuration or authentication (`configuration` or `authentication`, such as low disk space, a dirty checkout, missing local dependencies, or expired credentials), Vibe creates a **Needs you** card pointing to **Release History** without interrupting or blocking unrelated active items on the board. Fixing the host issue and running **Retry Deploy** clears the card automatically on success.

The recovery item targets the branch used by the failed deploy. With automatic dequeue on, Vibe starts it when the board is running and a slot is free. With manual dequeue on, select **Open blocker**, then **Start now**. Once the repair lands, the held items can resume under the board's usual dequeue setting.

The brief states the structured failure reason and identifies the latest failed attempt handled by that item. Select **Open Release History** to jump directly to the matching release's full error details and **Retry Deploy**, or select **Open Deploy chat** when a deploy chat exists. If **Retry Deploy** succeeds while that release's hold is active, Vibe automatically clears that release's hold (without clearing holds for any other unresolved releases). If a new attempt fails after a recovery item finishes, Vibe reopens that item. A deployment that includes unrelated changes gets its own recovery item.

A release containing only recovery work escalates to **Needs you** after a failed deploy. Inspect the latest result and choose **Retry recovery** if you want another repair pass, or run **Retry Deploy** from **Release History** to clear the hold automatically on success. If you handle the failure separately and the recovery item has no worktree, delete it to clear its hold. A recovery item with a worktree cannot be deleted while its hold is open: **Delete** shows the reason beside the button, with a link to **Release History**, and the item stays in place. The hold clears once a later deploy of that release succeeds or the recovery item finishes. At the 500-item limit, Vibe uses one shared manual hold for additional failures; select **View unresolved releases** to inspect every held release (including older failures beyond the 20 most recent releases). Once every held release succeeds on retry, the shared hold clears automatically, or you can delete the hold after resolving any remaining failures separately.

## Choose a deploy queue

In **Release → Deploy**, choose a queue for the deployment directory. **Every release** is the default. Older queued releases can run after a newer failure. **Newest only** retires a queued release, including one still in its auto-deploy delay, as soon as a newer deployment in the same directory and branch starts or succeeds with all of that release's commits. The release shows **Superseded by** the newer version, no longer counts as queued, and never deploys, even after a restart or if that newer deployment later fails. Retry the newest release instead. A queued release whose commits the newer deployment does not contain waits its turn. If a newer deployment fails, Newest only holds such releases for explicit approval. A running deploy keeps going. Use **History** to approve an eligible held release or retry the newest one. A newer success supersedes older releases without marking them successful.

Newest only applies if the deployment directory uses it now or the deploy was approved under it, so switching to it also retires deploys approved earlier. A newer deployment contains a release's commits when each one is an ancestor of its pinned commit, or, for a deploy approved under Every release, of that release's own landed commits.

For **Newest only**, set **Auto-deploy delay** to 0–240 whole minutes and select **Save delay**. Each automatic deploy waits from its own ship time, including across restarts. Newer queued releases take priority. Lowering or clearing **Auto-deploy delay** (or switching to **Every release**) immediately recalculates or clears the wait on already-queued releases in that directory, and selecting **Deploy now** on the newest waiting release starts it immediately. Manual deploys have no delay.

At dispatch, **Newest only** pins the local target branch commit, or HEAD for a branchless Git workspace. If Vibe cannot resolve the commit, deployment fails. The Deploy Agent must verify that exact source before deploying. History shows the pin for each attempt. **Carried by** identifies the successful deploy that included an older release’s verified commits. Ancestry checks are bounded, so some superseded releases may have no attribution.

## Wait for running Vibe work before installing

If a deploy can disrupt active work on the same computer—for example, by restarting shared services, databases, or local runtimes—you can tell Vibe to wait for running Vibe jobs before starting the deploy. By default deploys start at once. Every deploy still records what Vibe work was running when it started: the Deploy Agent's prompt carries the list and **History** shows it under the deploy.

The list covers Builder, Advisor and Reviewer chats of active items on that computer, including items waiting in **Needs you**:

- **Background tasks** the provider still reports as running, however quiet, and tasks heard from in the last 30 minutes, named by the task's own description. A stopped or failed chat's tasks are not listed.
- **Detached processes**: members of a chat's process job whose parent has exited, such as a batch build started with `Start-Process`, `nohup … &` or by a shell that has since ended. They are named by executable and PID only. A chat's own CLI, its tools and its foreground commands are not listed. A daemon that a tool leaves behind (a Gradle daemon, `adb` server or file monitor) is detached too, so it keeps a wait going until it exits or the wait runs out.

To give that work time, set **Pre-install wait (minutes)** in **Release → Deploy** to 1–120 and select **Save wait**. Before a deploy for that directory starts, Vibe then:

- holds the deploy while anything on the list is running, and starts no deploy for that project meanwhile. A deploy of another project on the same computer waits for it too, even with its own wait off, up to that drain's deadline;
- tells each listed chat once that a deploy is pending, with its deadline, so it can finish or park its run;
- starts the deploy as soon as nothing is left, or when the wait runs out. If the wait runs out while jobs are still running, the deploy records what was still running, each affected item gets a note naming it, and each chat is notified that the deploy is starting so it can check results and rerun any interrupted work.

If the running work cannot be read, the deploy starts at once and records the list as unavailable. **History** shows **Waiting for N running Vibe jobs** with the deadline while a deploy is held. The wait runs from when the first deploy started waiting: deploys queued meanwhile, and app restarts, never extend it. With **Newest only**, all of them deploy once, as the newest release. Shortening the wait or setting it to 0 applies to a wait in progress. Vibe never waits on, stops or looks up a process by name; it reads the process IDs it already tracks.

Processes started by a worker chat end with that chat's session job, detached or not. On Windows every Vibe chat runs inside a named job object, and stopping that job ends every member, including detached and orphaned descendants. A detached process may survive an app restart and then end when its item pauses, moves on or is deleted. Do not rely on it. Long jobs that must survive an app restart belong in a [durable verification job](#keep-a-verification-job-running-during-updates), which runs under its own supervisor outside Solla and is never on this list, or in the project's own supervisor outside Solla.

## Clear a failed deploy alert

When a newer deploy for the same project, workspace, and branch is pending, queued, running, or complete, Vibe removes the older alert from the board and its failure count. If the replacement fails, only its alert appears for that target. A retry takes over as soon as it queues, even when you retry an earlier eligible release. **History** keeps the original outcome and logs. Clearing an alert leaves recovery items and holds unchanged.

Open **Release → Deploy** to find failures that still need attention, including older releases. Select **Clear deploy alert** to clear the alert for everyone on the board. The release keeps its error, summary, timestamps, and deploy chat.

Open **History** and use **Older releases** to browse past releases. **Retry Deploy** starts a new attempt for the latest deployed release or newer releases in the same repository/workspace and branch; releases older than a deployed release in that same workspace and branch are superseded and cannot be deployed or retried, though their historical status stays visible. Select **Previous deploy attempts** on that release to see the earlier result. If the new attempt fails, Vibe raises a fresh alert.

## Interrupted jobs

Deploys start immediately unless the board sets a [pre-install wait](#wait-for-running-vibe-work-before-installing). When Solla restarts, Vibe checks the processes it recorded for each local agent session. If a job survived, the item activity and the agent's next prompt identify it. The agent should wait for that job to finish before repeating any incomplete checks. An interruption does not count as a passing or failing result.

Pausing or retiring an item stops its owned processes, including detached tools that still carry the session identity. Windows tracks every process in the session's job. On macOS, a detached process that clears its environment is found only through a launcher or an intermediate process that Vibe recorded while it was running, so a tool started through a short-lived shell with a cleared environment may be missed. A deployment belongs to its release, so pausing one member does not cancel a shared deployment. Vibe leaves original output files in place. For a dedicated checkout, it can also save the last 8 KiB of up to four recent logs or reports per interrupted session from the checkout root, `logs`, or `reports`. It skips links and replaced checkouts.

## Storage, worktrees & cleanup

- **Agent scratch stays out of commits**. Agents put disposable output under `.solla-cache/`. When Vibe creates or restores an item worktree, and again before it snapshots or commits one, it adds `.solla-cache/` to the repository's local `.git/info/exclude`. Git then ignores those folders even when the project's `.gitignore` lacks the rule: the builder's own `git add -A`, the review snapshot, the leftover commit Vibe makes at hand-in and landing, and the clean checks all skip them. The rule lives in the shared Git directory, so `git status` in your main checkout skips them too. This matters because scratch can hold archives whose headers record local account names, and a commit keeps them in history after a later delete. Ignore rules only cover untracked files, so anything already tracked under `.solla-cache/` is still committed. So is anything a builder force-adds or staged before the rule existed.
- **Untracked binary archives outside `.solla-cache/` are never auto-committed**. Vibe refuses to hand in, accept, or auto-commit leftover untracked binary archives (`.tar`, `.zip`, `.tgz`, `.tar.gz`, `.7z`, `.rar`, `.gz`, `.bz2`, `.xz`, `.zst`, and similar) outside `.solla-cache/` without hiding them in `.git/info/exclude`. Instead, it surfaces the archive paths in **Needs you** (or rejects `vibe_submit_work`) so the builder can delete them, move scratch archives under `.solla-cache/`, or the owner can commit them deliberately. Modifying, deleting, or renaming an already-tracked archive (such as `apps/mobile/deps/*.tgz`) still commits normally.
- **Host storage indicator**: Both the Vibe overview header and each Vibe project board header display the connected host's free disk space (scoped to that board's or environment's machine) and open the interactive **Free up storage space** popover to start a cleanup thread or ask active project chats to clean up. When multiple Vibe-capable environments are connected on the Vibe overview, each host's indicator is labeled by machine so you can check and clean storage on the right computer.
- **Attachments**: Images attached to Vibe items or Auto intake stay protected for the lifetime of the item (they are never purged by the 48-hour transient attachment sweep) and are deleted automatically when you remove them or delete/clear the item, unless still referenced by another item.
- **Keep worktree** starts off. In **New item**, either Auto or Manual can save a checkout after completion or deletion. Changing the switch and submitting saves your choice for this project. Auto only applies it to new cards. **Use Settings default** clears the project preference. Set the fallback in **Settings → Storage → Keep Vibe worktrees by default**.
- Change an individual card’s switch without changing the project preference. After deleting the card, expand its row in **Storage & archive**. Turning preservation off immediately retries safe cleanup. Activity on a finished card includes the path, branch, merged commit and cleanup time. Release History survives card removal.
- **Worktree storage**. Open **Storage** or **Clean up** in the Staged column. The **Storage & archive** dialog shows worktree usage, the amount safe to remove and free space on the managed volume. Expand a row in the size-sorted list to see why it was kept, review sample files or copy its path. Use **Refresh** to recheck the disk. Remove an individual clean checkout or remove all clean ones. Sizes and totals stay blank when unavailable. A measured zero appears as **0 B**. Shared files can reduce the space recovered.
- **Targeted cleanup**. Below 20 GiB free, Solla watches for growth in actively used managed worktrees. If a single running chat owns a checkout that grows by at least 512 MiB during its turn, Solla asks that chat to check its outputs and reclaim verified disposable files. Idle chats, ambiguous workspaces and providers without live steering are skipped. Builders also receive routine cleanup instructions before starting work.
- **Emergency reserve**. New checkouts need the estimated tracked files, a 256 MiB buffer and 5 GiB in reserve by default. Below 3 GiB, Solla requests a builder stop and preserves the workspace. Existing workspaces can resume at 5 GiB. Detached processes can still write to disk.
- **Backup worktrees folder (overflow)**. Set an optional secondary folder on another drive in **Settings → Storage → Backup worktrees folder** (`backupWorktreesDir`, requires terminal access). When primary free headroom falls below 25 GiB (or 2.5× the configured reserve, or fails the checkout budget), Vibe automatically spills new worktrees onto the backup folder instead of pausing. On macOS and Linux, Solla verifies that the target volume is actually mounted (so an unplugged `/Volumes/...` drive never creates a directory on the internal disk) and probes symbolic-link and POSIX permission support (refusing ExFAT/FAT32 cleanly in favor of APFS, ext4, or NTFS). If the backup drive is later unplugged or full, Vibe falls back to primary storage automatically, and Done/orphan cleanup sweeps both roots whenever mounted. When no backup folder is configured and the repository lives on a different volume that still has room (a common Windows layout: repository on `D:`, Solla home on `C:`), the low-disk pause names the exact folder to set — usually `<repository's parent>\.solla-worktrees` — so one settings change unblocks the board.
- **Verification sandboxes follow the repository's volume**. The reviewer's `vibe_verification` runner snapshots the exact commit into a private run folder (`vr` under the Solla home). For a repository on a different volume with more free space, runs are placed in a `.solla-worktrees\vr-…` sibling of the repository instead, so multi-GiB snapshots of a large repository never starve the OS drive. Run folders reuse a small pool of fixed per-repository slot names rather than a fresh random name per run, because build tools key external caches by absolute source path (a CMake hook writing ~1 GiB per distinct path into `%LOCALAPPDATA%` multiplies without bound against random paths, but stays at one cache entry per slot). Leftover processes a verification command abandons are force-stopped on Windows when the run ends, since they both outlive the command (failing the run) and hold the run folder open; startup and **Clean up** sweep orphaned run folders, end processes still holding them, and unlock and prune stale `initializing`-locked Git worktree registrations that an interrupted `git worktree add` left behind.
- **Low disk**. When space is insufficient or cannot be measured, the item moves to **Needs you** with an explanation. Free space on the worktree volume or restore access to it. A running board automatically requeues the item after a successful check. An ordinary item can return to the queue while a priority blocker runs. It waits there until the blocker clears and a slot is free.
- **Automatic cleanup**. Vibe automatically removes a managed worktree and its temporary `vibe/*` branch once its card ships, is superseded by a successful deploy retry/newer deploy, or is deleted/cleared—as long as **Keep worktree** is off. Queued and running deployments, deploy holds, active/staged cards, and open or running chats protect their checkouts. Maintenance starts 15 seconds after scheduler startup and repeats every 5 minutes, rotating through up to 24 finished or deleted checkouts per pass. A low-disk pause during setup can trigger an extra pass at most once a minute. Transient filesystem locks (such as Windows file handles held briefly by an exiting build tool or indexer) are retried with short backoff and deferred to the next maintenance pass if still busy. Turning off **Keep worktree** requests an immediate cleanup check. **Refresh** only reads the inventory. An idle advisor attached to the finished worker no longer keeps the checkout on disk after advice ends. Sensitive local files (such as `.env`, credentials, or private keys), post-ship unmerged commits added after landing, Git locks, active rebase/merge directories, initialized submodules, and hidden Git index flags prevent automatic removal. A deleted card leaves a cleanup record tied to the original checkout until removal succeeds. Missing or replaced checkouts leave the retry queue; temporary access errors keep the record for another pass. Automatic cleanup also keeps the entire checkout if its private Git directory contains an index backup, an active recovery directory (`rebase-merge`/`rebase-apply`), or unfamiliar metadata (harmless `FETCH_HEAD`, leftover `REBASE_HEAD` after a finished rebase, completed `AUTO_MERGE`/`MERGE_MSG`/`SQUASH_MSG`, `sharedindex.*`, and `fsmonitor--daemon` do not block cleanup). Inspect retained files before choosing to discard a worktree.
- **Ownership**. Finishing a release keeps the finished card. Compacting its review findings or closing its chats does not delete the card. **Orphaned** means Vibe recorded the card’s deletion and verified the remaining checkout. **Owner unknown** covers older directories without deletion evidence and checkouts that cannot be matched. Copy the path for inspection. An uncertain checkout is excluded from automatic cleanup and discard.
- **Local files**. Git reports tracked edits, untracked paths and ignored paths separately. **Ignored files only** counts Git entries, which can represent whole directories. For shipped, superseded, and deleted Vibe worktrees with **Keep worktree** off, Vibe automatically removes expected ephemeral byproducts—including ignored build directories (such as `.dart_tool/`, `node_modules/`, `build/`, `dist/`, `.solla-cache/`), `.solla-cache` logs, and build-generated tracked edits—while preserving sensitive local files (`.env`, credentials, keys) and post-ship manual commits. Unmatched directories with unknown ownership stay conservative and only auto-reap when merged and containing recognized caches. Expand any retained row for details. A retained checkout is reconsidered on later passes. Explicitly discarding a verified worktree permanently removes its local files and can lose unmerged commits. Vibe checks each confirmation against the checkout, branch tip, merge status and Git status listing. If any of these change, Vibe skips that worktree and shows refreshed details for a new confirmation.
- **Staged cleanup & archive**: Use the single **Clean up** button in the **Staged** column to inspect and manage both leftover worktrees and finished items from one place. Opening **Clean up** inspects kept worktrees read-only: clean worktrees can be removed safely in one click, while worktrees kept due to uncommitted or unmerged changes explain _why_ they were kept (including sample modified/untracked files) with actions to open the item, copy its path, or explicitly discard finished worktrees after confirmation. From the same dialog (or `vibe_board` `clear_done`), you can clear finished items to reclaim board capacity (500-item limit), remove unreferenced attachments and clean worktrees, and archive idle chats. Cleanup never touches active merges, deployments, queued or in-progress worktrees, deploy-held items, Git commits, or Release History.
- **Chat & history retention**: Settled Vibe helper chats (`Auto intake`, `Auto-tag`) auto-archive after 24 hours and finished item chats auto-archive after 7 days (after preserving summaries on the item card). Shared Release Agent chats rotate cleanly every 40 audits so history stays bounded without losing prompt-cache reuse, and finished Vibe chats can also be cleaned up in **Settings → Storage → Delete old chats**.

### Optional owner storage policy

Leave `T3CODE_VIBE_STORAGE` unset for the usual emergency reserve and cleanup. To opt in, set this JSON in the Solla server's launch environment outside the repository and restart the server. Replace the example key with the project's ID and use its absolute repository path. Board edits, item text, repository files and agent submissions cannot set these values.

```json
{
  "demo-project": {
    "reserveBytes": 15032385536,
    "sparse": {
      "repository": "D:\\Studio\\Game",
      "thresholdBytes": 10737418240,
      "drop": ["Assets/Source", "Art/Textures"]
    }
  }
}
```

This example reserves 14 GiB after checkout and a 256 MiB buffer. The host emergency minimum still applies if higher. Vibe sizes the tracked Git objects and rounds each file up to a 4 KiB allocation. This estimate excludes future builds and filter expansion such as Git LFS downloads. Allow extra headroom for those. A missing estimate, submodule or truncated listing blocks creation. Check the reason under **Needs you** and choose **Retry** after correcting it. Running boards recheck disk space automatically.

Omit `sparse` for the budget alone. For sparse retention, first enable Git's `extensions.worktreeConfig` in the repository yourself, following your repository's configuration conventions. Vibe leaves shared Git configuration alone. Ordinary Done cleanup always runs first. A clean merged checkout is removed exactly as without a policy, even if the policy is wrong for that repository. Retention only applies to a checkout that cleanup keeps, for example because of untracked or ignored files. The example makes such checkouts of at least 10 GiB eligible. Supply up to 64 literal, slash-separated tracked file or directory names relative to the repository. Globs and traversal are rejected. Use **Keep worktree** to exempt a checkout. Locked, active, dirty, unmerged, linked and deploy-held checkouts stay untouched.

Vibe leaves local files and referenced evidence in place. It records the dropped paths, commit and operation state in a `vibe-sparse-*.json` journal under the server state directory. Keep these journals when changing policy. Maintenance checks for interrupted work on startup. Before resuming a retained checkout Vibe checks free space, disables sparse checkout and verifies the restored files. If a checkout has changed or a lock prevents recovery, inspect the checkout before retrying. Removing the policy prevents new sparse operations and still allows restoration on reuse. A retained checkout stays sparse on later passes, even after the files that kept it are gone. Reopen or retry the item to restore it, and Done cleanup can then remove it as usual. Before retaining, Vibe refuses a checkout that already has per-worktree Git settings. After a verified restore it removes the sparse settings Git leaves behind.

## Keep a verification job running during updates

> **Windows desktop needs Node.js.** Install Node.js 22.13 or newer system-wide in the standard Program Files location before you enable durable jobs. The supervisor runs on that Node.js instead of the installed app, so it never holds the app open during an update. Without it, launches are refused with an explanation. macOS, Linux and the standalone server need nothing extra.

Durable verification jobs are long commands, such as a test suite or a cold preparation, that keep running while Solla restarts for an update. They are separate from the reviewer's sandboxed `vibe_verification` runner. Durable jobs run in the item's checkout under the host account and never count as review evidence.

Open an item in the web, mobile, or desktop board, expand **Durable verification jobs**, and choose **Enable**. The setting is off for every project until a person turns it on, and it requires a session with terminal access.

**Starting a job.** While the builder is working, either:

- enter a JSON array such as `["/usr/bin/make","test"]` and select **Start job**, or
- approve a builder's request. The builder can ask for a job with `vibe_board` `{"action":"durable_jobs","durableJobs":{"action":"request","jobId":"ui-suite","argv":["/usr/bin/make","test"]}}`. The request appears in the section with its exact command. **Approve and start** runs exactly that command, and **Dismiss** drops it. An agent can never start a job on its own, and the builder's chat should tell you when a request is waiting.

Give an absolute executable path followed by individual arguments. Review the code it will run, and keep secrets out of arguments and output.

**While it runs.** Each job runs under a small supervisor outside Solla's server: its own session on macOS and Linux, and a named job object on Windows. An update or orderly restart goes ahead at once. Afterwards, reopen the section to see the same job ID, re-attached by its secret marker, process ID and start time. A package update that replaces the runtime binary does not break that match. Up to four jobs per project can run or be paused at once.

**Controls.** **Pause**, **Resume** and **Cancel job…** act on the whole job tree. Cancel asks you to confirm, then ends every descendant. The builder can list, pause, resume and cancel its own jobs with the same `durable_jobs` action. Disabling the setting blocks new jobs and approvals, but existing jobs stay supervised until they finish or you cancel them. While a job is active, Solla keeps the item's checkout and will not delete the item.

**Results.** **Lost** means Solla could not verify the supervisor after a restart or crash, for example because the computer rebooted. Check the work before you start another job. A failed process scan is retried and never marks a job lost. **Passed** requires the supervisor itself to record exit code zero together with the output. The exit is recorded even if cleaning up leftover descendants fails, and the output then says so.

**Storage.** Solla keeps the last 64 KiB of combined output for the newest 32 jobs per project, and the records of the newest 200 finished jobs per project, in its own state directory outside every checkout. Job IDs cannot be reused while their record is kept. Item details show up to 12 jobs and the last 2 KiB of each retained capture. Files the command writes itself follow that tool's settings.

## Host resource leases

When several Vibe items need an exclusive or bounded heavy resource on the same computer—such as a single game-engine editor slot that cannot run two instances at once—configure named **Host resources** for the project so waiting builders do not tie up board concurrency slots doing nothing.

Host resources are **opt-in per project**. Boards that do not configure any host resources behave identically to before, with no extra UI strip, worker prompt text, or lease overhead.

**Configuring resources.** Open **Models and board settings** on the board and add each resource under **Host resources** with a name (for example `game-engine`) and a capacity (`1` for exclusive access, or up to `32` simultaneous holders). Leases are enforced **host-wide** in strict FIFO request order across every board on that computer that opts into the same resource name (using the strictest configured capacity if two projects share a name). You can also update `hostResources` via `vibe_board` (`action: "update_board"`).

**Worker MCP tool (`vibe_resource_lease`).** Once host resources are configured on a board, builders can call the narrow `vibe_resource_lease` MCP tool—supporting only three actions: `request`, `release`, and `status`. It provides no shell access and rejects any resource name outside the board's owner-configured list (and prompt instructions remain omitted on boards without configured resources).

- **Immediate grant**: When capacity is available and nobody is waiting ahead in the queue, `request` grants the lease immediately and binds it to the worker's tracked process session.
- **Waiting state (`Waiting on <resource> (position N)`)**: When the resource is busy, `request` places the item in the host-wide FIFO queue and transitions it to **Waiting on `<resource>` (position N)**. While waiting, the item **does not count against the board's concurrency limit**, so unrelated queued items (including blockers) can start immediately in the freed slot. The worker ends its turn with `AGENT_STOP` and waits quietly without triggering a `no-submit` pause.
- **Priority pickup on grant**: When the lease is granted, the item takes the **next free concurrency slot ahead of queued items** and Vibe automatically resumes its worker chat with confirmation that it now holds the lease.

**Board visibility & revocation.** Whenever a board configures host resources, a compact **Host resources** strip appears above the columns showing each resource's usage (`holders/capacity`), current holder(s), and FIFO queue (`#1`, `#2`, …). Select **Revoke** on any holder or waiter (or call `vibe_board` `action: "revoke_resource_lease"`) to release that lease immediately and promote the next waiter in line.

**Automatic release & restart survival.** A lease is released automatically—with no idle-gap timer—whenever:

- the worker calls `vibe_resource_lease` with `action: "release"` (or hands work in via `vibe_submit_work`),
- the holder's tracked job exits,
- the holder's item leaves active work (moves to review, queue, Staged, Needs you, or is cancelled/deleted), or
- the owner revokes it.

Leases survive Solla restarts through the process registry (`vibe_process_sessions`). After a restart, Solla inspects each held lease's tracked process session: a live holder keeps its lease until its job exits or it releases the lease, while a dead or orphaned holder's lease is released immediately and granted to the next FIFO waiter.

## Waiting on another item to merge

When an active Builder discovers that its work depends on another in-flight or queued item on the **same board** landing first—for example prerequisite refactors, shared schema/API changes, or overlapping edits—it can declare a merge-wait dependency instead of asking you to coordinate or holding a concurrency slot idle.

**Worker MCP tool (`vibe_merge_wait`).** Builders have a narrow `vibe_merge_wait` MCP tool with three actions (`wait`, `status`, and `clear`):

- **Declare a wait (`action: "wait"`)**: Pass the sibling item's `itemId` (from `vibe_board` `action: "get_board"`) and an optional short `reason`. Solla validates that the target exists on the same board, is not the caller itself, is not already cancelled, and does not create a direct or transitive dependency cycle (`A -> B -> ... -> A`).
  - If the target item has **already merged** (is already Done), Solla does not park the caller; it returns `status: "already_merged"` with the merged commit and branch so the Builder can merge the target branch into its worktree and continue immediately.
  - Otherwise, the waiting item transitions to `waiting-merge`, **releases its board concurrency slot** (and any held host resource leases) so other items—including the dependency itself—can start and merge, and the Builder ends its turn cleanly with `AGENT_STOP`.
- **Inspect or clear (`action: "status"` / `action: "clear"`)**: A Builder can check its current wait status or clear its own wait if it no longer needs to wait.

**Automatic resume & restart survival.** Merge-wait relationships are persisted in SQLite (`vibe_merge_waits`) and survive Solla restarts.

- **On dependency merge**: As soon as the waited-on item lands on the target branch, Solla marks the waiting item ready to resume and schedules it **ahead of normal queued items** on the next free concurrency slot. The Builder automatically receives a resume prompt with the merged item's title, target branch, and commit SHA so it can merge the target branch into its worktree and continue.
- **On deletion or cancellation**: If the waited-on item is deleted or cancelled without merging, Solla does not leave the waiting item stranded silently—it clears the wait, records a note on the card, and wakes the waiting item on the next free slot with context explaining that the dependency was deleted or cancelled so work can recover.

**Board visibility & owner override.** Waiting cards stay visible in **In progress** with a **Waiting on `<target item>` to merge** badge, and the item detail panel displays the dependency and reason. Select **Resume** on the card, **Clear wait & resume** in item details, or call `vibe_board` (`action: "clear_merge_wait"`) to manually override the wait and resume the item ahead of queued work without waiting for the dependency to merge. You can also drag a waiting card back to **Queue** to park it there instead.

## Scheduled and recurring tickets

You can defer a Vibe ticket to start at a future date and time or configure a recurring maintenance/audit schedule—without risking duplicate tickets flooding the queue.

- **One-time & recurring cadences**: When creating a ticket in **New Vibe request → Manual** (or editing any ticket under **Schedule** in item details, or via `vibe_board` `create_item` / `update_item`), choose **One-time**, **Interval** (every N minutes with quick presets like 15m/30m/1h/6h/12h/24h and an optional first run time), **Daily**, **Weekly** (selected weekdays at a local time), or a 5-field **Cron** expression with an explicit IANA timezone.
- **Future gating & manual controls**: Tickets scheduled in the future (or with a paused schedule) are visually distinguished in **Queue** with a dashed tint and next-run/recurrence badge, and are held out of automatic dequeue while unscheduled queued items behind them continue normally. You can **Start now** to run a scheduled ticket ahead of schedule, **Pause** / **Resume** its schedule, reschedule it, or **Clear** the schedule at any time.
- **Anti-flood non-duplication**: Scheduled and recurring tickets always stay a single item in place rather than spawning stacked copies. When a recurring ticket finishes a run, it stays visible in **Staged** (and is protected from bulk **Clear finished** / `clear_done` while active) until its next trigger arrives, when the server re-arms the same ticket in place. If a scheduled trigger fires while the ticket is already queued, in progress, in review, waiting, or in **Needs you**, Solla coalesces/skips the overlapping trigger and advances `nextRunAt` to the next future occurrence.
- **Restart & downtime catch-up without bursts**: Schedule configuration and `nextRunAt` are persisted in SQLite and survive server restarts, respecting board **Paused** and **Manual dequeue** states. After server downtime, machine sleep, or resuming a paused board, missed triggers coalesce to at most one due run and advance cleanly to the next future slot without burst-firing a backlog.

## Per-ticket role model overrides

Every Vibe ticket card and its item detail panel includes a single compact **role model chip** showing the ticket's effective model (or active per-ticket overrides, including the account label when routed to a different provider account).

- **Configure per role**: Select the chip to open an inline popover on desktop (or a bottom sheet on mobile) and override the provider/account, model, or reasoning effort independently for **Builder**, **Reviewer**, and **Advisor**. Stage one or more changes and select **Apply** (or **Revert** to discard unsaved edits) to commit them atomically.
- **Inheritance & reset**: Unset roles inherit the board's role default (and then the project default, or the ticket's effective Builder when Reviewer matches Builder). Advisor can be enabled for a single ticket even when the board's Advisor is off. Use **Reset** on any role or **Reset all** and select **Apply** to return to inheriting board defaults.
- **Active, paused, and retried tickets**: Applying a change to the currently running role switches its active chat immediately (interrupting and continuing on the updated model or effort), while changes to other roles take effect on their next round. Applying a new model for the paused role on a `Needs you` ticket (for example after a usage limit) resumes it automatically when the board is running, and manual retries keep saved per-ticket overrides intact.
- **Automation (`vibe_board`)**: `create_item` and `update_item` also accept `builderModel`, `reviewerModel`, and `advisorModel` (`{ instanceId, model, effort? }` or `null` to reset to the board default).

## Fast (expedited) mode

Fast mode trades empirical verification for speed on quick or low-risk work. It comes in three independent settings, all off by default.

- **Build & review mode (board default and per ticket)**: Set the board default under the board settings panel (**Standard** / **Fast**). Each ticket picks **Board default**, **Fast** or **Standard** when you create it (**New Vibe request → Manual**) or later under **Build & review mode** in its details; the board default option names what the board currently uses. Tickets that run fast show a compact **Fast** chip on their card, worded differently for an inherited and an explicit choice.
  - A fast Builder delivers a direct one-shot change. It does not run unit tests, test suites, browsers, simulators or visual checks; a quick typecheck or lint on touched files is still fine.
  - A fast Reviewer reviews the diff statically. It still grades every discipline (correctness, security, architecture, performance, accessibility, UX and code quality) against the target grade, gives concrete feedback on what it thinks is best, and submits one inspection check per acceptance criterion with the file and line it relied on. Required `vibe-verification.json` runner commands and `[execution]` markers do not block a fast round. `[owner]` criteria still wait for you, and below-target grades, blocking findings, stale evidence and missing criteria still fail the round.
  - Each review round keeps the mode it started with, so its instructions and its gate always agree. Changing a ticket's mode mid-review applies from the next round and to the Builder's next prompt; the ticket notes record each change.
- **Fast audit (board)**: In **Release**, under **Release Agent**, **Fast audit** has the Release Agent read the candidate merge statically instead of running targeted tests. Conflicts, regressions and unresolved review findings still block the merge.
- **Fast deploy (per deploy directory)**: In the deploy settings, **Fast deploy** has the Deploy Agent run only the build, package, install and publish steps, skipping optional test suites, smoke tests, visual checks and extended post-deploy verification even where the workflow lists them. It still deploys the exact pinned commit and reports the real outcome of every step it ran. The setting is captured when a deploy is approved, like the other deploy settings, and the auto-deploy delay and pre-install wait are unchanged.
- **Automation (`vibe_board`)**: `update_board` accepts `fastMode`, `fastRelease` and `fastDeploy` (`true`/`false`; `null` leaves a setting unchanged). `create_item` and `update_item` accept `fastMode` (`true`/`false`, or `null` to inherit the board). `get_board` and `get_item_detail` report the settings. Vibe Builder chats cannot set `fastMode` on the follow-up items they file, and Reviewer, Advisor, Release and Deploy chats cannot change any of them.
