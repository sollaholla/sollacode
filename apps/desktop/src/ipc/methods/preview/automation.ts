import {
  DesktopPreviewAutomationClickInputSchema,
  DesktopPreviewAutomationContextMenuInputSchema,
  DesktopPreviewAutomationDragInputSchema,
  DesktopPreviewAutomationEvaluateInputSchema,
  DesktopPreviewAutomationPressInputSchema,
  DesktopPreviewAutomationScrollInputSchema,
  DesktopPreviewAutomationSelectOptionInputSchema,
  DesktopPreviewAutomationStatusSchema,
  DesktopPreviewAutomationTypeInputSchema,
  DesktopPreviewAutomationUploadInputSchema,
  DesktopPreviewAutomationWaitForDownloadInputSchema,
  DesktopPreviewAutomationWaitForDownloadResultSchema,
  DesktopPreviewAutomationWaitForInputSchema,
  DesktopPreviewTabInputSchema,
  PreviewAutomationContextMenuResult,
  PreviewAutomationSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as PreviewManager from "../../../preview/Manager.ts";
import * as IpcChannels from "../../channels.ts";
import * as DesktopIpc from "../../DesktopIpc.ts";
import { runAutomationInputBeforeExpiry } from "./helpers.ts";

export const automationRenewForeground = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_RENEW_FOREGROUND_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.automationRenewForeground")(function* () {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.renewAutomationForeground();
  }),
});

export const automationStatus = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_STATUS_CHANNEL,
  payload: DesktopPreviewTabInputSchema,
  result: DesktopPreviewAutomationStatusSchema,
  handler: Effect.fn("desktop.ipc.preview.automationStatus")(function* ({ tabId }) {
    const manager = yield* PreviewManager.PreviewManager;
    return yield* manager.automationStatus(tabId);
  }),
});

export const automationSnapshot = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_SNAPSHOT_CHANNEL,
  payload: DesktopPreviewTabInputSchema.mapFields((fields) => ({
    ...fields,
    thumbnail: Schema.optionalKey(Schema.Literal(true)),
  })),
  result: PreviewAutomationSnapshot,
  handler: Effect.fn("desktop.ipc.preview.automationSnapshot")(function* ({ tabId, thumbnail }) {
    const manager = yield* PreviewManager.PreviewManager;
    return yield* manager.automationSnapshot(tabId, thumbnail);
  }),
});

export const automationClick = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_CLICK_CHANNEL,
  payload: DesktopPreviewAutomationClickInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.automationClick")(function* ({
    tabId,
    input,
    expiresAt,
    remoteUserInput,
  }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* runAutomationInputBeforeExpiry({
      operation: "click",
      tabId,
      expiresAt,
      effect: manager.automationClick(tabId, input, { expiresAt, remoteUserInput }),
    });
  }),
});

export const automationDrag = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_DRAG_CHANNEL,
  payload: DesktopPreviewAutomationDragInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.automationDrag")(function* ({
    tabId,
    input,
    expiresAt,
    remoteUserInput,
  }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* runAutomationInputBeforeExpiry({
      operation: "drag",
      tabId,
      expiresAt,
      effect: manager.automationDrag(tabId, input, { expiresAt, remoteUserInput }),
    });
  }),
});

export const automationContextMenu = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_CONTEXT_MENU_CHANNEL,
  payload: DesktopPreviewAutomationContextMenuInputSchema,
  result: PreviewAutomationContextMenuResult,
  handler: Effect.fn("desktop.ipc.preview.automationContextMenu")(function* ({
    tabId,
    input,
    expiresAt,
    remoteUserInput,
  }) {
    const manager = yield* PreviewManager.PreviewManager;
    return yield* runAutomationInputBeforeExpiry({
      operation: "contextMenu",
      tabId,
      expiresAt,
      effect: manager.automationContextMenu(tabId, input, { expiresAt, remoteUserInput }),
    });
  }),
});

export const automationType = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_TYPE_CHANNEL,
  payload: DesktopPreviewAutomationTypeInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.automationType")(function* ({
    tabId,
    input,
    expiresAt,
    remoteUserInput,
  }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* runAutomationInputBeforeExpiry({
      operation: "type",
      tabId,
      expiresAt,
      effect: manager.automationType(tabId, input, { expiresAt, remoteUserInput }),
    });
  }),
});

export const automationUpload = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_UPLOAD_CHANNEL,
  payload: DesktopPreviewAutomationUploadInputSchema,
  result: Schema.Struct({
    fileCount: Schema.Int.check(Schema.isGreaterThan(0)),
    fileNames: Schema.Array(Schema.String),
  }),
  handler: Effect.fn("desktop.ipc.preview.automationUpload")(function* ({ tabId, input }) {
    const manager = yield* PreviewManager.PreviewManager;
    return yield* manager.automationUpload(tabId, input);
  }),
});

export const automationSelectOption = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_SELECT_OPTION_CHANNEL,
  payload: DesktopPreviewAutomationSelectOptionInputSchema,
  result: Schema.Struct({
    value: Schema.String,
    label: Schema.String,
    index: Schema.Int,
  }),
  handler: Effect.fn("desktop.ipc.preview.automationSelectOption")(function* ({ tabId, input }) {
    const manager = yield* PreviewManager.PreviewManager;
    return yield* manager.automationSelectOption(tabId, input);
  }),
});

export const automationPress = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_PRESS_CHANNEL,
  payload: DesktopPreviewAutomationPressInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.automationPress")(function* ({
    tabId,
    input,
    expiresAt,
    remoteUserInput,
  }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* runAutomationInputBeforeExpiry({
      operation: "press",
      tabId,
      expiresAt,
      effect: manager.automationPress(tabId, input, { expiresAt, remoteUserInput }),
    });
  }),
});

export const automationScroll = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_SCROLL_CHANNEL,
  payload: DesktopPreviewAutomationScrollInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.automationScroll")(function* ({ tabId, input }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.automationScroll(tabId, input);
  }),
});

export const automationEvaluate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_EVALUATE_CHANNEL,
  payload: DesktopPreviewAutomationEvaluateInputSchema,
  result: Schema.Unknown,
  handler: Effect.fn("desktop.ipc.preview.automationEvaluate")(function* ({ tabId, input }) {
    const manager = yield* PreviewManager.PreviewManager;
    return yield* manager.automationEvaluate(tabId, input);
  }),
});

export const automationWaitFor = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_WAIT_FOR_CHANNEL,
  payload: DesktopPreviewAutomationWaitForInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.automationWaitFor")(function* ({ tabId, input }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.automationWaitFor(tabId, input);
  }),
});

export const automationWaitForDownload = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_AUTOMATION_WAIT_FOR_DOWNLOAD_CHANNEL,
  payload: DesktopPreviewAutomationWaitForDownloadInputSchema,
  result: DesktopPreviewAutomationWaitForDownloadResultSchema,
  handler: Effect.fn("desktop.ipc.preview.automationWaitForDownload")(function* ({ tabId, input }) {
    const manager = yield* PreviewManager.PreviewManager;
    return yield* manager.automationWaitForDownload(tabId, input);
  }),
});
