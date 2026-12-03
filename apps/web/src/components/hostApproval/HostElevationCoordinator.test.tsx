// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { HostElevationCoordinator } from "./HostElevationCoordinator";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  cancel: vi.fn(),
  environment: { environmentId: "mac", connection: { phase: "connected" } },
}));

vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: () => ({
    remoteElevationApproval: true,
    passkeyApprovalRequired: false,
  }),
}));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironment: () => mocks.environment }));
vi.mock("../../state/hostApproval", () => ({
  hostApprovalEnvironment: { request: mocks.request, cancel: mocks.cancel },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command,
}));

it("dismisses a still-open macOS privacy dialog until it disappears", async () => {
  vi.useFakeTimers();
  const prompt = {
    promptId: "mac-privacy-1",
    kind: "macos-os-auth",
    macosPrivacyPrompt: true,
    inputMode: "local-only",
    title: "macOS permission request",
    message: "Choose Allow or Don’t Allow on the Mac.",
  };
  const host = {
    setPasskeyApprovalRequired: vi.fn().mockResolvedValue(undefined),
    pollPrompt: vi.fn().mockResolvedValue(prompt),
    applyPromptResponse: vi.fn().mockResolvedValue({ applied: true }),
  };
  mocks.request.mockResolvedValue({ _tag: "Success", value: { decision: "deny" } });
  vi.stubGlobal("desktopBridge", { hostElevation: host });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostElevationCoordinator />));
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(host.applyPromptResponse).toHaveBeenCalledWith({
      promptId: prompt.promptId,
      kind: prompt.kind,
      decision: "deny",
    });

    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(mocks.request).toHaveBeenCalledTimes(1);

    host.pollPrompt.mockResolvedValueOnce(null);
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(mocks.request).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("forwards a Privacy dialog's buttons and asks again if the press did not close it", async () => {
  vi.useFakeTimers();
  mocks.request.mockReset();
  const prompt = {
    promptId: "mac-privacy-2",
    kind: "macos-os-auth",
    macosPrivacyPrompt: true,
    inputMode: "local-only",
    title: "macOS permission request",
    message: "Choose an answer here.",
    nativeChoices: ["Don’t Allow", "Allow"],
  };
  const host = {
    setPasskeyApprovalRequired: vi.fn().mockResolvedValue(undefined),
    pollPrompt: vi.fn().mockResolvedValue(prompt),
    applyPromptResponse: vi
      .fn()
      .mockResolvedValueOnce({ applied: false, detail: "The dialog is still open on the Mac." })
      .mockResolvedValue({ applied: true }),
  };
  mocks.request.mockResolvedValue({
    _tag: "Success",
    value: { decision: "approve", nativeChoice: "Allow" },
  });
  vi.stubGlobal("desktopBridge", { hostElevation: host });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostElevationCoordinator />));
    expect(mocks.request.mock.calls[0]?.[0].input.nativeChoices).toEqual(["Don’t Allow", "Allow"]);
    expect(host.applyPromptResponse).toHaveBeenCalledWith({
      promptId: prompt.promptId,
      kind: prompt.kind,
      decision: "approve",
      nativeChoice: "Allow",
    });

    // The press did not close the dialog: the card comes back saying so.
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.request.mock.calls[1]?.[0].input.message).toContain(
      "The dialog is still open on the Mac.",
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
