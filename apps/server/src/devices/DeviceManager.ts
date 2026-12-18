// @effect-diagnostics nodeBuiltinImport:off - simctl, adb, and the emulator are host tools.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DeviceError,
  type DeviceCatalog,
  type DeviceCreateInput,
  type DeviceListResult,
  type DevicePlatformCatalog,
  type DevicePowerInput,
  type DeviceRef,
  type DeviceSummary,
  type DeviceViewResult,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { scrubServerProcessEnv } from "../process/scrubServerEnv.ts";

import { createAndroidEmulatorTools } from "./androidEmulatorTools.ts";
import {
  createDeviceToolRuntime,
  DeviceToolError,
  openPrivateDeviceLogFile,
  prepareDeviceCommandSpawn,
  type DeviceToolsInput,
} from "./deviceToolRuntime.ts";
import { createIosSimulatorTools } from "./iosSimulatorTools.ts";

export { openPrivateDeviceLogFile, prepareDeviceCommandSpawn };

export class DeviceManager extends Context.Service<
  DeviceManager,
  {
    readonly list: Effect.Effect<DeviceListResult, DeviceError>;
    readonly catalog: Effect.Effect<DeviceCatalog, DeviceError>;
    readonly create: (input: DeviceCreateInput) => Effect.Effect<DeviceSummary, DeviceError>;
    readonly remove: (ref: DeviceRef) => Effect.Effect<void, DeviceError>;
    readonly setPower: (input: DevicePowerInput) => Effect.Effect<void, DeviceError>;
    readonly view: (ref: DeviceRef) => Effect.Effect<DeviceViewResult, DeviceError>;
    /** Stops a device's viewer after the device went off some other way. */
    readonly stopView: (ref: DeviceRef) => Effect.Effect<void, DeviceError>;
  }
>()("t3/devices/DeviceManager") {}

/**
 * iOS simulators through `xcrun simctl` and serve-sim, Android emulators
 * through the Android SDK's adb, emulator, and avdmanager. Simulators and
 * emulators keep running when the server stops; the serve-sim viewers this
 * server started do not.
 */
export function makeDeviceTools(input: DeviceToolsInput) {
  const runtime = createDeviceToolRuntime(input);
  const ios = createIosSimulatorTools(input, runtime);
  const android = createAndroidEmulatorTools(input, runtime);

  return {
    list: async (): Promise<DeviceListResult> => {
      const [iosResult, androidResult] = await Promise.all([ios.list(), android.list()]);
      return {
        platforms: [iosResult.status, androidResult.status],
        devices: [...iosResult.devices, ...androidResult.devices],
      };
    },
    catalog: async (): Promise<DeviceCatalog> => {
      const [iosCatalog, androidCatalog] = await Promise.all([ios.catalog(), android.catalog()]);
      const platforms: DevicePlatformCatalog[] = [];
      if (iosCatalog !== null) platforms.push(iosCatalog);
      if (androidCatalog !== null) platforms.push(androidCatalog);
      return { platforms };
    },
    create: (request: DeviceCreateInput) =>
      request.platform === "ios" ? ios.create(request) : android.create(request),
    remove: (ref: DeviceRef) =>
      runtime.serialized(`${ref.platform}:${ref.id}`, () =>
        ref.platform === "ios" ? ios.remove(ref.id) : android.remove(ref.id),
      ),
    setPower: (request: DevicePowerInput) =>
      runtime.serialized(`${request.platform}:${request.id}`, () => {
        if (request.platform === "ios") return ios.setPower(request.id, request.on);
        return request.on ? android.start(request.id) : android.stop(request.id);
      }),
    view: (ref: DeviceRef) =>
      runtime.serialized(`${ref.platform}:${ref.id}`, () =>
        ref.platform === "ios" ? ios.view(ref.id) : android.view(ref.id),
      ),
    stopView: (ref: DeviceRef) =>
      runtime.serialized(`${ref.platform}:${ref.id}`, async () => {
        // The Android viewer is one in-process page shared by every emulator.
        if (ref.platform === "ios") await ios.stopView(ref.id);
      }),
    dispose: async () => {
      ios.dispose();
      await android.dispose();
    },
  };
}

function toDeviceError(action: string, cause: unknown): DeviceError {
  if (cause instanceof DeviceToolError) return new DeviceError({ message: cause.message });
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new DeviceError({ message: `Couldn't ${action}: ${detail}` });
}

export const layer = Layer.effect(
  DeviceManager,
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    const serverConfig = Option.getOrNull(yield* Effect.serviceOption(ServerConfig.ServerConfig));
    const tools = makeDeviceTools({
      env: scrubServerProcessEnv(process.env),
      home: NodeOS.homedir(),
      platform,
      ...(serverConfig ? { logsDir: NodePath.join(serverConfig.logsDir, "devices") } : {}),
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => tools.dispose()));
    const call = <A>(action: string, task: () => Promise<A>) =>
      Effect.tryPromise({ try: task, catch: (cause) => toDeviceError(action, cause) });
    return DeviceManager.of({
      list: call("list devices", tools.list),
      catalog: call("read the device catalog", tools.catalog),
      create: (request) => call("add the device", () => tools.create(request)),
      remove: (ref) => call("remove the device", () => tools.remove(ref)),
      setPower: (request) =>
        call(request.on ? "start the device" : "shut down the device", () =>
          tools.setPower(request),
        ),
      view: (ref) => call("open the device", () => tools.view(ref)),
      stopView: (ref) => call("close the device view", () => tools.stopView(ref)),
    });
  }),
);
