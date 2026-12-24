# Where Vibe tickets spend their time (2026-12-23)

This follows the [2026-12-14 pipeline audit](2026-12-14-vibe-pipeline-efficiency-audit.md), which looked at overhead between stages. This one measures finished tickets on the maintainers' own board, asks what made them slow, fixes what was cheap and safe to fix, and lists what is left.

## Summary

- **Building is the largest stage, at more than a third of a ticket's time.** Reviews take 14%, and about a sixth of that is re-review. Waiting in the queue comes on top: 160 hours, against 197 from start to done.
- **About a third of the time is waiting.** Tickets sent back to the queue lost 18% of the time, and five long waits make up most of that. Holds after a failed deploy lost 8%, and 15% since 12-21. A single unanswered question lost another 3%.
- **Tickets with a failed round take much longer:** a median of 99 minutes, against 38 without one. Part of that is probably that harder tickets fail more often. Most failed rounds had a real defect, and none failed on nits alone.
- **Changed here:** checks whose results were lost after 60 seconds, repeated checks within a round, a review step that was refused almost every time, and hand-ins without a typecheck after the last edit.
- **These changes are aimed at reviews and failed rounds, not at the largest stage.** They act on a small part of a ticket, and their effect on real tickets is not measured yet.
- **The biggest levers left are the owner's:** how many agents run at once, and whether a failed deploy should stop unrelated work. No board setting was changed.

## How it was measured

Everything came from a read-only copy of the live database, taken on 2026-12-23. No agent was run to collect it.

- **Stages** come from the system notes Vibe writes on each item. Each note marks where one stage ends and the next begins. After a pause, the time counts as the Builder's until a note says the Advisor or a review has started, because a pause ends both. Time spent on an open question card counts as waiting on the owner. The windows cover items started since 2026-12-18 (136 finished items) and since 2026-12-21 (55). The queue is measured from creation to first start.
- **Checks on the stages:** the review rows match Vibe's own review records. In the 35 tickets since 12-21 whose chats are still stored, the Builder was active in 73% to 82% of the minutes counted as build, rework or merge fix. It was active in none of those counted as advice, review, release, a deploy hold or a queue wait. Stretches under two minutes were left out of this check.
- **Failed rounds** since 2026-12-18 were read one by one and sorted by hand.
- **Tool calls** come from the chats still stored, which go back to about 2026-12-21: 37 Builder and 35 Reviewer chats.
- **Runner receipts** cover 500 runs from 2026-12-20 to 2026-12-23.

Limits: this is one board on one computer. Items that never finished are not counted. A stage includes any time its agent sat idle. Question cards can only be seen in those 35 tickets, so any earlier wait on a card is still inside the stage it interrupted. The later window sits inside the earlier one.

## Time by stage

Shares are of the time from first start to done.

| Stage                                      | Since 12-18: share |   Hours | Median per item that had it | Since 12-21: share |  Hours | Median per item that had it |
| ------------------------------------------ | -----------------: | ------: | --------------------------: | -----------------: | -----: | --------------------------: |
| Build                                      |              36.5% |    71.9 |                    22.3 min |              28.6% |   27.2 |                    26.9 min |
| Sent back to the queue                     |              18.2% |    35.8 |         15.3 min (20 items) |              12.6% |   12.0 |          5.8 min (10 items) |
| Review, before any failed round            |              11.2% |    22.1 |                     7.0 min |              14.0% |   13.4 |                    12.8 min |
| Held after a failed deploy                 |               7.8% |    15.3 |         26.6 min (14 items) |              14.9% |   14.2 |          69.9 min (9 items) |
| Advisor before the build                   |               7.1% |    14.0 |                     4.8 min |               9.9% |    9.4 |                     9.1 min |
| Waiting on the owner or a usage limit      |               4.2% |     8.2 |          3.0 min (15 items) |               7.6% |    7.3 |           6.5 min (8 items) |
| Rework after a failed round                |               3.6% |     7.1 |          7.5 min (40 items) |               3.7% |    3.5 |          8.4 min (19 items) |
| Waiting for another ticket to merge        |               3.4% |     6.7 |         10.9 min (18 items) |               0.0% |    0.0 |            1.1 min (1 item) |
| Release and merge                          |               2.8% |     5.6 |                     1.9 min |               2.8% |    2.7 |                     0.3 min |
| Re-review after a failed round             |               2.3% |     4.5 |          3.9 min (40 items) |               2.8% |    2.7 |          4.1 min (19 items) |
| Between hand-in and review                 |               1.8% |     3.6 |                     0.4 min |               2.3% |    2.2 |                     0.4 min |
| Merge fixes, device resources, disk, setup |               1.1% |     2.2 |                           – |               0.7% |    0.7 |                           – |
| **Total**                                  |                    | **197** |         **50 min per item** |                    | **95** |         **68 min per item** |

**Sent back to the queue** counts the wait until the ticket starts again, whoever sent it back. Five waits, all over 100 minutes, are 27.4 of the 35.8 hours.

**Waiting on the owner** is mostly one ticket. Its passing grades were in after 5 minutes, then the Reviewer asked an unrelated question and the ticket waited 6.4 hours overnight for the answer.

