# Vibe pauses after reviewer edits

If a Reviewer or Release Agent changes files during a read-only check, the item moves to **Needs you**. It keeps its agent slot while you decide. Open **Inspect item** on the board alert or select the item card to see the pause.

- **Resume anyway** accepts the changes and continues the current attempt. A passing review advances to Done or Release, and a failing review sends its feedback to the Builder. If there are no grades, the Builder verifies the work again in the same checkout. For an approved release, Solla commits the acknowledged changes before landing them. A changed release target requires a fresh audit.
- **Cancel** ends the attempt and frees the agent slot. The checkout and its edits are kept. Choose **Retry now** on the cancelled item when you want to start a fresh attempt.
