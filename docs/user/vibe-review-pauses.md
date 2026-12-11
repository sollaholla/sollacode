# Vibe pauses when a checkout changes

When files change during review or a release audit, the item moves to **Needs you**. Vibe also pauses if it cannot verify the checkout. The item keeps its slot while you decide. Select the card or choose **Inspect item** from the board alert, then choose **Inspect checkout changes** to see the diff.

- **Resume anyway** accepts the current checkout changes and continues the attempt. A passing review advances to Done or Release. A failing review sends the existing feedback to the Builder. If there are no grades, the Builder verifies the work again in the same checkout. An approved release commits the accepted changes before landing. Every time the release target moves, Solla asks for a fresh audit of the new candidate before landing.
- If Git cannot commit the accepted changes, fix the reported problem, then choose **Retry now** for a review or **Retry merge** for a release. If files change again after you accept them, Vibe asks for another decision.
- **Cancel** ends the attempt, keeps the checkout, and frees the slot. If a release turn is still active, Vibe stops it before freeing the slot. Cancelled items stay on the board with **Retry now** available for a fresh attempt. Release history keeps their original titles and records the outcome for each item.
