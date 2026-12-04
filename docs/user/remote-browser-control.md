# Controlling the Desktop Browser from Your Phone

Frame-capture and remote-input errors appear as a small red icon in the browser controls.
Tap it for the full message and **Retry**. The icon disappears after a successful frame capture
or input request; error text no longer covers the page.

Solla Code's collaborative browser renders on the desktop host — that machine owns the tabs,
cookies, and logins. From any other device you can now _see_ those tabs as near-live frames and
_control_ them with touch: taps, scrolling, dragging, and typing are forwarded to the real page
on the desktop.

When the preview says **Agent paused**, the agent is waiting for you to stop typing or clicking.
You can keep using the remote page while it waits.

There are two ways to use it. Both talk to the same desktop host and require the desktop app to
be running with the tab open.

Long addresses shorten within the address field and never cover the Open Link control.
On a remote device, opening a localhost, LAN, private IPv6, or tailnet web link in chat,
terminal output, or a markdown file opens the thread's host preview tab automatically. The
page loads on the environment's network, so the address does not need to be reachable from
your phone. Native mobile chat and markdown file links behave the same way. Public web links
keep opening in your device's browser. If the host preview is unavailable, an error is shown;
the app does not fall back to opening the private address on your device. You can still choose
**Open in system browser** explicitly from a chat link's context menu.

Open Link and the page menu's **Open link on this device** appear only for public web addresses;
localhost, LAN, private IPv6, and tailnet addresses stay inside the host browser. You can still
copy those addresses or open them in another host tab.

## Streaming and compatibility

Compatible desktop hosts and web viewers use video for the visible tab, including phone browsers.
The viewer keeps its current picture until the first decoded video frame arrives. Image size
follows the panel, screen density, and zoom, with a sampling margin for readable text and a
maximum pixel budget. When several video viewers watch a tab, the largest requested size wins.
While you are zoomed in on video, only the part on screen is sent, so it stays sharp and uses less
data; it sharpens a moment after you move, and the whole page returns when you zoom out.

Browsers without the required video APIs and older hosts use changed JPEG regions where possible.
Native mobile uses whole changed JPEG pictures. A native viewer makes the shared JPEG capture use
whole pictures; it does not change the separate video stream used by compatible web viewers.

Slow viewers receive the latest available state rather than replaying every intermediate image.
A busy video or scrolling page can therefore skip frames. Opening another tab, hiding the panel,
or putting the native app in the background releases its subscription. Capture stops when nobody
needs that feed. A video failure restores the JPEG feed while retaining the last valid picture;
older hosts and image capture failures retain the snapshot fallback. Streaming does not change
input approval or download rules.

## Phone Browser (Safari over Tailscale) — no install needed

Open the web app from your phone's browser the way you already do for remote access (see
[Remote Access](./remote-access.md)), then open a thread and its browser panel.

- If an agent already has a browser tab in that thread, you'll see its rendered frame instead of
  the blank pane older builds showed.
- If the panel shows the empty state, enter a URL — it opens as a real tab on the desktop host
  and the frame appears.
- Tapping shows a small blue pulsing dot at the target, matching the agent cursor, once the touch is clearly a tap and not the start of a pinch. It stays while the click is
  queued or travelling to the host, then disappears when the browser confirms the action.
  A failed click leaves a red dot until your next gesture. Scrolling, pinching, or cancelling
  a touch removes the initial tap marker without sending a click. Native mobile uses the same
  feedback, and reduced-motion settings replace the pulse with a steady dot.
- When the page opens a new foreground tab, the viewer follows it if you are still on the
  tab that opened it. Background tabs appear in the tab strip without moving you off the page.
- Browser-tab labels repair stray `Â` characters caused by misencoded middle dots or nonbreaking
  spaces in page titles. This applies on web, desktop, and native mobile; custom tab names stay as entered.
- While an agent drives a tab, its blue cursor is drawn on the frame where it last pointed or
  clicked, and the tab's icon in the panel strip turns into the agent cursor (bright while the
  agent works, dimmed while it waits for you). Updated hosts push changed pictures while the
  panel is visible. Older hosts fall back to refreshing every second while an agent works in
  the tab, or every 2.5 seconds otherwise.
