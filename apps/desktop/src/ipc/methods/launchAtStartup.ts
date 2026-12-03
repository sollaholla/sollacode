import { DesktopLaunchAtStartupStateSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopLaunchAtStartup from "../../app/DesktopLaunchAtStartup.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const getLaunchAtStartupState = makeIpcMethod({
  channel: IpcChannels.GET_LAUNCH_AT_STARTUP_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopLaunchAtStartupStateSchema,
  handler: Effect.fn("desktop.ipc.launchAtStartup.getState")(function* () {
    const launchAtStartup = yield* DesktopLaunchAtStartup.DesktopLaunchAtStartup;
    return yield* launchAtStartup.getState;
  }),
});

export const setLaunchAtStartupEnabled = makeIpcMethod({
  channel: IpcChannels.SET_LAUNCH_AT_STARTUP_ENABLED_CHANNEL,
  payload: Schema.Boolean,
  result: DesktopLaunchAtStartupStateSchema,
  handler: Effect.fn("desktop.ipc.launchAtStartup.setEnabled")(function* (enabled) {
    const launchAtStartup = yield* DesktopLaunchAtStartup.DesktopLaunchAtStartup;
    return yield* launchAtStartup.setEnabled(enabled);
  }),
});
