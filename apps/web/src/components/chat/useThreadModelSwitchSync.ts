import {
  THREAD_MODEL_SWITCHED_ACTIVITY_KIND,
  type ModelSelection,
  type OrchestrationThreadActivity,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { useEffect, useRef } from "react";

function switchedSelection(payload: unknown): ModelSelection | null {
  if (payload === null || typeof payload !== "object") return null;
  const selection = (payload as { readonly modelSelection?: unknown }).modelSelection;
  if (selection === null || typeof selection !== "object") return null;
  const { instanceId, model, options } = selection as Record<string, unknown>;
  if (typeof instanceId !== "string" || typeof model !== "string") return null;
  const validOptions = Array.isArray(options)
    ? options.filter(
        (option): option is { id: string; value: string | boolean } =>
          option !== null &&
          typeof option === "object" &&
          typeof (option as { id?: unknown }).id === "string" &&
          (typeof (option as { value?: unknown }).value === "string" ||
            typeof (option as { value?: unknown }).value === "boolean"),
      )
    : [];
  return {
    instanceId: instanceId as ProviderInstanceId,
    model,
    ...(validOptions.length > 0 ? { options: validOptions } : {}),
  };
}

/**
 * The newest model switch another chat made here, while it is still the
 * thread's model. Once a later turn (the person's own pick) changes the model,
 * the switch is history and the composer is left alone.
 */
export function currentModelSwitch(
  activities: ReadonlyArray<Pick<OrchestrationThreadActivity, "id" | "kind" | "payload">>,
  threadModelSelection: ModelSelection | null | undefined,
): { readonly id: string; readonly modelSelection: ModelSelection } | null {
  if (!threadModelSelection) return null;
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const activity = activities[index]!;
    if (activity.kind !== THREAD_MODEL_SWITCHED_ACTIVITY_KIND) continue;
    const selection = switchedSelection(activity.payload);
    if (
      selection === null ||
      selection.instanceId !== threadModelSelection.instanceId ||
      selection.model !== threadModelSelection.model
    ) {
      return null;
    }
    return { id: String(activity.id), modelSelection: threadModelSelection };
  }
  return null;
}

/**
 * Adopts a model another chat switched this thread to into the composer draft.
 *
 * The composer sends its own selection with every message, and that selection
 * prefers the draft's saved pick and the live session's provider over the
 * thread's. Without this, a chat moved off an exhausted account went straight
 * back to it the next time the person typed.
 */
export function useThreadModelSwitchSync(input: {
  readonly activities: ReadonlyArray<OrchestrationThreadActivity> | undefined;
  readonly threadModelSelection: ModelSelection | null | undefined;
  readonly adopt: (modelSelection: ModelSelection) => void;
}): void {
  const applied = useRef(new Set<string>());
  const { activities, threadModelSelection, adopt } = input;
  const current =
    activities === undefined ? null : currentModelSwitch(activities, threadModelSelection);
  const currentId = current?.id ?? null;
  const currentSelection = current?.modelSelection ?? null;

  useEffect(() => {
    if (currentId === null || currentSelection === null) return;
    if (applied.current.has(currentId)) return;
    applied.current.add(currentId);
    adopt(currentSelection);
  }, [adopt, currentId, currentSelection]);
}
