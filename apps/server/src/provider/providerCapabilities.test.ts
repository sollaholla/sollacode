import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyProviderDeferredRecovery,
  getProviderOrchestrationCapabilities,
  providerReportsAccountLimitReached,
} from "./providerCapabilities.ts";

describe("providerCapabilities", () => {
  it("exposes explicit capability flags per provider driver without leaking strings into orchestration", () => {
    const claude = getProviderOrchestrationCapabilities(ProviderDriverKind.make("claudeAgent"));
    expect(claude.runsNativeProjectCheckHooks).toBe(true);
    expect(claude.restartsSessionOnModelSelectionChange).toBe(true);
    expect(claude.emitsMessageDeliveryActivities).toBe(true);
    expect(claude.supportsStopMonitorsOnAgentStop).toBe(true);

    const codex = getProviderOrchestrationCapabilities(ProviderDriverKind.make("codex"));
    expect(codex.recoversLocalResumeTimeout).toBe(true);
    expect(codex.tracksRestartedSessionIdentity).toBe(true);
    expect(codex.runsNativeProjectCheckHooks).toBe(false);

    const muse = getProviderOrchestrationCapabilities(ProviderDriverKind.make("muse"));
    expect(muse.replacesStreamedAssistantWithSnapshots).toBe(true);
    expect(muse.supportsTranscriptReplayRecovery).toBe(true);

    const unknown = getProviderOrchestrationCapabilities("opencode");
    expect(unknown.runsNativeProjectCheckHooks).toBe(false);
    expect(unknown.recoversLocalResumeTimeout).toBe(false);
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
