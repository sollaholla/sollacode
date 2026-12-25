import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ProviderUsageResetInput,
  ServerConfig,
  ServerProvider,
  ServerProviderUpdateInput,
  ServerUpsertKeybindingResult,
} from "./server.ts";

const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
const decodeUpsertKeybindingResult = Schema.decodeUnknownSync(ServerUpsertKeybindingResult);
const decodeAvailableEditors = Schema.decodeUnknownSync(ServerConfig.fields.availableEditors);
const decodeProviderUsageResetInput = Schema.decodeUnknownSync(ProviderUsageResetInput);

describe("ServerProvider", () => {
  it("defaults capability arrays when decoding provider snapshots", () => {
    const parsed = decodeServerProvider({
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
    });

    expect(parsed.slashCommands).toEqual([]);
    expect(parsed.skills).toEqual([]);
    expect(parsed.versionAdvisory).toBeUndefined();
    expect(parsed.updateState).toBeUndefined();
  });

  it("decodes the files an account keeps for itself, and their absence", () => {
    const snapshot = {
      instanceId: "claude_account_2",
      driver: "claudeAgent",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
    };
    const separateAccountFiles = [{ file: "CLAUDE.md", since: "2026-04-09T00:00:00.000Z" }];

    expect(decodeServerProvider(snapshot)).not.toHaveProperty("separateAccountFiles");
    expect(
      decodeServerProvider({ ...snapshot, separateAccountFiles }).separateAccountFiles,
    ).toEqual(separateAccountFiles);
  });

  it("defaults one-click update support when decoding older advisory snapshots", () => {
    const parsed = decodeServerProvider({
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
      versionAdvisory: {
        status: "behind_latest",
        currentVersion: "1.0.0",
        latestVersion: "1.0.1",
        updateCommand: "npm install -g @openai/codex@latest",
        checkedAt: "2026-04-10T00:00:00.000Z",
        message: "Update available.",
      },
    });

    expect(parsed.versionAdvisory?.canUpdate).toBe(false);
    // A host too old to plan an uninstall says nothing, so none is offered.
    expect(parsed.versionAdvisory?.uninstall).toBeNull();
  });

  it("accepts uninstall as a maintenance action and rejects ones it does not know", () => {
    const decodeInput = Schema.decodeUnknownSync(ServerProviderUpdateInput);
    expect(decodeInput({ provider: "codex", action: "uninstall" }).action).toBe("uninstall");
    // An older host that has never heard of an action refuses it outright
    // instead of falling back to its default, which is `update`.
    expect(() => decodeInput({ provider: "codex", action: "purge" })).toThrow();
  });

  it("decodes continuation group metadata", () => {
    const parsed = decodeServerProvider({
      instanceId: "codex_personal",
      driver: "codex",
      continuation: { groupKey: "codex:home:/Users/julius/.codex" },
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
    });

    expect(parsed.continuation?.groupKey).toBe("codex:home:/Users/julius/.codex");
  });
});

describe("ProviderUsageResetInput", () => {
  it("requires the client to identify one retryable reset attempt", () => {
    expect(
      decodeProviderUsageResetInput({
        instanceId: "codex-work",
        creditId: "reset-credit-1",
        idempotencyKey: "reset-attempt-1",
      }),
    ).toEqual({
      instanceId: "codex-work",
      creditId: "reset-credit-1",
      idempotencyKey: "reset-attempt-1",
    });

    expect(() =>
      decodeProviderUsageResetInput({ instanceId: "codex-work", idempotencyKey: "" }),
    ).toThrow();
  });
});

describe("server config forward compatibility", () => {
  it("drops config issues with kinds this build does not know", () => {
    const parsed = decodeUpsertKeybindingResult({
      keybindings: [],
      issues: [
        { kind: "keybindings.invalid-entry", message: "Bad entry", index: 2 },
        { kind: "keybindings.future-issue", message: "From a newer server" },
      ],
    });

    expect(parsed.issues).toEqual([
      { kind: "keybindings.invalid-entry", message: "Bad entry", index: 2 },
    ]);
  });

  it("drops editor ids this build does not know", () => {
    const parsed = decodeAvailableEditors(["zed", "some-future-editor", "vscode"]);

    expect(parsed).toEqual(["zed", "vscode"]);
  });
});
