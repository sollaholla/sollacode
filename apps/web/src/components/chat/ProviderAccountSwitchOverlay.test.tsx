// @vitest-environment happy-dom
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAccountSwitchState,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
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

describe("ProviderAccountSwitchOverlay", () => {
  it.each([
    ["https://accounts.google.com/v3/signin/continue?plt=fixture", "Verify your Google account"],
    [undefined, "Check Antigravity account eligibility"],
  ] as const)("offers recovery after an eligibility failure", (verificationUrl, label) => {
    const markup = renderToStaticMarkup(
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
  it("shows a polling spinner and cancel action while login is active", () => {
    const markup = renderToStaticMarkup(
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
    expect(markup).toContain(">Cancel</button>");
    expect(markup).toContain("Don’t see the browser? Open sign-in link");
  });

  it.each(["claudeAgent", "antigravity"])(
    "shows a paste field when %s requests an authentication code",
    (driver) => {
      const waitingForCode = {
        ...baseState,
        driver: ProviderDriverKind.make(driver),
        status: "waiting_for_code",
        message: "Paste the authentication code shown in your browser.",
      } satisfies ProviderAccountSwitchState;
      const markup = renderToStaticMarkup(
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

  it("shows success without leaving an active cancel action", () => {
    const succeeded = {
      ...baseState,
      status: "succeeded",
      currentAccountLabel: "new@example.com",
      message: "Signed in as new@example.com.",
    } satisfies ProviderAccountSwitchState;
    const markup = renderToStaticMarkup(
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
    expect(markup).toContain("Signed in as");
    expect(markup).toContain("blur-[2px]");
    expect(markup).not.toContain("new@example.com");
    expect(markup).not.toContain(">Cancel</button>");
  });
});

it("allows closing the panel even while cancellation is waiting on the host", async () => {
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
    const buttons = Array.from(container.querySelectorAll("button"));
    expect(buttons.find((button) => button.textContent === "Cancelling…")?.disabled).toBe(true);
    const close = buttons.find((button) => button.textContent === "Close")!;
    expect(close.disabled).toBe(false);
    await act(async () => close.click());
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("finishes a pasted-code login on a device that is not the host", () => {
  const waitingForCode = {
    ...baseState,
    instanceId: ProviderInstanceId.make("claude_account_2"),
    driver: ProviderDriverKind.make("claudeAgent"),
    status: "waiting_for_code",
    authUrl: "https://claude.com/cai/oauth/authorize?code=true",
  } satisfies ProviderAccountSwitchState;
  const render = (onOpenAuthLinkHere?: () => void) =>
    renderToStaticMarkup(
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

  const remote = render(vi.fn());
  expect(remote).toContain("Open sign-in page");
  expect(remote).toContain("Open on the host instead");
  // The page is opened before the code is pasted.
  expect(remote.indexOf("Open sign-in page<")).toBeLessThan(remote.indexOf("authenticationCode"));
  expect(remote).not.toContain("autofocus");

  const host = render(undefined);
  expect(host).not.toContain("Open on the host instead");
  expect(host).toContain("Don’t see the browser? Open sign-in link");

  // A login without a code to paste (a localhost callback) finishes on the host.
  const noCode = renderToStaticMarkup(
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
