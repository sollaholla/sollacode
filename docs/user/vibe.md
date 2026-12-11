# Vibe boards on a phone

Open **Vibe** in the sidebar and select a project. The board keeps its project name above status and primary actions. Scroll the board vertically to reach its notices, column tabs, and items.

Tap a column tab to see its items, or tap a card to open the full item. Long branch names wrap in the **Ready to release** banner inside item details, and wide Markdown tables and unwrapped code scroll inside the item.

## Quick Start, Stop & Reordering

- **Start / Swap any queued item**: Every queued card (and its detail panel) offers a compact **Start** button even when **Auto** dequeue is enabled. When an agent slot is open, **Start** launches the item immediately; when all concurrency slots are busy, **Start** (or dragging a queued card onto **In progress**) lets you atomically swap with an active **In progress** or **In review** item, pausing and returning it to the front of the queue without having to drag items to the top first.
- **Stop without racing Auto**: Every **In progress** and **In review** card offers a compact **Stop** button (alongside **Return to queue** in item details and dragging back to **Queue**). When **Auto** dequeue is on, stopping an active item switches dequeue to **Manual** while keeping the board running so Auto does not immediately launch an unwanted item from the top of the queue, with a one-click **Re-enable Auto** toast action whenever you are ready to resume automatic dequeue.
- **Smooth drag-and-drop**: Dragging a card floats its preview in a top-level overlay above all board columns and headers, and queue reorders apply immediately without snapping back while the server update finishes.

Tap **Filter** to narrow the board by type, priority, or tag. The pencil beside a label opens its editor, where you can also merge a legacy tag into one of the board's curated tags. Saving a new name for an active tag keeps that filter selected. Close the editor to return to the filter sheet.

## Curated agent tags

Vibe agents (Auto intake, Auto-tag, and `vibe_board` MCP calls) pick tags strictly from the board's curated tag list, which defaults to `ui`, `ux`, `mobile`, `backend`, `api`, `auth`, `data`, `infra`, `testing`, and `security` (separate from **Type** and **Priority**). Open **Manage** in the tag filter bar or **Manage tags** in board settings to customize the allowed tags for domain-specific projects, promote legacy tags into the curated list, or consolidate legacy tags with AI. Existing items with legacy tags continue to render, filter, and edit normally.

The sliders button in the board toolbar opens **Models and board settings**. On phones, its label shows the concurrent-agent limit and target grade, and its badge counts roles with unapplied changes. On desktop, the compact summary bar below the header shows the active model summary, live provider usage, and **Filter** toggle while keeping both settings and tag filter drawers collapsed by default (surfacing a slim active-filter chip strip with one-click **Clear** whenever filters are active).

## Review rounds & automatic releases

Each item runs up to its board's **Max review rounds** limit (configurable in board settings on desktop and mobile; updating it also applies to untouched queued items) before pausing in **Needs you** (`review-cap`). From there you can accept an eligible reviewed snapshot as-is, adjust the item or Builder model, or retry to grant another set of rounds. Review snapshots from before or at a merge conflict or failed deploy cannot be accepted; once a new review round completes after the fix, that newer review can be accepted normally. On reused reviewer chats, Round 2+ keeps the initial discipline list locked and focuses on verifying prior blocking/major findings and the revision diff.

Boards default to **Auto-merge** (`releaseApproval: "auto"`), so passed worktree items enter the Release workflow automatically (switch a board to **Manual release** anytime to hold passed items on their worktrees until you approve and ship them). Under **Auto-merge**, if the target branch has not moved since the exact commit that just passed review on the same base branch, Vibe fast-forwards directly without running an extra Release Agent audit pass (and leaves the release-history version badge unset). Whenever the target branch has moved, the item targets a different branch, or you ship a release manually, the full Release Agent audit still runs. Unless you supply an explicit **Version** override, Vibe gives the Release Agent the latest shipped release version on that repository and branch and enforces monotonic version advancement so consecutive releases do not reuse an already-shipped version label.

## Failed deployments

