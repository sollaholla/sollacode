# Diagnosing an unresponsive iOS web page

The iOS web client sends a small `web-page-lifecycle` report to the paired server. Look for `web.page_lifecycle` in the server trace. Older pages omit the stall and interaction fields.

- A visible page checks a monotonic clock once a second. A tick at least 1.5 seconds late increments `page.stalls.count`. `recentMs` and `worstMs` measure the delay beyond the scheduled tick. The first three online recoveries with at least five seconds of delay trigger immediate `stall` reports. Hiding, freezing or caching the page stops the timer. A resume starts a fresh interval. A large gap in wall time alone does not count.
- `page.stalls.interaction` describes the page at the last delayed tick. `page.departureInteraction` records a separate snapshot on hide or departure. Compare the root's inert and accessibility flags with the visible modal count. An isolated root is expected behind a sheet. With no visible modal, persistent isolation, a document scroll lock or blocked pointer events warrant investigation. Scroll lock flags check Base UI markers and inline overflow because the app normally hides body overflow in CSS.
- A delay means JavaScript could not run the timer on schedule. A snapshot cannot establish why a frame failed to paint or whether a touch reached WebKit. A process killed before recovery cannot report the final stall.

The snapshots use fixed route templates and booleans. The visible modal count saturates at 99, stall count at 9,999 and delay at ten minutes. The latest page checkpoint retains up to 12 events, dropping the oldest first to fit 2,048 characters. A startup report can include the previous checkpoint. Each request is limited to 4,096 bytes.

The separate touch scroll recorder samples up to 80 gestures per page. A recording ends after 2.5 seconds of inactivity or eight seconds total, with at most 128 lines and 12,000 characters. Each suspicious gesture gets at most one span. The page can upload 12 spans including its initial capability check. Logs omit stack traces, URLs and accessibility labels.
