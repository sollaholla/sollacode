import {
  PREVIEW_USER_CONTROL_WAIT_MS,
  PreviewAutomationClickInput,
  PreviewAutomationDragInput,
  PreviewAutomationCloseInput,
  PreviewAutomationCloseResult,
  PreviewAutomationError,
  PreviewAutomationEvaluateInput,
  PreviewAutomationNavigateInput,
  PreviewAutomationOpenInput,
  PreviewAutomationOpenResult,
  PreviewAutomationPressInput,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationRecordingStatus,
  PreviewAutomationResizeInput,
  PreviewAutomationResizeResult,
  PreviewAutomationScrollInput,
  PreviewAutomationSetColorSchemeInput,
  PreviewAutomationSetColorSchemeResult,
  PreviewAutomationSnapshot,
  PreviewAutomationWaitForDownloadInput,
  PreviewAutomationWaitForDownloadResult,
  PreviewAutomationStatus,
  PreviewAutomationTabTargetInput,
  PreviewAutomationTypeInput,
  PreviewAutomationCredentialFillInput,
  PreviewAutomationCredentialFillResult,
  PreviewAutomationCredentialListInput,
  PreviewAutomationCredentialListResult,
  PreviewAutomationSelectOptionInput,
  PreviewAutomationSelectOptionResult,
  PreviewAutomationUploadInput,
  PreviewAutomationUploadResult,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/unstable/ai";

import * as ServerConfig from "../../../config.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  PreviewAutomationBroker.PreviewAutomationBroker,
];

const browserTool = <T extends Tool.Any>(tool: T): T =>
  tool.annotate(Tool.OpenWorld, true).annotate(Tool.Destructive, true) as T;

const safeBrowserTool = <T extends Tool.Any>(tool: T): T =>
  browserTool(tool).annotate(Tool.Destructive, false) as T;

const readonlyBrowserTool = <T extends Tool.Any>(tool: T): T =>
  safeBrowserTool(tool).annotate(Tool.Readonly, true).annotate(Tool.Idempotent, true) as T;

const PreviewActionResult = Schema.Struct({});

/** Appended to every tool that acts on a page; see the controller fields on preview_status. */
const PAGE_ACTION_CONTROL_NOTE =
  " Acting on a tab puts it under agent control. If the person has taken the tab over, this waits up to " +
  PREVIEW_USER_CONTROL_WAIT_MS / 1000 +
  " seconds for them to hand it back, then fails with a 'person has taken control' error before anything reaches the page. Keep waiting for that tab: call again while they still have it, and carry on there once it is back. Do not open a new tab to redo that work, and do not give up, end your turn or reply AGENT_STOP while they have it; a new tab for unrelated work, or one you were going to open anyway, is fine.";

