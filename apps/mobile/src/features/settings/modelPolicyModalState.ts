import type { ModelAccessPolicy } from "@t3tools/contracts";

export interface ModelPolicyModalState {
  readonly parent: boolean;
  readonly draft: ModelAccessPolicy;
  readonly dirty: boolean;
  readonly search: string;
  readonly notice: string | null;
}

export type ModelPolicyModalAction =
  | {
      readonly _tag: "ResetForOpen";
      readonly policy: ModelAccessPolicy;
    }
  | {
      readonly _tag: "SetParent";
      readonly parent: boolean;
      readonly policy: ModelAccessPolicy;
    }
  | {
      readonly _tag: "SyncServerPolicy";
      readonly policy: ModelAccessPolicy;
    }
  | {
      readonly _tag: "EditDraft";
      readonly draft: ModelAccessPolicy;
    }
  | {
      readonly _tag: "SetSearch";
      readonly search: string;
    }
  | {
      readonly _tag: "SaveStarted";
    }
  | {
      readonly _tag: "SaveSucceeded";
    }
  | {
      readonly _tag: "SaveFailed";
      readonly message: string;
    };

export function initialModelPolicyModalState(policy: ModelAccessPolicy): ModelPolicyModalState {
  return {
    parent: false,
    draft: policy,
    dirty: false,
    search: "",
    notice: null,
  };
}

/**
 * Pure state machine for `ModelPolicyModal`. Keeps `"Restrictions saved."`
 * intact when the server echoes the updated settings atom and avoids
 * clobbering unsaved edits during background settings refreshes.
 */
export function reduceModelPolicyModalState(
  state: ModelPolicyModalState,
  action: ModelPolicyModalAction,
): ModelPolicyModalState {
  switch (action._tag) {
    case "ResetForOpen":
      return {
        parent: false,
        draft: action.policy,
        dirty: false,
        search: "",
        notice: null,
      };
    case "SetParent":
      return {
        ...state,
        parent: action.parent,
        draft: action.policy,
        dirty: false,
        notice: null,
      };
    case "SyncServerPolicy":
      if (state.dirty) {
        return state;
      }
      return {
        ...state,
        draft: action.policy,
      };
    case "EditDraft":
      return {
        ...state,
        draft: action.draft,
        dirty: true,
        notice: null,
      };
    case "SetSearch":
      return {
        ...state,
        search: action.search,
      };
    case "SaveStarted":
      return {
        ...state,
        notice: null,
      };
    case "SaveSucceeded":
      return {
        ...state,
        dirty: false,
        notice: "Restrictions saved.",
      };
    case "SaveFailed":
      return {
        ...state,
        notice: action.message,
      };
  }
}
