# Provider background tasks

The background-tasks chip at the top right of the composer counts work the provider has started and still owns: running tasks while any run, then failed or silent ones that still need a look. Select it to see every task. Shell commands show their status without agent token or tool-use counters. Agent tasks retain provider-reported usage.

A running subagent shows its current step, such as "Running Check typecheck output" or "Reading src/viewport.ts", on its row in the chat and in the chip. This includes a subagent started by a Claude skill such as `/code-review`. Claude Code sends no progress for those, so Solla Code reports each of their tool calls itself. Their rows show a step count but no token count, because only Claude Code knows it.

A subagent's tokens count only on its own row. They never move the chat's context meter, which measures the main conversation that the provider compacts. Before version 0.1.740, Claude wrote each subagent's running total into the meter, which often pinned it at 100% while the chat had plenty of room. The meter now skips those old readings and shows the chat's last real one.

A thread whose tasks are still running reads as **Working** everywhere, even after the turn that started them has ended. This covers the sidebar, the status pill, and the thread lists agents read: the orchestrator's `list_threads` and `thread_collaboration`'s related chats. The conversation keeps a working row such as **3 background tasks running…** in place of the finished turn's silence. A task stops counting once its provider session ends or once it has gone 30 minutes without reporting, the same window after which the task list marks a row as having had no updates. Background shell commands report nothing until they finish, so one that runs longer than 30 minutes stops counting before it ends. A thread that leaves a dev server or another long-lived command running in the background reads as working for up to 30 minutes after it starts.

## After Solla Code restarts

The provider session that ran a task ends with Solla Code, but a command it started can live on, most often after a crash. When the server starts again it checks each task the previous run left open and adds one message to the chat that lists them:

- **Still running** gives the process number. The task stays in the list, without a Stop button: no session owns it any more, and Solla Code doesn't end processes it can't be sure of. End it yourself on that computer, or ask the agent to. Solla Code looks again every five minutes and closes the task once its process has gone.
- **No longer running** means the process has gone. The task is marked **Stopped** with "Solla Code restarted before this task finished", and its result was not captured. A process that was merely given the same number later is not mistaken for the task, because start times are compared too.
- **Can't be confirmed** means Solla Code didn't know which process ran the task, or couldn't read the list of processes. The task is marked **Stopped** and says so. This is always the case for Muse Code, whose chats share one process.

If the server stopped because Windows gave it no more memory, that message and the tasks it closes [say that too](./vibe.md#when-the-computer-is-low-on-memory).

The agent gets the same list with the next message it is sent. The list itself never starts a turn. As before, a chat whose last reply ended while it was waiting for a task is resumed after a restart, and that message carries the list. A task that is still running can keep the chat marked **Working** for up to 30 minutes after the restart, but not while the chat's session is stopped, which is how quitting usually leaves it.

Solla Code keeps the process numbers and start times of open tasks for this, never their command lines. Vibe chats follow the board's [own rules](vibe.md) for jobs left behind, so their tasks are closed and no message is added.

## Monitors, status updates and cleanup

Claude log monitors are labeled **Monitor · Watching**. A monitor can keep watching after the command that writes its log has finished, and after Claude answers. Incoming monitor events update its status summary and activity clock while watching. It finishes when its source ends, its timeout expires, or it is stopped. When a Claude turn finishes with `AGENT_STOP` (outside housekeeping checks such as browser tab cleanup), Solla Code stops any remaining open Claude monitors on that thread so finished chats do not stay marked working. Use a monitor's Stop control to end a watch you no longer need earlier.

Claude completed, failed, killed, and stopped status updates — along with `end_time` patches, live-roster reconciliation (`background_tasks_changed`), `TaskStop` completions, and monitor expiry notices — settle the row immediately, even if the separate final notification arrives later or is dropped. Final notifications can still supply the result summary. Completed and stopped tasks leave the list as soon as they finish; the conversation keeps the record. Before 0.1.752 they stayed for ten minutes. Failed tasks stay for an hour so a failure is not missed, and **Clear** or the row's dismiss button removes them sooner.

Idle-session cleanup keeps Claude alive while it owns background commands, monitors, or agent tasks, including when those tasks wake Claude between foreground turns. The inactivity clock also accounts for native provider output.

Recent task lifecycle records are included separately from the normal conversation activity window, so reopening a busy thread or side chat still shows task status. If the provider session ends, interrupted commands are marked stopped and leave the list with it, rather than lingering as running. Only a task that [outlived a restart](#after-solla-code-restarts) stays.

Switching providers closes the outgoing provider session, including its background tasks, before starting the replacement. Claude's idle event reader is released during shutdown so it cannot hold the switch open. If a provider fails to acknowledge Stop, the thread still leaves the working state and reports the shutdown failure.