- The agent's cursor glides to each new point instead of jumping there: it sets off quickly,
  slows as it settles on the target, and bows slightly on the way, like a hand moving a mouse. It
  always starts from where it is drawn, so it no longer snaps back to an old spot partway through.
  A drag's points flow on without stopping between them. A glide takes at most 180 ms and finishes
  before the click lands. This applies on web, desktop, and native mobile; reduced-motion settings
  move the cursor at once.
- A finished download shows a **Downloaded** notice with **Show** and a close button. A notice you
  close stays closed when you switch tabs or chats and after a reload; downloading the same file
  again shows a new one. With more than one notice, **Clear all** closes them all.
- In the remote-control viewer, **Full screen** uses native element fullscreen where the browser
  supports it. On iPhone Safari, where arbitrary elements cannot enter true fullscreen, Solla Code
  switches to an immersive app-level overlay instead: the viewer fills the dynamic webpage viewport,
  hides the normal title/footer chrome, and keeps the remote-control, zoom, and exit controls over
  the stream. Safari's own browser chrome may remain visible because iOS does not let the page hide it.
- **Game Control / FPS mode works on touch Safari without Pointer Lock.** iPhone Safari does not
  implement the Pointer Lock API used by desktop mouse-look. Solla Code therefore treats local
  pointer lock as optional on coarse-pointer devices: once the remote game captures its mouse, the
  on-screen movement/look controls remain active and send relative motion directly to the host.

Interacting with the frame uses the same touch vocabulary as the remote-control viewer (see
[Touch actions in remote control](./remote-touch-actions.md)):

| Gesture                                    | What the desktop tab receives                                        |
| ------------------------------------------ | -------------------------------------------------------------------- |
| Tap                                        | A click at that spot                                                 |
| Swipe                                      | Scrolling, in natural touch direction                                |
| Hold still ~0.4s                           | The radial menu: **Scroll**, **Drag**, **Right-click**, **Hold**     |
| Menu → Scroll, then move                   | Scrolling, as a swipe does, while your finger stays down             |
| Menu → Drag, then move                     | A drag from the held spot, dropped where you lift (sliders, maps)    |
| Menu → Right-click                         | The page's right-click menu, drawn on your phone (see below)         |
| Menu → Hold → Left / Right hold            | That button held at the spot until you lift (up to 5 seconds)        |
| Two-finger pinch / pan                     | Zooms and moves the picture only; nothing reaches the page           |
| **Keyboard** button (touch devices)        | Raises your phone's keyboard; letters, Return, and ⌫ go to the page  |
| ⏎ / ⌫ buttons                              | Enter / Backspace key presses                                        |
| Copy button                                | Copies the text selected in the tab (or in its field) to this device |
| Paste button                               | Types this device's clipboard into the tab's focused field           |
| Mouse drag (desktop browsers)              | A drag; use the scroll wheel to scroll                               |
| Right-click (desktop browsers)             | The page's right-click menu, drawn in the viewer                     |
| Keyboard (desktop browsers, frame focused) | Letters, arrows, Enter, Tab, Escape as key presses; paste as text    |

Tap the field on the page first, then type: text goes to whatever the desktop tab has focused.
The keyboard stays up while you tap from field to field. Characters typed while an earlier batch
is still travelling are sent together in the next one, in order with any Return or ⌫ presses.
Predicted words and pastes go as typed. Keyboards that build a word before committing it, like
Android's Gboard or a Japanese input method, send the word when it is finished; until then ⌫ edits
that word on your phone rather than the page.

Drag and Hold are sent whole when your finger lifts. Updated hosts push the resulting picture;
older hosts show it in the next requested frame. The gesture itself is still sent when it ends.

Scrolling turns a mouse wheel on the desktop tab at the spot where your finger first touched, so
whatever sits under it scrolls: a chat list, a sidebar, or a document pane scrolls on its own, the
way it would under a desktop mouse, even when the page itself does not scroll. The mouse wheel in a
desktop browser's viewer works the same way, at the pointer.

A Right hold never opens a menu on the desktop screen. If the page would show its right-click menu
after the hold, that menu is dismissed; use **Right-click** to see and use it.

**Dropdowns.** A page's dropdowns open their list inside the page, on the desktop and in every
viewer alike, so nothing pops up on the desktop screen outside the preview. The dropdown itself looks
just as the page styled it. Date and color pickers still open in their own small window on the
desktop.

