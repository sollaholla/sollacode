# Vibe boards on a phone

Open **Vibe** in the sidebar and select a project. The board keeps its project name above status and primary actions. Scroll the board vertically to reach its notices, column tabs, and items.

Tap a column tab to see its items, or tap a card to open the full item. Long branch names wrap in the **Ready to release** banner inside item details, and wide Markdown tables and unwrapped code scroll inside the item.

Tap **Filter** to narrow the board by type, priority, or custom tag. The pencil beside a label opens its editor. Saving a new name for an active custom tag keeps that filter selected. Close the editor to return to the filter sheet.

The sliders button in the board toolbar opens **Models and board settings**. Its label shows the concurrent-agent limit and target grade, and its badge counts roles with unapplied changes.

## Failed deployments

When a deploy fails, Vibe interrupts Builders, Advisors, and Reviewers on the same board and moves their items back to **Queue**. Work already merging can finish. The board names the blocker and holds new starts and automatic resumptions while the interrupted chats stop and the blocker is resolved. If a provider stop cannot be confirmed, the hold banner links the affected chat(s) and offers **Confirm stopped & release hold** once you have verified they stopped. Check **Activity** on a paused item for the reason.

The recovery item targets the branch used by the failed deploy. With automatic dequeue on, Vibe starts it when the board is running and a slot is free. With manual dequeue on, select **Open blocker**, then **Start now**. Once the repair lands, the held items can resume under the board's usual dequeue setting.

The brief states the structured failure reason and identifies the latest failed attempt handled by that item. Select **Open Release History** to jump directly to the matching release's full error details and **Retry Deploy**, or select **Open Deploy chat** when a deploy chat exists. If **Retry Deploy** succeeds while that release's hold is active, Vibe automatically clears that release's hold (without clearing holds for any other unresolved releases). If a new attempt fails after a recovery item finishes, Vibe reopens that item. A deployment that includes unrelated changes gets its own recovery item.

A release containing only recovery work escalates to **Needs you** after a failed deploy. Inspect the latest result and choose **Retry recovery** if you want another repair pass, or run **Retry Deploy** from **Release History** to clear the hold automatically on success. If you handle the failure separately, delete the recovery item to clear its hold. At the 500-item limit, Vibe uses one shared manual hold for additional failures; select **View unresolved releases** to inspect every held release (including older failures beyond the 20 most recent releases). Once every held release succeeds on retry, the shared hold clears automatically, or you can delete the hold after resolving any remaining failures separately.

## Clear a failed deploy alert

Open **Release → Deploy** to find failures that still need attention, including older releases. Select **Clear deploy alert** to clear the alert for everyone on the board. The release keeps its error, summary, timestamps, and deploy chat.

Open **History** and use **Older releases** to browse past releases. **Retry Deploy** starts a new attempt for the latest deployed release or newer releases in the same repository/workspace and branch; releases older than a deployed release in that same workspace and branch are superseded and cannot be deployed or retried, though their historical status stays visible. Select **Previous deploy attempts** on that release to see the earlier result. If the new attempt fails, Vibe raises a fresh alert.
