// @effect-diagnostics nodeBuiltinImport:off - adb, emulator, and avdmanager are host tools.
// @effect-diagnostics globalTimers:off - Polls child processes that live outside the Effect runtime.
// @effect-diagnostics globalDate:off - Short host-side caches and grace periods, not domain time.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  DeviceCreateInput,
  DeviceModelOption,
  DevicePlatformCatalog,
  DevicePlatformStatus,
  DeviceState,
  DeviceSummary,
  DeviceSystemOption,
} from "@t3tools/contracts";

import { emulatorDiscoveryDirs, readEmulatorDiscovery } from "./androidEmulatorControl.ts";
import {
  createAndroidEmulatorViewer,
  type AndroidSdk,
  type RunningEmulator,
} from "./androidEmulatorViewer.ts";
import {
  androidJavaHomeCandidates,
  androidSdkCandidates,
  avdNameFromDisplayName,
  parseAdbDevices,
  parseAvd,
  parseAvdmanagerDevices,
  parseEmulatorAvdName,
  parseIni,
  parseSystemImage,
} from "./androidEmulators.ts";
import {
  delay,
  DeviceToolError,
  exists,
  firstLine,
  isProcessAlive,
  readLogTail,
  type DeviceToolRuntime,
  type DeviceToolsInput,
} from "./deviceToolRuntime.ts";

const EMULATOR_EARLY_EXIT_MS = 5_000;
const EMULATOR_STARTING_GRACE_MS = 5 * 60_000;
const EMULATOR_STOPPING_GRACE_MS = 30_000;
const ANDROID_SERIAL_CACHE_MS = 2_000;
const ANDROID_PROFILE_CACHE_MS = 10 * 60_000;
const AVD_NAME = /^[\w.-]+$/u;

