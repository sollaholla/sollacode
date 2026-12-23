# Where Vibe tickets spend their time (2026-12-23)

This follows the [2026-12-14 pipeline audit](2026-12-14-vibe-pipeline-efficiency-audit.md), which looked at overhead between stages. This one measures finished tickets on the maintainers' own board, asks what made them slow, fixes what was cheap and safe to fix, and lists what is left.

## Summary

- **Building is the largest stage, at about a third of a ticket's time.** Reviews come next at about a fifth, and roughly a quarter of that is re-review. Waiting in the queue comes on top: 160 hours, against 197 from start to done.
- **Two waits stand out.** Items sent back to the queue lost 14% of the time, most of it in a few long waits. Holds after a failed deploy lost 8%, and 15% in the last three days.
- **Tickets with a failed round take much longer:** a median of 99 minutes, against 38 without one. Part of that is probably that harder tickets fail more often. Most failed rounds had a real defect, and none failed on nits alone.
- **Changed here:** checks whose results were lost after 60 seconds, repeated checks within a round, a review step that was refused almost every time, and hand-ins without a typecheck after the last edit.
- **These changes are aimed at reviews and failed rounds, not at the largest stage.** They act on a small part of a ticket, and their effect on real tickets is not measured yet.
- **The biggest levers left are the owner's:** how many agents run at once, and whether a failed deploy should stop unrelated work. No board setting was changed.

## How it was measured

Everything came from a read-only copy of the live database, taken on 2026-12-23. No agent was run to collect it.

- **Stages** come from the system notes Vibe writes on each item. Each note marks where one stage ends and the next begins. The windows cover items started since 2026-12-18 (136 finished items) and since 2026-12-21 (55). The queue is measured from creation to first start.
- **Failed rounds** since 2026-12-18 were read one by one and sorted by hand.
- **Tool calls** come from the chats still stored, which go back to about 2026-12-21: 37 Builder and 35 Reviewer chats.
- **Runner receipts** cover 500 runs from 2026-12-20 to 2026-12-23.

Limits: this is one board on one computer. Items that never finished are not counted. A stage includes any time its agent sat idle. The later window sits inside the earlier one.

## Time by stage

Shares are of the time from first start to done.

| Stage                                           | Since 12-18: share | Hours | Median per item that had it | Since 12-21: share | Hours | Median per item that had it |
| ----------------------------------------------- | -----------------: | ----: | --------------------------: | -----------------: | ----: | --------------------------: |
| Build                                           |              32.3% |  63.6 |                    18.8 min |              25.5% |  24.3 |                    25.4 min |
| First review                                    |              15.2% |  30.0 |                     7.0 min |              14.8% |  14.1 |                    12.9 min |
| Sent back to the queue                          |              14.2% |  28.0 |          0.5 min (21 items) |              12.3% |  11.7 |           1.5 min (9 items) |
| Advisor before the build                        |              13.0% |  25.6 |                     6.1 min |              13.0% |  12.4 |                     9.6 min |
| Held after a failed deploy                      |               7.8% |  15.3 |         26.6 min (14 items) |              14.9% |  14.2 |          69.9 min (9 items) |
| Re-review after a failed round                  |               5.6% |  11.1 |          3.9 min (40 items) |               9.8% |   9.3 |          4.1 min (19 items) |
| Rework after a failed round                     |               3.8% |   7.6 |          7.5 min (40 items) |               3.6% |   3.4 |          8.4 min (19 items) |
| Release and merge                               |               3.4% |   6.7 |                     0.9 min |               2.8% |   2.7 |                     0.1 min |
| Between hand-in and review                      |               2.2% |   4.4 |                     0.4 min |               3.1% |   2.9 |                     0.4 min |
| Waiting on the owner or a limit                 |               0.9% |   1.8 |           2.8 min (9 items) |               0.1% |   0.1 |           2.4 min (2 items) |
| Merge holds, merge fixes, resource, disk, setup |               1.5% |   2.9 |                           – |               0.2% |   0.2 |                           – |
| **Total**                                       |                    |   197 |         **50 min per item** |                    |    95 |         **68 min per item** |

**Queue, before the first start:** 160 hours since 12-18 (median 14 minutes, slowest tenth over 230). Since 12-21 it was 124 hours (median 56 minutes, slowest tenth over 369).

**Verification inside those stages:** a Builder chat spends a median of 7.6 minutes running checks and a Reviewer chat 7.0, with the slowest tenth over 21 and 18. For a Reviewer that is a large part of the review.

**Deploys** run after a ticket is done, so they are not in the table. Since 12-18, 26 succeeded and 17 failed, with a median of 28 minutes.

**The deploy-hold row is slightly high.** In 2 of the 16 holds checked, 1.1 hours together, the Builder kept working through the hold.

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

| Work                                                 | Expected effect                                                                                                                              |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Solla typechecks the touched packages at hand-in     | Prevents up to 6 to 9 of 46 failed rounds. At about 24 minutes each, that is 2.4 to 3.6 of 197 hours.                                        |
| A failed deploy no longer stops work already running | Up to 15.3 of 197 hours, and 14.2 of the last 95. The owner decides first, because it changes a documented rule.                             |
| Long waits on providers other than Claude            | Not known. Each provider has its own limit and none has been measured.                                                                       |
| A shorter reply when a chat reads the board          | One read returned about 2.9 million characters. 13 of 72 ticket chats did one, and 5 of those went on to file an item. Small effect on time. |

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
| Fewer Git calls in a release with nothing to merge     | Not done. Release has a median of under a minute.                         |

## For the owner to decide

The board ran two agents at once, target grade A+, up to 10 rounds, Fast mode off and an Advisor at extra-high effort.

1. **Agents at once: the biggest lever on waiting.** Recommended: try 3 for a few days, if the computer has memory to spare. Usage per ticket stays about the same but is spent sooner. More tickets will change the same files, so expect more merge work, and heavy checks will compete for memory. Go back to 2 if the computer starts swapping or merge fixes climb.
2. **Advisor effort: worth a trial at high instead of extra-high.** It takes 13% of the time. Don't turn it off on this evidence: from 12-13 to 12-17, 13 of 20 items with advice passed the first round, against 25 of 63 without. The items were not matched, so that does not prove the advice was the cause.
3. **Target grade: keep A+.** Failures were real defects, and only 5 of 46 rounds were as close as an A or A-. Lowering it would save little time and let some of those defects through.
4. **Fast mode: keep it off for the board.** It skips the Builder's tests, which is where easy failures are caught. Turn it on for single low-risk items, such as copy changes.
5. **Failed deploys: let running work finish.** Hold only new starts, merges and deploys. This is one of the items filed above, and it waits for a decision.
