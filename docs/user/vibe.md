# Vibe boards on a phone

Open **Vibe** in the sidebar. When space is tight, the project count, token total and computer storage controls move below the title. Refresh stays in the header.

Select a project to open its board. The board keeps its project name above status and primary actions. Scroll the board vertically to reach its notices, column tabs, and items.

Tap a column tab to see its items, or tap a card to open the full item. Long branch names wrap in the **Ready to release** banner inside item details, and wide Markdown tables and unwrapped code scroll inside the item.

## When an agent takes time to start

The board keeps an item in progress while its chat is starting or waiting for an automatic retry. Previously, Vibe treated a missing provider turn ID as a lost prompt after two minutes, even when the server was still delivering it. Vibe now checks delivery for that specific message before resending it.

If the builder cannot start after recovery ends, open the item under **Needs you**, check its chat for the provider error, and retry the item. The startup warning clears when the board confirms recovery, including after reconnecting.

## Ask fewer questions

Turn on **Ask fewer questions** on a regular Codex or Claude question card. The choice applies to the connected environment. The web and desktop apps carry an existing opt-in over to each connected environment that has no saved choice. An explicit opt-out on another computer stays off. Turn it off on the same kind of card to stop adding the guidance to future turns.

The switch adds a note to your answer. Solla also sends the current preference to Vibe Builders across providers when they start or resume work. If generated exports are missing from a worktree, Builders are asked to check compatible files in the same project's primary checkout read-only before asking you to stage anything. All writes stay in the assigned worktree.

This guides the agent’s decisions. It grants no access and leaves approval prompts, sandbox rules and Agent mode answers unchanged. If permitted alternatives fail, the Builder should ask once and name the access or decision it still needs.

## Quick Start, Stop & Reordering

- **Start / Swap any queued item**: Every queued card (and its detail panel) offers a compact **Start** button even when **Auto** dequeue is enabled. When an agent slot is open, **Start** launches the item immediately; when all concurrency slots are busy, **Start** (or dragging a queued card onto **In progress**) lets you atomically swap with an active **In progress** or **In review** item, pausing and returning it to the front of the queue without having to drag items to the top first.
- **Stop without racing Auto**: Every **In progress** and **In review** card offers a compact **Stop** button (alongside **Return to queue** in item details and dragging back to **Queue**). When **Auto** dequeue is on, stopping an active item switches dequeue to **Manual** while keeping the board running so Auto does not immediately launch an unwanted item from the top of the queue, with a one-click **Re-enable Auto** toast action whenever you are ready to resume automatic dequeue.
- **Smooth drag-and-drop**: Dragging a card floats its preview in a top-level overlay above all board columns and headers, and queue reorders apply immediately without snapping back while the server update finishes.
- **Active Auto-route visibility**: In-flight **Auto-route** intake chats appear at the top of the **Queue** column with live routing status, a direct **Open chat** link to jump into the triage thread, and a **Cancel** action to interrupt the request cleanly. Cards clear automatically once routing finishes or is cancelled, without affecting regular queue ordering or counts.

Tap **Filter** to narrow the board by type, priority, or tag. The pencil beside a label opens its editor, where you can also merge a legacy tag into one of the board's curated tags. Saving a new name for an active tag keeps that filter selected. Close the editor to return to the filter sheet.

## Curated agent tags

Vibe agents (Auto intake, Auto-tag, and `vibe_board` MCP calls) pick tags strictly from the board's curated tag list, which defaults to `ui`, `ux`, `mobile`, `backend`, `api`, `auth`, `data`, `infra`, `testing`, and `security` (separate from **Type** and **Priority**). Open **Manage** in the tag filter bar or **Manage tags** in board settings to customize the allowed tags for domain-specific projects, promote legacy tags into the curated list, or consolidate legacy tags with AI. Existing items with legacy tags continue to render, filter, and edit normally.

On phones, Release, Filter, settings and Auto-tag stay together and move below the status and host readings when space is tight. On the narrowest screens, use the pause or play icon to pause or resume the board and the plus icon to create an item.

