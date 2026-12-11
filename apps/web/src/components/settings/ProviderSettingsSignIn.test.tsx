// @vitest-environment happy-dom

import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ProviderAccountSwitchState,
} from "@t3tools/contracts";
import { StrictMode, act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ProviderSettingsAuthDialog, ProviderSettingsSignIn } from "./ProviderSettingsSignIn";

const fixture = vi.hoisted(() => ({
  environment: { environmentId: "studio", label: "Studio Mac" },
  providers: [] as ServerProvider[],
  begin: vi.fn(
    async (
      _args: unknown,
    ): Promise<{ readonly _tag: string; readonly value?: unknown; readonly cause?: unknown }> => ({
      _tag: "Success",
      value: null as unknown,
    }),
  ),
  get: vi.fn(
    async (
      _args: unknown,
    ): Promise<{ _tag: "Success"; value: ProviderAccountSwitchState | null }> => ({
      _tag: "Success",
      value: null,
    }),
  ),
}));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => fixture.providers,
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironment: () => fixture.environment,
  usePrimaryEnvironmentId: () => fixture.environment.environmentId,
}));
vi.mock("../../state/entities", () => ({ useListedProjects: () => [] }));
vi.mock("../../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => vi.fn() }));
vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentSettings: () => ({}),
  useUpdateEnvironmentSettings: () => vi.fn(),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: vi.fn(),
    startProviderAccountSwitch: "start",
    getProviderAccountSwitch: "get",
  },
}));
vi.mock("../../state/session", () => ({ usePreparedConnection: () => ({ _tag: "None" }) }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === "start" ? fixture.begin : fixture.get),
}));

