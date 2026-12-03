import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { inferProviderDriverKind, resolveThreadProviderDriverKind } from "./providerDriver.ts";

describe("providerDriver", () => {
  it("prefers the owning environment provider catalog over fallback catalogs", () => {
    expect(
      resolveThreadProviderDriverKind({
        instanceId: "custom_agent",
        environmentProviders: [
          {
            instanceId: ProviderInstanceId.make("custom_agent"),
            driver: ProviderDriverKind.make("claudeAgent"),
          },
        ],
        fallbackProviders: [
          {
            instanceId: ProviderInstanceId.make("custom_agent"),
            driver: ProviderDriverKind.make("codex"),
          },
        ],
      }),
    ).toBe(ProviderDriverKind.make("claudeAgent"));
  });

  it("falls back to another connected environment catalog when the owning catalog is unavailable", () => {
    expect(
      resolveThreadProviderDriverKind({
        instanceId: "work_cursor",
        environmentProviders: null,
        fallbackProviders: [
          {
            instanceId: ProviderInstanceId.make("work_cursor"),
            driver: ProviderDriverKind.make("cursor"),
          },
        ],
      }),
    ).toBe(ProviderDriverKind.make("cursor"));
  });

  it("infers the driver from sessionProviderName, multi-account instanceId, or model slug when offline", () => {
    expect(
      resolveThreadProviderDriverKind({
        instanceId: "claude_account_2",
        sessionProviderName: "claudeAgent",
        model: "claude-opus-4-6",
      }),
    ).toBe(ProviderDriverKind.make("claudeAgent"));

    expect(
      resolveThreadProviderDriverKind({
        instanceId: "claude_account_3",
        sessionProviderName: null,
        model: "custom-model",
      }),
    ).toBe(ProviderDriverKind.make("claudeAgent"));

    expect(
      resolveThreadProviderDriverKind({
        instanceId: "windows_remote_1",
        sessionProviderName: null,
        model: "gpt-5.4",
      }),
    ).toBe(ProviderDriverKind.make("codex"));

    expect(
      inferProviderDriverKind({
        instanceId: "antigravity",
        sessionProviderName: null,
        model: null,
      }),
    ).toBe(ProviderDriverKind.make("antigravity"));
  });
});
