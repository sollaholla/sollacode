import {
  DEFAULT_MODEL_ACCESS_POLICY,
  ProviderInstanceId,
  type ModelAccessPolicy,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { initialModelPolicyModalState, reduceModelPolicyModalState } from "./modelPolicyModalState";

const CODEX_INSTANCE = ProviderInstanceId.make("codex-1");
const CLAUDE_INSTANCE = ProviderInstanceId.make("claude-1");

describe("reduceModelPolicyModalState", () => {
  it("preserves the saved confirmation notice when the server echoes the updated policy", () => {
    const edited: ModelAccessPolicy = {
      mode: "block",
      models: [{ instanceId: CODEX_INSTANCE, model: "gpt-5.4" }],
    };

    let state = initialModelPolicyModalState(DEFAULT_MODEL_ACCESS_POLICY);
    state = reduceModelPolicyModalState(state, { _tag: "EditDraft", draft: edited });
    expect(state.dirty).toBe(true);
    expect(state.notice).toBeNull();

    state = reduceModelPolicyModalState(state, { _tag: "SaveStarted" });
    state = reduceModelPolicyModalState(state, { _tag: "SaveSucceeded" });
    expect(state.dirty).toBe(false);
    expect(state.notice).toBe("Restrictions saved.");

    // Server emits a fresh object reference via reuseUnchanged after settingsUpdated.
    const echoedPolicy: ModelAccessPolicy = {
      mode: "block",
      models: [{ instanceId: CODEX_INSTANCE, model: "gpt-5.4" }],
    };
    state = reduceModelPolicyModalState(state, {
      _tag: "SyncServerPolicy",
      policy: echoedPolicy,
    });
    expect(state.notice).toBe("Restrictions saved.");
    expect(state.draft).toBe(echoedPolicy);
  });

  it("does not clobber unsaved edits during background settings refreshes", () => {
    const unsaved: ModelAccessPolicy = {
      mode: "allow",
      models: [{ instanceId: CLAUDE_INSTANCE, model: "claude-sonnet-4-6" }],
    };
    const remoteUpdate: ModelAccessPolicy = {
      mode: "block",
      models: [{ instanceId: CODEX_INSTANCE, model: "gpt-5.4" }],
    };

    let state = initialModelPolicyModalState(DEFAULT_MODEL_ACCESS_POLICY);
    state = reduceModelPolicyModalState(state, { _tag: "EditDraft", draft: unsaved });
    state = reduceModelPolicyModalState(state, {
      _tag: "SyncServerPolicy",
      policy: remoteUpdate,
    });
    expect(state.draft).toEqual(unsaved);
    expect(state.dirty).toBe(true);
  });

  it("resets parent, search, dirty, and notice on reopen or target switch", () => {
    const parentPolicy: ModelAccessPolicy = {
      mode: "allow",
      models: [{ instanceId: CODEX_INSTANCE, model: "gpt-5.4" }],
    };
    let state = initialModelPolicyModalState(DEFAULT_MODEL_ACCESS_POLICY);
    state = reduceModelPolicyModalState(state, { _tag: "SetSearch", search: "sonnet" });
    state = reduceModelPolicyModalState(state, { _tag: "SaveSucceeded" });
    state = reduceModelPolicyModalState(state, {
      _tag: "SetParent",
      parent: true,
      policy: parentPolicy,
    });
    expect(state.parent).toBe(true);
    expect(state.draft).toBe(parentPolicy);
    expect(state.notice).toBeNull();

    state = reduceModelPolicyModalState(state, {
      _tag: "ResetForOpen",
      policy: DEFAULT_MODEL_ACCESS_POLICY,
    });
    expect(state).toEqual({
      parent: false,
      draft: DEFAULT_MODEL_ACCESS_POLICY,
      dirty: false,
      search: "",
      notice: null,
    });
  });
});
