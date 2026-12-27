# Vibe worktree storage check

The server serializes checkout admission, Git worktree creation and retirement across boards. This limit applies within one server process. Independent servers, external builds and worker commands can write concurrently. These checks cannot enforce a filesystem quota.

The default reserve is 5 GiB. Set `T3CODE_VIBE_MIN_FREE_DISK_BYTES` in the server environment to override it. Zero disables the space check. Vibe adds 256 MiB of working space and estimates the checkout from Git object sizes rounded to 4 KiB blocks. Each submodule gets a 1 GiB allowance. If Git cannot supply a bounded listing, Vibe allows 1 GiB for the checkout estimate. Large filters, submodules or generated files can exceed these allowances.

A checkout that passes its check is promised its estimate plus the 256 MiB until it is written (`apps/server/src/vibe/spacePromises.ts`). Worktrees and `vibe_verification` runs share this list, which is kept in memory per drive, by device number. Checks add up what other checkouts have not written yet and count it as used. When only that keeps a checkout from fitting, the folders still being written are measured first, for at most five seconds and once every ten seconds each. A sandboxed run that was refused for any lack of room also measures them once before its second try. A run holds its promise only while its checkout is written, not while its command runs, and neither side waits for the other's lock. A reserve of zero disables the check, so such a checkout is promised nothing. Volumes that share one APFS container count as separate drives.

While items wait, the scheduler repeats this estimate on every pass but asks Git for the branch's tree again only when a file Git resolves the name from has changed (`apps/server/src/vibe/vibeRefStamp.ts`). It asks on every pass, as before, when it cannot be sure: the project folder is below the top of its repository, the ref points to another ref, or `packed-refs` changed less than two seconds ago. A name Git could not resolve is asked about again after a minute. Retry and new Builder checkouts always ask Git.

Each scheduler pass probes existing builder workspaces, including folder projects. Once a prompt has been dispatched, crossing below 60% of the reserve (3 GiB by default) puts the item in low-disk attention and queues durable provider interrupts in the same transaction. A failed probe blocks new starts and retries but leaves running builders alone. Recovery waits for the full reserve, a running board and settled interrupts. A merge group that stopped waits instead until its combined checkout fits in a folder it may use, including the backup; if it stops again after that, it is retried once there is 1 GiB more room or after 10 minutes. Review, merge, deploy and independent subprocesses can still consume space. Ignored files may contain private settings or unique work and are preserved.

The background monitor probes the managed volume every 45 seconds. Below 20 GiB it samples dedicated worktrees on that volume. A 512 MiB increase for the same provider, chat and running turn qualifies for a live cleanup request. The monitor rechecks ownership and capacity before delivery. It uses the provider's exact live turn with no queued fallback. It skips shared checkouts, plans, approvals, side chats and non-builder Vibe roles. Sampling stops after a request for that turn while pressure persists. A failed or unsupported steer cannot launch a new turn.

On-demand size checks share two worker slots with the monitor. Each batch covers up to 128 rows and has a 15 second deadline outside the checkout lock. Measurements count allocated bytes on Unix and apparent bytes on Windows. Unfinished or unreadable totals are unknown. These estimates can include shared blocks.

The current advisor ID is cleared when advice ends. To identify an earlier advisor, cleanup checks its side-chat flag, parent worker, project, exact checkout and item-specific advisor ID. A starting or running session or an active turn still blocks removal. Card deletion records those helper IDs alongside review IDs as JSON arrays so later cleanup can check them individually.

## Retention checks

Create a card with **Keep worktree** enabled. Verify that a second card in the same project inherits the choice. Complete and then delete the first card. Confirm that the checkout remains through a maintenance pass and that its Storage row still offers the switch. Disable it and check that a finished checkout (even with ignored build artifacts or generated tracked edits) is removed automatically. Repeat with a sensitive local file (such as `.env`) or a post-ship unmerged commit to check that it stays protected for inspection. A project reset must restore the environment default without changing existing cards.

## Repeated checkout measurement, 2026-12-12

Measured on macOS with the scheduler test harness, real Git and a disposable repository. Only the scheduler's available-space reading was simulated. No host volume was filled to run this test.

| Six items, four dirty leftovers                  | Before |   After |
| ------------------------------------------------ | -----: | ------: |
| Checkouts per wave                               |      6 | 2, 2, 2 |
| Peak additional allocated KiB at wave boundaries | 49,608 |  16,536 |
| Git commands issued by the harness and scheduler |    250 |      95 |
| Git status invocations                           |     54 |      12 |
| Git Trace2 index lstat counts                    | 30,780 |   9,234 |
| Additional allocated KiB after retirement        |      0 |       0 |

Tracked files accounted for 8 MiB of roughly 8.1 MiB per checkout. The previous maintenance pass repeatedly checked four dirty orphans during pruning and inspection after each retirement. Skipping these 48 status calls removed 24,624 file checks. The count includes additional safety checks during retirement. Trace2 measures metadata operations, not physical disk throughput.

### Reproduce the workload

1. Use the real Git fixture in `VibeScheduler.test-fixture.ts` with a private temporary directory for the repository, managed worktrees, server state and temp files. Commit one small text file and 512 files of 16 KiB each. Leave four linked worktrees with an untracked file each under the managed repository bucket.
2. Record the fixture's initial `du -sk` and real free bytes from `statfs` using `bavail * bsize`. Set the board limit to six. Simulate 5 GiB plus 276 MiB available to the scheduler, subtracting the fixture's growth at every probe. Keep real capacity readings separate. Start Git Trace2 event logging outside the fixture.
3. Queue six items. Enable automatic dequeue and drain the scheduler. In each working checkout write a 1 MiB temporary file, run Git status and remove that file. Record allocation and real free bytes. Return each working item to the queue, delete the item and run maintenance after each deletion. Measure again. Repeat until all six have run.
4. Sum Trace2 data values for keys containing `lstat`. Check the four dirty worktrees survived and remove only the disposable fixture.

In the final run the real volume reported 8,033,628,160 bytes available before the last retirement wave and 8,050,520,064 afterward, a gain of 16,891,904 bytes. Other processes shared the volume. Use the actual free-space reading for admission because directory sizes cannot establish recovered capacity.