export const PreviewStatusTool = Tool.make("preview_status", {
  description:
    "Report whether a collaborative browser tab is automation-capable, plus a `tabs` inventory of every browser tab owned by the current thread with tabId, URL, title, loading, visibility, active state, updatedAt, and `heldBy` when someone in this thread group has driven it (`'you'` or `'peer'` — a parent chat and its side chats share one browser, so `'peer'` means another session is working in that tab and you should open your own instead of taking it). `available: true` means every automation call works right now; it is the only readiness flag here. `visible` reports only whether the selected tab is painted on the user's screen, so `visible: false` is a normal background tab and is NOT a blocker: keep clicking, typing, and snapshotting it. Any agent/provider working this thread may target or close any tab listed here, including stale tabs opened by an earlier agent; tabs outside this thread are never listed or targetable. Pass tabId to inspect a specific thread tab. If the viewport is under 240px on either axis, call preview_resize before clicking. If downloadApprovalRequired is true, call preview_wait_for_download and do not retry the fetch. If humanVerification is required, keep the tab staged for the user and do not automate or retry the challenge. `controller` (on the selected tab and each listed tab) says who may act on it: `'agent'` once an agent has acted on the page, `'user'` when the person has taken it over. Under `'user'`, page actions on that tab fail with a 'person has taken control' error until `userControlUntil` (30 seconds after their last input, or sooner if they give it back); status and snapshot keep working, so wait for control to come back and carry on in that same tab rather than redoing the work in a new tab or stopping (a new tab for unrelated work is fine).",
  parameters: PreviewAutomationTabTargetInput,
  success: PreviewAutomationStatus,
  failure: PreviewAutomationError,
  dependencies,
})
  .annotate(Tool.Title, "Get preview status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const PreviewOpenTool = browserTool(
  Tool.make("preview_open", {
    description:
      "Initialize a collaborative browser tab and open its thread-bound inline preview by default. When the requested domain is already open, the first call can return selection-required with matching tab IDs: retry with tabId to reuse one, or with reuseExistingTab=false to explicitly create another. Tabs are owned by the current thread, not by the agent/provider that opened them. Use preview_status to inspect the thread's tabs and close stale or unused tabs when they are no longer relevant, even if an earlier agent opened or reused them. Never target or close tabs outside the current thread. Set open=false for background-only automation." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationOpenInput,
    success: PreviewAutomationOpenResult,
    failure: PreviewAutomationError,
    dependencies,
  })
    .annotate(Tool.Title, "Open browser preview")
    .annotate(Tool.Destructive, false),
);