const claude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-11T15:00:00.000Z",
  models: [{ slug: "claude-sonnet-4-6", name: "Sonnet", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  supportsAccountSwitch: true,
};
const secondary: ServerProvider = {
  ...claude,
  instanceId: ProviderInstanceId.make("claude_2"),
  displayName: "Claude 2",
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.providers = [claude, secondary];
  fixture.begin.mockClear();
  fixture.get.mockReset().mockResolvedValue({ _tag: "Success", value: null });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function click(name: string) {
  const button = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === name,
  );
  if (!button) throw new Error(`Missing button: ${name}`);
  await act(async () => button.click());
}

function render(onSelectClaudeAccount: (instanceId: ProviderInstanceId) => void) {
  return act(async () =>
    root.render(
      <ProviderSettingsSignIn
        command="claude auth login"
        displayName="Claude"
        driver="claudeAgent"
        instanceId={claude.instanceId}
        supportsAccountSwitch
        signedIn
        provider={claude}
        onSelectClaudeAccount={onSelectClaudeAccount}
      />,
    ),
  );
}

it("opens the Settings Claude chooser and selects a saved account without starting authentication", async () => {
  const onSelectAccount = vi.fn();
  await render(onSelectAccount);
  await click("Switch account");

  expect(document.querySelector("[data-claude-accounts-panel]")).not.toBeNull();
  expect(document.body.textContent).toContain("Choose an account on Studio Mac.");
  expect(document.body.textContent).not.toContain("Sign out and switch provider account?");
  const account = document.querySelector<HTMLButtonElement>(
    '[data-claude-account="claude_2"] button[aria-label="Open account settings for Claude 2"]',
  );
  expect(account).not.toBeNull();
  await act(async () => account!.click());
  expect(onSelectAccount).toHaveBeenCalledWith(secondary.instanceId);
  expect(fixture.begin).not.toHaveBeenCalled();
});

it("omits Settings navigation guidance when only the current Claude account is available", async () => {
  fixture.providers = [claude];
  await render(vi.fn());
  await click("Switch account");
  expect(document.querySelector("[data-claude-accounts-panel]")).not.toBeNull();
  expect(document.body.textContent).not.toContain("Open account settings");
});

it("confirms explicit Claude re-authentication and starts it on the Settings environment", async () => {
  await render(vi.fn());
  await click("Switch account");
  await click("Sign in to Claude with a different login");
  expect(document.body.textContent).toContain("Sign out and switch provider account?");
  expect(fixture.begin).not.toHaveBeenCalled();
  await click("Sign out and continue");
  expect(fixture.begin).toHaveBeenCalledWith({
    environmentId: EnvironmentId.make("studio"),
    input: { instanceId: claude.instanceId, intent: "reauthenticate" },
  });
});

it("rediscovers an active Claude sign-in when provider configuration opens", async () => {
  const state = {
    id: "in-progress",
    instanceId: claude.instanceId,
    driver: claude.driver,
    status: "waiting_for_code",
    intent: "sign-in",
    message: null,
    authUrl: "https://example.com/auth",
    previousAccountLabel: null,
    currentAccountLabel: null,
    startedAt: "2026-12-10T12:00:00.000Z",
    updatedAt: "2026-12-10T12:00:01.000Z",
  } satisfies ProviderAccountSwitchState;
  fixture.get.mockResolvedValue({ _tag: "Success", value: state });
  await render(vi.fn());
  expect(document.querySelector("[data-claude-accounts-panel]")).toBeNull();
  expect(document.body.textContent).toContain("Sign in to Claude");
  expect(fixture.begin).not.toHaveBeenCalled();
});

it("requires fresh confirmation when retrying an explicit native account replacement", async () => {
  const codex = {
    ...claude,
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
  };
  fixture.begin.mockResolvedValue({
    _tag: "Success",
    value: {
      id: "codex-reauth-1",
      instanceId: codex.instanceId,
      driver: codex.driver,
      intent: "reauthenticate",
      status: "failed",
      message: "Sign-in did not complete.",
      authUrl: null,
      previousAccountLabel: null,
      currentAccountLabel: null,
      startedAt: "2026-11-11T15:00:00.000Z",
      updatedAt: "2026-11-11T15:00:01.000Z",
    },
  });
  await act(async () =>
    root.render(
      <ProviderSettingsSignIn
        command="codex login"
        displayName="Codex"
        driver="codex"
        instanceId={codex.instanceId}
        supportsAccountSwitch
        signedIn
        provider={codex}
        onSelectClaudeAccount={vi.fn()}
      />,
    ),
  );
  await click("Switch user");
  await click("Sign out and continue");
  expect(fixture.begin).toHaveBeenCalledTimes(1);
  await click("Try again");
  expect(document.body.textContent).toContain("Sign out and switch provider account?");
  expect(fixture.begin).toHaveBeenCalledTimes(1);
  await click("Sign out and continue");
  expect(fixture.begin).toHaveBeenCalledTimes(2);
});

it("keeps an active native sign-in reachable as Finish signing in after closing the dialog", async () => {
  const codex = {
    ...claude,
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
  };
  const activeFlow = {
    id: "codex-active-1",
    instanceId: codex.instanceId,
    driver: codex.driver,
    intent: "reauthenticate" as const,
    status: "waiting_for_authentication" as const,
    message: "Complete sign-in in the browser.",
    authUrl: "https://example.com/login",
    previousAccountLabel: null,
    currentAccountLabel: null,
    startedAt: "2026-11-11T15:00:00.000Z",
    updatedAt: "2026-11-11T15:00:01.000Z",
  };
  fixture.begin.mockResolvedValue({ _tag: "Success", value: activeFlow });
  fixture.get.mockResolvedValue({ _tag: "Success", value: activeFlow });
  await act(async () =>
    root.render(
      <ProviderSettingsSignIn
        command="codex login"
        displayName="Codex"
        driver="codex"
        instanceId={codex.instanceId}
        supportsAccountSwitch
        signedIn
        provider={codex}
        onSelectClaudeAccount={vi.fn()}
      />,
    ),
  );
  await click("Switch user");
  await click("Sign out and continue");
  expect(document.body.textContent).toContain("Sign in to Codex");
  await click("Hide");
  expect(document.body.textContent).toContain("Finish signing in");
  await click("Finish signing in");
  expect(document.body.textContent).toContain("Sign in to Codex");
  expect(fixture.begin).toHaveBeenCalledTimes(1);
});

it("offers confirmed repair when the Muse credential needs attention", async () => {
  const muse = {
    ...claude,
    instanceId: ProviderInstanceId.make("muse"),
    driver: ProviderDriverKind.make("muse"),
    displayName: "Muse Code",
    auth: { status: "unknown", recovery: "repair-required" },
  } satisfies ServerProvider;
  await act(async () =>
    root.render(
      <ProviderSettingsSignIn
        command="muse login"
        displayName="Muse Code"
        driver="muse"
        instanceId={muse.instanceId}
        supportsAccountSwitch
        signedIn={false}
        provider={muse}
        onSelectClaudeAccount={vi.fn()}
      />,
    ),
  );
  expect(document.body.textContent).toContain("Muse Code sign-in on Studio Mac needs repair.");
  await click("Repair sign-in");
  expect(document.body.textContent).toContain("Repair provider sign-in?");
  expect(document.body.textContent).not.toContain("Sign out and switch");
  expect(fixture.begin).not.toHaveBeenCalled();
});

it("starts sign-in directly for a signed-out Claude card instead of opening the switcher first", async () => {
  const { displayName: _omitted, ...claudeWithoutName } = claude;
  const signedOutClaude = {
    ...claudeWithoutName,
    auth: { status: "unauthenticated" },
  } satisfies ServerProvider;
  fixture.providers = [signedOutClaude];
  await act(async () =>
    root.render(
      <ProviderSettingsSignIn
        command="claude auth login"
        displayName="Claude"
        driver="claudeAgent"
        instanceId={signedOutClaude.instanceId}
        supportsAccountSwitch
        signedIn={false}
        provider={signedOutClaude}
        onSelectClaudeAccount={vi.fn()}
      />,
    ),
  );
  expect(document.body.textContent).not.toContain("undefined");
  await click("Sign in to Claude");
  expect(fixture.begin).toHaveBeenCalledExactlyOnceWith({
    environmentId: "studio",
    input: { instanceId: signedOutClaude.instanceId, intent: "sign-in" },
  });
  expect(document.body.textContent).not.toContain("Switch Claude account");
});

it("confirms repair-required Muse sign-in in ProviderSettingsAuthDialog and closes cleanly on success without flipping to Sign-in did not start", async () => {
  vi.useFakeTimers();
  try {
    const muse = {
      ...claude,
      instanceId: ProviderInstanceId.make("muse"),
      driver: ProviderDriverKind.make("muse"),
      displayName: "Muse Code",
      auth: { status: "unknown", recovery: "repair-required" },
    } satisfies ServerProvider;
    const succeededFlow = {
      id: "muse-repair-1",
      instanceId: muse.instanceId,
      driver: muse.driver,
      intent: "reauthenticate" as const,
      status: "succeeded" as const,
      message: "Signed in successfully.",
      authUrl: null,
      previousAccountLabel: null,
      currentAccountLabel: "new@example.com",
      startedAt: "2026-11-11T15:00:00.000Z",
      updatedAt: "2026-11-11T15:00:01.000Z",
    };
    fixture.begin.mockResolvedValue({ _tag: "Success", value: succeededFlow });
    const onClose = vi.fn();

    await act(async () =>
      root.render(
        <ProviderSettingsAuthDialog
          environmentId={EnvironmentId.make("studio")}
          environmentLabel="Studio Mac"
          instanceId={muse.instanceId}
          displayName="Muse Code"
          provider={muse}
          onClose={onClose}
        />,
      ),
    );

    expect(document.body.textContent).toContain("Repair provider sign-in?");
    expect(document.body.textContent).not.toContain("Sign-in did not start.");
    expect(fixture.begin).not.toHaveBeenCalled();

    await click("Repair and sign in");
    expect(fixture.begin).toHaveBeenCalledExactlyOnceWith({
      environmentId: "studio",
      input: { instanceId: muse.instanceId, intent: "reauthenticate" },
    });
    expect(document.body.textContent).toContain("Signed in");

    await act(async () => vi.advanceTimersByTimeAsync(1_250));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("Sign-in did not start.");
  } finally {
    vi.useRealTimers();
  }
});

it("keeps ProviderSettingsAuthDialog sign-in flow under React StrictMode", async () => {
  const signedOutCodex = {
    ...claude,
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    auth: { status: "unauthenticated" },
  } satisfies ServerProvider;
  const activeFlow = {
    id: "codex-strict-1",
    instanceId: signedOutCodex.instanceId,
    driver: signedOutCodex.driver,
    intent: "sign-in" as const,
    status: "waiting_for_authentication" as const,
    message: "Complete sign-in in the browser.",
    authUrl: "https://example.com/login",
    previousAccountLabel: null,
    currentAccountLabel: null,
    startedAt: "2026-11-11T15:00:00.000Z",
    updatedAt: "2026-11-11T15:00:01.000Z",
  };
  let resolveBegin!: (value: { readonly _tag: string; readonly value: unknown }) => void;
  fixture.begin.mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveBegin = resolve;
      }),
  );
  fixture.get.mockResolvedValue({ _tag: "Success", value: activeFlow });

  await act(async () =>
    root.render(
      <StrictMode>
        <ProviderSettingsAuthDialog
          environmentId={EnvironmentId.make("studio")}
          environmentLabel="Studio Mac"
          instanceId={signedOutCodex.instanceId}
          displayName="Codex"
          provider={signedOutCodex}
          onClose={vi.fn()}
        />
      </StrictMode>,
    ),
  );
  expect(fixture.begin).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveBegin({ _tag: "Success", value: activeFlow });
  });
  expect(document.body.textContent).not.toContain("Sign-in did not start.");
  expect(document.body.textContent).toContain("Complete sign-in in the browser.");
});

it("recovers from a failed start in ProviderSettingsAuthDialog under React StrictMode", async () => {
  const signedOutCodex = {
    ...claude,
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    auth: { status: "unauthenticated" },
  } satisfies ServerProvider;
  let resolveBegin!: (value: { readonly _tag: string; readonly cause: unknown }) => void;
  fixture.begin.mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveBegin = resolve;
      }),
  );

  await act(async () =>
    root.render(
      <StrictMode>
        <ProviderSettingsAuthDialog
          environmentId={EnvironmentId.make("studio")}
          environmentLabel="Studio Mac"
          instanceId={signedOutCodex.instanceId}
          displayName="Codex"
          provider={signedOutCodex}
          onClose={vi.fn()}
        />
      </StrictMode>,
    ),
  );
  expect(fixture.begin).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveBegin({ _tag: "Failure", cause: new Error("Host unreachable") });
  });
  expect(document.body.textContent).toContain("Sign-in did not start.");
  expect(document.body.textContent).toContain("Try again");
});
