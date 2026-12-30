// @vitest-environment happy-dom
import { RegistryContext } from "@effect/atom-react";
import { Atom } from "effect/unstable/reactivity";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act, useContext } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { AskFewerQuestionsMigration } from "../components/AskFewerQuestionsMigration";
import {
  __resetClientSettingsPersistenceForTests,
  applyClientSettingsPatch,
  getClientSettings,
  useAskFewerQuestions,
  useReadAskFewerQuestions,
  useUpdatePrimarySettings,
} from "./useSettings";

const fixture = vi.hoisted(() => ({
  save: vi.fn(),
  environment: null as { environmentId: EnvironmentId } | null,
  toast: vi.fn(),
}));
vi.mock("../state/environments", () => ({ usePrimaryEnvironment: () => fixture.environment }));
const settingsFor = Atom.family((id: EnvironmentId) =>
  Atom.make<ServerSettings>(
    id === "disabled"
      ? { ...DEFAULT_SERVER_SETTINGS, askFewerQuestionsEnabled: false }
      : DEFAULT_SERVER_SETTINGS,
  ),
);
vi.mock("../state/server", () => ({
  serverEnvironment: {
    updateSettings: "update",
    settingsValueAtom: (id: EnvironmentId) => settingsFor(id),
  },
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => fixture.save }));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: fixture.toast } }));

it("migrates connected primary and secondary hosts independently, preserving explicit opt-outs", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.save.mockReset().mockResolvedValue({ _tag: "Success" });
  const primary = EnvironmentId.make("primary");
  const secondary = EnvironmentId.make("secondary");
  const disabled = EnvironmentId.make("disabled");
  const offline = EnvironmentId.make("offline");
  const root = createRoot(document.createElement("div"));
  const environments = [primary, secondary, disabled, offline].map((environmentId) => ({
    environmentId,
    connection: { phase: environmentId === offline ? "offline" : "connected" } as const,
  }));
  function Harness() {
    return <AskFewerQuestionsMigration environments={environments} />;
  }
  try {
    await act(async () => root.render(<Harness />));
    expect(fixture.save).not.toHaveBeenCalled();
    await act(async () => applyClientSettingsPatch({ askFewerQuestions: true }));
    await act(async () => root.render(<Harness />));
    expect(fixture.save).toHaveBeenCalledTimes(2);
    for (const environmentId of [primary, secondary]) {
      expect(fixture.save).toHaveBeenCalledWith({
        environmentId,
        input: { patch: { initializeAskFewerQuestions: true } },
      });
    }
  } finally {
    await act(async () => root.unmount());
    __resetClientSettingsPersistenceForTests();
    vi.unstubAllGlobals();
  }
});

function deferredSave() {
  let resolve!: (result: unknown) => void;
  const promise = new Promise<unknown>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

it.each([true, false])(
  "shares a pending switch change to %s with immediate submission until the settings event",
  async (enabled) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const save = deferredSave();
    fixture.save.mockReset().mockReturnValue(save.promise);
    const id = EnvironmentId.make(`pending-${enabled}`);
    const root = createRoot(document.createElement("div"));
    let choice!: ReturnType<typeof useAskFewerQuestions>;
    let read!: () => boolean;
    let deliver!: (value: boolean) => void;
    function Harness() {
      const registry = useContext(RegistryContext);
      deliver = (value) =>
        registry.set(settingsFor(id), {
          ...DEFAULT_SERVER_SETTINGS,
          askFewerQuestionsEnabled: value,
        });
      choice = useAskFewerQuestions(id);
      read = useReadAskFewerQuestions(id);
      return null;
    }
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => deliver(!enabled));
      const submit = read;
      expect(submit()).toBe(!enabled);
      let writing!: Promise<void>;
      await act(async () => {
        writing = choice.change(enabled);
        expect(submit()).toBe(enabled);
      });
      expect(choice.enabled).toBe(enabled);
      await act(async () => {
        save.resolve({ _tag: "Success" });
        await writing;
      });
      expect(submit()).toBe(enabled);
      await act(async () => deliver(enabled));
      expect(submit()).toBe(enabled);
      await act(async () => deliver(!enabled));
      expect(submit()).toBe(!enabled);

      const failed = deferredSave();
      const latest = deferredSave();
      fixture.save.mockReturnValueOnce(failed.promise).mockReturnValueOnce(latest.promise);
      await act(async () => {
        const older = choice.change(enabled);
        writing = choice.change(!enabled);
        failed.resolve({ _tag: "Failure", cause: Cause.fail("Rejected") });
        await older;
      });
      await act(async () => deliver(enabled));
      expect(submit()).toBe(!enabled);
      await act(async () => {
        latest.resolve({ _tag: "Failure", cause: Cause.fail("Rejected") });
        await writing;
      });
      expect(submit()).toBe(enabled);
    } finally {
      await act(async () => root.unmount());
      __resetClientSettingsPersistenceForTests();
      vi.unstubAllGlobals();
    }
  },
);