export function createAndroidEmulatorTools(input: DeviceToolsInput, runtime: DeviceToolRuntime) {
  const { run, openLogFor } = runtime;
  const launchedEmulators = new Map<string, { child: NodeChildProcess.ChildProcess; at: number }>();
  const stoppingEmulators = new Map<string, number>();
  let runningCache: { at: number; value: Map<string, RunningEmulator> } | null = null;
  let profileCache: { at: number; value: DeviceModelOption[] } | null = null;

  const executable = (dir: string, name: string, windowsExtension: string) =>
    NodePath.join(dir, input.platform === "win32" ? `${name}${windowsExtension}` : name);

  const findAndroidSdk = async (): Promise<AndroidSdk | null> => {
    for (const root of androidSdkCandidates(input)) {
      const adb = executable(NodePath.join(root, "platform-tools"), "adb", ".exe");
      if (!(await exists(adb))) continue;
      const emulator = executable(NodePath.join(root, "emulator"), "emulator", ".exe");
      const avdmanager = executable(
        NodePath.join(root, "cmdline-tools", "latest", "bin"),
        "avdmanager",
        ".bat",
      );
      let javaHome: string | null = null;
      for (const candidate of androidJavaHomeCandidates(input)) {
        if (await exists(executable(NodePath.join(candidate, "bin"), "java", ".exe"))) {
          javaHome = candidate;
          break;
        }
      }
      return {
        root,
        adb,
        emulator: (await exists(emulator)) ? emulator : null,
        avdmanager: (await exists(avdmanager)) ? avdmanager : null,
        javaHome,
        env: {
          ...input.env,
          ANDROID_HOME: root,
          ANDROID_SDK_ROOT: root,
          ...(javaHome ? { JAVA_HOME: javaHome } : {}),
        },
      };
    }
    return null;
  };

  const avdHome = () => {
    if (input.env.ANDROID_AVD_HOME) return input.env.ANDROID_AVD_HOME;
    if (input.env.ANDROID_USER_HOME) return NodePath.join(input.env.ANDROID_USER_HOME, "avd");
    return NodePath.join(input.home, ".android", "avd");
  };

  const avdDirectory = async (name: string): Promise<string> => {
    const ini = parseIni(
      await NodeFSP.readFile(NodePath.join(avdHome(), `${name}.ini`), "utf8").catch(() => ""),
    );
    return ini.get("path") ?? NodePath.join(avdHome(), `${name}.avd`);
  };

  const listAvds = async (): Promise<Array<Omit<DeviceSummary, "state">>> => {
    const entries = await NodeFSP.readdir(avdHome()).catch(() => [] as string[]);
    const avds = await Promise.all(
      entries
        .filter((entry) => entry.endsWith(".ini"))
        .map(async (entry) => {
          const name = entry.slice(0, -".ini".length);
          if (!AVD_NAME.test(name)) return null;
          const config = await NodeFSP.readFile(
            NodePath.join(await avdDirectory(name), "config.ini"),
            "utf8",
          ).catch(() => null);
          return config === null ? null : parseAvd({ name, config });
        }),
    );
    return avds
      .filter((avd): avd is Omit<DeviceSummary, "state"> => avd !== null)
      .toSorted((left, right) => left.name.localeCompare(right.name));
  };

  const readRunningEmulators = async (sdk: AndroidSdk): Promise<Map<string, RunningEmulator>> => {
    if (runningCache && Date.now() - runningCache.at < ANDROID_SERIAL_CACHE_MS) {
      return runningCache.value;
    }
    const [devices, discovered] = await Promise.all([
      run(sdk.adb, ["devices"], { env: sdk.env, timeoutMs: 15_000 }),
      readEmulatorDiscovery(emulatorDiscoveryDirs(input), isProcessAlive),
    ]);
    const adbSerials = parseAdbDevices(devices.stdout);
    const isBooted = async (serial: string) => {
      if (!adbSerials.some((entry) => entry.serial === serial && entry.online)) return false;
      const boot = await run(sdk.adb, ["-s", serial, "shell", "getprop", "sys.boot_completed"], {
        env: sdk.env,
        timeoutMs: 5_000,
      });
      return boot.stdout.trim() === "1";
    };
    const running = new Map<string, RunningEmulator>();
    await Promise.all([
      // Emulators write a discovery file with their name, serial, and control port.
      ...discovered.map(async (discovery) => {
        running.set(discovery.avdName, {
          serial: discovery.serial,
          booted: await isBooted(discovery.serial),
          discovery,
        });
      }),
      // Older emulators without one are asked their name over adb.
      ...adbSerials
        .filter(({ serial }) => !discovered.some((discovery) => discovery.serial === serial))
        .map(async ({ serial }) => {
          const nameResult = await run(sdk.adb, ["-s", serial, "emu", "avd", "name"], {
            env: sdk.env,
            timeoutMs: 5_000,
          });
          const name = parseEmulatorAvdName(nameResult.stdout);
          if (name !== null && !running.has(name)) {
            running.set(name, { serial, booted: await isBooted(serial), discovery: null });
          }
        }),
    ]);
    runningCache = { at: Date.now(), value: running };
    return running;
  };

  const emulatorState = (name: string, running: RunningEmulator | undefined): DeviceState => {
    const stoppingSince = stoppingEmulators.get(name);
    if (stoppingSince !== undefined) {
      if (running !== undefined && Date.now() - stoppingSince < EMULATOR_STOPPING_GRACE_MS) {
        return "stopping";
      }
      stoppingEmulators.delete(name);
    }
    if (running?.booted) return "on";
    if (running !== undefined) return "starting";
    const launched = launchedEmulators.get(name);
    if (
      launched &&
      launched.child.exitCode === null &&
      Date.now() - launched.at < EMULATOR_STARTING_GRACE_MS
    ) {
      return "starting";
    }
    return "off";
  };

  const androidStatus = (sdk: AndroidSdk | null): DevicePlatformStatus => {
    if (sdk === null) {
      return {
        platform: "android",
        available: false,
        detail: "Install Android Studio, then open it once so it downloads the Android SDK.",
      };
    }
    if (sdk.emulator === null) {
      return {
        platform: "android",
        available: false,
        detail: "Install the Android Emulator from Android Studio's SDK Manager.",
      };
    }
    return { platform: "android", available: true, detail: null };
  };

  const requireAndroid = async (): Promise<AndroidSdk & { readonly emulator: string }> => {
    const sdk = await findAndroidSdk();
    const status = androidStatus(sdk);
    if (sdk === null || sdk.emulator === null) {
      throw new DeviceToolError(status.detail ?? "The Android SDK is unavailable.");
    }
    return { ...sdk, emulator: sdk.emulator };
  };

  const requireAvd = async (name: string) => {
    if (!AVD_NAME.test(name)) throw new DeviceToolError("That emulator name is not valid.");
    const avd = (await listAvds()).find((candidate) => candidate.id === name);
    if (!avd) throw new DeviceToolError("This emulator no longer exists.");
    return avd;
  };

  const start = async (name: string) => {
    const sdk = await requireAndroid();
    const avd = await requireAvd(name);
    runningCache = null;
    const running = await readRunningEmulators(sdk);
    if (running.has(name)) return;
    const launched = launchedEmulators.get(name);
    if (launched && launched.child.exitCode === null) return;

    const { path: logPath, handle: log } = await openLogFor(`emulator-${name}`);
    let child: NodeChildProcess.ChildProcess;
    try {
      // No window: the device is shown in Solla Code. Detached so the emulator,
      // like a simulator, keeps running across server restarts.
      child = NodeChildProcess.spawn(
        sdk.emulator,
        ["-avd", name, "-no-window", "-no-audio", "-no-boot-anim"],
        { detached: true, stdio: ["ignore", log.fd, log.fd], env: sdk.env, windowsHide: true },
      );
    } finally {
      await log.close();
    }
    child.unref();
    stoppingEmulators.delete(name);
    launchedEmulators.set(name, { child, at: Date.now() });

    const exited = await Promise.race([
      new Promise<boolean>((resolve) => {
        child.once("exit", () => resolve(true));
        child.once("error", () => resolve(true));
      }),
      delay(EMULATOR_EARLY_EXIT_MS).then(() => false),
    ]);
    if (exited) {
      launchedEmulators.delete(name);
      const tail = await readLogTail(logPath);
      throw new DeviceToolError(
        tail ? `${avd.name} didn't start: ${tail}` : `${avd.name} didn't start.`,
      );
    }
  };

  const stop = async (name: string) => {
    const sdk = await requireAndroid();
    runningCache = null;
    const running = (await readRunningEmulators(sdk)).get(name);
    launchedEmulators.delete(name);
    if (!running) return;
    stoppingEmulators.set(name, Date.now());
    const result = await run(sdk.adb, ["-s", running.serial, "emu", "kill"], {
      env: sdk.env,
      timeoutMs: 15_000,
    });
    runningCache = null;
    if (!result.ok) {
      stoppingEmulators.delete(name);
      throw new DeviceToolError(
        `Couldn't shut down the emulator: ${firstLine(result.stderr) || "adb did not answer"}`,
      );
    }
  };

  const androidModels = async (sdk: AndroidSdk): Promise<DeviceModelOption[]> => {
    if (profileCache && Date.now() - profileCache.at < ANDROID_PROFILE_CACHE_MS) {
      return profileCache.value;
    }
    if (sdk.avdmanager === null || sdk.javaHome === null) return [];
    const result = await run(sdk.avdmanager, ["list", "device"], {
      env: sdk.env,
      timeoutMs: 60_000,
    });
    const models = parseAvdmanagerDevices(result.stdout);
    if (models.length > 0) profileCache = { at: Date.now(), value: models };
    return models;
  };

  const androidSystems = async (sdk: AndroidSdk): Promise<DeviceSystemOption[]> => {
    const imagesRoot = NodePath.join(sdk.root, "system-images");
    const images: Array<{ id: string; name: string; apiLevel: number }> = [];
    for (const platformDir of await NodeFSP.readdir(imagesRoot).catch(() => [] as string[])) {
      for (const tagDir of await NodeFSP.readdir(NodePath.join(imagesRoot, platformDir)).catch(
        () => [] as string[],
      )) {
        for (const abiDir of await NodeFSP.readdir(
          NodePath.join(imagesRoot, platformDir, tagDir),
        ).catch(() => [] as string[])) {
          const properties = await NodeFSP.readFile(
            NodePath.join(imagesRoot, platformDir, tagDir, abiDir, "source.properties"),
            "utf8",
          ).catch(() => null);
          if (properties === null) continue;
          const image = parseSystemImage(
            ["system-images", platformDir, tagDir, abiDir].join("/"),
            properties,
          );
          if (image) images.push(image);
        }
      }
    }
    return images
      .toSorted(
        (left, right) => right.apiLevel - left.apiLevel || left.name.localeCompare(right.name),
      )
      .map(({ id, name }) => ({ id, name, modelIds: [] }));
  };

  const catalog = async (): Promise<DevicePlatformCatalog | null> => {
    const sdk = await findAndroidSdk();
    if (sdk === null || sdk.emulator === null) return null;
    const [models, systems] = await Promise.all([androidModels(sdk), androidSystems(sdk)]);
    let detail: string | null = null;
    if (sdk.avdmanager === null) {
      detail =
        "Adding emulators needs the Android SDK Command-line Tools. Install them from Android Studio's SDK Manager, under SDK Tools.";
    } else if (sdk.javaHome === null) {
      detail = "Adding emulators needs Java. Android Studio includes it; install Android Studio.";
    } else if (systems.length === 0) {
      detail = "Install an Android system image from Android Studio's SDK Manager first.";
    }
    return { platform: "android", models, systems, detail };
  };

  const create = async (request: DeviceCreateInput): Promise<DeviceSummary> => {
    const sdk = await requireAndroid();
    const androidCatalog = await catalog();
    if (androidCatalog?.detail) throw new DeviceToolError(androidCatalog.detail);
    if (!androidCatalog?.systems.some((system) => system.id === request.systemId)) {
      throw new DeviceToolError("That Android system image isn't installed.");
    }
    if (!androidCatalog.models.some((model) => model.id === request.modelId)) {
      throw new DeviceToolError("That device model isn't available.");
    }
    const taken = new Set((await listAvds()).map((avd) => avd.id.toLowerCase()));
    const base = avdNameFromDisplayName(request.name);
    let name = base;
    for (let suffix = 2; taken.has(name.toLowerCase()); suffix += 1) name = `${base}_${suffix}`;

    const result = await run(
      sdk.avdmanager!,
      ["create", "avd", "-n", name, "-k", request.systemId, "-d", request.modelId],
      // Answers "Do you wish to create a custom hardware profile?"
      { env: sdk.env, timeoutMs: 120_000, input: "no\n" },
    );
    if (!result.ok) {
      const reason =
        firstLine(result.stderr.replace(/^Warning:.*$/gmu, "")) || firstLine(result.stdout);
      throw new DeviceToolError(
        reason ? `Couldn't add the emulator: ${reason}` : "Couldn't add the emulator.",
      );
    }
    const configPath = NodePath.join(await avdDirectory(name), "config.ini");
    const config = await NodeFSP.readFile(configPath, "utf8").catch(() => null);
    if (config !== null) {
      const lines = config
        .split(/\r?\n/u)
        .filter((line) => line.length > 0 && !line.startsWith("avd.ini.displayname="));
      lines.push(`avd.ini.displayname=${request.name.replaceAll(/[\r\n]/gu, " ")}`);
      await NodeFSP.writeFile(configPath, `${lines.join("\n")}\n`);
    }
    const created = (await listAvds()).find((avd) => avd.id === name);
    if (!created) throw new DeviceToolError("The emulator was added but couldn't be read back.");
    return { ...created, state: "off" };
  };

  const remove = async (name: string) => {
    const sdk = await requireAndroid();
    const avd = await requireAvd(name);
    await stop(name);
    for (let attempt = 0; attempt < 30; attempt += 1) {
      runningCache = null;
      if (!(await readRunningEmulators(sdk)).has(name)) break;
      await delay(500);
    }
    if (sdk.avdmanager !== null && sdk.javaHome !== null) {
      const result = await run(sdk.avdmanager, ["delete", "avd", "-n", name], {
        env: sdk.env,
        timeoutMs: 60_000,
      });
      if (result.ok) return;
    }
    // avdmanager deletes exactly these two: the AVD's folder and its pointer file.
    const directory = await avdDirectory(name);
    if (!directory.endsWith(".avd")) {
      throw new DeviceToolError(
        `Couldn't remove ${avd.name}: its folder is not an emulator folder.`,
      );
    }
    await NodeFSP.rm(directory, { recursive: true, force: true });
    await NodeFSP.rm(NodePath.join(avdHome(), `${name}.ini`), { force: true });
  };

  const viewer = createAndroidEmulatorViewer({
    run,
    findAndroidSdk,
    readRunningEmulators,
    avdDirectory,
    requireAvd,
    startEmulator: start,
  });

  return {
    list: async (): Promise<{
      readonly status: DevicePlatformStatus;
      readonly devices: DeviceSummary[];
    }> => {
      const sdk = await findAndroidSdk();
      const status = androidStatus(sdk);
      const devices: DeviceSummary[] = [];
      if (sdk !== null && status.available) {
        const [avds, running] = await Promise.all([listAvds(), readRunningEmulators(sdk)]);
        for (const avd of avds) {
          devices.push({ ...avd, state: emulatorState(avd.id, running.get(avd.id)) });
        }
      }
      return { status, devices };
    },
    catalog,
    create,
    remove,
    start,
    stop,
    view: viewer.view,
    dispose: viewer.dispose,
  };
}