export const PreviewCloseTool = browserTool(
  Tool.make("preview_close", {
    description:
      "Close one collaborative browser tab in the current thread by its exact tabId. Any agent/provider working this thread may close any of the thread's tabs, including stale tabs opened or reused by an earlier agent. Use preview_status to list the current thread's tabs before cleanup. Never close a tab outside the current thread." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationCloseInput,
    success: PreviewAutomationCloseResult,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Close browser preview tab"),
);

export const PreviewNavigateTool = safeBrowserTool(
  Tool.make("preview_navigate", {
    description:
      "Navigate a collaborative browser tab. Pass tabId to target a specific tab, plus {url:'https://example.com'} for a website or {target:{kind:'environment-port',port:5173}} for a dev server. Exactly one of url or target is required." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationNavigateInput,
    success: PreviewAutomationStatus,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Navigate browser preview"),
);

export const PreviewResizeTool = safeBrowserTool(
  Tool.make("preview_resize", {
    description:
      "Resize a collaborative browser tab, optionally selected by tabId. Use {mode:'fill'} to follow a usable panel, {mode:'freeform',width:1280,height:800} for a desktop CSS viewport, or {mode:'preset',preset:'iphone-12-pro',orientation:'portrait'}. If preview_status.viewport is around 320×200 or either axis is under 240px, the guest is stuck in the floating thumbnail: call this with fill or freeform 1280×800 before clicking — pages like Gmail collapse and clicks miss at that size. This changes CSS layout breakpoints without changing the desktop browser user agent." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationResizeInput,
    success: PreviewAutomationResizeResult,
    failure: PreviewAutomationError,
    dependencies,
  })
    .annotate(Tool.Title, "Resize browser viewport")
    .annotate(Tool.Idempotent, true),
);

export const PreviewSetAppearanceTool = safeBrowserTool(
  Tool.make("preview_set_appearance", {
    description:
      "Emulate prefers-color-scheme in a collaborative browser tab, optionally selected by tabId. Use {colorScheme:'dark'} or {colorScheme:'light'} to preview the page in that appearance, and {colorScheme:'system'} to clear the override and follow the OS appearance." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationSetColorSchemeInput,
    success: PreviewAutomationSetColorSchemeResult,
    failure: PreviewAutomationError,
    dependencies,
  })
    .annotate(Tool.Title, "Set preview appearance")
    .annotate(Tool.Idempotent, true),
);

export const PreviewSnapshotTool = readonlyBrowserTool(
  Tool.make("preview_snapshot", {
    description:
      "Inspect a page before interacting. Pass tabId to inspect a specific tab; omit it to use this thread's current tab. Use only tab IDs listed by preview_status for the current thread; tabs from other threads are off-limits. Returns page state, semantic elements, diagnostics, action history, a PNG screenshot, pending download approvals, documentKind (pdf when Chromium's PDF viewer is showing), and any human-verification gate. PDF viewers often have empty DOM text; use visibleText. When verification is required, stop automated interaction and leave the same tab staged for the user.",
    parameters: PreviewAutomationTabTargetInput,
    success: PreviewAutomationSnapshot,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Inspect browser page"),
);

export const PreviewClickTool = browserTool(
  Tool.make("preview_click", {
    description:
      "Click exactly one target in the tab selected by tabId, or this thread's current tab when omitted. Prefer a Playwright locator; selector accepts legacy CSS; x and y must be supplied together, and they are viewport CSS pixels of the CURRENT scroll position: a point below or beside the visible area is rejected as outside the viewport, so scroll the target into view (preview_scroll, or window.scrollTo via preview_evaluate) and re-read its box from a fresh preview_snapshot first, or click by locator, which needs no coordinates. Every failure names its exact reason and what to do next; read it before retrying. While the user is typing or clicking, the action waits for them to pause; a 'deferred to user input' result means it never reached the page and nothing changed, so it is not a page or selector problem: retry the exact same call, and keep retrying until it goes through instead of changing approach." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationClickInput,
    success: PreviewActionResult,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Click preview page"),
);

export const PreviewDragTool = browserTool(
  Tool.make("preview_drag", {
    description:
      "Draw a click-and-drag or freeform stroke of trusted pointer events across a path in the tab selected by tabId, or this thread's current tab when omitted. The button presses at the first point, drags through interpolated moves with the button held, and releases at the last, so canvas games (Phaser and friends), drawing tools, sliders, and drag-and-drop targets receive a continuous trusted stroke. Provide {from:{x,y}, to:{x,y}} for a straight drag or {path:[{x,y},...]} for a freeform stroke; give coordinates in viewport CSS pixels from preview_snapshot. Optional steps controls interpolation density (default 8), holdMs pauses before release, and button selects left/middle/right. While the user is typing or clicking, the action waits for them to pause; a 'deferred to user input' result means it never reached the page and nothing changed, so it is not a page or selector problem: retry the exact same call, and keep retrying until it goes through instead of changing approach." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationDragInput,
    success: PreviewActionResult,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Drag or stroke preview page"),
);

export const PreviewTypeTool = browserTool(
  Tool.make("preview_type", {
    description:
      "Insert literal text into one input in the tab selected by tabId, or this thread's current tab when omitted. Prefer a Playwright locator; set clear=true to replace existing text. While the user is typing or clicking, the action waits for them to pause; a 'deferred to user input' result means it never reached the page and nothing changed, so it is not a page or selector problem: retry the exact same call, and keep retrying until it goes through instead of changing approach." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationTypeInput,
    success: PreviewActionResult,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Type into preview page"),
);

export const PreviewCredentialsTool = readonlyBrowserTool(
  Tool.make("preview_credentials", {
    description:
      "Saved Google passwords are not listed and cannot be filled: when Google asks for a password, ask the person to sign in on that tab. List the saved logins, PINs, and codes (Settings → Accounts) whose origin exactly matches the active tab. Returns labels, usernames, kinds, and opaque IDs only; secrets never enter the tool response, server, WebSocket, or logs. Type the username yourself with preview_type, then fill the secret with preview_fill_credential. kind password fills a password input; kind code (a PIN or similar) also fills a text, tel, number, or search input; kind username (an account name the person protected) fills a text or email input, and you fill it rather than type it.",
    parameters: PreviewAutomationCredentialListInput,
    success: PreviewAutomationCredentialListResult,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "List saved browser credentials"),
);

export const PreviewFillCredentialTool = browserTool(
  Tool.make("preview_fill_credential", {
    description:
      "Fill one field with a saved credential selected by opaque credentialId: a password input (input type=password) for a password, a single-line text, tel, number, search, or password input for a PIN or code (kind code), or a text or email input for a protected username (kind username). The desktop verifies the tab's exact origin and decrypts straight into that field; the secret never crosses the server or appears in tool arguments, output, or logs, and later snapshots, evaluations, and status reads of the tab return it masked. Any other target is refused, so type the username with preview_type. Fields inside same-origin iframes (embedded payment and PIN forms) are reached by the same selector, a frame locator, or coordinates. Use preview_credentials first and pass the field's locator from preview_snapshot; clear defaults to true." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationCredentialFillInput,
    success: PreviewAutomationCredentialFillResult,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Fill saved browser credential"),
);

export const PreviewUploadTool = browserTool(
  Tool.make("preview_upload", {
    description:
      "Attach one or more existing local files directly to an input[type=file] in the collaborative browser without opening the operating-system file picker. Supply absolute paths from this environment and preferably a snapshot-derived locator. When a click of yours made the page open its file picker, the picker is held for you instead of appearing on the user's screen; omit locator and selector to fill exactly that picker. Otherwise, with both omitted, the first file input is used. Use this instead of computer control for Drive uploads and other web file forms, then click the page's upload/submit control and verify the result." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationUploadInput,
    success: PreviewAutomationUploadResult,
    failure: PreviewAutomationError,
    dependencies: [...dependencies, ProjectionSnapshotQuery, ServerConfig.ServerConfig],
  }).annotate(Tool.Title, "Upload files to preview page"),
);

export const PreviewSelectOptionTool = browserTool(
  Tool.make("preview_select_option", {
    description:
      "Choose an option in a <select> in the tab selected by tabId, or this thread's current tab when omitted. Use this instead of preview_click for any <select>: it takes one step, and preview_click refuses a <select> found by locator. Target the <select> itself with locator or selector, then name the option with exactly one of value, label, or index; preview_snapshot lists every option and which is selected. Sets the selection and fires the page's input and change handlers, so framework state updates as it would for a person." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationSelectOptionInput,
    success: PreviewAutomationSelectOptionResult,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Choose an option in a preview dropdown"),
);

export const PreviewPressTool = browserTool(
  Tool.make("preview_press", {
    description:
      "Press one keyboard key in the tab selected by tabId, or this thread's current tab when omitted. Examples: {key:'Enter'}, {key:'Escape'}, or {key:'a',modifiers:['Meta']}. While the user is typing or clicking, the action waits for them to pause; a 'deferred to user input' result means it never reached the page and nothing changed, so it is not a page or selector problem: retry the exact same call, and keep retrying until it goes through instead of changing approach." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationPressInput,
    success: PreviewActionResult,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Press key in preview page"),
);

export const PreviewScrollTool = safeBrowserTool(
  Tool.make("preview_scroll", {
    description:
      "Scroll the tab selected by tabId, or this thread's current tab when omitted. Positive deltaY scrolls down and positive deltaX scrolls right; a locator/selector targets a container. An x/y pair (viewport CSS pixels) turns a real mouse wheel at that point instead, so whatever panel sits under it scrolls: use it for web apps that scroll an inner pane rather than the page." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationScrollInput,
    success: PreviewActionResult,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Scroll preview page"),
);

export const PreviewEvaluateTool = browserTool(
  Tool.make("preview_evaluate", {
    description:
      "Evaluate read-only diagnostic JavaScript in the tab selected by tabId, or this thread's current tab when omitted. Returns a serializable result up to 64 KB. To get anything bigger out of the page, such as a canvas render or a generated file, return it whole (an image as a data URL from canvas.toDataURL()) and pass saveTo: the host writes it to that file in one call and returns the path, so never read a large result back in slices. Prefer snapshot and semantic actions; do not dispatch synthetic events, patch browser APIs, hide automation, or use evaluation to interact with human-verification challenges." +
      PAGE_ACTION_CONTROL_NOTE,
    parameters: PreviewAutomationEvaluateInput,
    success: Schema.Unknown,
    failure: PreviewAutomationError,
    dependencies: [...dependencies, ProjectionSnapshotQuery, ServerConfig.ServerConfig],
  }).annotate(Tool.Title, "Evaluate JavaScript in preview"),
);

export const PreviewWaitForTool = readonlyBrowserTool(
  Tool.make("preview_wait_for", {
    description:
      "Wait in the tab selected by tabId, or this thread's current tab when omitted, until all supplied locator, selector, text, and URL conditions match. One call waits at most 50 seconds; for a longer wait, call again.",
    parameters: PreviewAutomationWaitForInput,
    success: PreviewActionResult,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Wait for preview page condition"),
);

export const PreviewWaitForDownloadTool = readonlyBrowserTool(
  Tool.make("preview_wait_for_download", {
    description:
      "Wait for a download started in this tab to finish, including the time a download from a site the user has not approved yet spends waiting for their answer. Downloads from a new domain are held until the user allows or denies them. Call this after clicking a download — do not treat an empty pending list at the start as a denial. Returns outcome downloaded, denied, waiting, or none, plus the files that landed. One call waits at most 50 seconds: outcome none with a message saying to call again means the wait ran out with nothing to report yet, so call again to keep waiting. If outcome is waiting, the user still has the Allow/Deny question: do not retry the fetch. End the turn; in Agent mode emit AGENT_STOP.",
    parameters: PreviewAutomationWaitForDownloadInput,
    success: PreviewAutomationWaitForDownloadResult,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Wait for preview download"),
);

export const PreviewRecordingStartTool = safeBrowserTool(
  Tool.make("preview_recording_start", {
    description:
      "Start recording the collaborative browser tab selected by tabId, or this thread's current tab when omitted.",
    parameters: PreviewAutomationTabTargetInput,
    success: PreviewAutomationRecordingStatus,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Start browser recording"),
);

export const PreviewRecordingStopTool = safeBrowserTool(
  Tool.make("preview_recording_stop", {
    description:
      "Stop recording the collaborative browser tab selected by tabId, or this thread's current tab when omitted, and save it as a local evidence artifact.",
    parameters: PreviewAutomationTabTargetInput,
    success: PreviewAutomationRecordingArtifact,
    failure: PreviewAutomationError,
    dependencies,
  }).annotate(Tool.Title, "Stop browser recording"),
);

export const PreviewToolkit = Toolkit.make(
  PreviewStatusTool,
  PreviewOpenTool,
  PreviewNavigateTool,
  PreviewResizeTool,
  PreviewSetAppearanceTool,
  PreviewSnapshotTool,
  PreviewClickTool,
  PreviewDragTool,
  PreviewTypeTool,
  PreviewCredentialsTool,
  PreviewFillCredentialTool,
  PreviewUploadTool,
  PreviewSelectOptionTool,
  PreviewPressTool,
  PreviewScrollTool,
  PreviewEvaluateTool,
  PreviewWaitForTool,
  PreviewWaitForDownloadTool,
  PreviewCloseTool,
  PreviewRecordingStartTool,
  PreviewRecordingStopTool,
);

export const PreviewStandardToolkit = Toolkit.make(
  PreviewStatusTool,
  PreviewOpenTool,
  PreviewNavigateTool,
  PreviewResizeTool,
  PreviewSetAppearanceTool,
  PreviewClickTool,
  PreviewDragTool,
  PreviewTypeTool,
  PreviewCredentialsTool,
  PreviewFillCredentialTool,
  PreviewUploadTool,
  PreviewSelectOptionTool,
  PreviewPressTool,
  PreviewScrollTool,
  PreviewEvaluateTool,
  PreviewWaitForTool,
  PreviewWaitForDownloadTool,
  PreviewCloseTool,
  PreviewRecordingStartTool,
  PreviewRecordingStopTool,
);

export const PreviewSnapshotToolkit = Toolkit.make(PreviewSnapshotTool);