**Queue, before the first start:** 160 hours since 12-18 (median 14 minutes, slowest tenth over 230). Since 12-21 it was 124 hours (median 56 minutes, slowest tenth over 369).

**Verification inside those stages:** a Builder chat spends a median of 7.6 minutes running checks and a Reviewer chat 7.0, with the slowest tenth over 21 and 18. For a Reviewer that is a large part of the review.

**Deploys** run after a ticket is done, so they are not in the table. Since 12-18, 26 succeeded and 17 failed, with a median of 28 minutes.

## Why rounds fail

46 rounds failed since 2026-12-18:

| What failed the round                                                                         | Rounds |
| --------------------------------------------------------------------------------------------- | -----: |
| A real defect or an unmet criterion                                                           |     36 |
| Only a typecheck error or an existing test, which the Builder could have caught by running it |      6 |
| Only the state of a release outside the item                                                  |      3 |
| Only missing required tests                                                                   |      1 |
| Only nits                                                                                     |      0 |

Three of the 36 also had a typecheck or test failure. In 5 of the 46 the lowest grade was an A or A-. The rest scored lower.

8 of the 46 came after round 1:

| Why there was another failure                            | Rounds |
| -------------------------------------------------------- | -----: |
| First full review, because round 1 was interrupted       |      2 |
| State of a release outside the item                      |      2 |
| The same check still failing after a wrong fix           |      1 |
| An incomplete fix                                        |      1 |
| A new defect caused by the fix                           |      1 |
| A late finding on code that was already there in round 1 |      1 |

6 more rounds ended without a verdict, and all 6 were interruptions: 2 deploy holds, 2 stop requests, 1 usage limit and 1 return to the queue.

**Late findings are not the problem.** There was one in 46 failures, so no reviewer rule was added for them.

**Repeated checks are common.** In 44 of 60 review rounds the Reviewer ran the same test file in its shell and again in the runner. In 6 it ran a typecheck more than once.

## What changed

### 1. A finished check comes back in the call that asked for it

Solla's link to Claude dropped any tool call after 60 seconds, even when the call had asked to wait longer. The check carried on, but its result was lost and the Reviewer had to look it up again.

- A call now gets as long as it asks to wait, plus a margin. Only `vibe_verification` and `workspace_consult` can ask. Any other tool that hangs still fails after 60 seconds.
- `get`, and `run` with a listed command, can now wait too. They used to answer "still running" at once.
- One call waits 240 seconds at most, because Node's `fetch` gives up at 300.
- When Claude Code cancels a call, the request to Solla is now cancelled too.

| Runner calls in 35 review chats            |                Before |                                                After, by replaying the same calls |
| ------------------------------------------ | --------------------: | --------------------------------------------------------------------------------: |
| `run` results lost                         | 26 of 191, 38 minutes | 14 return their result, 5 return "still running", 7 could not be matched to a run |
| `get` calls that only said "still running" |             56 of 112 |                                                                                 9 |

Not covered: 3 of 90 `list` calls also took over 60 seconds and are still dropped, because `list` does not ask to wait.

"After" is a calculation from recorded run times, not a live measurement. Each call saved is also one less model turn, so this lowers usage.

One-off test through Solla's real endpoint and link: checks taking 70 and 235 seconds came back in one call. A tool that is not one of the two was still stopped at 60, even though it asked for longer.

### 2. Each check runs once per revision

The Reviewer's instructions now say to run a check in one place, and to repeat it only after a failure, a changed input or an unreliable result. The same check on the base branch still counts as a different check.

### 3. The Reviewer's first step is no longer refused

Reviewers must save their own finding before they can see the Builder's claims. 40 of 42 `status` calls were made too early and refused. The instructions now say which call comes first. The rule itself is the same.

### 4. The Builder typechecks after its last edit

51 of 52 hand-ins ran a typecheck, but 12 of the 50 that edited TypeScript had none after the last edit. The first prompt and the revision prompt now ask for one at that point, tests included. After a failed round, the Builder reruns only the tests its fixes affect. Fast mode is unchanged.

### Prompt size

| Tokens                | Before |        After |  Limit |
| --------------------- | -----: | -----------: | -----: |
| Builder, first prompt |  1,594 |  up to 1,600 |  1,600 |
| Builder, revision     |  1,304 |  about 1,339 |      – |
| All measured prompts  | 43,450 | about 43,498 | 46,000 |

## What still stops defects

| Change                        | What still catches a defect                                                                                                                                 |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Longer waits                  | Nothing about a check or its result changed. A receipt still proves only its own commit and criteria.                                                       |
| Each check once per revision  | Required commands and evidence rules are enforced by the server and were not touched. Failed, changed and unreliable checks are still repeated.             |
| First call named              | The server still refuses to show the Builder's claims before the Reviewer saves a finding.                                                                  |
| Typecheck after the last edit | This adds a check. The Reviewer still tests the exact commit.                                                                                               |
| Rerun only affected tests     | The Reviewer still verifies the full acceptance list on every round. A regression outside the tests the Builder picked could reach review and cost a round. |

