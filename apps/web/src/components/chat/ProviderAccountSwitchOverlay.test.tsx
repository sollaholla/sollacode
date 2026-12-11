// @vitest-environment happy-dom
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAccountSwitchState,
} from "@t3tools/contracts";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { ProviderAccountSwitchOverlay } from "./ProviderAccountSwitchOverlay";
import { isProviderAccountSwitchActive } from "./providerAccountSwitchState";

const baseState: ProviderAccountSwitchState = {
  id: "switch-1",
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  status: "waiting_for_authentication",
  startedAt: "2026-07-30T12:00:00.000Z",
  updatedAt: "2026-07-30T12:00:01.000Z",
  authUrl: "https://auth.openai.com/example",
  previousAccountLabel: "old@example.com",
  currentAccountLabel: null,
  message: "Complete sign-in in your browser.",
};

async function renderOverlayMarkup(element: ReactElement): Promise<string> {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(element));
    return document.body.innerHTML;
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
}

describe("ProviderAccountSwitchOverlay", () => {
  it.each([
    ["https://accounts.google.com/v3/signin/continue?plt=fixture", "Verify your Google account"],
    [undefined, "Check Antigravity account eligibility"],
  ] as const)("offers recovery after an eligibility failure", async (verificationUrl, label) => {
    const markup = await renderOverlayMarkup(
      <ProviderAccountSwitchOverlay
        state={{
          ...baseState,
          driver: ProviderDriverKind.make("antigravity"),
          status: "failed",
          ...(verificationUrl ? { verificationUrl } : {}),
          message: "This account is not eligible for Antigravity.",
        }}
        provider={null}
        cancelling={false}
        submittingCode={false}
        onCancel={vi.fn()}
        onDismiss={vi.fn()}
        onOpenAuthLink={vi.fn()}
        onRetry={vi.fn()}
        onSubmitAuthCode={vi.fn(async () => true)}
      />,
    );
    expect(markup).toContain(label);
    expect(markup).toContain(verificationUrl ?? "https://antigravity.google/docs/faq");
    expect(markup).not.toContain("Open sign-in link");
  });

  it("shows a polling spinner and cancel action while login is active", async () => {
    const markup = await renderOverlayMarkup(
      <ProviderAccountSwitchOverlay
        state={baseState}
        provider={null}
        cancelling={false}
        submittingCode={false}
        onCancel={vi.fn()}
        onDismiss={vi.fn()}
        onOpenAuthLink={vi.fn()}
        onRetry={vi.fn()}
        onSubmitAuthCode={vi.fn(async () => true)}
      />,
    );

    expect(isProviderAccountSwitchActive(baseState)).toBe(true);
    expect(markup).toContain("Waiting for authentication");
    expect(markup).toContain("animate-spin");
    expect(markup).toContain('data-provider-login-spinner="true"');
    expect(markup).toContain(">Cancel sign-in</button>");
    expect(markup).toContain(">Hide</button>");
    expect(markup).toContain("Don’t see the browser? Open sign-in link");
  });

  it.each(["claudeAgent", "antigravity"])(
    "shows a paste field when %s requests an authentication code",
    async (driver) => {
      const waitingForCode = {
        ...baseState,
        driver: ProviderDriverKind.make(driver),
        status: "waiting_for_code",
        message: "Paste the authentication code shown in your browser.",
      } satisfies ProviderAccountSwitchState;
      const markup = await renderOverlayMarkup(
        <ProviderAccountSwitchOverlay
          state={waitingForCode}
          provider={null}
          cancelling={false}
          submittingCode={false}
          onCancel={vi.fn()}
          onDismiss={vi.fn()}
          onOpenAuthLink={vi.fn()}
          onRetry={vi.fn()}
          onSubmitAuthCode={vi.fn(async () => true)}
        />,
      );

      expect(isProviderAccountSwitchActive(waitingForCode)).toBe(true);
      expect(markup).toContain("max-w-xl");
      expect(markup).toContain("Enter authentication code");
      expect(markup).toContain('name="authenticationCode"');
      expect(markup).toContain("Paste authentication code");
      expect(markup).toContain("Continue sign-in");
    },
  );

  it("shows success without leaving an active cancel action or leaking raw email", async () => {
    const succeeded = {
      ...baseState,
      status: "succeeded",
      currentAccountLabel: "new@example.com",
      message: "Signed in as new@example.com.",
    } satisfies ProviderAccountSwitchState;
    const markup = await renderOverlayMarkup(
      <ProviderAccountSwitchOverlay
        state={succeeded}
        provider={null}
        cancelling={false}
        submittingCode={false}
        onCancel={vi.fn()}
        onDismiss={vi.fn()}
        onOpenAuthLink={vi.fn()}
        onRetry={vi.fn()}
        onSubmitAuthCode={vi.fn(async () => true)}
      />,
    );

    expect(isProviderAccountSwitchActive(succeeded)).toBe(false);
    expect(markup).toContain("Account switched");
    expect(markup).toContain("Signed in successfully.");
    expect(markup).not.toContain("new@example.com");
    expect(markup).not.toContain(">Cancel sign-in</button>");
  });
});

