# The work log

While an agent works, the chat lists what it does: commands it runs, files it reads and changes,
searches, and calls to Solla's own tools. When the turn ends, those rows fold under a single
**Worked for** line that you can open again.

Several turns in a row that each left only a **Worked for** line, with no reply or message between
them, are shown as one line with their time added up. Opening it reveals all of those turns under
that single header, and closing it folds them back together. A line that says how a turn ended, such
as **You stopped after 2m**, stays on its own. The rows carry no "Work Log" heading: each one says
what it is.

## Reading a tool's output

Click a row to open it. The row shows the command or call and what came back. Under the output:

- **Copy output** copies everything shown.
- **Open full output** opens the same text in a large window, for output too long to read in the
  row.

The row holds as much of the output as Solla stored for it, up to about 16,000 characters. A
provider that cut a long output itself is shown as that provider reported it.

## Commands that are still running

Antigravity reports a command's output only when the command ends. For one that runs long enough
for Antigravity to keep a log of it, such as a build, Solla shows the last few lines under the row
while it runs, updated every couple of seconds (every five seconds after the first minute). Colour
codes are removed and a progress line that redraws itself shows only what it last drew. When the
command ends, the row shows its result instead.

This is per chat and stays inside the row; nothing opens over the chat.

## What does not get a row

Some records explain a fold's label and draw no row of their own: **Continuing with your
follow-up**, **Stopping to send your queued message**, and **Queued message removed**. The label
on the folded work, and your own message below it, already say what happened.

## Inline file diffs, Diff panel & built-in file editor

- **Live file change diffs in the work log:** File edit, write, and read rows prioritize the filename ahead of the parent directory so narrow screens keep the file name visible. Edit and write rows show exact line counts (`+N -M`, or `0 changes` when an edit adds or removes no lines) and expand to an inline diff on web, desktop, and mobile — or state explicitly when no lines changed or no diff was recorded. Multi-thousand-line edits switch automatically to a bounded, progressively loaded diff viewer so large changes stay responsive without breaking layout, with a button to jump straight to that file in the right panel.
- **Split right panel (`mod+\`):** Split the right panel to keep two surfaces open at once (side by side by default, or stacked vertically — for example, a live diff or file editor alongside the in-app browser or terminal).
- **Diff panel tools:** Switch between unified and split views with inline word-level diffs, navigate large diffs with the collapsible file list rail, search inside the diff with `⌘F` / `Ctrl+F`, open any changed file in the built-in editor, or discard changes to an individual file after confirmation.
- **Built-in file editor & explorer:** Browse the workspace file tree from the left explorer rail and create, rename, or delete files and folders (protected `.git` internals cannot be mutated). Editing a file autosaves after a brief pause (and flushes pending edits when switching or closing), shows a live save status indicator (**Unsaved** with explicit `⌘S` / `Ctrl+S` save, **Saving…**, **Saved**, **Conflict**, or **Save failed** with **Retry**), detects external edits on disk with **Reload from disk** or **Overwrite disk**, and supports in-file **Find (`⌘F`)** and **Replace (`⌘⌥F` / `Ctrl+H`)**.

## Antigravity rows

Antigravity names its tools differently from other providers. Solla shows them the way it shows
everyone else's:

| Antigravity tool                          | Row                                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------------ |
| `run_command`                             | **Run command**, with the command line                                               |
| `read_file`, `view_file`                  | **Read file**, with the path (or **Read image** with an inline preview for pictures) |
| `edit_file`, `write_file`                 | **Edit file** / **Write file**, filename first with `+N -M` and expandable diff      |
| `grep_search`, `find_by_name`, `list_dir` | **Search files** / **Find files** / **List folder**                                  |
| `manage_task`                             | **Check**, **Stop** or **List background tasks**                                     |
| `call_mcp_tool`                           | The server and tool, such as **github · list_issues**                                |

A command's output is shown without Antigravity's report lines (`Created At`, `Command exited with
code 0.`, `Command output:`), and a command that exits with a non-zero code is marked failed.

Antigravity connects to Solla's own tools (the browser, other chats, artifacts) directly. A call
appears as the tool that was called, for example **t3-code · preview_open**, with the tool's reply,
and browser actions get the same headings as with other providers. Antigravity doesn't ask for
permission to call one of these tools. Solla still asks before a consequential action, such as
sending a message.

If your version of Antigravity can't connect, or the connection fails, it runs a small helper from
its shell instead, and may then ask for permission to run it. A command that makes one such call
gets the same row. That holds when the call follows a `cd` into the project, and when Antigravity
pipes the reply through a filter, in which case the row shows what the filter printed. A script that
does several things, or makes several calls, stays a **Run command** row.

Rows recorded before 0.1.922 are cleaned up the same way when a current client draws them.