**The page menu.** A right-click on the desktop tab would open its menu on the desktop screen,
where you can't see it. Instead, the viewer shows a menu for what you right-clicked:

- a link — open it in a new desktop tab, open it on this device, or copy its address;
- an image, video, or audio — open it in a new desktop tab or copy its address;
- selected text — copy it, or search the web for it in a new desktop tab;
- a text field — undo, redo, cut, copy, paste, and select all, as the page allows;
- anywhere else — back, forward, reload, and copy the page address.

Copy and paste use **your device's** clipboard, never the desktop's. Paste asks your browser for
the clipboard; where it refuses (common over plain HTTP), open the keyboard and paste from it.
The control strip's Copy and Paste buttons do the same without the menu: Copy takes whatever is
selected in the page, or in its focused text field. A password field gives nothing, and nothing
selected leaves your clipboard as it was. Where the browser copies only on a tap of its own, the
notice that follows has a Copy button. Both are off while an agent controls the tab.
Only web links are opened; a script link can be copied but not run. If the page draws its own
right-click menu, that menu appears in the next frame and you tap it like anything else.

The snapshot fallback refreshes about every 2.5 seconds, plus immediately after each input you send. Taps in
the black letterbox bars around the frame are ignored rather than mapped to a page edge.
Inputs are delivered in gesture order, even over a slow relay, and changing tabs immediately starts
a fresh input lane and drops keyboard text not yet sent. Older captures are discarded when a newer
capture finishes first. A failed follow-up frame capture does not rewrite a successful key delivery
as an input failure. Text is inserted atomically into the focused page field, preserving Unicode
and normalizing line breaks for Chromium without borrowing the desktop's keyboard focus.

OAuth and other real popup windows become the active remote frame until they close, then the frame
returns to the opener. A sign-in window stays live in the background like the tab that opened it.
When it opens while Solla Code is behind another app, or while its window is minimized, it comes to
the front of the Mac's screen without taking focus. Each time a phone or agent reads it, it is
uncovered again if something has covered it since. macOS draws nothing for a covered window, so
before this a sign-in started from a phone could sit white on the Mac while the phone showed no
change. A held download appears as an approval card with Allow once, Allow always,
and Deny actions on both mobile surfaces.

