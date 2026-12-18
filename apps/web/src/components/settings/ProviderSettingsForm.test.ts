import { describe, expect, it } from "vite-plus/test";
import {
  CodexResetFeedHandleSchema,
  ProviderDriverKind,
  normalizeCodexResetFeedHandle,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { DRIVER_OPTION_BY_VALUE } from "./providerDriverMeta";
import {
  clearRedactedProviderConfigField,
  deriveProviderSettingsFields,
  nextProviderConfigWithFieldValue,
  readProviderConfigBoolean,
  readProviderConfigString,
} from "./ProviderSettingsForm";

describe("ProviderSettingsForm helpers", () => {
  it("derives visible provider config fields from the client definition schema", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")];

    expect(codex).toBeDefined();
    expect(deriveProviderSettingsFields(codex!).map((field) => field.key)).toEqual([
      "binaryPath",
      "homePath",
      "shadowHomePath",
      "launchArgs",
      "resetFeedEnabled",
      "resetFeedHandle",
    ]);

    const resetEnabled = deriveProviderSettingsFields(codex!).find(
      (field) => field.key === "resetFeedEnabled",
    );
    const resetHandle = deriveProviderSettingsFields(codex!).find(
      (field) => field.key === "resetFeedHandle",
    );
    expect(resetEnabled?.control).toBe("switch");
    expect(resetHandle?.control).toBe("text");

    const claude = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("claudeAgent")];
    expect(claude).toBeDefined();
    const claudeKeys = deriveProviderSettingsFields(claude!).map((field) => field.key);
    expect(claudeKeys).not.toContain("resetFeedEnabled");
    expect(claudeKeys).not.toContain("resetFeedHandle");
  });

  it("normalizes valid Codex reset feed handles and rejects invalid handles", () => {
    expect(normalizeCodexResetFeedHandle("  @OpenAI  ")).toBe("OpenAI");
    expect(normalizeCodexResetFeedHandle("codex_team1")).toBe("codex_team1");
    expect(normalizeCodexResetFeedHandle("   ")).toBe("thsottiaux");

    const decodeHandle = Schema.decodeUnknownSync(CodexResetFeedHandleSchema);
    expect(decodeHandle(" @OpenAI ")).toBe(" @OpenAI ");
    expect(decodeHandle("codex_team1")).toBe("codex_team1");
    expect(decodeHandle("   ")).toBe("   ");
    expect(() => decodeHandle("bad handle!")).toThrow();
    expect(() => decodeHandle("https://x.com/openai")).toThrow();
    expect(() => decodeHandle("a".repeat(16))).toThrow();
  });

  it("sources labels and descriptions from schema annotations", () => {
    const opencode = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("opencode")];
    expect(opencode).toBeDefined();

    const serverPassword = deriveProviderSettingsFields(opencode!).find(
      (field) => field.key === "serverPassword",
    );

    expect(serverPassword).toMatchObject({
      label: "Server password",
      description: "Stored in plain text on disk.",
      control: "password",
    });
  });

  it("renders generic MCP bridge command, literal arguments, and cwd fields", () => {
    const bridge = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("mcpBridge")];
    expect(bridge?.label).toBe("MCP Provider Bridge");
    expect(deriveProviderSettingsFields(bridge!)).toMatchObject([
      { key: "command", label: "Command", control: "text" },
      { key: "arguments", label: "Arguments", control: "textarea" },
      { key: "workingDirectory", label: "Working directory", control: "text" },
    ]);
  });

  it("preserves unknown config keys while omitting empty configurable fields", () => {
    const opencode = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("opencode")];
    expect(opencode).toBeDefined();

    const serverUrl = deriveProviderSettingsFields(opencode!).find(
      (field) => field.key === "serverUrl",
    );
    expect(serverUrl).toBeDefined();

    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, serverUrl: "http://127.0.0.1:4096" },
      serverUrl!,
      "",
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("reads non-string config values as blank strings", () => {
    expect(readProviderConfigString({ binaryPath: 123 }, "binaryPath")).toBe("");
  });

  it("omits false boolean fields when clearWhenEmpty is omit", () => {
    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, experimental: true },
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: false,
      },
      false,
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("omits true boolean fields when true is the default", () => {
    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, experimental: false },
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: true,
      },
      true,
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("stores false boolean fields when true is the default", () => {
    const next = nextProviderConfigWithFieldValue(
      undefined,
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: true,
      },
      false,
    );

    expect(next).toEqual({ experimental: false });
  });

  it("preserves false boolean fields when clearWhenEmpty is persist", () => {
    const next = nextProviderConfigWithFieldValue(
      undefined,
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "persist",
      },
      false,
    );

    expect(next).toEqual({ experimental: false });
  });

  it("reads non-boolean config values as false booleans", () => {
    expect(readProviderConfigBoolean({ experimental: "true" }, "experimental")).toBe(false);
  });

  it("reads missing boolean config values from the supplied default", () => {
    expect(readProviderConfigBoolean({}, "experimental", true)).toBe(true);
  });

  it("preserves redacted password markers on blank edits and removes them on replacement or explicit clear", () => {
    const opencode = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("opencode")];
    const serverPassword = deriveProviderSettingsFields(opencode!).find(
      (field) => field.key === "serverPassword",
    )!;

    expect(
      nextProviderConfigWithFieldValue(
        { serverUrl: "http://127.0.0.1:4096", serverPassword: "", serverPasswordRedacted: true },
        serverPassword,
        "",
      ),
    ).toEqual({ serverUrl: "http://127.0.0.1:4096", serverPasswordRedacted: true });

    expect(
      nextProviderConfigWithFieldValue(
        { serverUrl: "http://127.0.0.1:4096", serverPassword: "", serverPasswordRedacted: true },
        serverPassword,
        "new-pw",
      ),
    ).toEqual({ serverUrl: "http://127.0.0.1:4096", serverPassword: "new-pw" });

    expect(
      clearRedactedProviderConfigField(
        { serverUrl: "http://127.0.0.1:4096", serverPassword: "", serverPasswordRedacted: true },
        "serverPassword",
      ),
    ).toEqual({ serverUrl: "http://127.0.0.1:4096" });
  });
});