it.each(["rejected", "disconnected", "accepted"] as const)(
  "applies local provider preference cleanup only after a host receipt (%s)",
  async (outcome) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.save.mockReset();
    const environmentId = EnvironmentId.make("studio");
    fixture.environment = outcome === "disconnected" ? null : { environmentId };
    const instanceId = ProviderInstanceId.make("claude_work");
    const favorites = [{ provider: instanceId, model: "claude-opus" }];
    const providerModelPreferences = {
      [instanceId]: { hiddenModels: ["claude-haiku"], modelOrder: ["claude-opus"] },
    };
    const serverPatch = { providerInstanceChanges: { [instanceId]: null } };
    const { promise, resolve: settle } = deferredSave();
    fixture.save.mockReturnValue(promise);
    const root = createRoot(document.createElement("div"));
    let updateSettings!: ReturnType<typeof useUpdatePrimarySettings>;
    function Harness() {
      updateSettings = useUpdatePrimarySettings();
      return null;
    }

    try {
      applyClientSettingsPatch({ favorites, providerModelPreferences });
      await act(async () => root.render(<Harness />));
      const receipt = updateSettings({
        ...serverPatch,
        favorites: [],
        providerModelPreferences: {},
      });
      expect(getClientSettings()).toMatchObject({ favorites, providerModelPreferences });
      if (outcome !== "disconnected") {
        expect(fixture.save).toHaveBeenCalledWith({ environmentId, input: { patch: serverPatch } });
        settle(
          outcome === "accepted"
            ? { _tag: "Success" }
            : { _tag: "Failure", cause: Cause.fail(new Error("Host rejected this edit.")) },
        );
      } else {
        expect(fixture.save).not.toHaveBeenCalled();
      }
      expect(await receipt).toBe(outcome === "accepted");
      expect(getClientSettings().favorites).toEqual(outcome === "accepted" ? [] : favorites);
      expect(getClientSettings().providerModelPreferences).toEqual(
        outcome === "accepted" ? {} : providerModelPreferences,
      );
    } finally {
      await act(async () => root.unmount());
      __resetClientSettingsPersistenceForTests();
      vi.unstubAllGlobals();
    }
  },
);

it("names the Shared Backend turn limit only when that save fails on its own", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.toast.mockReset();
  fixture.environment = { environmentId: EnvironmentId.make("studio") };
  fixture.save.mockReset().mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail(new Error("Host rejected this edit.")),
  });
  const root = createRoot(document.createElement("div"));
  let updateSettings!: ReturnType<typeof useUpdatePrimarySettings>;
  function Harness() {
    updateSettings = useUpdatePrimarySettings();
    return null;
  }
  try {
    await act(async () => root.render(<Harness />));
    const { backgroundTurnLimits } = DEFAULT_SERVER_SETTINGS;
    // Restoring every default sends the limit along with the rest.
    expect(await updateSettings({ backgroundTurnLimits, chatMode: "standard" })).toBe(false);
    expect(fixture.toast).not.toHaveBeenCalled();
    expect(await updateSettings({ backgroundTurnLimits })).toBe(false);
    expect(fixture.toast).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Could not save the Shared Backend automatic turn limit",
      description: "Host rejected this edit.",
    });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
