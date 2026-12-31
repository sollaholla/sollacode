# Images read by a provider

When a provider reads a raster image, its work-log row can show an inline preview. Claude's Read, Codex's **Image view**, Muse's “Read image file”, and Deep Code's `ReadImage` receipts show the image on web and desktop, including receipts already saved in the conversation. A shortened path label does not hide the preview: it uses the full recorded file path. Tap or click the preview to enlarge it, then close the enlarged view to return to the conversation.

Collapsed image calls show a compact thumbnail row. When a group of previous tool calls is collapsed, its hidden images appear beneath the group’s disclosure button, so you can find them without expanding the log. The row stays one line high, shows at most six tiles, and adapts to the available width. **+X more** opens an **Images viewed** gallery with filenames and scrollable previews. Selecting a thumbnail in either place opens the usual enlarged image viewer.

The compact row only appears while its corresponding call or group is collapsed. Expanding a call restores its larger inline preview. Each thumbnail shows a circular loading indicator in its reserved space.

**Images viewed** keeps the list you opened while the agent continues working, even if the original row scrolls away. Images load in batches of 24 as you scroll. You can also choose **Load more images**. Reopen the gallery to see new additions. Selecting a picture closes the gallery and opens the enlarged viewer. On a phone, **Back** closes the preview and returns you to the conversation or workspace panel you opened it from. Tapping the back arrow twice while the preview is closing counts as one dismissal.

Thumbnails load a small copy of each image, made on the host machine, rather than the whole file: a row of full-size screenshots took over a minute on a phone's data connection. The whole image loads only when you open it. Pictures in chat messages load a screen-sized copy the same way, as do the larger previews of images an agent read or captured. Chat pictures are sent so the browser or app can keep them instead of downloading them again each time they scroll into view. The enlarged viewer opens a screen-sized copy too, starting from the smaller copy already on screen, and fetches the original only when you zoom in past what the copy shows or tap **View original**. The button appears only when the screen copy was made smaller than the picture; a smaller picture's copy already is the original, and an original the page has already drawn opens at once. If the original cannot be loaded, the button says **Original unavailable** and the screen copy stays. Swiping preloads only the neighbouring images' screen copies. macOS makes small copies of every common format with its built-in `sips`. Windows and Linux make them for PNG and JPEG, which covers screenshots and renders, and send other formats as they are.

A picture your device has already loaded is kept for an hour and is not downloaded again when its row scrolls back into view or the chat is reopened. After that the device asks whether the file changed, and an unchanged picture is confirmed without being sent again.

On web and desktop, images attached to your messages show a circular loading indicator and fit the full picture inside the tile. If the smaller copy fails to load, the tile tries the original from the chat's host.

An image that can't be shown, because its file is gone and no copy was kept, or because it can't be decoded, isn't displayed at all: it leaves its thumbnail row, a row left with none disappears, the larger preview in an opened tool call is left out, and the enlarged viewer skips it.

An enlarged image, and an image open in the file preview, can be zoomed. On a phone or tablet, pinch with two fingers, drag with one finger to look around, and double-tap to zoom in on a spot or back out. On a computer, click to zoom in on a spot and click again to fit it back (a double-click zooms once), pinch on the trackpad (or hold Control and scroll), and drag to pan. Moving to another image starts it at its normal size.

## Moving between images

An enlarged image opens among every image in the conversation, oldest first: images attached to messages, images a provider read, browser snapshots, and the pages the token optimizer rendered. Swipe left for the next image and right for the previous one. The image follows your finger, and the next one slides in from that side; a short drag settles back, and a quick flick is enough. On a computer, use the arrow buttons beside the image or the Left and Right arrow keys. The caption under the image shows its place, such as **shot.png (3/12)**.

A swipe only moves between images while the image is at its normal size. Once you zoom in, dragging pans instead; zoom back out to swipe on. Dragging with a mouse never changes the image.

Images are fetched as you reach them, one ahead of the one shown, so opening the viewer in a long conversation does not download every image in it. An image that turns out to be gone leaves the gallery: found while preloading, the swipe skips it; found on screen, the next image takes its place. Moving past the newest image wraps around to the oldest.