When a code or rollout deploy fails (`build`, `tests`, `artifact`, `rollout`, `verification`, or `other`), Vibe interrupts Builders, Advisors, and Reviewers on the same board and moves their items back to **Queue**. Work already merging can finish. The board names the blocker and holds new starts and automatic resumptions while the interrupted chats stop and the blocker is resolved. If a provider stop cannot be confirmed, the hold banner links the affected chat(s) and offers **Confirm stopped & release hold** once you have verified they stopped. Check **Activity** on a paused item for the reason.

When a deploy fails due to host configuration or authentication (`configuration` or `authentication`, such as low disk space, a dirty checkout, missing local dependencies, or expired credentials), Vibe creates a **Needs you** card pointing to **Release History** without interrupting or blocking unrelated active items on the board. Fixing the host issue and running **Retry Deploy** clears the card automatically on success.

The recovery item targets the branch used by the failed deploy. With automatic dequeue on, Vibe starts it when the board is running and a slot is free. With manual dequeue on, select **Open blocker**, then **Start now**. Once the repair lands, the held items can resume under the board's usual dequeue setting.

The brief states the structured failure reason and identifies the latest failed attempt handled by that item. Select **Open Release History** to jump directly to the matching release's full error details and **Retry Deploy**, or select **Open Deploy chat** when a deploy chat exists. If **Retry Deploy** succeeds while that release's hold is active, Vibe automatically clears that release's hold (without clearing holds for any other unresolved releases). If a new attempt fails after a recovery item finishes, Vibe reopens that item. A deployment that includes unrelated changes gets its own recovery item.

A release containing only recovery work escalates to **Needs you** after a failed deploy. Inspect the latest result and choose **Retry recovery** if you want another repair pass, or run **Retry Deploy** from **Release History** to clear the hold automatically on success. If you handle the failure separately, delete the recovery item to clear its hold. At the 500-item limit, Vibe uses one shared manual hold for additional failures; select **View unresolved releases** to inspect every held release (including older failures beyond the 20 most recent releases). Once every held release succeeds on retry, the shared hold clears automatically, or you can delete the hold after resolving any remaining failures separately.

## Clear a failed deploy alert

Open **Release → Deploy** to find failures that still need attention, including older releases. Select **Clear deploy alert** to clear the alert for everyone on the board. The release keeps its error, summary, timestamps, and deploy chat.

Open **History** and use **Older releases** to browse past releases. **Retry Deploy** starts a new attempt for the latest deployed release or newer releases in the same repository/workspace and branch; releases older than a deployed release in that same workspace and branch are superseded and cannot be deployed or retried, though their historical status stays visible. Select **Previous deploy attempts** on that release to see the earlier result. If the new attempt fails, Vibe raises a fresh alert.

## Storage, worktrees & cleanup

- **Attachments**: Images attached to Vibe items or Auto intake stay protected for the lifetime of the item (they are never purged by the 48-hour transient attachment sweep) and are deleted automatically when you remove them or delete/clear the item, unless still referenced by another item.
- **Worktrees & submodules**: When an item finishes, is deleted, or is superseded by a successful deploy retry, Vibe safely removes clean worktrees (including clean repositories with initialized submodules), prunes stale Git worktree entries, and removes merged `vibe/*` branches. Dirty or unmerged worktrees are never force-deleted; if any Done items keep worktrees on disk, a **Clean up** banner appears in the **Done** column to retry cleanup safely.
- **Low-disk protection**: Before creating a new git worktree, Vibe checks available disk space (5 GiB headroom by default). If disk space is too low, the item pauses in **Needs you** (`Low disk`) after attempting safe cleanup of kept worktrees, and automatically re-queues once space returns.
- **Clear done**: Use **Clear** in the **Done** column (or `vibe_board` `clear_done`) to remove finished items, reclaim board capacity (500-item limit), unlink unreferenced attachments, clean up idle worktrees, and archive idle item chats while keeping your Git commits and Release History intact.
- **Chat & history retention**: Settled Vibe helper chats (`Auto intake`, `Auto-tag`) auto-archive after 24 hours and finished item chats auto-archive after 7 days (after preserving summaries on the item card). Shared Release Agent chats rotate cleanly every 40 audits so history stays bounded without losing prompt-cache reuse, and finished Vibe chats can also be cleaned up in **Settings → Storage → Delete old chats**.