The target grade, the disciplines and the Reviewer's independence are unchanged. There are no new agents, no extra concurrency and no added model calls.

**Not verified:** whether the three wording changes reduce rounds or repeated checks, and how the longer waits behave in a live Claude session. Trying either would have spent provider usage. To check, repeat the counts above on tickets built after this ships: `run` calls lost at 60 seconds, `get` calls that only say "still running", test files run twice in a round, refused `status` calls, and hand-ins with no typecheck after the last edit.

## Filed as separate items

| Work                                                               | Expected effect                                                                                                                                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Solla typechecks the touched packages at hand-in (done 2026-12-24) | Prevents up to 6 to 9 of 46 failed rounds. At about 15 minutes each, that is 1.5 to 2.3 of 197 hours. The ticket says 24 minutes, from before one overnight wait was taken out. |
| A failed deploy no longer stops work already running               | Up to 15.3 of 197 hours, and 14.2 of the last 95. The owner decides first, because it changes a documented rule.                                                                |
| A question asked after grading no longer holds the ticket          | Done 2026-12-24. 6.4 of the last 95 hours, all from one ticket.                                                                                                                 |
| Long waits on providers other than Claude                          | Done 2026-12-24, except for external bridges, which set their own limit. See [Waits on other providers](#waits-on-other-providers).                                             |
| A shorter reply when a chat reads the board                        | One read returned about 2.9 million characters. 13 of 72 ticket chats did one, and 5 of those went on to file an item. Small effect on time.                                    |

## Waits on other providers

Measured on 2026-12-24 from the recorded calls to `workspace_consult`, `vibe_verification` and `vibe_submit_work`. Each record was assigned to a provider by its own format, because a chat keeps its history when it changes provider. For Antigravity only calls written out in the shell command were counted. Calls made from inside a script it wrote were not.

| Provider                                        | Calls that asked to wait | Results lost to a time limit                                                             |
| ----------------------------------------------- | -----------------------: | ---------------------------------------------------------------------------------------- |
| Codex                                           |                      279 | 0. The longest took 120 seconds                                                          |
| Antigravity, through the shell client           |                       18 | 1. It asked for 240 seconds and was cut off at 180                                       |
| Grok                                            |                        6 | 0                                                                                        |
| One external `mcpBridge` provider, in September |                        7 | 7. 7 of its 15 other `workspace_consult` calls timed out too, so its own limit was short |
| Cursor, OpenCode, Muse, Kimi, Deep Code         |            None recorded | Can't be measured                                                                        |

On the providers Solla connects itself, the loss was small: 1 of 303 waiting calls, mostly because reviews ran on Claude. The external bridge lost every one. Solla can't change that program's limit, so its authors are now [told what to allow](../providers/mcp-bridge.md#long-tool-calls). The limits themselves were real: Cursor and OpenCode drop a call at 60 seconds, and a `workspace_consult` question waits that long by default. Each provider's limit, its source and what Solla does about it are in [Provider architecture](../architecture/providers.md#how-long-one-tool-call-may-take).

**Not verified:** how these waits behave in a live session on each provider. The tests use mock tools, because a live run would have spent provider usage.

## Left over from the 2026-12-14 audit

| Follow-up                                              | State on 2026-12-23                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------- |
| Keep the review worktree between rounds                | Done                                                                      |
| Faster receipt lookup                                  | Done                                                                      |
| Shared board reads                                     | Done                                                                      |
| Waiting on listed runner commands                      | Done here                                                                 |
| Locks per project instead of one for the whole server  | Not done                                                                  |
| More than one runner check at a time                   | Not done. It would also use more memory.                                  |
| Install dependencies while creating a Builder worktree | Not done, and not worth it on this board: setup is about 0.1% of the time |
| Lighter model for sorting new requests                 | Not done                                                                  |
| Fewer Git calls in a release with nothing to merge     | Not done. All of release is 3% of the time.                               |

## For the owner to decide

The board ran two agents at once, target grade A+, up to 10 rounds, Fast mode off and an Advisor at extra-high effort.

1. **Agents at once: the biggest lever on waiting.** Recommended: try 3 for a few days, if the computer has memory to spare. Usage per ticket stays about the same but is spent sooner. More tickets will change the same files, so expect more merge work, and heavy checks will compete for memory. Go back to 2 if the computer starts swapping or merge fixes climb.
2. **Advisor effort: worth a trial at high instead of extra-high.** It takes 7% of the time, and 10% since 12-21, so the most a trial can save is a few minutes per ticket. Don't turn it off on this evidence: since 12-18, 87 of 117 tickets that got the advice passed their first full review, against 8 of 17 where it was cut off. Those 17 were also interrupted, so that does not prove the advice made the difference.
3. **Target grade: keep A+.** Most failures were real defects, and only 5 of 46 rounds were as close as an A or A-. Lowering it would save little time and let some of those defects through.
4. **Fast mode: keep it off for the board.** It skips the Builder's tests, which is where easy failures are caught. Turn it on for single low-risk items, such as copy changes.
5. **Failed deploys: let running work finish.** Hold only new starts, merges and deploys. This is one of the items filed above, and it waits for a decision.
