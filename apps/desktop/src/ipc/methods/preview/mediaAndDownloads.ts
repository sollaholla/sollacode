import {
  DesktopPreviewAnnotationThemeInputSchema,
  DesktopPreviewArtifactInputSchema,
  DesktopPreviewRecordingArtifactSchema,
  DesktopPreviewRecordingSaveInputSchema,
  DesktopPreviewRemoteFrameStartInputSchema,
  DesktopPreviewScreenshotArtifactSchema,
  DesktopPreviewSetDownloadDirectoryInputSchema,
  DesktopPreviewTabInputSchema,
  DesktopPreviewVideoSourceSchema,
  PreviewAnnotationPayloadSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { previewBrowserProfileScope } from "../../../preview/browserProfileScope.ts";
import * as PreviewManager from "../../../preview/Manager.ts";
import * as IpcChannels from "../../channels.ts";
import * as DesktopIpc from "../../DesktopIpc.ts";
import { tabMethod } from "./helpers.ts";

export const setPreviewDownloadDirectory = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_DOWNLOAD_DIRECTORY_CHANNEL,
  payload: DesktopPreviewSetDownloadDirectoryInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.setDownloadDirectory")(function* ({
    environmentId,
    threadId,
    browserProfile,
    directory,
  }) {
    const manager = yield* PreviewManager.PreviewManager;
    // The same scope `getConfig` derives, so the directory lands on the very
    // partition this thread's tabs download through. A project's threads share
    // that partition but can sit in different worktrees, so it is held per thread.
    yield* manager.setDownloadDirectory(
      previewBrowserProfileScope(environmentId, browserProfile),
      directory,
      threadId,
    );
  }),
});

export const revealPreviewDownload = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_REVEAL_DOWNLOAD_CHANNEL,
  payload: Schema.Struct({ path: Schema.String }),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.revealDownload")(function* ({ path }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.revealDownload(path);
  }),
});

export const answerPreviewDownloadApproval = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_ANSWER_DOWNLOAD_APPROVAL_CHANNEL,
  payload: Schema.Struct({
    id: Schema.String,
    decision: Schema.Literals(["allow-domain", "allow-once", "deny"]),
  }),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.answerDownloadApproval")(function* ({ id, decision }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.answerDownloadApproval(id, decision);
  }),
});

export const forgetDownloadDomains = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_FORGET_DOWNLOAD_DOMAINS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.forgetDownloadDomains")(function* () {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.forgetDownloadDomains();
  }),
});

export const setAnnotationTheme = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_SET_ANNOTATION_THEME_CHANNEL,
  payload: DesktopPreviewAnnotationThemeInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.setAnnotationTheme")(function* ({ theme }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.setAnnotationTheme(theme);
  }),
});

export const pickElement = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_PICK_ELEMENT_CHANNEL,
  payload: DesktopPreviewTabInputSchema,
  result: Schema.NullOr(PreviewAnnotationPayloadSchema),
  handler: Effect.fn("desktop.ipc.preview.pickElement")(function* ({ tabId }) {
    const manager = yield* PreviewManager.PreviewManager;
    return yield* manager.pickElement(tabId);
  }),
});

export const cancelPickElement = tabMethod(
  IpcChannels.PREVIEW_CANCEL_PICK_ELEMENT_CHANNEL,
  "desktop.ipc.preview.cancelPickElement",
  (manager, tabId) => manager.cancelPickElement(tabId),
);

export const captureScreenshot = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_CAPTURE_SCREENSHOT_CHANNEL,
  payload: DesktopPreviewTabInputSchema,
  result: DesktopPreviewScreenshotArtifactSchema,
  handler: Effect.fn("desktop.ipc.preview.captureScreenshot")(function* ({ tabId }) {
    const manager = yield* PreviewManager.PreviewManager;
    return yield* manager.captureScreenshot(tabId);
  }),
});

export const getTabVideoSource = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_GET_TAB_VIDEO_SOURCE_CHANNEL,
  payload: DesktopPreviewTabInputSchema,
  result: Schema.NullOr(DesktopPreviewVideoSourceSchema),
  handler: Effect.fn("desktop.ipc.preview.getTabVideoSource")(function* ({ tabId }, event) {
    if (event.sender === undefined) return null;
    const manager = yield* PreviewManager.PreviewManager;
    return yield* manager.getTabVideoSource(tabId, event.sender.id);
  }),
});

export const getTabAudioSource = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_GET_TAB_AUDIO_SOURCE_CHANNEL,
  payload: DesktopPreviewTabInputSchema,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.preview.getTabAudioSource")(function* ({ tabId }) {
    const manager = yield* PreviewManager.PreviewManager;
    return yield* manager.getTabAudioSource(tabId);
  }),
});

export const startRemoteFrames = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_REMOTE_FRAMES_START_CHANNEL,
  payload: DesktopPreviewRemoteFrameStartInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.startRemoteFrames")(function* ({
    tabId,
    maxWidth,
    maxHeight,
  }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.startRemoteFrames(tabId, { maxWidth, maxHeight });
  }),
});

export const stopRemoteFrames = tabMethod(
  IpcChannels.PREVIEW_REMOTE_FRAMES_STOP_CHANNEL,
  "desktop.ipc.preview.stopRemoteFrames",
  (manager, tabId) => manager.stopRemoteFrames(tabId),
);

export const refreshRemoteFrame = tabMethod(
  IpcChannels.PREVIEW_REMOTE_FRAMES_REFRESH_CHANNEL,
  "desktop.ipc.preview.refreshRemoteFrame",
  (manager, tabId) => manager.refreshRemoteFrame(tabId),
);

export const revealArtifact = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_REVEAL_ARTIFACT_CHANNEL,
  payload: DesktopPreviewArtifactInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.revealArtifact")(function* ({ path }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.revealArtifact(path);
  }),
});

export const copyArtifactToClipboard = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_COPY_ARTIFACT_CHANNEL,
  payload: DesktopPreviewArtifactInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.copyArtifactToClipboard")(function* ({ path }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.copyArtifactToClipboard(path);
  }),
});

export const openPictureInPicture = tabMethod(
  IpcChannels.PREVIEW_PICTURE_IN_PICTURE_OPEN_CHANNEL,
  "desktop.ipc.preview.openPictureInPicture",
  (manager, tabId) => manager.openPictureInPicture(tabId),
);

export const closePictureInPicture = tabMethod(
  IpcChannels.PREVIEW_PICTURE_IN_PICTURE_CLOSE_CHANNEL,
  "desktop.ipc.preview.closePictureInPicture",
  (manager, tabId) => manager.closePictureInPicture(tabId),
);

export const startRecording = tabMethod(
  IpcChannels.PREVIEW_RECORDING_START_CHANNEL,
  "desktop.ipc.preview.startRecording",
  (manager, tabId) => manager.startRecording(tabId),
);

export const stopRecording = tabMethod(
  IpcChannels.PREVIEW_RECORDING_STOP_CHANNEL,
  "desktop.ipc.preview.stopRecording",
  (manager, tabId) => manager.stopRecording(tabId),
);

export const saveRecording = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_RECORDING_SAVE_CHANNEL,
  payload: DesktopPreviewRecordingSaveInputSchema,
  result: DesktopPreviewRecordingArtifactSchema,
  handler: Effect.fn("desktop.ipc.preview.saveRecording")(function* ({ tabId, mimeType, data }) {
    const manager = yield* PreviewManager.PreviewManager;
    return yield* manager.saveRecording(tabId, mimeType, data);
  }),
});