Images in a draft, in the composer or a review comment, page through that draft's images. An image opened from a file link in a reply shows on its own.

## Marking up a chat image

Open an image in the chat gallery and tap the sparkles button. Drag any edge or corner to crop, use **Paint** to highlight an area, or use **Erase** to remove paint. You can drag the crop back out to the original bounds or tap **Crop** again to clear it. **X** cancels the edit.

Tap the checkmark to preview the edited copy and optionally write a prompt. **Add to composer** puts the copy and any prompt in that chat's draft. The original image stays in the conversation.

On web and desktop, press **Alt+Enter** or **Command+Enter** in the feedback preview to send the edited image and optional prompt directly. Any existing composer draft stays available.

When a tool hands the provider the image itself (Claude's Read, an MCP tool returning a picture), the host keeps that picture as an attachment, and the preview shows it: it is exactly what the agent saw, and it loads without the host looking up the file. Attachments expire with the attachment retention setting (48 hours by default); after that the preview uses the file. Before 0.1.852 such pictures were cut short when saved, so a read image whose scratch file the agent later deleted showed only a placeholder.

Otherwise the preview comes from the file on the thread's host. Relative paths resolve within that thread's workspace or worktree. Connected phones and browsers use a signed URL from the selected environment; they do not try to open the host's local filesystem path. The preview prefers the file currently at that path. If the file is moved, removed, or cannot be decoded, it falls back to an image retained in the tool result, when available. Otherwise the thumbnail indicates that the preview is unavailable.

A file link can point outside the thread's workspace. On a phone or in a browser on the host's own address, tapping one opens the file in a new tab through the host's file viewer, using your sign-in on that page. The desktop app viewing another computer opens it in your system browser through a short-lived link the host signs. That link works for one file for 15 minutes, reads only, and is issued only when a reply in that thread names the exact path. A folder can't be opened this way, and a path only you wrote doesn't count.

An image outside the workspace opens in the image viewer when a reply names it, whether it links the path, puts it in inline code, or writes it in plain text.

Images you send stay until their chat is deleted. Browser snapshots and images an agent read are stored copies that are deleted after **Attachment retention** in Settings (48 hours by default), and then show as no longer available on every device. Images you sent before this rule may already have been deleted, and can't be recovered.

Image previews do not turn arbitrary command output or incidental filename mentions into images. An external image outside the workspace must match the exact path recorded by the tool activity or named by a reply. A longer name or path that merely contains it doesn't count.

## Browser snapshots

When an agent takes a snapshot of a page in the in-app browser (`preview_snapshot`), its row shows the page it captured the same way: a thumbnail while collapsed, a larger preview when expanded, and the usual enlarged viewer on click or tap. Snapshots join the thumbnail row of a collapsed group and its **Images viewed** gallery, labelled **Browser snapshot**. This works for every provider, on web and desktop. The picture shows the page as the agent saw it at that moment, not as it is now.

The server keeps each snapshot's picture as an attachment file instead of inside the conversation, so threads stay quick to load and a picture is only downloaded when its row is on screen. Like every attachment, it is removed after the attachment retention period (48 hours by default, under **Settings → General → Background work**); an older snapshot then reads **Preview unavailable**. Codex snapshots saved before this change were cut short when they were stored and show no picture, rather than the top of the page over grey.

## When every image breaks at once on desktop

The desktop app loads images through its own network process. That process can restart while the app keeps running, after a crash or when the system stops it. Before 0.1.725, every image then failed without reaching the host, and stayed broken until you quit and reopened the app: Electron leaves the app's image loader tied to the process that is gone. The app now notices the restart and loads images over a fresh connection.

Images and artifacts served by the desktop app's own server or a direct Tailscale connection use a separate connection pool. Local app code for tabs such as Browser and Simulator uses that pool too. These requests can complete even if Chromium's desktop proxy stalls. If a host stops responding, the preview reports a failure and can be reopened to retry.

Image links are signed and expire after an hour. Before 0.1.725, coming back to a conversation hours later could reuse links that had already expired, so its older images showed as broken until the next refresh, up to half an hour later. Returning to a conversation no longer reuses expired links.
