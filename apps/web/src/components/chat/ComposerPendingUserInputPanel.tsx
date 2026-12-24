import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { type ApprovalRequestId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { isActionApprovalQuestion } from "@t3tools/shared/actionApproval";
import { credentialRequestSiteName } from "@t3tools/shared/credentialRequest";
import {
  isResponseApprovalQuestion,
  responseApprovalTitle,
} from "@t3tools/shared/responseApprovalPrompt";
import { isPersonOnlyQuestionRequestId } from "@t3tools/shared/userQuestionPrompt";
import { memo, useEffect, useEffectEvent, useRef, useState } from "react";
import { type PendingUserInput } from "../../session-logic";
import {
  derivePendingUserInputProgress,
  type PendingUserInputDraftAnswer,
} from "../../pendingUserInput";
import { CheckIcon, TriangleAlertIcon } from "lucide-react";
import { useAskFewerQuestions } from "../../hooks/useSettings";
import { Switch } from "../ui/switch";
import { NotificationPreview } from "../NotificationPreview";
import { ContactChangeApprovalCard } from "./ContactChangeApprovalCard";
import { CredentialRequestForm, PasskeyRequestAction } from "./CredentialRequestForm";
import { cn } from "~/lib/utils";
import { SECTION_LABEL_CLASS } from "~/lib/typeScale";
import {
  AgentModeAutoAnswerCountdown,
  useAgentModeAutoAnswer,
  useAgentModeAutoAnswerHold,
} from "./AgentModeAutoAnswerCountdown";

interface PendingUserInputPanelProps {
  pendingUserInputs: PendingUserInput[];
  respondingRequestIds: ApprovalRequestId[];
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionLabel: string) => void;
  onAdvance: () => void;
  environmentId: EnvironmentId;
  onRespond: (requestId: ApprovalRequestId, answers: Record<string, string>) => void;
  askFewerQuestionsAvailable?: boolean;
  scrollContextWithCard?: boolean;
  /** The chat the questions belong to, so Agent mode's countdown can be held. */
  threadId?: ThreadId | null;
}

export const ComposerPendingUserInputPanel = memo(function ComposerPendingUserInputPanel({
  pendingUserInputs,
  respondingRequestIds,
  answers,
  questionIndex,
  onToggleOption,
  onAdvance,
  environmentId,
  onRespond,
  askFewerQuestionsAvailable = false,
  scrollContextWithCard = false,
  threadId = null,
}: PendingUserInputPanelProps) {
  if (pendingUserInputs.length === 0) return null;
  const activePrompt = pendingUserInputs[0];
  if (!activePrompt) return null;

  return (
    <ComposerPendingUserInputCard
      key={activePrompt.requestId}
      prompt={activePrompt}
      isResponding={respondingRequestIds.includes(activePrompt.requestId)}
      answers={answers}
      questionIndex={questionIndex}
      onToggleOption={onToggleOption}
      onAdvance={onAdvance}
      environmentId={environmentId}
      onRespond={onRespond}
      askFewerQuestionsAvailable={askFewerQuestionsAvailable}
      scrollContextWithCard={scrollContextWithCard}
      threadId={threadId}
    />
  );
});

