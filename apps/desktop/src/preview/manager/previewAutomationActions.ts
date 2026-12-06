import type { PreviewControlContext } from "./previewControlContext.ts";
import { makeEvalWaitAndArtifactActions } from "./actions/evalWaitAndArtifactActions.ts";
import { makeFormAutomationActions } from "./actions/formActions.ts";
import { makeAutomationInputTurn, type PreviewAutomationAgentInput } from "./actions/inputTurn.ts";
import { makeKeyboardAutomationActions } from "./actions/keyboardActions.ts";
import { makePointerAutomationActions } from "./actions/pointerActions.ts";

export function makePreviewAutomationActionOperations(
  ctx: PreviewControlContext,
  agentInput: PreviewAutomationAgentInput,
) {
  const { setTabController, withAutomationInputTurn } = makeAutomationInputTurn(ctx);
  const pointer = makePointerAutomationActions(ctx, agentInput, withAutomationInputTurn);
  const form = makeFormAutomationActions(ctx, withAutomationInputTurn);
  const keyboard = makeKeyboardAutomationActions(ctx, agentInput, withAutomationInputTurn);
  const evalWaitAndArtifacts = makeEvalWaitAndArtifactActions(ctx);

  return {
    setTabController,
    ...pointer,
    ...form,
    ...keyboard,
    ...evalWaitAndArtifacts,
  };
}
