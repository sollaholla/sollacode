import { DesktopPrimaryConnectionPhase } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const reportPrimaryConnection = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REPORT_PRIMARY_CONNECTION_CHANNEL,
  payload: DesktopPrimaryConnectionPhase,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.mainWindow.reportPrimaryConnection")(function* (phase, event) {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    yield* desktopWindow.reportPrimaryConnection(phase, event.sender?.id);
  }),
});
