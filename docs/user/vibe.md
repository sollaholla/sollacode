# Vibe boards on a phone

Open **Vibe** in the sidebar and select a project. The board keeps its project name above status and primary actions. Scroll the board vertically to reach its notices, column tabs, and items.

Tap a column tab to see its items, or tap a card to open the full item. Long branch names wrap in the **Ready to release** banner inside item details, and wide Markdown tables and unwrapped code scroll inside the item.

Tap **Filter** to narrow the board by type, priority, or custom tag. The pencil beside a label opens its editor. Saving a new name for an active custom tag keeps that filter selected. Close the editor to return to the filter sheet.

The sliders button in the board toolbar opens **Models and board settings**. Its label shows the concurrent-agent limit and target grade, and its badge counts roles with unapplied changes.

## Failed deployments

When a release deploy fails, Vibe moves work in progress and in review back to the front of **Queue**. A deploy resolution item goes ahead of them with **Blocker** priority. Open it to see the release, target branch, deploy chat when available, and the reported error. Paused cards explain what happened in **Activity**.

Vibe holds the queue while the blocker is being worked on, reviewed, or waiting for your input. After the fix lands, the paused items are eligible to resume. Release History keeps the deploy result and the option to retry. Failed retries for the same release and failed deploys that include recovery work are recorded in history without generating another blocker.
