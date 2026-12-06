import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ElectronWindow from "../../../electron/ElectronWindow.ts";
import * as PreviewManager from "../../../preview/Manager.ts";
import * as IpcChannels from "../../channels.ts";
import { installAccountForwarding } from "./accountsAndCredentials.ts";

export const installPreviewEventForwarding = Effect.fn(
  "desktop.ipc.preview.installEventForwarding",
)(function* () {
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const manager = yield* PreviewManager.PreviewManager;
  yield* manager.subscribeStateChanges((tabId, state) =>
    electronWindow.sendAll(IpcChannels.PREVIEW_STATE_CHANGE_CHANNEL, tabId, state),
  );
  yield* manager.subscribeVideoSourceChanges((tabId) =>
    electronWindow.sendAll(IpcChannels.PREVIEW_TAB_VIDEO_SOURCE_CHANGED_CHANNEL, tabId),
  );
  yield* installAccountForwarding();
  yield* manager.subscribeRecordingFrames((frame) =>
    electronWindow.sendAll(IpcChannels.PREVIEW_RECORDING_FRAME_CHANNEL, frame),
  );
  // Remote viewers' pictures go only to the main window: it hosts the guests
  // and the automation host that relays them, and a picture is large.
  yield* manager.subscribeRemoteFrames((frame) =>
    electronWindow.main.pipe(
      Effect.flatMap((main) =>
        Option.isSome(main)
          ? Effect.sync(() =>
              main.value.webContents.send(IpcChannels.PREVIEW_REMOTE_FRAME_CHANNEL, frame),
            )
          : electronWindow.sendAll(IpcChannels.PREVIEW_REMOTE_FRAME_CHANNEL, frame),
      ),
      Effect.ignore,
    ),
  );
  yield* manager.subscribePointerEvents((event) =>
    electronWindow.sendAll(IpcChannels.PREVIEW_POINTER_EVENT_CHANNEL, event),
  );
  yield* manager.subscribeNewTabRequests((request) =>
    electronWindow.sendAll(IpcChannels.PREVIEW_NEW_TAB_REQUEST_CHANNEL, request),
  );
});