A download waiting for your answer counts as an approval: the chat shows **Pending Approval** in the
sidebar on web and desktop, a push notification reaches your devices, and when the chat belongs to
an agent (or is the orchestrator's) and agents may call you, it rings you like any other approval.
All of it stops once nothing is held. A burst of downloads is one notice, updated with the count,
and one ring. At most 20 downloads are held at a time: past that, a new unapproved download is
cancelled before it transfers, so a page or an agent starting downloads in a loop cannot fill the
disk with files nobody has looked at. The phone app's chat list does not show the status yet.

## Hearing the tab

When a page in the tab you are viewing plays sound, your phone plays it too. A speaker button in
the control strip under the frame turns tab sound on or off for that device, and the choice is
remembered. Browsers only let sound start after a tap, so the first tap on the page (pressing
play on a video, say) is what lets it through. If the tab is already making sound, the speaker
reads **Tap to hear** until you tap. On an iPhone, tab sound plays even with the silent switch on.

Sound is only sent while it is worth hearing. Your device listens only while sound is on, the
tab is the one on screen, and the page is in the foreground. The desktop sends audio only while
someone is listening and the page is actually making sound. It stops about two seconds after the
page goes quiet. A playing tab costs roughly 12 KB/s; a quiet or unwatched one costs nothing.
The sound is Opus-encoded and arrives about a fifth of a second behind the desktop.

While a remote device listens, the desktop keeps playing the tab's sound as well. Listening needs
Safari 26 or later on iPhone and iPad, or a current Chrome, Edge, or Firefox. On an older browser
the speaker button is greyed out and says so. The native mobile app does not play tab sound yet.

## Keyboard focus on the desktop

Clicking inside a desktop browser tab gives that tab your next keystroke, including fields inside
embedded frames. This holds for clicks made through Remote Control too: the panel briefly
flickering out of focus as the page takes the keyboard does not hand your typing back to the
composer. When the browser panel is really hidden, the keyboard returns to the app about a second
after your last click. Merely hovering does not move keyboard focus. An agent selecting a page field
does not transfer your typing away from the composer; only your own click chooses that surface.
Long text edits stay inside the target page without borrowing the composer’s native keyboard
focus. New human input cancels pending input commands immediately. A text edit already running
finishes atomically inside that page, so no remaining characters can spill into your composer.
Browser zoom is accounted for when matching agent clicks, so zoomed pages do not falsely report
that an agent was interrupted by human input.

Opening an agent browser tab returns its tab ID once the browser is available, even while the
page is navigating. Optional viewport and page diagnostics have short deadlines; a slow page
does not need to finish those checks before the open result can return. Known human-verification
gates remain in effect.

## Agent control and taking over

A tab an agent is driving is covered on every device: taps, scrolls and typing are held back,
and the frame shows **Agent controlling · Tap to take over**. Tap once to take the tab; the cover
goes away and **You're in control** appears with **Give back**. Control returns to the agent 30
seconds after your last input on the page if the agent is still working there. See
[Who controls a browser tab](./browser-tab-control.md).

## Native Mobile App

The **Browser** screen (safari icon in a thread's header, or the Browser button on an agent —
enabled once the agent has a thread) shows the same frames with the same touch controls: tap to
click, swipe to scroll, hold-then-move to drag, and a typing row with Copy/Paste and
Enter/Backspace/Tab/Esc.
"New tab" opens a tab on the desktop host. The agent's cursor is drawn on the frame, and a tab an
agent is working in carries the agent cursor icon on its tab chip. The app needs a build containing this feature; it is
a pure JavaScript change, so an over-the-air update or Metro reload is enough.

## How It Works (and What It Never Touches)

- Video comes from the desktop's rendered tab through an authenticated media channel. JPEG
  streaming uses `preview.remoteFrames`, with `preview.remoteSnapshot` as its fallback. Each path
  captures the host tab, so Tailscale connections keep the desktop's cookies and signed-in state.
- While a page is loading or its frame is unavailable, the viewer freezes the last valid
  page picture and resumes automatically when a new frame arrives, without flickering to black.
  Before the first valid frame, it shows a waiting state. Capture stays on the tab's own surface;
  it never falls back to a screenshot of the Solla window.
- Input goes through a `preview.remoteInput` RPC that forwards your gesture into the same
  per-tab, serialized automation operations agents use (`click`, `scroll`, `type`, `press`,
  `drag`, and `contextMenu`, which right-clicks and hands back what was under the pointer instead
  of opening the desktop's native menu). The Copy button's `readSelection` runs a fixed
  server-side expression through `evaluate` and returns `selectionText`. Your phone sends coordinates as fractions of the frame; the server converts them
  against the host's measured viewport at dispatch time, so window resizes can't skew a tap.
- Tap feedback is local and independent of frame polling. Preview markers retire when
  `preview.remoteInput` completes. Full remote control opts pointer-down events into receipts
  with `acknowledge`; the desktop sends `remoteControl.hostAcknowledgeInput` after the native
  helper responds. The broker forwards the matching session/sequence as `input-acknowledged`.
  A `copy-selection` input asks for a receipt too, which carries the copied `clipboardText`.
  Enqueueing input alone never clears the marker, and blocked or failed injection is reported
  as unapplied. Keyboard and pointer-motion traffic do not request receipts.
- The desktop always keeps rendering its own guest. Remote viewers are only viewers plus input
  senders — nothing about host selection, rendering, or navigation semantics changes when a
  remote device connects.
- Sound uses `preview.tabAudioWatch` (viewers) and `preview.tabAudioPublish` (the desktop). The
  server counts listeners per tab and tells the desktop's browser host which tabs have any; the
  desktop captures a tab (Chromium tab capture) only while it is both listened to and audible,
  encodes Opus with WebCodecs, and publishes 100 ms batches. Viewers decode with WebCodecs and
  play on a Web Audio clock that drops a backlog rather than falling behind.

## Saved passwords and PINs for agents

Manage logins, PINs, and codes in **Settings → Accounts**. Each entry has a type, a label, a
website, and its secret. A **Password** entry can also carry a username or email; a **PIN or code**
entry has none. Add, edit, and delete entries there; deleting asks for confirmation first. The
secret field is write-only: editing an entry starts it blank, and leaving it blank keeps the saved
secret, because the app never shows it again. Changing an entry's type keeps its secret, so a PIN
saved as a password before version 0.1.649 can be switched without retyping it. The preview's
**More > Save password or PIN…** menu opens the same editor with the tab's website already filled
in, and **Saved passwords and PINs** in the command palette opens the tab.

Solla Code normalizes the saved website to an exact origin and accepts HTTPS sites (plus localhost
for development); a bare host such as `github.com` is read as HTTPS. The operating system encrypts
the password before an atomic, owner-only vault file is written, and saving is refused when that
encryption is unavailable.

An agent first calls `preview_credentials`, which returns matching labels, usernames, types
(`password` or `code`), and opaque IDs for the active tab's exact origin. It types the username itself with `preview_type`, then calls
`preview_fill_credential` with an ID and the password field's target. Electron checks the live tab
origin again, decrypts in the main process, and sends the password directly into the selected page
document. The secret is absent from the tool arguments and result, server and WebSocket traffic,
activity receipts, and logs. Agents are told to try a saved entry before asking you to sign in or
enter a PIN, and never to ask for a password, PIN, or code in chat.

A saved password only goes into a password field (`<input type="password">`); any other target is
refused before anything is typed, so a password can't land in a plain text box where the agent would
read it back. A PIN or code may also go into a single-line text, tel, number, or search box, because
many sites ask for one there. Anything else, such as a textarea or a button, is refused. A PIN in a
plain text box shows on the page, so it can appear in the screenshot a snapshot takes. Page snapshots
never include a password field's value, and once a secret has been filled into a tab, that tab's
snapshots, `preview_evaluate` results, and status reads show it as `••••••••` wherever it appears,
including percent-encoded in a URL. For a short PIN that also masks matching digits elsewhere on the
page. Closing the tab forgets it.

Payment and PIN forms are often embedded in an iframe. Filling and `preview_type` reach fields inside
frames from the same site as the page: by the field's own selector, by Playwright's frame locator
form (`iframe#pay >> internal:control=enter-frame >> #pin`), or by coordinates. A frame from another
site can't be read or edited, so the agent is told it can't fill there and asks you to enter the
secret on the page.

Saved passwords and PINs live in the desktop app on the environment's own machine, because that is where
agents' browser tabs run. The Credentials tab is in every client: the desktop app, the web app in
another browser or on a phone, and the mobile app (**Settings → Accounts**, one list per
connected environment). A client that is not that desktop app sends its changes through the server
to it, so the desktop app must be open there; if it is closed or asleep, the tab says the passwords
could not be loaded and offers **Try again** rather than showing an empty list. A new password
crosses the connection once, on its way in, and the server does not store, log, or return it.
Remote clients get the same labels, usernames, and websites the desktop shows, and nothing more.
Only the desktop app signed in on that machine can answer these requests; another device cannot pose
as the vault.

On a matching password page, **Fill** is available on the desktop and in the remote preview.
If an agent controls the tab, take over first. For Google Accounts, you choose the login and submit
it yourself. The desktop fills the password in the page, and the remote device receives only a
masked account hint and a one-time choice. The form stays open after filling so you can review it
and continue.

## Limitations

- **Fallback feeds can skip motion.** Native mobile and browsers without video support use images;
  the oldest snapshot fallback refreshes about every 2.5 seconds and after input.
- **The desktop app must be running** with the environment reachable; there is no host without it.
- Remote input is treated as automation on the desktop side, so it does not pause an agent
  driving the same tab the way physical input at the desktop does.
- DevTools and CAPTCHA/human-verification challenges stay under the desktop host's enforcement.

## Responsive dimensions and sign-in windows

Responsive width and height describe the page's CSS viewport. The page scales down to
fit the panel, and its resize handles stay aligned with its visible edges even when
Solla Code's application zoom is changed. Press Enter after editing a dimension, or
move focus outside the device toolbar, to apply it.

Google sign-in uses the site's popup flow in the desktop preview. The desktop engine
currently lacks the browser-mediated FedCM account dialog, so previews disable that
unsupported API and allow sign-in libraries to use their popup fallback. Account
selection and any verification still happen on the provider's own sign-in page.

### Passkeys

The browser panel can use passkeys that Solla Code holds, one site at a time. It cannot use passkeys
stored in iCloud Keychain, Google Password Manager, or on your phone: macOS only lets browsers Apple
has approved reach iCloud Keychain, and using a phone needs a QR code and Bluetooth that the desktop
engine doesn't have.

Google's sign-in window therefore opens without passkey support. Google otherwise offers your account's
passkey first and stops at "Something went wrong. Make sure Bluetooth is on". Without passkey support
it asks for your password, or another method, straight away. This applies to the window a site opens
for "Sign in with Google". If you open accounts.google.com in a tab yourself and it offers a passkey,
choose **Try another way**.

To set one up, choose **Use passkeys on this site** from the tab's **⋯** menu, or add the site under
**Settings → Accounts → Passkeys**. Then sign in another way and add a new passkey in the site's
security settings, as you would on a new device. An agent that meets a passkey prompt asks with a
card that does the same. From then on the site's passkey option works in every project's and agent's
browser on this computer, for you and your agents, with no prompt of its own.

- **Kept where.** The private key is encrypted with your computer's keychain and stays in the desktop
  app. No client, agent, or log receives it. It doesn't sync, so it works on this computer only.
- **Removing.** Turning a site off keeps its passkeys for if you turn it back on. **Remove** deletes one
  for good, so keep another way to sign in to that site.
- **Interactive approval.** Turn on **Ask before using Solla passkeys** in **Settings → Connections**
  (or **Settings → Accounts → Passkeys**) to pause passkey sign-ins and show an Approve / Deny card
  across your connected devices. See [Remote elevation and passkey approvals](./remote-elevation-and-passkeys.md).
- **Several for one site.** The newest is used. To sign in as another account, remove the newer one.
- **Limits.** Google can't use this, since its sign-in refuses the debugging connection this needs. Sites
  that ask from an embedded frame aren't supported. While a site is on, its tabs keep that connection
  open, and a site that objects to it may refuse you; turn it off if so. While DevTools is open on a
  tab, passkeys are unavailable in it.

## Inactive tabs

Browser tabs close automatically after **30 minutes without interaction**, checked once a
minute by the environment server. Opening or selecting a tab, typing, clicking, scrolling,
manual navigation, and agent browser work reset its inactivity window. Background page loads,
status checks, and the phone's automatic frame refreshes do not. Simply leaving a tab visible
does not keep it open forever. The timer also works while a remote client is disconnected.

Tabs needed for unresolved approvals, download approvals, human verification, or **Waiting on
you** cards stay open. A card with a page link protects tabs on that site. Chat-level approvals,
cards without a link, and links that no longer match an open tab (such as a sign-in redirect)
conservatively protect that chat's tabs. Connected side-chat approvals protect the parent chat's
shared browser. Resolving the request starts a fresh 30-minute inactivity window.

A tab you took over from an agent that has since stopped using it stays yours, uncovered, and
closes on this same schedule, counted from your last input. See
[Who controls a browser tab](./browser-tab-control.md).

Closing a browser tab does not archive its chat. Use **+** in the browser tab strip to open the
page again. The same policy applies to desktop, the remote web client, and the native mobile app.

On phones and touch-first tablets, swiping the panel tab strip scrolls it without reordering
tabs, and holding a finger on a tab opens its menu (**Rename**, **Close**, **Close others**, and the
rest), as a right-click does with a mouse. Tab reordering is available on desktop-sized screens
with a mouse or keyboard.

## Closing a tab yourself

Closing a browser tab or a terminal from the tab strip (the tab's **X**, middle-click, or **Close**,
**Close others**, **Close to the right**, and **Close all** in its menu) asks first, because the open
page is lost and a terminal's running processes and history are deleted. The question counts
everything the action would close, for example "Close 2 browser tabs and 1 terminal?". A blank new
browser tab, files, diffs, the plan, and artifacts close without asking, and side chats keep their
own archive confirmation.

Only a close you start asks. An agent closing its own tab with `preview_close` and a tab expiring
after 30 minutes of inactivity never show the question.

When the last tab of any kind leaves the panel (closed by you, by an agent, or by expiring), the
panel folds away so the chat has the window back. Opening a chat whose panel was left open with
nothing in it folds the panel too, the first time you look at it. A panel you open empty during this
session, to pick a surface, stays open until you close it, including when **Panel** in an agent's
header switches you to its chat.
