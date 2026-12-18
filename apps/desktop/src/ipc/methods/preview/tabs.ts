import {
  DesktopPreviewConfigInputSchema,
  DesktopPreviewNavigateInputSchema,
  DesktopPreviewRegisterWebviewInputSchema,
  DesktopPreviewSetColorSchemeInputSchema,
  DesktopPreviewTabInputSchema,
  DesktopPreviewUiActivityInputSchema,
  DesktopPreviewWebviewConfigSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeURL from "node:url";

import { previewBrowserProfileScope } from "../../../preview/browserProfileScope.ts";
import * as PreviewManager from "../../../preview/Manager.ts";
import { PREVIEW_WEBVIEW_PREFERENCES } from "../../../preview/WebviewPreferences.ts";
import * as IpcChannels from "../../channels.ts";
import * as DesktopIpc from "../../DesktopIpc.ts";
import { tabMethod } from "./helpers.ts";

export const createTab = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_CREATE_TAB_CHANNEL,
  payload: DesktopPreviewTabInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.createTab")(function* ({ tabId }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.createTab(tabId);
  }),
});

export const closeTab = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_CLOSE_TAB_CHANNEL,
  payload: DesktopPreviewTabInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.closeTab")(function* ({ tabId }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.closeTab(tabId);
  }),
});

export const registerWebview = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_REGISTER_WEBVIEW_CHANNEL,
  payload: DesktopPreviewRegisterWebviewInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.registerWebview")(function* ({ tabId, webContentsId }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.registerWebview(tabId, webContentsId);
  }),
});

export const setUiActivity = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_UI_ACTIVITY_CHANNEL,
  payload: DesktopPreviewUiActivityInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.setUiActivity")(function* ({ tabId, leaseId, active }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.setUiActivity(tabId, leaseId, active);
  }),
});

export const navigate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_NAVIGATE_CHANNEL,
  payload: DesktopPreviewNavigateInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.navigate")(function* ({ tabId, url }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.navigate(tabId, url);
  }),
});

export const goBack = tabMethod(
  IpcChannels.PREVIEW_GO_BACK_CHANNEL,
  "desktop.ipc.preview.goBack",
  (manager, tabId) => manager.goBack(tabId),
);

export const goForward = tabMethod(
  IpcChannels.PREVIEW_GO_FORWARD_CHANNEL,
  "desktop.ipc.preview.goForward",
  (manager, tabId) => manager.goForward(tabId),
);

export const refresh = tabMethod(
  IpcChannels.PREVIEW_REFRESH_CHANNEL,
  "desktop.ipc.preview.refresh",
  (manager, tabId) => manager.refresh(tabId),
);

export const zoomIn = tabMethod(
  IpcChannels.PREVIEW_ZOOM_IN_CHANNEL,
  "desktop.ipc.preview.zoomIn",
  (manager, tabId) => manager.zoomIn(tabId),
);

export const zoomOut = tabMethod(
  IpcChannels.PREVIEW_ZOOM_OUT_CHANNEL,
  "desktop.ipc.preview.zoomOut",
  (manager, tabId) => manager.zoomOut(tabId),
);

export const resetZoom = tabMethod(
  IpcChannels.PREVIEW_RESET_ZOOM_CHANNEL,
  "desktop.ipc.preview.resetZoom",
  (manager, tabId) => manager.resetZoom(tabId),
);

export const hardReload = tabMethod(
  IpcChannels.PREVIEW_HARD_RELOAD_CHANNEL,
  "desktop.ipc.preview.hardReload",
  (manager, tabId) => manager.hardReload(tabId),
);

export const setColorScheme = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_COLOR_SCHEME_CHANNEL,
  payload: DesktopPreviewSetColorSchemeInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.setColorScheme")(function* ({ tabId, colorScheme }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.setColorScheme(tabId, colorScheme);
  }),
});

export const openDevTools = tabMethod(
  IpcChannels.PREVIEW_OPEN_DEVTOOLS_CHANNEL,
  "desktop.ipc.preview.openDevTools",
  (manager, tabId) => manager.openDevTools(tabId),
);

export const toggleDevTools = tabMethod(
  IpcChannels.PREVIEW_TOGGLE_DEVTOOLS_CHANNEL,
  "desktop.ipc.preview.toggleDevTools",
  (manager, tabId) => manager.toggleDevTools(tabId),
);

export const clearDiagnostics = tabMethod(
  IpcChannels.PREVIEW_CLEAR_DIAGNOSTICS_CHANNEL,
  "desktop.ipc.preview.clearDiagnostics",
  (manager, tabId) => manager.clearDiagnostics(tabId),
);

export const clearCookies = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_CLEAR_COOKIES_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.clearCookies")(function* () {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.clearCookies();
  }),
});

export const clearCache = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_CLEAR_CACHE_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.clearCache")(function* () {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.clearCache();
  }),
});

export const getPreviewConfig = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_GET_CONFIG_CHANNEL,
  payload: DesktopPreviewConfigInputSchema,
  result: DesktopPreviewWebviewConfigSchema,
  handler: Effect.fn("desktop.ipc.preview.getConfig")(function* ({
    environmentId,
    browserProfile,
  }) {
    const manager = yield* PreviewManager.PreviewManager;
    const scope = previewBrowserProfileScope(environmentId, browserProfile);
    yield* manager.getBrowserSession(scope);
    const partition = yield* manager.getBrowserPartition(scope);
    // Which jar a guest attached to is otherwise invisible from outside the
    // process, and "the agent sees a logged-out page" is almost always this.
    yield* Effect.logInfo("Resolved a preview browser profile.", { scope, partition });
    return {
      partition,
      webPreferences: PREVIEW_WEBVIEW_PREFERENCES,
      preloadUrl: NodeURL.pathToFileURL(`${__dirname}/preview-pick-preload.cjs`).href,
    };
  }),
});

export const setTabController = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_TAB_CONTROLLER_CHANNEL,
  payload: Schema.Struct({
    tabId: Schema.String,
    controller: Schema.NullOr(Schema.Literals(["agent", "user"])),
  }),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.setTabController")(function* ({ tabId, controller }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.setTabController(tabId, controller);
  }),
});
