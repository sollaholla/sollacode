import {
  DesktopHostElevationApplyInputSchema,
  DesktopHostElevationApplyResultSchema,
  DesktopHostElevationDetectedPromptSchema,
  DesktopHostElevationStatusSchema,
  type DesktopPasskeyVerificationRequest,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import { HostElevationManager } from "../../app/HostElevationManager.ts";
import { desktopPasskeyApprovalGate } from "../../app/PasskeyApprovalGate.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

class DesktopHostElevationError extends Schema.TaggedErrorClass<DesktopHostElevationError>()(
  "DesktopHostElevationError",
  {
    detail: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

function elevationError(cause: unknown): DesktopHostElevationError {
  return new DesktopHostElevationError({
    detail: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

let cachedManager: HostElevationManager | null = null;
function managerForPlatform(platform: NodeJS.Platform): HostElevationManager {
  cachedManager ??= new HostElevationManager({
    platform,
    userDataDir: Electron.app.getPath("userData"),
  });
  return cachedManager;
}

export const getHostElevationStatus = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HOST_ELEVATION_GET_STATUS_CHANNEL,
  payload: Schema.Struct({}),
  result: DesktopHostElevationStatusSchema,
  handler: Effect.fn("desktop.ipc.hostElevation.getStatus")(function* () {
    const platform = yield* HostProcessPlatform;
    return yield* Effect.tryPromise({
      try: () => managerForPlatform(platform).getStatus(),
      catch: elevationError,
    });
  }),
});

export const installWindowsElevationService = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HOST_ELEVATION_INSTALL_WINDOWS_SERVICE_CHANNEL,
  payload: Schema.Struct({}),
  result: DesktopHostElevationStatusSchema,
  handler: Effect.fn("desktop.ipc.hostElevation.installWindowsService")(function* () {
    const platform = yield* HostProcessPlatform;
    return yield* Effect.tryPromise({
      try: () => managerForPlatform(platform).installWindowsService(),
      catch: elevationError,
    });
  }),
});

export const uninstallWindowsElevationService = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HOST_ELEVATION_UNINSTALL_WINDOWS_SERVICE_CHANNEL,
  payload: Schema.Struct({}),
  result: DesktopHostElevationStatusSchema,
  handler: Effect.fn("desktop.ipc.hostElevation.uninstallWindowsService")(function* () {
    const platform = yield* HostProcessPlatform;
    return yield* Effect.tryPromise({
      try: () => managerForPlatform(platform).uninstallWindowsService(),
      catch: elevationError,
    });
  }),
});

export const pollHostElevationPrompt = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HOST_ELEVATION_POLL_PROMPT_CHANNEL,
  payload: Schema.Struct({ enabled: Schema.optional(Schema.Boolean) }),
  result: Schema.NullOr(DesktopHostElevationDetectedPromptSchema),
  handler: Effect.fn("desktop.ipc.hostElevation.pollPrompt")(function* ({ enabled }) {
    const platform = yield* HostProcessPlatform;
    return yield* Effect.tryPromise({
      try: () => managerForPlatform(platform).pollPrompt(enabled),
      catch: elevationError,
    });
  }),
});

export const applyHostElevationResponse = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HOST_ELEVATION_APPLY_RESPONSE_CHANNEL,
  payload: DesktopHostElevationApplyInputSchema,
  result: DesktopHostElevationApplyResultSchema,
  handler: Effect.fn("desktop.ipc.hostElevation.applyResponse")(function* (input) {
    const platform = yield* HostProcessPlatform;
    return yield* Effect.tryPromise({
      try: () => managerForPlatform(platform).applyPromptResponse(input),
      catch: elevationError,
    });
  }),
});

export const setPasskeyApprovalRequired = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HOST_ELEVATION_SET_PASSKEY_APPROVAL_REQUIRED_CHANNEL,
  payload: Schema.Struct({ required: Schema.Boolean }),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.hostElevation.setPasskeyApprovalRequired")(function* (input) {
    yield* Effect.sync(() => {
      desktopPasskeyApprovalGate.setRequired(input.required);
    });
  }),
});

export const resolvePasskeyVerification = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HOST_ELEVATION_RESOLVE_PASSKEY_VERIFICATION_CHANNEL,
  payload: Schema.Struct({
    requestId: Schema.String.check(Schema.isMinLength(1)),
    approved: Schema.Boolean,
  }),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.hostElevation.resolvePasskeyVerification")(function* (input) {
    yield* Effect.sync(() => {
      desktopPasskeyApprovalGate.resolveApproval(input.requestId, input.approved);
    });
  }),
});

/** Broadcasts interactive passkey verification requests from main to primary app windows only. */
export const installHostElevationEventForwarding = Effect.fn(
  "desktop.ipc.hostElevation.installForwarding",
)(function* () {
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      desktopPasskeyApprovalGate.subscribe((request: DesktopPasskeyVerificationRequest) => {
        for (const window of Electron.BrowserWindow.getAllWindows()) {
          if (window.isDestroyed() || electronWindow.isAuxiliaryWindowId(window.id)) continue;
          window.webContents.send(IpcChannels.HOST_ELEVATION_PASSKEY_REQUESTED_CHANNEL, request);
        }
      }),
    ),
    (unsubscribe) => Effect.sync(() => unsubscribe()),
  );
});
