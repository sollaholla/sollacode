# Local servers

A new browser tab with no page open lists the servers listening on the computer the thread runs on.
Select one to open it in that tab.

## Names

Since 0.1.869 each row says what the server is, not just which program runs it. The name comes from
its command line, so `node node_modules/.bin/vite` reads **Vite**, `python -m http.server` reads
**Python file server**, and `node scripts/serve.mjs` reads **serve**. Under the name are the port,
the project folder the server runs from, and the program. The last line shows the command itself.
Anything in it that looks like a token or password is masked before it leaves the computer.

## Which chat started it

Since 0.1.870 a row also says which chat started the server: "Started by" and the chat's title, or
"Started in a terminal in" for one run in a Solla terminal. Solla gives each agent it launches for a
chat (Claude, Codex, Grok, Kimi, Cursor, OpenCode, Deep Code and Antigravity) a `SOLLA_THREAD_ID`
environment variable, and every server the agent starts inherits it, even after the agent's shell
has exited. Muse runs one shared process for all chats, so its servers aren't traced. On Windows
only servers started in a Solla terminal are traced, because Windows doesn't let one program read
another's environment that easily. Servers started before 0.1.870 have no tag.

A chat with servers still running shows a small green globe beside its name in the sidebar. Hover
it to see which ones.

## Agents clean up after themselves

Every agent is told that servers it starts keep running after its turn, and to stop the ones it
started that nobody needs before it finishes. When it leaves one running on purpose, it should say
which and on which port.

When you archive a chat that still has servers running, Solla asks whether to stop them, or leave
them running if you still use them. Clearing all settled chats at once doesn't ask.

## Stopping a server

The stop button at the end of a row ends that server. Solla asks first. It then asks the process
to quit, and kills it if it is still running a few seconds later. The row disappears once the port
is free.

The host stops only the process you saw: if the server already quit, or another program took the
port in the meantime, nothing is stopped and Solla says so. A server owned by another user or by the
system can't be stopped from here.

Stopping needs terminal access to that computer, the same permission as closing a terminal.

## System and Solla Code ports

Solla Code's own ports, the ones the app needs to run, are hidden. So are the operating system's
own services, such as AirPlay Receiver (ControlCenter) and Handoff on a Mac, or RPC and file sharing
on Windows. Choose **Show system and Solla Code ports** under the list to see them; Solla remembers
the choice. They never get a stop button.