The sliders button in the board toolbar opens **Models and board settings**. On phones, its label shows the concurrent-agent limit and target grade, and its badge counts roles with unapplied changes. On desktop, the compact summary bar below the header shows the active model summary, live provider usage, and **Filter** toggle while keeping both settings and tag filter drawers collapsed by default (surfacing a slim active-filter chip strip with one-click **Clear** whenever filters are active).

In **Models and board settings**, choose **Codex** to preview GPT-6.3 Astra on the Standard service tier for all five roles. Advisor uses high reasoning effort. Builder, Reviewer, Release and Deploy use medium. Deploy keeps its own selection if you change Release later. If Astra is unavailable, Vibe uses a fallback from the Codex catalog. Choose **Apply all** to save the changes or **Revert** to keep your current settings.

## Review rounds & automatic releases

Items continue through unlimited review rounds until every graded discipline meets the board's **Target grade** (with stall-detection resets and optional Advisor guidance when grades stop improving). You can also **Accept** an eligible reviewed snapshot as-is at any time. **Accept** is hidden when it does not apply (queued, already merging or done, staged in Release, merge-blocked, setup/low-disk errors, or paused for a reviewer-edit decision) and disabled with a reason while a board-level blocker or interrupt hold is active. Review snapshots from before or at a merge conflict or failed deploy cannot be accepted; once a new review round completes after the fix, that newer review can be accepted normally. Clicking **Accept** always opens a confirmation explaining the exact snapshot or worktree action, whether the item will queue for **Auto-merge** or stage in **Release**, and confirming that active merges, deployments, and other queued items will not be interrupted. On reused reviewer chats, Round 2+ keeps the initial discipline list locked and focuses on verifying prior blocking/major findings and the revision diff.

Boards default to **Auto-merge** (`releaseApproval: "auto"`), so passed worktree items enter the Release workflow automatically (switch a board to **Manual release** anytime to hold passed items on their worktrees until you approve and ship them). Under **Auto-merge**, if the target branch has not moved since the exact commit that just passed review on the same base branch, Vibe fast-forwards directly without running an extra Release Agent audit pass (and leaves the release-history version badge unset). Whenever the target branch has moved, the item targets a different branch, or you ship a release manually, the full Release Agent audit still runs. Unless you supply an explicit **Version** override, Vibe gives the Release Agent the latest shipped release version on that repository and branch and enforces monotonic version advancement so consecutive releases do not reuse an already-shipped version label.

## Failed deployments

When a code or rollout deploy fails (`build`, `tests`, `artifact`, `rollout`, `verification`, or `other`), Vibe interrupts Builders, Advisors, and Reviewers on the same board and moves their items back to **Queue**. Work already merging can finish. The board names the blocker and holds new starts and automatic resumptions while the interrupted chats stop and the blocker is resolved. If a provider stop cannot be confirmed, the hold banner links the affected chat(s) and offers **Confirm stopped & release hold** once you have verified they stopped. Check **Activity** on a paused item for the reason.

When a deploy fails due to host configuration or authentication (`configuration` or `authentication`, such as low disk space, a dirty checkout, missing local dependencies, or expired credentials), Vibe creates a **Needs you** card pointing to **Release History** without interrupting or blocking unrelated active items on the board. Fixing the host issue and running **Retry Deploy** clears the card automatically on success.

The recovery item targets the branch used by the failed deploy. With automatic dequeue on, Vibe starts it when the board is running and a slot is free. With manual dequeue on, select **Open blocker**, then **Start now**. Once the repair lands, the held items can resume under the board's usual dequeue setting.

The brief states the structured failure reason and identifies the latest failed attempt handled by that item. Select **Open Release History** to jump directly to the matching release's full error details and **Retry Deploy**, or select **Open Deploy chat** when a deploy chat exists. If **Retry Deploy** succeeds while that release's hold is active, Vibe automatically clears that release's hold (without clearing holds for any other unresolved releases). If a new attempt fails after a recovery item finishes, Vibe reopens that item. A deployment that includes unrelated changes gets its own recovery item.