const ComposerPendingUserInputCard = memo(function ComposerPendingUserInputCard({
  prompt,
  isResponding,
  answers,
  questionIndex,
  onToggleOption,
  onAdvance,
  environmentId,
  onRespond,
  askFewerQuestionsAvailable,
  scrollContextWithCard,
  threadId,
}: {
  prompt: PendingUserInput;
  isResponding: boolean;
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionLabel: string) => void;
  onAdvance: () => void;
  environmentId: EnvironmentId;
  onRespond: (requestId: ApprovalRequestId, answers: Record<string, string>) => void;
  askFewerQuestionsAvailable: boolean;
  scrollContextWithCard: boolean;
  threadId: ThreadId | null;
}) {
  // Agent mode answers for the person after a countdown, paused while they
  // hover the card, work inside it, or type an answer in the composer.
  const autoAnswer = useAgentModeAutoAnswer(environmentId, prompt.requestId);
  const autoAnswerHold = useAgentModeAutoAnswerHold({
    environmentId,
    threadId,
    requestId: prompt.requestId,
    counting: autoAnswer !== null && !isResponding,
  });
  const progress = derivePendingUserInputProgress(prompt.questions, answers, questionIndex);
  // Typing an answer in the composer is working on the question.
  const typedAnswer = progress.customAnswer;
  const markAutoAnswerActive = autoAnswerHold.markActive;
  useEffect(() => {
    if (typedAnswer.length > 0) markAutoAnswerActive();
  }, [typedAnswer, markAutoAnswerActive]);
  const activeQuestion = progress.activeQuestion;
  const askFewerQuestions = useAskFewerQuestions(environmentId);
  const autoAdvanceTimerRef = useRef<number | null>(null);
  const onAdvanceRef = useRef(onAdvance);
  const [optimisticSingleSelect, setOptimisticSingleSelect] = useState<{
    questionId: string;
    optionLabel: string;
  } | null>(null);

  useEffect(() => {
    onAdvanceRef.current = onAdvance;
  }, [onAdvance]);

  useEffect(() => {
    if (!activeQuestion || activeQuestion.multiSelect || !optimisticSingleSelect) {
      return;
    }
    if (optimisticSingleSelect.questionId !== activeQuestion.id) {
      setOptimisticSingleSelect(null);
      return;
    }
    if (
      progress.customAnswer.trim().length === 0 &&
      progress.selectedOptionLabels.includes(optimisticSingleSelect.optionLabel)
    ) {
      setOptimisticSingleSelect(null);
    }
  }, [
    activeQuestion,
    optimisticSingleSelect,
    progress.customAnswer,
    progress.selectedOptionLabels,
  ]);

  // Clear auto-advance timer on unmount
  useEffect(() => {
    return () => {
      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current);
      }
    };
  }, []);

  const handleOptionSelection = useEffectEvent((questionId: string, optionLabel: string) => {
    autoAnswerHold.markActive();
    if (activeQuestion?.multiSelect) {
      onToggleOption(questionId, optionLabel);
      return;
    }
    setOptimisticSingleSelect({ questionId, optionLabel });
    onToggleOption(questionId, optionLabel);
    if (autoAdvanceTimerRef.current !== null) {
      window.clearTimeout(autoAdvanceTimerRef.current);
    }
    autoAdvanceTimerRef.current = window.setTimeout(() => {
      autoAdvanceTimerRef.current = null;
      onAdvanceRef.current();
    }, 200);
  });

  // Keyboard shortcut: number keys 1-9 select corresponding options when focus is
  // outside editable fields. Multi-select prompts toggle options in place; single-
  // select prompts keep the existing auto-advance behavior.
  useEffect(() => {
    if (!activeQuestion || isResponding) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        return;
      }
      if (
        target instanceof HTMLElement &&
        target.closest('[contenteditable]:not([contenteditable="false"])')
      ) {
        return;
      }
      const digit = Number.parseInt(event.key, 10);
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
      const optionIndex = digit - 1;
      if (optionIndex >= activeQuestion.options.length) return;
      const option = activeQuestion.options[optionIndex];
      if (!option) return;
      event.preventDefault();
      handleOptionSelection(activeQuestion.id, option.label);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [activeQuestion, isResponding]);

  if (!activeQuestion) {
    return null;
  }

  const customAnswerActive = progress.customAnswer.trim().length > 0;
  const isActionApproval = isActionApprovalQuestion(activeQuestion);
  const responseApproval = prompt.responseApproval ?? null;
  const isResponseApproval =
    responseApproval !== null || isResponseApprovalQuestion(activeQuestion);
  const credentialRequest = prompt.credentialRequest ?? null;
  const contactChangeRequest = prompt.contactChangeRequest ?? null;

  if (contactChangeRequest) {
    return (
      <div className="min-w-0 px-3 py-3 sm:px-5" {...autoAnswerHold.cardProps}>
        <ContactChangeApprovalCard
          request={contactChangeRequest}
          questionId={activeQuestion.id}
          isResponding={isResponding}
          onRespond={(nextAnswers) => onRespond(prompt.requestId, nextAnswers)}
        />
      </div>
    );
  }

  return (
    <div className="min-w-0 px-3 py-3 sm:px-5" {...autoAnswerHold.cardProps}>
      <div className="mb-2 flex items-center gap-3">
        <span
          className={cn(
            SECTION_LABEL_CLASS,
            isResponseApproval ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground",
          )}
        >
          {isActionApproval
            ? "Action approval"
            : isResponseApproval
              ? responseApprovalTitle(responseApproval)
              : activeQuestion.header}
        </span>
        {prompt.questions.length > 1 ? (
          <span className="flex h-5 items-center rounded-md bg-muted/60 px-1.5 text-micro font-medium tabular-nums text-muted-foreground">
            {questionIndex + 1}/{prompt.questions.length}
          </span>
        ) : null}
        {isResponding ? (
          <span className="text-caption font-medium text-primary" aria-live="polite">
            Resolving…
          </span>
        ) : null}
      </div>
      {credentialRequest ? (
        <div className="mb-1 min-w-0">
          {credentialRequest.origin !== null ? (
            <p className="truncate text-sm font-semibold text-foreground">
              {credentialRequestSiteName(credentialRequest.origin)}
            </p>
          ) : null}
          <p className="text-xs text-muted-foreground/70">
            {credentialRequest.mode === "manual"
              ? "Open the service directly, sign in there, then confirm here."
              : credentialRequest.mode === "person"
                ? "Sign in on its browser tab. The agent has stopped and won't touch the page."
                : credentialRequest.mode === "passkey"
                  ? "This site wants a passkey. Solla can hold one, encrypted on your computer. Passkeys in iCloud Keychain, Google Password Manager, or on your phone can't be used here."
                  : "The agent can't sign in until you enter this."}
          </p>
        </div>
      ) : null}
      {isActionApproval ? (
        <p
          // The composer's mobile touch boundary blocks any touch scroll that
          // does not start inside a marked scroll container, so this pane is
          // unscrollable on touch devices without the marker.
          data-chat-composer-scroll-container={!scrollContextWithCard ? "true" : undefined}
          className={cn(
            "text-sm text-foreground/90",
            !scrollContextWithCard &&
              "max-h-64 touch-pan-y overscroll-contain overflow-y-auto overflow-x-hidden",
            "break-words [overflow-wrap:anywhere] whitespace-pre-wrap rounded-lg border border-border/55 bg-background/55 p-3 font-mono text-xs leading-relaxed",
          )}
        >
          {activeQuestion.question}
        </p>
      ) : (
        <div
          // The composer's mobile touch boundary blocks any touch scroll that
          // does not start inside a marked scroll container, so this pane is
          // unscrollable on touch devices without the marker.
          data-chat-composer-scroll-container={
            !scrollContextWithCard && isResponseApproval ? "true" : undefined
          }
          className={cn(
            "text-sm text-foreground/90",
            !scrollContextWithCard &&
              isResponseApproval &&
              "max-h-64 touch-pan-y overscroll-contain overflow-y-auto overflow-x-hidden",
            isResponseApproval &&
              "break-words [overflow-wrap:anywhere] rounded-lg border border-amber-500/35 bg-background/65 p-3 text-sm leading-relaxed text-foreground/95",
          )}
        >
          <NotificationPreview
            text={
              credentialRequest
                ? `The agent says: ${credentialRequest.mode === "manual" ? notificationDisplayText(credentialRequest.reason) : credentialRequest.reason}`
                : responseApproval
                  ? responseApproval.context
                  : activeQuestion.question
            }
            expanded
            className={cn(
              "mt-0 text-sm leading-relaxed",
              isResponseApproval ? "text-foreground/95" : "text-foreground/90",
            )}
            contentClassName="space-y-1.5"
          />
        </div>
      )}
      {credentialRequest?.mode === "passkey" ? (
        <PasskeyRequestAction
          origin={credentialRequest.origin}
          environmentId={environmentId}
          disabled={isResponding}
          onTurnedOn={(answers) => onRespond(prompt.requestId, answers)}
        />
      ) : null}
      {credentialRequest &&
      (credentialRequest.mode === "password" ||
        credentialRequest.mode === "code" ||
        credentialRequest.mode === "username") ? (
        <CredentialRequestForm
          request={{ ...credentialRequest, mode: credentialRequest.mode }}
          environmentId={environmentId}
          disabled={isResponding}
          onProvided={(answers) => onRespond(prompt.requestId, answers)}
        />
      ) : null}
      {credentialRequest ? (
        // The composer below answers this card in plain text, into the chat.
        <p
          data-testid="credential-reply-warning"
          className="mt-3 flex items-start gap-1.5 text-xs text-warning"
        >
          <TriangleAlertIcon className="mt-px size-3.5 shrink-0" aria-hidden />
          <span>
            The message box below sends plain text into this chat, where the agent and its provider
            read it. Never type a password or code there.
          </span>
        </p>
      ) : null}
      {activeQuestion.multiSelect ? (
        <p className="mt-1 text-xs text-muted-foreground">Select one or more options.</p>
      ) : null}
      {activeQuestion.options.length > 0 ? (
        <div className="mt-3 space-y-1.5">
          {activeQuestion.options.map((option, index) => {
            const isOptimisticallySelected =
              optimisticSingleSelect?.questionId === activeQuestion.id &&
              optimisticSingleSelect.optionLabel === option.label;
            const isSelected =
              isOptimisticallySelected ||
              (!customAnswerActive && progress.selectedOptionLabels.includes(option.label));
            const shortcutKey = index < 9 ? index + 1 : null;
            const className = cn(
              "group flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-left outline-none transition-[background-color,border-color,color,opacity] duration-150 focus-visible:border-primary/40 focus-visible:ring-1 focus-visible:ring-primary/25",
              isSelected
                ? "border-primary/30 bg-primary/8 text-foreground"
                : "border-transparent bg-muted/22 text-foreground/85 hover:border-border/45 hover:bg-muted/34",
              isResponding && "opacity-50 cursor-not-allowed",
              !isResponding && "cursor-pointer",
            );
            const content = (
              <>
                <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                  <span className="text-sm font-medium">{option.label}</span>
                  {option.description && option.description !== option.label ? (
                    <span className="text-xs text-muted-foreground">{option.description}</span>
                  ) : null}
                </div>
                {isSelected ? (
                  <CheckIcon className="size-3.5 shrink-0 text-primary" />
                ) : shortcutKey !== null ? (
                  <kbd
                    className={cn(
                      "flex size-5 shrink-0 items-center justify-center rounded border border-border/50 text-caption font-medium tabular-nums transition-colors duration-150",
                      "bg-background/35 text-muted-foreground/70 group-hover:border-border/70 group-hover:text-muted-foreground",
                    )}
                  >
                    {shortcutKey}
                  </kbd>
                ) : null}
              </>
            );
            return (
              <button
                key={`${activeQuestion.id}:${option.label}`}
                type="button"
                disabled={isResponding}
                onClick={() => {
                  handleOptionSelection(activeQuestion.id, option.label);
                }}
                className={className}
              >
                {content}
              </button>
            );
          })}
        </div>
      ) : null}
      {autoAnswer && !isResponding ? <AgentModeAutoAnswerCountdown countdown={autoAnswer} /> : null}
      {isPersonOnlyQuestionRequestId(prompt.requestId) ? (
        <p className="mt-3 text-xs text-muted-foreground">
          Only you can answer this. Agent mode won't answer it for you.
        </p>
      ) : null}
      {!askFewerQuestionsAvailable ||
      isActionApproval ||
      isResponseApproval ||
      credentialRequest ? null : (
        <label className="mt-3 flex w-fit cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none hover:text-foreground/80">
          <Switch
            checked={askFewerQuestions.enabled}
            disabled={isResponding}
            onCheckedChange={(checked) => void askFewerQuestions.change(Boolean(checked))}
            aria-label="Ask fewer questions"
            aria-describedby={ASK_FEWER_HINT_ID}
          />
          <span>Ask fewer questions</span>
          <span id={ASK_FEWER_HINT_ID} className="sr-only">
            Applies to this environment, including new and resumed Vibe work. Required approvals
            still apply.
          </span>
        </label>
      )}
    </div>
  );
});

const ASK_FEWER_HINT_ID = "pending-user-input-ask-fewer-hint";
