import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { ComposerValidationMessage } from "../ComposerValidationMessage";
import { NoSlopDialog } from "../NoSlopDialog";
import { ThreadModelPolicyDialog } from "../ThreadModelPolicyDialog";
import type { ChatComposerProps } from "./composerTypes";

export interface ComposerDialogsProps {
  readonly validationMessageId: string;
  readonly selectedModelBlockedReason: string | null;
  readonly effectiveSendDisabledReason: string | null;
  readonly currentEditorPromptTooLong: boolean;
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly modelRestrictionsOpen: boolean;
  readonly onModelRestrictionsOpenChange: (open: boolean) => void;
  readonly noSlopDialogState: {
    readonly open: boolean;
    readonly initialRole: string;
  };
  readonly onNoSlopOpenChange: (open: boolean) => void;
  readonly environmentUnavailable: ChatComposerProps["environmentUnavailable"];
  readonly noProviderAvailable: boolean;
  readonly projectSelectionRequired: boolean;
  readonly onSend: ChatComposerProps["onSend"];
}

/**
 * Renders the composer's inline validation banner, thread model policy dialog,
 * and NoSlop audit dialog.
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
    noSlopDialogState,
    onNoSlopOpenChange,
    environmentUnavailable,
    noProviderAvailable,
    projectSelectionRequired,
    onSend,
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
      <NoSlopDialog
        open={noSlopDialogState.open}
        initialRole={noSlopDialogState.initialRole}
        sendBlockedReason={
          selectedModelBlockedReason
            ? "This model is blocked. Choose an allowed model or change Model restrictions."
            : environmentUnavailable
              ? `${environmentUnavailable.label} is unavailable right now.`
              : noProviderAvailable
                ? "No model is available for this conversation right now."
                : projectSelectionRequired
                  ? "Select a project before starting an audit."
                  : effectiveSendDisabledReason
        }
        onOpenChange={onNoSlopOpenChange}
        onSubmit={(promptText) => {
          onSend(undefined, undefined, { promptOverride: promptText });
        }}
      />
    </>
  );
}
