# Vibe pauses when a checkout changes

When files change during review or a release audit, the item moves to **Needs you**. Vibe also pauses if it cannot verify the checkout. The item keeps its slot while you decide. Select the card or choose **Inspect item** from the board alert.

- Choose **Inspect checkout changes** to see a diff of the checkout at that moment. **Resume anyway** accepts that exact version, including any part of a large diff that the preview omits. If the checkout changes after inspection, choose **Refresh changes**, review the new diff, and confirm again. If Git has pruned the original checkout snapshot, the panel labels the commit it uses for comparison.
- A passing review advances to Done or Release. A failing review sends the existing feedback to the Builder after Vibe verifies the accepted checkout. If there are no grades, the Builder verifies the work again in the same checkout. An approved release commits the accepted changes before landing them. A moved release target requires a fresh audit.
- If Git cannot commit the accepted changes, the slot stays reserved. Fix the reported problem and choose **Retry now** for a review or **Retry merge** for a release. If the checkout changes after confirmation, Vibe pauses again.
- **Cancel** ends the attempt, keeps the checkout, and frees the slot. If a release turn is still active, Vibe stops it first. Cancelled items remain available in the board's **Cancelled** section with **Retry now** for a fresh attempt. Release history keeps their original titles and outcomes.