A release containing only recovery work escalates to **Needs you** after a failed deploy. Inspect the latest result and choose **Retry recovery** if you want another repair pass, or run **Retry Deploy** from **Release History** to clear the hold automatically on success. If you handle the failure separately, delete the recovery item to clear its hold. At the 500-item limit, Vibe uses one shared manual hold for additional failures; select **View unresolved releases** to inspect every held release (including older failures beyond the 20 most recent releases). Once every held release succeeds on retry, the shared hold clears automatically, or you can delete the hold after resolving any remaining failures separately.

## Clear a failed deploy alert

When a newer deploy for the same project, workspace, and branch is pending, queued, running, or complete, Vibe removes the older alert from the board and its failure count. If the replacement fails, only its alert appears for that target. A retry takes over as soon as it queues, even when you retry an earlier eligible release. **History** keeps the original outcome and logs. Clearing an alert leaves recovery items and holds unchanged.

Open **Release → Deploy** to find failures that still need attention, including older releases. Select **Clear deploy alert** to clear the alert for everyone on the board. The release keeps its error, summary, timestamps, and deploy chat.

Open **History** and use **Older releases** to browse past releases. **Retry Deploy** starts a new attempt for the latest deployed release or newer releases in the same repository/workspace and branch; releases older than a deployed release in that same workspace and branch are superseded and cannot be deployed or retried, though their historical status stays visible. Select **Previous deploy attempts** on that release to see the earlier result. If the new attempt fails, Vibe raises a fresh alert.

## Storage, worktrees & cleanup

- **Host storage indicator**: Both the Vibe overview header and each Vibe project board header display the connected host's free disk space (scoped to that board's or environment's machine) and open the interactive **Free up storage space** popover to start a cleanup thread or ask active project chats to clean up. When multiple Vibe-capable environments are connected on the Vibe overview, each host's indicator is labeled by machine so you can check and clean storage on the right computer.
- **Attachments**: Images attached to Vibe items or Auto intake stay protected for the lifetime of the item (they are never purged by the 48-hour transient attachment sweep) and are deleted automatically when you remove them or delete/clear the item, unless still referenced by another item.
- **Worktree storage**. Boards on one server take turns creating and retiring worktrees. Vibe checks the destination volume before checkout. It budgets for the tracked files, a 256 MiB working buffer and 5 GiB of free space by default. Large builds, downloads and dependency installs can exceed that estimate.
- **Low disk**. When space is insufficient or cannot be measured, the item moves to **Needs you** with an explanation. Free space on the worktree volume or restore access to it. A running board automatically requeues the item after a successful check. The usual queue and concurrency settings still apply.
- **Automatic cleanup**. Vibe retries up to eight finished worktrees per maintenance pass. It checks the recorded path, branch, release, Git status, active chats and deploy holds. Ignored files such as local settings and dependencies, Git locks, initialized submodules and unmerged commits can prevent removal. A directory without an owning item stays available for explicit inspection and discard. Automatic cleanup keeps the entire checkout if its private Git directory contains an index backup, a recovery directory or unfamiliar metadata. Inspect these files before choosing to discard a worktree.
- **Done cleanup & archive**: Use the single **Clean up** button in the **Done** column to inspect and manage both leftover worktrees and finished Done items from one place. Opening **Clean up** inspects kept worktrees read-only: clean worktrees can be removed safely in one click, while worktrees kept due to uncommitted or unmerged changes explain _why_ they were kept (including sample modified/untracked files) with actions to open the item, copy its path, or explicitly discard finished worktrees after confirmation. From the same dialog (or `vibe_board` `clear_done`), you can clear finished Done items to reclaim board capacity (500-item limit), remove unreferenced attachments and clean worktrees, and archive idle chats. Cleanup never touches active merges, deployments, queued or in-progress worktrees, deploy-held items, Git commits, or Release History.
- **Chat & history retention**: Settled Vibe helper chats (`Auto intake`, `Auto-tag`) auto-archive after 24 hours and finished item chats auto-archive after 7 days (after preserving summaries on the item card). Shared Release Agent chats rotate cleanly every 40 audits so history stays bounded without losing prompt-cache reuse, and finished Vibe chats can also be cleaned up in **Settings → Storage → Delete old chats**.
