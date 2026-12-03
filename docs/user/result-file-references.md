# Referenced files in results

The web and desktop chat results include a **Referenced files** section. It gathers explicit file links in assistant messages and structured file-read tool results for that turn. This works with every provider, including turns in workspaces without Git checkpoints.

Entries appear only after the thread's environment confirms they are files on disk. Missing paths, directories, web URLs, and text that merely looks like a filename are excluded. The count and Show all control include only confirmed files; a turn with no confirmed references has no reference card. Checks are batched and briefly cached per environment. A file removed after verification can still produce a viewer fallback when opened.

Tap an image, GIF, PDF, 3D `.glb` model, video, or audio card for an inline preview. Animated GIFs keep their
animation instead of flattening to static thumbnails, PDFs open in an inline document viewer, `.glb`
models download and render interactively (WebGPU with automatic WebGL fallback on web/desktop, and
interactive WebGL plus native Quick Look/Share on mobile), and
media loads on demand without autoplay. Referenced web URLs in assistant replies display as compact
rounded link preview cards (showing the website's hero image when available). Other file chips open
the file viewer. For a file outside the workspace, the host verifies the exact path against an
assistant message or the file tool that supplied it. Audio files opened in the viewer play in an
inline player on web and desktop; the native mobile app hands them to the system player instead.
The list initially shows six
references; **Show all** expands it. Missing files and unsupported browser codecs show a fallback
instead of an empty player.

The changed-files card starts as a single row with the file count and line totals. Select the row to show the file tree, or use **Open diff** to jump straight to the diff. References appear in their own card and can include unchanged files. Existing historical turns also gain references when their messages or structured tool results contain recognizable paths.

The native mobile client retains its existing file-link presentation; this card is part of the shared web UI, including mobile Safari.

On phones, media opens in a full-screen viewer with a safe-area-aware header, a large close button, a centered image or player, and a separate Open original control. Images fit without cropping; audio/video do not autoplay. Desktop retains a bounded modal.
