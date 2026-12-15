import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { PendingModelSelections } from "./modelSelectionSync.ts";

const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" };
const deepseek = { instanceId: ProviderInstanceId.make("deepcode"), model: "deepseek-flash" };

describe("pending model selections", () => {
  it("keeps the last choice through earlier echoes and accepts later remote changes", () => {
    const pending = new PendingModelSelections();
    pending.set("host/thread", codex);
    pending.set("host/thread", deepseek);
    expect(pending.accept("host/thread", codex)).toBe(false);
    expect(pending.accept("host/thread", { ...deepseek })).toBe(true);
    expect(pending.accept("host/thread", codex)).toBe(true);
  });

  it("isolates threads and does not let an earlier failed write clear a newer choice", () => {
    const pending = new PendingModelSelections();
    pending.set("host/thread", codex);
    pending.set("host/thread", deepseek);
    pending.failed("host/thread", codex);
    expect(pending.accept("other/thread", codex)).toBe(true);
    expect(pending.accept("host/thread", codex)).toBe(false);
    pending.failed("host/thread", deepseek);
    expect(pending.accept("host/thread", codex)).toBe(true);
  });

  it("coerces supporting-provider pending selections in Shared Backend mode and clears per-instance on model updates", () => {
    const agyId = ProviderInstanceId.make("antigravity");
    const agyProvider: ServerProvider = {
      instanceId: agyId,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: "1.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-01T00:00:00.000Z",
      slashCommands: [],
      skills: [],
      runtimeCapabilities: {
        taskStop: true,
        textGeneration: true,
        threadRollback: true,
        threadFork: true,
        modelSwitchRequiresNewThread: false,
        sharedBackend: true,
      },
      models: [
        {
          slug: "gemini-default",
          name: "Gemini Default",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
        { slug: "gemini-shared", name: "Gemini Shared", isCustom: false, capabilities: null },
      ],
    };
    const sharedContext = {
      settings: {
        chatMode: "shared-backend" as const,
        sharedBackend: {
          ...DEFAULT_SERVER_SETTINGS.sharedBackend,
          instances: {
            [agyId]: {
              modelSelection: { instanceId: agyId, model: "gemini-shared" },
            },
          },
        },
      },
      providers: [agyProvider],
    };

    const pending = new PendingModelSelections();
    const rawDivergent = { instanceId: agyId, model: "gemini-default" };
    pending.set("env-1:thread-a", rawDivergent, sharedContext);
    // Rejects unrelated provider echo, accepts the canonical shared model echo.
    expect(pending.accept("env-1:thread-a", codex, sharedContext)).toBe(false);
    expect(
      pending.accept(
        "env-1:thread-a",
        { instanceId: agyId, model: "gemini-shared" },
        sharedContext,
      ),
    ).toBe(true);

    // failed() still clears the original raw selection reference after Shared Backend coercion.
    pending.set("env-1:thread-b", rawDivergent, sharedContext);
    pending.failed("env-1:thread-b", rawDivergent);
    expect(pending.accept("env-1:thread-b", codex, sharedContext)).toBe(true);

    // clearForInstance clears only the targeted environment + instance.
    pending.set("env-1:thread-c", { instanceId: agyId, model: "gemini-shared" }, sharedContext);
    pending.set("env-2:thread-d", { instanceId: agyId, model: "gemini-shared" }, sharedContext);
    pending.clearForInstance(agyId, EnvironmentId.make("env-1"));
    expect(pending.accept("env-1:thread-c", codex)).toBe(true);
    expect(pending.accept("env-2:thread-d", codex)).toBe(false);
  });
});