it("allows hiding the panel even while cancellation is waiting on the host", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const dismiss = vi.fn();
  const cancel = vi.fn();
  try {
    await act(async () =>
      root.render(
        <ProviderAccountSwitchOverlay
          state={baseState}
          provider={null}
          cancelling
          submittingCode={false}
          onCancel={cancel}
          onDismiss={dismiss}
          onOpenAuthLink={vi.fn()}
          onRetry={vi.fn()}
          onSubmitAuthCode={vi.fn(async () => true)}
        />,
      ),
    );
    const buttons = Array.from(document.body.querySelectorAll("button"));
    expect(buttons.find((button) => button.textContent === "Cancelling…")?.disabled).toBe(true);
    const hide = buttons.find((button) => button.textContent === "Hide")!;
    expect(hide.disabled).toBe(false);
    await act(async () => hide.click());
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("finishes a pasted-code login on a device that is not the host", async () => {
  const waitingForCode = {
    ...baseState,
    instanceId: ProviderInstanceId.make("claude_account_2"),
    driver: ProviderDriverKind.make("claudeAgent"),
    status: "waiting_for_code",
    authUrl: "https://claude.com/cai/oauth/authorize?code=true",
  } satisfies ProviderAccountSwitchState;
  const render = (onOpenAuthLinkHere?: () => void) =>
    renderOverlayMarkup(
      <ProviderAccountSwitchOverlay
        state={waitingForCode}
        provider={null}
        cancelling={false}
        submittingCode={false}
        onCancel={vi.fn()}
        onDismiss={vi.fn()}
        onOpenAuthLink={vi.fn()}
        onOpenAuthLinkHere={onOpenAuthLinkHere}
        onRetry={vi.fn()}
        onSubmitAuthCode={vi.fn(async () => true)}
      />,
    );

  const remote = await render(vi.fn());
  expect(remote).toContain("Open sign-in page");
  expect(remote).toContain("Open on the host instead");
  // The page is opened before the code is pasted.
  expect(remote.indexOf("Open sign-in page")).toBeLessThan(remote.indexOf("authenticationCode"));
  expect(remote).not.toContain("autofocus");

  const host = await render(undefined);
  expect(host).not.toContain("Open on the host instead");
  expect(host).toContain("Don’t see the browser? Open sign-in link");

  // A login without a code to paste (a localhost callback) finishes on the host.
  const noCode = await renderOverlayMarkup(
    <ProviderAccountSwitchOverlay
      state={{ ...waitingForCode, status: "waiting_for_authentication" }}
      provider={null}
      cancelling={false}
      submittingCode={false}
      onCancel={vi.fn()}
      onDismiss={vi.fn()}
      onOpenAuthLink={vi.fn()}
      onOpenAuthLinkHere={vi.fn()}
      onRetry={vi.fn()}
      onSubmitAuthCode={vi.fn(async () => true)}
    />,
  );
  expect(noCode).not.toContain("Open on the host instead");
});
