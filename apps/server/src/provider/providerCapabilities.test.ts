import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyProviderDeferredRecovery,
  getProviderOrchestrationCapabilities,
  KNOWN_PROVIDER_DRIVERS,
  providerReportsAccountLimitReached,
} from "./providerCapabilities.ts";

describe("providerCapabilities", () => {
  it("exposes explicit capability flags per provider driver without leaking strings into orchestration", () => {
    expect(KNOWN_PROVIDER_DRIVERS).toContain("claudeAgent");
    expect(KNOWN_PROVIDER_DRIVERS).toContain("codex");
    expect(KNOWN_PROVIDER_DRIVERS).toContain("antigravity");

    const claude = getProviderOrchestrationCapabilities(ProviderDriverKind.make("claudeAgent"));
    expect(claude.runsNativeProjectCheckHooks).toBe(true);
    expect(claude.restartsSessionOnModelSelectionChange).toBe(true);
    expect(claude.emitsMessageDeliveryActivities).toBe(true);
    expect(claude.supportsStopMonitorsOnAgentStop).toBe(true);
    expect(claude.reportsCacheUsage).toBe(true);
    expect(claude.supportsNativeHostTools).toBe(true);
    expect(claude.supportsIdleCompaction).toBe(true);

    const codex = getProviderOrchestrationCapabilities(ProviderDriverKind.make("codex"));
    expect(codex.recoversLocalResumeTimeout).toBe(true);
    expect(codex.tracksRestartedSessionIdentity).toBe(true);
    expect(codex.runsNativeProjectCheckHooks).toBe(false);
    expect(codex.reportsCacheUsage).toBe(true);
    expect(codex.supportsNativeHostTools).toBe(true);
    expect(codex.supportsIdleCompaction).toBe(false);

    const antigravity = getProviderOrchestrationCapabilities(
      ProviderDriverKind.make("antigravity"),
    );
    expect(antigravity.reportsCacheUsage).toBe(true);
    expect(antigravity.supportsNativeHostTools).toBe(false);

    const muse = getProviderOrchestrationCapabilities(ProviderDriverKind.make("muse"));
    expect(muse.replacesStreamedAssistantWithSnapshots).toBe(true);
    expect(muse.supportsTranscriptReplayRecovery).toBe(true);

    const unknown = getProviderOrchestrationCapabilities("opencode");
    expect(unknown.runsNativeProjectCheckHooks).toBe(false);
    expect(unknown.recoversLocalResumeTimeout).toBe(false);
    expect(unknown.reportsCacheUsage).toBe(false);
  });

  it("explicitly declares supportsSharedBackend for every built-in provider driver", () => {
    const expectedUnsupported = [
      "claudeAgent",
      "codex",
      "cursor",
      "grok",
      "opencode",
      "deepcode",
      "muse",
      "kimi",
    ] as const;

    expect(KNOWN_PROVIDER_DRIVERS).toEqual(
      expect.arrayContaining(["antigravity", ...expectedUnsupported]),
    );

    expect(
      getProviderOrchestrationCapabilities(ProviderDriverKind.make("antigravity"))
        .supportsSharedBackend,
    ).toBe(true);

    for (const driver of expectedUnsupported) {
      expect(
        getProviderOrchestrationCapabilities(ProviderDriverKind.make(driver)).supportsSharedBackend,
      ).toBe(false);
    }

    expect(getProviderOrchestrationCapabilities("unknown-driver").supportsSharedBackend).toBe(
      false,
    );
    expect(getProviderOrchestrationCapabilities(undefined).supportsSharedBackend).toBe(false);
  });

  it("classifies deferred recovery failures at the provider boundary", () => {
    expect(
      classifyProviderDeferredRecovery({
        driver: ProviderDriverKind.make("muse"),
        message: "Turn stalled [muse-progress-timeout]",
      }),
    ).toBe("progress-timeout-retry");
    expect(
      classifyProviderDeferredRecovery({
        driver: ProviderDriverKind.make("codex"),
        message: "[muse-progress-timeout]",
      }),
    ).toBeNull();
  });

  it("detects direct account rate-limit exhaustion payloads", () => {
    expect(
      providerReportsAccountLimitReached("codex", {
        rateLimits: { rateLimitReachedType: "weekly" },
      }),
    ).toBe(true);
    expect(providerReportsAccountLimitReached("codex", { spendControlReached: true })).toBe(true);
    expect(providerReportsAccountLimitReached("codex", { spendControlReached: false })).toBe(false);
    expect(providerReportsAccountLimitReached("claudeAgent", { spendControlReached: true })).toBe(
      false,
    );
  });
});
