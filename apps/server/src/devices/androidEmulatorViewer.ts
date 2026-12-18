// @effect-diagnostics nodeBuiltinImport:off - adb and the emulator are host tools.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { DeviceViewResult } from "@t3tools/contracts";

import { EmulatorControl, type EmulatorDiscovery } from "./androidEmulatorControl.ts";
import { parseIni } from "./androidEmulators.ts";
import { adbAndroidScreen, grpcAndroidScreen } from "./androidScreens.ts";
import { startAndroidViewer, type AndroidScreen, type AndroidViewer } from "./androidViewer.ts";
import { runBinary, type DeviceToolRuntime } from "./deviceToolRuntime.ts";

export interface AndroidSdk {
  readonly root: string;
  readonly adb: string;
  readonly emulator: string | null;
  readonly avdmanager: string | null;
  readonly javaHome: string | null;
  readonly env: NodeJS.ProcessEnv;
}

export interface RunningEmulator {
  readonly serial: string;
  readonly booted: boolean;
  readonly discovery: EmulatorDiscovery | null;
}

export function createAndroidEmulatorViewer(deps: {
  readonly run: DeviceToolRuntime["run"];
  readonly findAndroidSdk: () => Promise<AndroidSdk | null>;
  readonly readRunningEmulators: (sdk: AndroidSdk) => Promise<Map<string, RunningEmulator>>;
  readonly avdDirectory: (name: string) => Promise<string>;
  readonly requireAvd: (name: string) => Promise<unknown>;
  readonly startEmulator: (name: string) => Promise<void>;
}) {
  const { run, findAndroidSdk, readRunningEmulators, avdDirectory, requireAvd, startEmulator } =
    deps;
  let androidViewer: Promise<AndroidViewer> | null = null;
  const androidScreens = new Map<
    string,
    { key: string; screen: AndroidScreen; control: EmulatorControl | null }
  >();
  const handwritingOff = new Set<string>();

  const screenFor = async (name: string): Promise<AndroidScreen | null> => {
    const sdk = await findAndroidSdk();
    if (sdk === null) return null;
    const running = (await readRunningEmulators(sdk)).get(name);
    if (!running) return null;
    const key = `${running.serial}:${running.discovery?.pid ?? "adb"}`;
    if (running.booted && !handwritingOff.has(key)) {
      // The emulator's touchscreen reports stylus buttons, so Android reads
      // mouse clicks as a pen and interrupts with its handwriting tutorial.
      handwritingOff.add(key);
      void run(
        sdk.adb,
        [
          "-s",
          running.serial,
          "shell",
          "settings",
          "put",
          "secure",
          "stylus_handwriting_enabled",
          "0",
        ],
        { env: sdk.env, timeoutMs: 10_000 },
      );
    }
    const cached = androidScreens.get(name);
    if (cached?.key === key) return cached.screen;
    cached?.control?.close();

    const adb = async (args: ReadonlyArray<string>) => {
      await run(sdk.adb, ["-s", running.serial, ...args], {
        env: sdk.env,
        timeoutMs: 10_000,
      });
    };
    let control: EmulatorControl | null = null;
    let screen: AndroidScreen;
    const port = running.discovery?.grpcPort;
    const token = running.discovery?.grpcToken;
    if (port && token) {
      control = new EmulatorControl(port, token);
      const config = parseIni(
        await NodeFSP.readFile(NodePath.join(await avdDirectory(name), "config.ini"), "utf8").catch(
          () => "",
        ),
      );
      const width = Number(config.get("hw.lcd.width"));
      const height = Number(config.get("hw.lcd.height"));
      screen = grpcAndroidScreen({
        control,
        panel: width > 0 && height > 0 ? { width, height } : null,
        adb,
      });
    } else {
      screen = adbAndroidScreen({
        capture: async () => {
          const png = await runBinary(
            sdk.adb,
            ["-s", running.serial, "exec-out", "screencap", "-p"],
            sdk.env,
          );
          if (png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) {
            throw new Error("The emulator returned no screen yet.");
          }
          return png;
        },
        adb,
      });
    }
    androidScreens.set(name, { key, screen, control });
    return screen;
  };

  const ensureAndroidViewer = () => {
    androidViewer ??= startAndroidViewer({ screenFor }).catch((cause: unknown) => {
      androidViewer = null;
      throw cause;
    });
    return androidViewer;
  };

  const view = async (name: string): Promise<DeviceViewResult> => {
    await requireAvd(name);
    await startEmulator(name);
    const viewer = await ensureAndroidViewer();
    return { url: viewer.urlFor(name) };
  };

  const dispose = async () => {
    for (const { control } of androidScreens.values()) control?.close();
    androidScreens.clear();
    const viewer = await androidViewer?.catch(() => null);
    await viewer?.close();
  };

  return {
    view,
    dispose,
  };
}
