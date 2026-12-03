# Remote-control streaming

Remote control automatically uses a low-latency video path when both the host and
viewer support it. The image follows the viewer's window size and zoom; a phone
need not download the host's full desktop resolution. Stream quality adapts when
the link becomes congested, keeping the picture current instead of playing a long
backlog. Stop sharing or close the viewer to stop capture.

Pinching in sharpens what you are looking at. Once your fingers settle, the host
sends only the part of the screen you can see, plus a small margin, at up to the
display's full resolution. This uses less data than sending the whole screen, and
changes elsewhere on the screen cost nothing while you are zoomed in. Move to a new
spot and it looks soft for a moment, then sharpens. Zooming out brings back the
whole picture. If another viewer is watching at normal size, the host keeps
sending the whole screen so both stay correct.

Older clients and browsers without the required video APIs continue to use the
existing video/image path. If the newer path cannot connect or decode, the viewer
falls back automatically. Remote control remains available through the web and
desktop clients, including phone browsers. It is not currently a feature of the
native mobile app.

Remote mouse buttons preserve the controller’s primary and secondary actions.
If the Windows host has swapped its primary mouse button, Solla accounts for that
setting so a normal click still selects and a secondary click opens the context
menu. The host’s mouse preference stays unchanged. A drag releases the same
physical button it pressed, even if the preference changes while it is held.

## Copy and paste

**Copy** in the viewer's bottom strip copies what is selected on the remote
computer onto your device. The remote computer presses its own copy shortcut,
Command+C on a Mac and Ctrl+Insert on Windows and Linux (Ctrl+Insert copies in
terminals too, where Ctrl+C would interrupt). If nothing new lands on its
clipboard within a second, Copy says nothing is selected rather than handing over
what was already there. Where your browser copies only on a tap of its own, the
notice that follows has a Copy button.

**Paste** types your device's clipboard on the remote computer, as if you had
typed it: each line break becomes an Enter. The remote computer types a key at a
time, so a paste stops after 2,000 characters and says so.

Both need keyboard access to the session, and Copy needs a remote computer on
this version or newer.

## Privileged prompts (Windows UAC, macOS sudo & Xcode signing)

To answer Windows UAC prompts (consent, password, or Windows Hello PIN), macOS `sudo`
prompts, or Xcode login-keychain prompts from an interactive in-app card, turn on
**Remote elevation & verification approvals** in **Settings → Connections**. See
[Remote elevation and passkey approvals](./remote-elevation-and-passkeys.md).
