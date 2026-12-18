import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { ComposerValidationMessage } from "../ComposerValidationMessage";
import { ThreadModelPolicyDialog } from "../ThreadModelPolicyDialog";

export interface ComposerDialogsProps {
  readonly validationMessageId: string;
  readonly selectedModelBlockedReason: string | null;
  readonly effectiveSendDisabledReason: string | null;
  readonly currentEditorPromptTooLong: boolean;
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly modelRestrictionsOpen: boolean;
  readonly onModelRestrictionsOpenChange: (open: boolean) => void;
}

/**
 * Renders the composer's inline validation banner and thread model policy dialog.
 */
export function ComposerDialogs(props: ComposerDialogsProps) {
  const {
    validationMessageId,
    selectedModelBlockedReason,
    effectiveSendDisabledReason,
    currentEditorPromptTooLong,
    environmentId,
    activeThreadId,
    modelRestrictionsOpen,
    onModelRestrictionsOpenChange,
  } = props;

  return (
    <>
      <ComposerValidationMessage
        id={validationMessageId}
        reason={
          selectedModelBlockedReason
            ? "This model is blocked. Choose an allowed model or change Model restrictions."
            : effectiveSendDisabledReason
        }
        promptTooLong={currentEditorPromptTooLong && !selectedModelBlockedReason}
      />
      {activeThreadId && (
        <ThreadModelPolicyDialog
          key={activeThreadId}
          environmentId={environmentId}
          threadId={activeThreadId}
          open={modelRestrictionsOpen}
          onOpenChange={onModelRestrictionsOpenChange}
        />
      )}
    </>
  );
}
