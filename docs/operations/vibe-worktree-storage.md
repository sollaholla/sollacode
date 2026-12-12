# Vibe worktree storage check

The server serializes checkout admission, Git worktree creation and retirement across boards. This limit applies within one server process. Independent servers, external builds and worker commands can write concurrently. The reserve is a preflight check, not a filesystem quota.

The default reserve is 5 GiB. Set `T3CODE_VIBE_MIN_FREE_DISK_BYTES` in the server environment to override it. Zero disables the space check. Vibe adds 256 MiB of working space and estimates the checkout from Git object sizes rounded to 4 KiB blocks. Each submodule gets a 1 GiB allowance. If Git cannot supply a bounded listing, Vibe allows 1 GiB for the checkout estimate. Large filters, submodules or generated files can exceed these allowances.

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

1. Use the real Git fixture in `VibeScheduler.test.ts` with a private temporary directory for the repository, managed worktrees, server state and temp files. Commit one small text file and 512 files of 16 KiB each. Leave four linked worktrees with an untracked file each under the managed repository bucket.
2. Record the fixture's initial `du -sk` and real free bytes from `statfs` using `bavail * bsize`. Set the board limit to six. Simulate 5 GiB plus 276 MiB available to the scheduler, subtracting the fixture's growth at every probe. Keep real capacity readings separate. Start Git Trace2 event logging outside the fixture.
3. Queue six items. Enable automatic dequeue and drain the scheduler. In each working checkout write a 1 MiB temporary file, run Git status and remove that file. Record allocation and real free bytes. Return each working item to the queue, delete the item and run maintenance after each deletion. Measure again. Repeat until all six have run.
4. Sum Trace2 data values for keys containing `lstat`. Check the four dirty worktrees survived and remove only the disposable fixture.

In the final run the real volume reported 8,033,628,160 bytes available before the last retirement wave and 8,050,520,064 afterward, a gain of 16,891,904 bytes. Other processes shared the volume. Use the actual free-space reading for admission because directory sizes cannot establish recovered capacity.
