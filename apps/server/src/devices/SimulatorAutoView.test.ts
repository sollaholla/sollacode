import { it } from "@effect/vitest";
import {
  type DeviceRef,
  type DeviceSummary,
  type OrchestrationEvent,
  type PreviewCloseInput,
  type PreviewOpenInput,
  ThreadId,
} from "@t3tools/contracts";
import { Duration, Effect, Layer, Option, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "vite-plus/test";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { DeviceManager } from "./DeviceManager.ts";
import { make, mentionsDeviceStart, newlyRunningDevices } from "./SimulatorAutoView.ts";

const phone = (id: string, state: DeviceSummary["state"] = "on"): DeviceSummary => ({
  platform: "ios",
  id,
  name: `Phone ${id}`,
  model: "iPhone 17 Pro",
  system: "iOS 26.5",
  kind: "phone",
  state,
});

const bash = (command: string) => ({
  itemType: "command_execution",
  data: { toolName: "Bash", input: { command } },
});

describe("mentionsDeviceStart", () => {
  it("spots the commands and tools that start a device", () => {
    expect(mentionsDeviceStart(bash("xcrun simctl boot ABC"))).toBe(true);
    expect(mentionsDeviceStart(bash("open -a Simulator"))).toBe(true);
    expect(mentionsDeviceStart(bash("emulator -no-window -avd Pixel_9"))).toBe(true);
    // Codex: the command is in `detail`.
    expect(
      mentionsDeviceStart({
        itemType: "command_execution",
        detail: '/bin/zsh -lc "xcrun simctl boot ABC"',
      }),
    ).toBe(true);
    expect(
      mentionsDeviceStart({
        itemType: "mcp_tool_call",
        data: { toolName: "mcp__XcodeBuildMCP__boot_sim" },
      }),
    ).toBe(true);
  });

  it("ignores everyday simulator work, output, and other tools", () => {
    expect(mentionsDeviceStart(bash("xcrun simctl io X screenshot shot.png"))).toBe(false);
    expect(mentionsDeviceStart(bash("xcrun simctl list devices"))).toBe(false);
    // A file that merely contains the words is not a command that ran them.
    expect(
      mentionsDeviceStart({
        itemType: "dynamic_tool_call",
        data: { toolName: "Read", result: "xcrun simctl boot ABC" },
      }),
    ).toBe(false);
    expect(
      mentionsDeviceStart({
        itemType: "command_execution",
        data: { input: { command: "cat notes.md" }, result: "xcrun simctl boot ABC" },
      }),
    ).toBe(false);
  });
});

describe("newlyRunningDevices", () => {
  it("takes the first look as the baseline", () => {
    const first = newlyRunningDevices(null, [phone("A")]);
    expect(first.started).toEqual([]);
    const second = newlyRunningDevices(first.running, [phone("A"), phone("B")]);
    expect(second.started.map((device) => device.id)).toEqual(["B"]);
  });

  it("counts a device that went off and came back as started again", () => {
    const off = newlyRunningDevices(new Set(["ios:A"]), [phone("A", "off")]);
    expect(off.running.size).toBe(0);
    expect(newlyRunningDevices(off.running, [phone("A")]).started).toHaveLength(1);
  });
});

describe("SimulatorAutoView", () => {
  it.effect("shows a device its chat booted, once, and cleans up when it goes off", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-sim");
      const events = yield* Queue.unbounded<OrchestrationEvent>();
      let listed: DeviceSummary[] = [phone("OTHER")];
      const opened: PreviewOpenInput[] = [];
      const closed: PreviewCloseInput[] = [];
      const stopped: DeviceRef[] = [];

      const layers = Layer.mergeAll(
        Layer.mock(OrchestrationEngineService)({ streamDomainEvents: Stream.fromQueue(events) }),
        Layer.mock(DeviceManager)({
          list: Effect.sync(() => ({ platforms: [], devices: listed })),
          view: (ref) => Effect.succeed({ url: `http://127.0.0.1:9000/${ref.id}` }),
          stopView: (ref) => Effect.sync(() => void stopped.push(ref)),
        }),
        Layer.mock(PreviewManager)({
          hasSession: () => false,
          list: (input) =>
            Effect.succeed({
              sessions: opened
                .map((entry, index) => ({ ...entry, tabId: `tab-${index}` }))
                .filter(
                  (entry) =>
                    entry.threadId === input.threadId &&
                    !closed.some((close) => close.tabId === entry.tabId),
                ),
            } as never),
          open: (input) =>
            Effect.sync(() => {
              opened.push(input);
              return {} as never;
            }),
          close: (input) => Effect.sync(() => void closed.push(input)),
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () => Effect.succeed(Option.none()),
        }),
      );

      const view = yield* make.pipe(Effect.provide(layers));
      yield* view.drain;
      const tool = (kind: "tool.started" | "tool.completed", command: string, chat = threadId) =>
        Queue.offer(events, {
          type: "thread.activity-appended",
          payload: { threadId: chat, activity: { kind, payload: bash(command) } },
        } as unknown as OrchestrationEvent);
      const settle = (duration: Duration.Input) =>
        TestClock.adjust(duration).pipe(Effect.andThen(view.drain));

      // Someone else boots a phone outside any command we see; then this chat
      // runs its own boot. Only this chat's phone is credited to it.
      listed = [phone("OTHER"), phone("ELSEWHERE")];
      yield* tool("tool.started", "xcrun simctl boot MINE");
      yield* settle("1 second");
      listed = [...listed, phone("MINE")];
      yield* tool("tool.completed", "xcrun simctl boot MINE");
      yield* settle("1 second");
      expect(opened).toEqual([
        {
          threadId,
          url: "http://127.0.0.1:9000/MINE",
          simulator: {
            platform: "ios",
            deviceId: "MINE",
            deviceName: "Phone MINE",
            deviceKind: "phone",
          },
        },
      ]);

      // Rechecks and a repeated command never open it twice.
      yield* tool("tool.completed", "xcrun simctl boot MINE");
      yield* settle("2 minutes");
      expect(opened).toHaveLength(1);

      // An emulator still booting when its command ends is caught, even when
      // the command lands while an earlier series is still looking.
      yield* tool("tool.started", "emulator -avd Slow");
      yield* settle("1 second");
      yield* tool("tool.completed", "emulator -avd Slow");
      yield* settle("1 second");
      listed = [...listed, { ...phone("Slow"), platform: "android" }];
      yield* settle("30 seconds");
      expect(opened.map((entry) => entry.simulator?.deviceId)).toEqual(["MINE", "Slow"]);

      // The agent shuts its phone down with simctl: the viewer stops and the
      // tab closes; the other devices are untouched.
      listed = listed.map((device) =>
        device.id === "MINE" ? { ...device, state: "off" as const } : device,
      );
      yield* settle("20 seconds");
      expect(stopped).toEqual([{ platform: "ios", id: "MINE" }]);
      expect(closed).toEqual([{ threadId, tabId: "tab-0" }]);
    }).pipe(Effect.scoped),
  );
});
