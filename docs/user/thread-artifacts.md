# Thread artifacts

A thread artifact is a named, revisioned preview published by an agent in a chat, a custom agent's chat included. It can
be structured content, Markdown, an image, a PDF, or a small web bundle. Artifacts remain owned by
the thread and environment that created them.

## Opening and requesting artifacts

On web and desktop, open the right drawer. With no tab selected, the **Artifacts** card among the
surface choices lists what the thread published and offers **New artifact…**; the **Artifacts**
submenu of the surface add menu offers the same list. Selecting an artifact opens its current
revision. On mobile, choose **Artifacts** from the thread header.

To request a new artifact directly, choose **New artifact…** (or **New artifact** on mobile),
describe what you want the agent to build (required), and optionally provide a title. Solla
immediately opens a work-in-progress artifact page and sends a prompt in the chat asking the agent
to finish any needed prerequisite work first, assign a title if you left it blank, and publish into
that artifact. As soon as the agent publishes, the page renders the artifact automatically. You can
cancel a pending request from the artifact page at any time.

To ask for changes to an existing artifact, open it and choose **Revise**, then describe what
should change. The current revision stays viewable under a **Revision in progress** banner until
the agent publishes the updated revision, which then renders automatically (or choose **Dismiss**
to clear the banner without removing the artifact).
Links shaped like `/<environment>/<thread>?artifact=<artifact>` open the artifact directly.
Tapping one in a chat or terminal opens the artifact preview in the current browser tab, including
links using another LAN or Tailscale address for a connected environment. A link to another thread
selects that conversation in the same tab; an already-open artifact is brought back into view.
The native mobile app opens its artifact viewer. Explicitly choosing **Open in external browser**
still opens the link externally.

Connected devices request a fresh signed asset URL from the selected host. This means a phone using
the mobile app or the browser through a LAN, relay, or Tailscale connection can render the artifact
without exposing a Mac filesystem path. The link still requires access to that environment.

When a newer revision arrives, an update banner lets you move to it explicitly. A preview already
open stays pinned to its displayed revision until you choose **Use latest**. Archive marks an
artifact inactive without deleting its revision history; **Restore** reverses it.

To delete several at once on web and desktop, choose **Delete artifacts…** at the bottom of the
**Artifacts** list, tick the ones to remove (or **Select all**), and confirm. On mobile, tap
**Select** on the thread's Artifacts screen, tap the artifacts to remove, then **Delete**. Deleting
removes every revision and cannot be undone; anything that fails to delete stays selected.

Agents can permanently delete their own artifacts with `thread_artifact` using `action: "delete"`
and the `artifactId` returned by **list**. Include `includeArchived: true` when listing to find
archived artifacts too. Deletion removes every revision and its files, frees the thread's storage
quota, and cannot be undone. Archive only hides an artifact and does not free quota.
Connected side chats manage their parent's artifacts until promoted or the parent is gone;
agents cannot choose an unrelated thread as the owner for deletion.

## Video and audio

Web artifacts can include video (`.mp4`, `.m4v`, `.mov`, `.webm`) and audio (`.mp3`, `.m4a`,
`.wav`, `.ogg`) files, up to 20 MB each and 20 MB per revision. They play inside the artifact on
web, desktop, and the mobile app, can seek, and can go full screen. Clips a page builds in memory
(`blob:` URLs) or inlines as `data:` URIs play too. Before 0.1.750 artifacts refused all media, so
every player stayed black at 0:00.

Since 0.1.868 Solla also checks the media when an agent publishes a web artifact. Problems come back
to the agent in the publish result, so it can fix them before it tells you the videos are ready:

- **H.264 a phone can't play:** 4:4:4, 4:2:2 or 10-bit colour. ffmpeg picks 4:4:4 by default when
  it builds a clip from PNG frames, and iPhones and Safari leave it at 0:00. The agent is told the
  ffmpeg command that fixes it (`-pix_fmt yuv420p`).
- **Other codecs:** HEVC, AV1, MPEG-4 Part 2 and WebM don't play in every browser or on every phone.
- **Unreachable clips:** a clip the page never mentions, so nobody can get to it.
- **Video tags:** `autoplay` without `muted`, and a `<video>` without `playsinline`, which on an
  iPhone plays only full screen.

Every web artifact page is also served with one small rule that makes the `hidden` attribute win
over the page's own styles. Without it, a rule like `.lightbox video { display: block }` kept a
player the page meant to hide on screen. It showed as an empty video stuck at 0:00 under a still
image.

An open artifact keeps playing while your connection comes and goes: it holds its link for up to 12
hours and is not reloaded when a fresh one is issued. The same goes for viewing through another
computer, as a phone does when it reaches a second computer through the one it is connected to.

## Preview boundary

Web bundles run in an opaque, script-only sandbox. Popups, downloads, forms, modal dialogs,
same-origin privilege, and top-level navigation are unavailable. Media loads only from the
artifact's own files, `blob:`, and `data:`. The mobile WebView accepts only
the signed asset subtree on the connected host and blocks new windows and external navigation.
SVG icons are loaded as images from signed host resources; clients never inject their markup into
the application document.

Thread artifacts are different from the custom-agent **Artifact** tab. That older surface is one
schedule, metrics, checklist, table, timeline, cards, or HTML dashboard owned by a named VM agent;
a thread artifact is a revisioned file bundle owned by any thread.
