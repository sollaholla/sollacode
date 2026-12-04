/**
 * When an agent starts a simulator or emulator, show it in that chat's
 * Simulator panel so the person can watch what the agent does on it.
 *
 * There is no process ancestry to read: `simctl boot` returns long before
 * anything could look. A tool call whose command names a device start is the
 * signal instead. Its start refreshes the list of running devices, and its
 * completion compares against that list, so only a device that came up during
 * this chat's own command is credited to it. A device that was already on
 * (another chat's, or the person's) never opens anywhere. An emulator can take
 * a minute to come up, so the comparison repeats a few times after each call.
 *
 * A device this opened that later goes off, by whatever means, has its viewer
 * stopped and its tab closed, so nothing is left running behind it.
 */
import { type DeviceSummary, type PreviewSimulatorMeta, type ThreadId } from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { resolveOwningThreadId } from "../mcp/owningThread.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { DeviceManager } from "./DeviceManager.ts";

/**
 * Commands and tools that start a device: `simctl boot`, opening Simulator,
 * XcodeBuildMCP's simulator tools, and the Android emulator. Other simctl work
 * (screenshots, installs) is left out: an agent driving a simulator runs it
 * constantly.
 */
const DEVICE_START_PATTERN =
  /\bsimctl\s+boot\b|\bopen\s+-a\s+Simulator\b|(?:^|[^a-z])(?:boot_sim|build_run_sim|launch_app_sim|open_sim)\b|\bemulator\b[^"\n]{0,40}-avd\b/u;

/** Only commands and tool calls can start a device; their output never counts. */
const DEVICE_TOOL_ITEM_TYPES = new Set(["command_execution", "mcp_tool_call"]);

/** A command is short; anything longer is a script body, scanned only this far. */
const COMMAND_SCAN_CHARS = 4_096;

/** Seconds after a call finishes at which to look again, for devices still booting. */
export const DEVICE_RECHECK_DELAYS = [0, 5, 20, 60].map((seconds) => Duration.seconds(seconds));

/** How often to look, while a device this opened is on, for it going off. */
export const SHOWN_DEVICE_POLL = Duration.seconds(15);

export function deviceKey(device: Pick<DeviceSummary, "platform" | "id">): string {
  return `${device.platform}:${device.id}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/**
 * The command or tool name of a tool activity, from wherever its provider put
 * it: Claude's `data.input.command`, Codex's `detail` and `data.command`, an
 * MCP call's `data.toolName`. Null for every other kind of tool.
 */
export function deviceToolCommandText(payload: unknown): string | null {
  const record = asRecord(payload);
  if (typeof record.itemType !== "string" || !DEVICE_TOOL_ITEM_TYPES.has(record.itemType)) {
    return null;
  }
  const data = asRecord(record.data);
  const input = asRecord(data.input);
  const parts = [record.detail, input.command, data.command, data.toolName].flatMap((part) =>
    typeof part === "string"
      ? [part.slice(0, COMMAND_SCAN_CHARS)]
      : Array.isArray(part)
        ? part.filter((entry): entry is string => typeof entry === "string")
        : [],
  );
  return parts.length === 0 ? null : parts.join("\n");
}

/** Whether a tool activity is a command that may start a device. */
export function mentionsDeviceStart(payload: unknown): boolean {
  const text = deviceToolCommandText(payload);
  return text !== null && DEVICE_START_PATTERN.test(text);
}

/**
 * Devices that are on now and were not on at the last look. `known` is null
 * until the first successful look, which only sets the baseline.
 */
export function newlyRunningDevices(
  known: ReadonlySet<string> | null,
  devices: ReadonlyArray<DeviceSummary>,
): { readonly running: ReadonlySet<string>; readonly started: ReadonlyArray<DeviceSummary> } {
  const runningDevices = devices.filter((device) => device.state === "on");
  const running = new Set(runningDevices.map(deviceKey));
  if (known === null) return { running, started: [] };
  return { running, started: runningDevices.filter((device) => !known.has(deviceKey(device))) };
}

export function simulatorMeta(device: DeviceSummary): PreviewSimulatorMeta {
  return {
    platform: device.platform,
    deviceId: device.id,
    deviceName: device.name.slice(0, 200),
    deviceKind: device.kind,
  };
}

/** A look at the devices, and the chat that gets any newly started one. */
interface Look {
  readonly creditTo: ThreadId | null;
}

export const make = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const devices = yield* DeviceManager;
  const previews = yield* PreviewManager;
  let known: ReadonlySet<string> | null = null;
  /** Devices this opened, and the chats it opened each one in. */
  const shown = new Map<
    string,
    { readonly device: DeviceSummary; readonly owners: Set<ThreadId> }
  >();

  const forget = Effect.fn("SimulatorAutoView.forget")(function* (key: string) {
    const entry = shown.get(key);
    if (entry === undefined) return;
    shown.delete(key);
    const { device } = entry;
    yield* devices
      .stopView({ platform: device.platform, id: device.id })
      .pipe(Effect.ignoreCause({ log: true }));
    for (const owner of entry.owners) {
      const { sessions } = yield* previews.list({ threadId: owner });
      for (const session of sessions) {
        if (
          session.simulator?.platform !== device.platform ||
          session.simulator.deviceId !== device.id
        ) {
          continue;
        }
        yield* previews
          .close({ threadId: owner, tabId: session.tabId })
          .pipe(Effect.ignoreCause({ log: true }));
      }
    }
    yield* Effect.logInfo("devices.auto-view-closed", { platform: device.platform });
  });

  const show = Effect.fn("SimulatorAutoView.show")(function* (
    threadId: ThreadId,
    device: DeviceSummary,
  ) {
    // A side chat's tabs live in its main chat's browser.
    const owner = yield* resolveOwningThreadId(threadId);
    const { sessions } = yield* previews.list({ threadId: owner });
    const alreadyShown = sessions.some(
      (session) =>
        session.simulator?.platform === device.platform && session.simulator.deviceId === device.id,
    );
    if (!alreadyShown) {
      const { url } = yield* devices.view({ platform: device.platform, id: device.id });
      yield* previews.open({ threadId: owner, url, simulator: simulatorMeta(device) });
      yield* Effect.logInfo("devices.auto-view-opened", {
        threadId: owner,
        platform: device.platform,
      });
    }
    const entry = shown.get(deviceKey(device)) ?? { device, owners: new Set<ThreadId>() };
    entry.owners.add(owner);
    shown.set(deviceKey(device), entry);
  });

  const look = (request: Look) =>
    Effect.gen(function* () {
      const listed = yield* devices.list;
      const result = newlyRunningDevices(known, listed.devices);
      known = result.running;
      // A copy: forgetting a device deletes its entry.
      for (const key of Array.from(shown.keys())) {
        if (!result.running.has(key)) yield* forget(key);
      }
      const creditTo = request.creditTo;
      if (creditTo === null) return;
      for (const device of result.started) {
        yield* show(creditTo, device).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("devices.auto-view-failed", {
              threadId: creditTo,
              platform: device.platform,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("devices.auto-view-check-failed", { cause: Cause.pretty(cause) }),
      ),
    );

  const worker = yield* makeDrainableWorker(look);

  // One recheck series per chat; a new finished call starts it over, so the
  // device a later command boots gets the full set of looks too.
  const series = new Map<ThreadId, Fiber.Fiber<void>>();
  const runSeries = (threadId: ThreadId) =>
    Effect.forEach(
      DEVICE_RECHECK_DELAYS,
      (delay) => Effect.sleep(delay).pipe(Effect.andThen(worker.enqueue({ creditTo: threadId }))),
      { discard: true },
    );
  const signal = Effect.fn("SimulatorAutoView.signal")(function* (threadId: ThreadId) {
    const previous = series.get(threadId);
    if (previous !== undefined) yield* Fiber.interrupt(previous);
    const fiber: Fiber.Fiber<void> = yield* Effect.forkScoped(
      runSeries(threadId).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (series.get(threadId) === fiber) series.delete(threadId);
          }),
        ),
      ),
    );
    series.set(threadId, fiber);
  });

  // The baseline: whatever is on already is nobody's here. Queued rather than
  // run, so the server never waits on simctl or the Android tools to start.
  yield* worker.enqueue({ creditTo: null });

  // While a device this opened is on, notice it going off.
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.sleep(SHOWN_DEVICE_POLL).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            shown.size === 0 ? Effect.void : worker.enqueue({ creditTo: null }),
          ),
        ),
      ),
    ),
  );

  yield* Effect.forkScoped(
    Stream.runForEach(engine.streamDomainEvents, (event) => {
      if (event.type !== "thread.activity-appended") return Effect.void;
      const { activity, threadId } = event.payload;
      // Its start resets what counts as already on; its end gets the credit.
      // Progress updates are ignored: one landing after the boot would fold
      // the new device into "already on" before the end could claim it.
      if (activity.kind !== "tool.started" && activity.kind !== "tool.completed") {
        return Effect.void;
      }
      if (!mentionsDeviceStart(activity.payload)) return Effect.void;
      return activity.kind === "tool.completed"
        ? signal(threadId)
        : worker.enqueue({ creditTo: null });
    }),
  );

  return { drain: worker.drain };
});

export const layer = Layer.effectDiscard(make);
