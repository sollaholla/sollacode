// @effect-diagnostics nodeBuiltinImport:off - simctl and serve-sim are host tools.
// @effect-diagnostics globalTimers:off - Polls child processes that live outside the Effect runtime.
// @effect-diagnostics globalDate:off - Short host-side startup deadlines, not domain time.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  DeviceCreateInput,
  DevicePlatformCatalog,
  DevicePlatformStatus,
  DeviceSummary,
  DeviceViewResult,
} from "@t3tools/contracts";

import {
  delay,
  DeviceToolError,
  firstLine,
  isProcessAlive,
  readLogTail,
  type DeviceToolRuntime,
  type DeviceToolsInput,
} from "./deviceToolRuntime.ts";
import {
  parseServeSimServerState,
  parseSimulators,
  serveSimViewerUrl,
  simulatorCatalog,
  type ServeSimServerState,
  type SimctlList,
} from "./iosSimulators.ts";

/** Pinned so a new serve-sim release can't change the viewer under people. */
const SERVE_SIM_PACKAGE = "serve-sim@0.1.45";
const SERVE_SIM_START_TIMEOUT_MS = 120_000;
const SIMULATOR_BOOT_TIMEOUT_MS = 180_000;
const SIMULATOR_UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/iu;

export function createIosSimulatorTools(input: DeviceToolsInput, runtime: DeviceToolRuntime) {
  const { run, openLogFor } = runtime;
  const serveSimStateDir = NodePath.join(NodeOS.tmpdir(), "serve-sim");
  const serveSimProcesses = new Map<string, NodeChildProcess.ChildProcess>();

  const readSimctl = async (): Promise<SimctlList | null> => {
    if (input.platform !== "darwin") return null;
    const result = await run("xcrun", ["simctl", "list", "-j"], { timeoutMs: 20_000 });
    if (!result.ok) return null;
    try {
      return JSON.parse(result.stdout) as SimctlList;
    } catch {
      return null;
    }
  };

  const iosStatus = (list: SimctlList | null): DevicePlatformStatus => {
    if (input.platform !== "darwin") {
      return {
        platform: "ios",
        available: false,
        detail: "iOS simulators need a Mac with Xcode.",
      };
    }
    if (list === null) {
      return {
        platform: "ios",
        available: false,
        detail: "Install Xcode from the App Store, then open it once to finish setup.",
      };
    }
    return { platform: "ios", available: true, detail: null };
  };

  const requireSimulator = async (udid: string): Promise<DeviceSummary> => {
    if (!SIMULATOR_UDID.test(udid)) throw new DeviceToolError("That simulator id is not valid.");
    const list = await readSimctl();
    const device = list ? parseSimulators(list).find((candidate) => candidate.id === udid) : null;
    if (!device) throw new DeviceToolError("This simulator no longer exists.");
    return device;
  };

  const simctl = async (args: ReadonlyArray<string>, failure: string, timeoutMs = 60_000) => {
    const result = await run("xcrun", ["simctl", ...args], { timeoutMs });
    if (!result.ok) {
      const reason = firstLine(result.stderr) || firstLine(result.stdout);
      throw new DeviceToolError(reason ? `${failure}: ${reason}` : `${failure}.`);
    }
    return result.stdout;
  };

  const readServeSimState = async (udid: string): Promise<ServeSimServerState | null> => {
    const text = await NodeFSP.readFile(
      NodePath.join(serveSimStateDir, `server-${udid}.json`),
      "utf8",
    ).catch(() => null);
    const state = text === null ? null : parseServeSimServerState(text);
    return state !== null && state.device === udid && isProcessAlive(state.pid) ? state : null;
  };

  const stopServeSim = (udid: string) => {
    const child = serveSimProcesses.get(udid);
    serveSimProcesses.delete(udid);
    if (child?.pid === undefined || child.exitCode !== null) return;
    try {
      // Detached at spawn, so the npx wrapper and serve-sim share this group.
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  };

  /**
   * Also stops a viewer an earlier server process started: its pid is only in
   * serve-sim's state file. serve-sim itself recycles such a helper only the
   * next time it runs, so a simulator shut down with simctl kept it alive.
   */
  const stopSimulatorView = async (udid: string) => {
    stopServeSim(udid);
    const state = await readServeSimState(udid);
    if (state !== null) {
      try {
        process.kill(state.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
    // serve-sim opens Simulator.app. With no simulator left running it shows
    // nothing and only holds memory, so ask it to quit; with one running,
    // someone may be looking at it.
    const list = await readSimctl();
    const anyRunning =
      list === null || parseSimulators(list).some((device) => device.state !== "off");
    if (!anyRunning) {
      await run(
        "osascript",
        ["-e", 'if application "Simulator" is running then tell application "Simulator" to quit'],
        {
          timeoutMs: 10_000,
        },
      );
    }
  };

  const startServeSim = async (device: DeviceSummary): Promise<DeviceViewResult> => {
    const running = await readServeSimState(device.id);
    if (running !== null) return { url: serveSimViewerUrl(running) };
    stopServeSim(device.id);

    const { path: logPath, handle: log } = await openLogFor(`serve-sim-${device.id}`);
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn(
        "npx",
        ["--yes", SERVE_SIM_PACKAGE, "--quiet", "--panes", "none", "--fit", device.id],
        {
          cwd: NodeOS.tmpdir(),
          detached: true,
          stdio: ["ignore", log.fd, log.fd],
          env: input.env,
        },
      );
    } finally {
      await log.close();
    }
    let spawnError: Error | null = null;
    child.once("error", (cause) => {
      spawnError = cause;
    });
    child.once("exit", () => {
      if (serveSimProcesses.get(device.id) === child) serveSimProcesses.delete(device.id);
    });
    serveSimProcesses.set(device.id, child);

    const deadline = Date.now() + SERVE_SIM_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const state = await readServeSimState(device.id);
      if (state !== null) return { url: serveSimViewerUrl(state) };
      if (spawnError !== null) {
        stopServeSim(device.id);
        throw new DeviceToolError(
          (spawnError as NodeJS.ErrnoException).code === "ENOENT"
            ? "Showing simulators needs Node.js (npx) on this computer."
            : `Couldn't start the simulator view: ${(spawnError as Error).message}`,
        );
      }
      if (child.exitCode !== null) {
        const tail = await readLogTail(logPath);
        throw new DeviceToolError(
          tail ? `The simulator view stopped: ${tail}` : "The simulator view stopped on its own.",
        );
      }
      await delay(300);
    }
    stopServeSim(device.id);
    throw new DeviceToolError("The simulator view took too long to start. Try again.");
  };

  const view = async (udid: string): Promise<DeviceViewResult> => {
    const device = await requireSimulator(udid);
    if (device.state !== "on") {
      // Boots it if needed and waits until it can run apps.
      await simctl(
        ["bootstatus", udid, "-b"],
        `Couldn't start ${device.name}`,
        SIMULATOR_BOOT_TIMEOUT_MS,
      );
    }
    return startServeSim(device);
  };

  const setPower = async (udid: string, on: boolean) => {
    const device = await requireSimulator(udid);
    if (on) {
      if (device.state === "off") await simctl(["boot", udid], `Couldn't start ${device.name}`);
      return;
    }
    stopServeSim(udid);
    if (device.state !== "off") {
      await simctl(["shutdown", udid], `Couldn't shut down ${device.name}`);
    }
  };

  const create = async (request: DeviceCreateInput): Promise<DeviceSummary> => {
    const list = await readSimctl();
    if (list === null) throw new DeviceToolError(iosStatus(list).detail ?? "Xcode is unavailable.");
    const catalog = simulatorCatalog(list);
    const system = catalog.systems.find((candidate) => candidate.id === request.systemId);
    if (!system) throw new DeviceToolError("That iOS version isn't installed.");
    if (!system.modelIds.includes(request.modelId)) {
      throw new DeviceToolError(`${system.name} can't run that model.`);
    }
    const udid = firstLine(
      await simctl(
        ["create", request.name, request.modelId, request.systemId],
        "Couldn't add the simulator",
      ),
    );
    const created = parseSimulators((await readSimctl()) ?? {}).find(
      (candidate) => candidate.id === udid,
    );
    if (!created) throw new DeviceToolError("The simulator was added but couldn't be read back.");
    return created;
  };

  const remove = async (udid: string) => {
    const device = await requireSimulator(udid);
    stopServeSim(udid);
    if (device.state !== "off") {
      await simctl(["shutdown", udid], `Couldn't shut down ${device.name}`);
    }
    await simctl(["delete", udid], `Couldn't remove ${device.name}`);
  };

  return {
    list: async (): Promise<{
      readonly status: DevicePlatformStatus;
      readonly devices: DeviceSummary[];
    }> => {
      const simctlList = await readSimctl();
      return {
        status: iosStatus(simctlList),
        devices: simctlList ? parseSimulators(simctlList) : [],
      };
    },
    catalog: async (): Promise<DevicePlatformCatalog | null> => {
      const simctlList = await readSimctl();
      return simctlList === null ? null : simulatorCatalog(simctlList);
    },
    create,
    remove,
    setPower,
    view,
    stopView: async (udid: string) => {
      if (SIMULATOR_UDID.test(udid)) await stopSimulatorView(udid);
    },
    dispose: () => {
      for (const udid of serveSimProcesses.keys()) stopServeSim(udid);
    },
  };
}
