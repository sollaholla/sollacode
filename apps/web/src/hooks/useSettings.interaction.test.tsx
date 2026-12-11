// @vitest-environment happy-dom
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import {
  __resetClientSettingsPersistenceForTests,
  applyClientSettingsPatch,
  getClientSettings,
  useUpdatePrimarySettings,
} from "./useSettings";

const fixture = vi.hoisted(() => ({
  save: vi.fn(),
  environment: null as { environmentId: EnvironmentId } | null,
  toast: vi.fn(),
}));
vi.mock("../state/environments", () => ({ usePrimaryEnvironment: () => fixture.environment }));
vi.mock("../state/server", () => ({ serverEnvironment: { updateSettings: "update" } }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => fixture.save }));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: fixture.toast } }));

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
    let settle!: (result: unknown) => void;
    fixture.save.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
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
