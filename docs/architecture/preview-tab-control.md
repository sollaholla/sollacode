# Preview tab control

Each preview tab records who may act on it. The state is the server's and lives on the tab's
`PreviewSessionSnapshot`; every client renders it, and the automation broker enforces it.

## State

| Field                 | Meaning                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------ |
| `controller`          | absent: no agent has acted on the tab. `"agent"`: an agent drives it. `"user"`: the person does. |
| `userControlUntil`    | while `"user"`: when the person's hold lapses unless they touch the page again.                  |
| `lastAgentActivityAt` | last agent call on the tab. Separates a live agent from an abandoned tab.                        |

`controller` and `userControlUntil` are live and never persisted: after a restart no tab is covered,
and the next agent action claims it again. `lastAgentActivityAt` is persisted with the tab.

Restored tabs on a loopback address whose port refuses a TCP connect are dropped from the store as
the `PreviewManager` starts, before any client lists them
([deadLocalTabs.ts](../../apps/server/src/preview/deadLocalTabs.ts)). Only a definite refusal on
every address the page could use (both families for `localhost`) drops a tab.

The rules are pure functions in
[previewControl.ts](../../apps/server/src/preview/previewControl.ts), applied by the
[PreviewManager](../../apps/server/src/preview/Manager.ts) under its mutation lock.

## Transitions

- **Agent page action** (`PREVIEW_AGENT_CONTROL_OPERATIONS` in
  [previewAutomation.ts](../../packages/contracts/src/previewAutomation.ts): open, navigate,
  click, drag, type, press, scroll, evaluate, upload, selectOption, credentialFill, resize,
  setColorScheme, close, contextMenu) claims the tab for the agent through
  `PreviewManager.noteAgentActivity({ take: true })`, unless the person holds it. Observation
  (status, snapshot, waitFor, waitForDownload, credentialList, recording) only stamps
  `lastAgentActivityAt` and never claims or is refused. `evaluate` counts as a page action because
  a script can click and type.
- **Take over**: `preview.reportActivity({ requestControl: "user" })` from a client's cover, or a
  remote viewer's page input through the broker (`providerInstanceId: "mobileBrowser"`). Sets
  `controller: "user"` and a 30-second hold.
- **Page input** (`reportActivity({ pageInput: true })`) restarts the hold while the person holds
  the tab. On an agent's tab it changes nothing: input that leaks past the cover must not hand the
  tab over.
- **Give back**: `reportActivity({ requestControl: "agent" })`.
- **Lapse**: a one-second tick in [Expiry.ts](../../apps/server/src/preview/Expiry.ts) calls
  `lapseIdleControl()`, a lock-free scan that only takes the lock when a transition is due.
  Agent control expires after 30 minutes from the latest agent activity or explicit hand-back.
  This removes the cover independently of whether ordinary idle expiry closes the tab.
  A person's hold returns to an agent active within the 30-minute idle window. Otherwise the
  hold is cleared and the tab stays the person's. A tab with `attentionRequired` keeps the
  person's hold.
- **Release**: [ControlRelease.ts](../../apps/server/src/preview/ControlRelease.ts) checks every
  two seconds, only while some tab has a controller, whether the chat that took the tab is working
  (`isThreadWorking`, the sidebar's rule: a turn in flight, queued or scheduled work, live
  background tasks). The broker passes the calling chat as `agentThreadId`, and a claim records it
  as the live `controllerThreadId`; a side chat browsing in its main chat's tabs is recorded as
  itself. A tab without one (claimed before this existed, or whose chat is gone) waits for the
  owning chat and all its side chats, as before. Once the controlling chat has been stopped for
  four seconds, `PreviewManager.releaseAgentControl` clears `controller`, `controllerThreadId` and
  `userControlUntil` on those tabs, so a finished agent keeps no cover and the person has no hold
  to give back to it. A busy side chat that never touched a tab no longer keeps it covered. The
  settle time bridges the moment between one Agent-mode turn ending and the next being queued.
- **Notices**: [ControlNotices.ts](../../apps/server/src/preview/ControlNotices.ts) follows each
  tab's controller on the `navigated` events. When the person takes a tab from an agent chat that is
  working, that chat (the `controllerThreadId`) gets a message saying so, with the tab's title and
  id, and that it should wait rather than redo the work in a new tab. When the tab comes back
  (Give back, or the hold lapsing to an agent still active on it), the same chat gets a second
  message telling it to carry on there, which starts a turn if it had stopped. A chat that was not
  working when the tab was taken is told nothing, so finished agents are never woken. While a
  hand-back notice is pending, the release above skips the person-held tab, so Give back still
  reaches that chat. Both messages use the `tab-control-taken:` and `tab-control-returned:` id
  prefixes, which clients fold into chips (`automaticMessageChip`).

Clients hear about a transition through a `navigated` event carrying the snapshot. Extending a hold
publishes nothing.

## Enforcement

- [PreviewAutomationBroker.ts](../../apps/server/src/mcp/PreviewAutomationBroker.ts) checks a page
  action against the target tab before queueing it and fails with
  `PreviewAutomationUserInControlError`. An agent's refused or takeover-stopped action first
  waits, up to `PREVIEW_USER_CONTROL_WAIT_MS` (40 s) and inside the request budget, for the tab's
  hold to end, watching the manager's events, and then fails with `controlReturned` set to what it
  found. Nothing is retried for the agent, since the person may have changed the page. The message
  tells the model to keep waiting and carry on in that same tab, not to redo the work in a new tab,
  and not to give up, end its turn or reply `AGENT_STOP` while the person has the tab (new tabs for
  other work stay allowed). Without the wait, an instant refusal read as a dead end, and agents
  opened a new tab or stopped. Side chats are checked against their parent's tabs, where they browse.
  `preview_status` results are stamped with `controller` and `userControlUntil` per tab and for
  the selected tab, alongside `heldBy`.
- A request that names no tab is resolved by the desktop renderer, so
  [PreviewAutomationHosts.tsx](../../apps/web/src/components/preview/PreviewAutomationHosts.tsx)
  refuses it there with the same error; an implicit `preview_open` opens a new tab instead of
  reusing a held one.
- The desktop renderer relays each hosted tab's controller to the main process with
  `preview.setTabController`. A takeover bumps the tab's control epoch (interrupting a running
  command) and fails any input action admitted before it that is still queued or held by the
  typing deferral; the broker reports that as the takeover error too. Agent control returns
  keyboard focus intent to the app, so keys the person types do not reach the covered page.
- Clients cover the page while `controller` is `"agent"`: web and desktop in
  [PreviewTabControl.tsx](../../apps/web/src/components/preview/PreviewTabControl.tsx), the native
  app in its browser screen. Shared labels and checks are in
  [tabControl.ts](../../packages/client-runtime/src/preview/tabControl.ts).

The parent/side-chat `heldBy` marks are unchanged and independent: they say which agent session in
a group is working in a tab, while `controller` says whether agents may act on it at all.

## Inputs that keep the hold

On desktop the guest stamps `lastInteractionAt` on clicks and keys and, at most once a second, on
wheel and pointer moves. The renderer reports it with `pageInput` at most every five seconds,
well inside the 30-second hold. Remote viewers' gestures arrive as broker requests and count
directly.
