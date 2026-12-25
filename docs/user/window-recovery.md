# When the desktop window crashes

The desktop app has two parts: the window you see, and the server that runs your chats. If the
window's page crashes or runs out of memory, the server and the chats keep going. Agents need the
window for [the in-app browser](./browser-tab-control.md), so Solla Code brings it back by itself.
Nobody has to be at the computer. This works the same on macOS, Windows and Linux.

## What happens by itself

- **The page crashes, runs out of memory or can't load.** The window reloads after one second. If
  that doesn't help, it tries twice more, after longer waits.
- **The server stops and starts again.** The page normally reconnects without a reload. If it is
  dead, it reloads. If it is alive but hasn't connected after 30 seconds, it reloads too.
- **The window is working again.** Agents can use the browser in it again. The window opens on the
  same chat, and a hidden or minimized window stays that way.

Once a window has been connected for five minutes, it gets all three tries back. Closing the
window, quitting and installing an update never cause a reload.

## When reloading doesn't help

After three failed tries, a message over the window says that it couldn't reload. **Restart Solla
Code** restarts the app and resumes active work. **Keep waiting** closes the message. If you had
put the window away, the message waits until you open it.

Opening the window from the Dock, the tray, the menu bar or the app's icon also starts a new set of
tries. If the server itself isn't running, the message says so, and the window reloads once the
server is back.

## What agents are told

A browser tool that finds no window says what is known: since when the window has been gone, why,
and whether it is being reloaded or needs a person. If the reason isn't known, it says that.

## The log

`desktop-process-events.ndjson`, in the `logs` folder of the app's data folder, records each page
or helper process that was lost, with its reason and exit code, and each automatic reload with its
result. It survives a restart. It holds at most 64 KB, plus one older file of the same size, and
has no page addresses, titles or chat names in it.

A second or third try first ends the stuck page. That shows up as a `main-window-reload` entry with
`endedProcess: true`, followed by a `renderer-gone` entry, and isn't another crash.
