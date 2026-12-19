/**
 * A Vibe role's open questions on the board: the compact Question tag on a
 * card and the inline answer form in the item detail panel. Answering here
 * resolves the same request in the role's chat through
 * `thread.user-input.respond`, with the same per-request command id the chat
 * uses, so whichever answer lands second is ignored.
 */
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  ApprovalRequestId,
  CommandId,
  type EnvironmentId,
  type VibeItem,
  type VibeItemQuestion,
  type VibeQuestionOwnerReason,
} from "@t3tools/contracts";
import { MessageCircleQuestionIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "../../pendingUserInput";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AgentModeAutoAnswerCountdown,
  useAgentModeAutoAnswer,
  useAgentModeAutoAnswerHold,
} from "../chat/AgentModeAutoAnswerCountdown";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { VIBE_CARD_TAG_PILL_CLASS } from "./vibeCardControls";
import { VIBE_TEXTAREA_CLASS } from "./vibeFieldStyles";

const ROLE_LABELS = { builder: "Builder", reviewer: "Reviewer", advisor: "Advisor" } as const;

/**
 * How long a sent answer may leave its card open before the form reopens. The
 * card normally leaves with the next board push; one still here after this was
 * not taken (the provider refused it, say).
 */
const SENT_ANSWER_GRACE_MS = 20_000;

const OWNER_REASON_LABELS: Record<VibeQuestionOwnerReason, string> = {
  "auto-answer-off": "Agent mode answers are off",
  "no-recommendation": "No recommended answer to pick",
  "outside-brief": "Not settled by the item's brief",
  "write-scope": "Writes outside the item's checkout",
  destructive: "Deletes or overwrites data",
  "external-action": "An external or consequential action",
  secrets: "Secrets or a sign-in",
  "owner-decision": "Your decision, scope or an [owner] criterion",
  unsupported: "Only answerable in the chat",
};

/** Whether any open question on the item waits for the owner rather than Agent mode. */
export function vibeItemWaitsOnOwnerQuestion(item: Pick<VibeItem, "openQuestions">): boolean {
  return (item.openQuestions ?? []).some((question) => question.waitingOn === "owner");
}

/** The compact Question tag on a board card. */
export function VibeItemQuestionChip({ item }: { readonly item: VibeItem }) {
  const questions = item.openQuestions ?? [];
  const first = questions[0];
  if (!first) return null;
  const owner = vibeItemWaitsOnOwnerQuestion(item);
  const role = ROLE_LABELS[(questions.find((q) => q.waitingOn === "owner") ?? first).role];
  const label = owner
    ? `The ${role} asked a question that is waiting on you. Open the item to answer it.`
    : `The ${role} asked a question that Agent mode will answer. Open the item to answer it yourself.`;
  return (
    <span
      data-testid={`vibe-item-question-${item.itemId}`}
      data-waiting-on={owner ? "owner" : "auto-answer"}
      title={label}
      aria-label={label}
      className={cn(
        VIBE_CARD_TAG_PILL_CLASS,
        "font-semibold",
        owner
          ? "border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-200"
          : "border-border bg-muted/70 text-muted-foreground",
      )}
    >
      <MessageCircleQuestionIcon className="size-2.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">
        {questions.length > 1 ? `Questions ${questions.length}` : "Question"}
      </span>
    </span>
  );
}

/** Every open question on an item, each with its own answer form. */
export function VibeItemQuestionsSection({
  environmentId,
  item,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: VibeItem;
}) {
  const questions = item.openQuestions ?? [];
  if (questions.length === 0) return null;
  return (
    <section
      aria-label={questions.length > 1 ? "Open questions" : "Open question"}
      className="flex flex-col gap-2"
      data-testid={`vibe-item-questions-${item.itemId}`}
    >
      {questions.map((question) => (
        <VibeItemQuestionCard
          // A new card (or a new environment) starts with an empty draft.
          key={`${environmentId}:${question.threadId}:${question.requestId}`}
          environmentId={environmentId}
          question={question}
        />
      ))}
    </section>
  );
}

function VibeItemQuestionCard({
  environmentId,
  question,
}: {
  readonly environmentId: EnvironmentId;
  readonly question: VibeItemQuestion;
}) {
  const role = ROLE_LABELS[question.role];
  const optionGroupId = useId();
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>({});
  // `sent` keeps the form shut until the board push removes the answered card.
  const [status, setStatus] = useState<"idle" | "sending" | "sent">("idle");
  const sending = status !== "idle";
  const [error, setError] = useState<string | null>(null);
  // The first answer uses the chat's command id, so both places deduplicate;
  // a resend needs its own, or the engine would treat it as the same command.
  const attemptRef = useRef(0);
  const submittingRef = useRef(false);
  useEffect(() => {
    if (status !== "sent") return;
    const timer = window.setTimeout(() => {
      submittingRef.current = false;
      setStatus("idle");
      setError(`The ${role} has not taken that answer yet. Send it again, or answer in its chat.`);
    }, SENT_ANSWER_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [role, status]);
  const canAnswer = !question.answerInChat && question.questions.length > 0;
  const autoAnswer = useAgentModeAutoAnswer(environmentId, question.requestId);
  // Agent mode's countdown waits while the owner is reading or answering here.
  const hold = useAgentModeAutoAnswerHold({
    environmentId,
    threadId: question.threadId,
    requestId: question.requestId,
    counting: autoAnswer !== null && !sending,
  });
  const answers = canAnswer ? buildPendingUserInputAnswers(question.questions, drafts) : null;
  // A live countdown is the ground truth; the board's label covers the moment before it arrives.
  const waitsOnOwner = autoAnswer === null && question.waitingOn === "owner";

  const submit = async () => {
    if (answers === null || sending || submittingRef.current) return;
    submittingRef.current = true;
    setStatus("sending");
    setError(null);
    // Read, then store: the React Compiler lowers a postfix `++` on a ref to the new value.
    const attempt = attemptRef.current;
    attemptRef.current = attempt + 1;
    try {
      const result = await respond({
        environmentId,
        input: {
          threadId: question.threadId,
          requestId: ApprovalRequestId.make(question.requestId),
          answers,
          ...(attempt > 0
            ? {
                commandId: CommandId.make(
                  `thread.user-input.respond:vibe-board:${attempt}:${JSON.stringify([question.threadId, question.requestId])}`,
                ),
              }
            : {}),
        },
      });
      if (result._tag === "Success") {
        setStatus("sent");
        return;
      }
      submittingRef.current = false;
      setStatus("idle");
      if (isAtomCommandInterrupted(result)) return;
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? failure.message : "Could not send the answer.");
    } catch (err) {
      submittingRef.current = false;
      setStatus("idle");
      setError(err instanceof Error ? err.message : "Could not send the answer.");
    }
  };

  return (
    <div
      className={cn(
        "flex flex-col gap-2.5 rounded-lg border px-3 py-2.5 text-sm",
        waitsOnOwner ? "border-amber-500/30 bg-amber-500/6" : "border-border bg-muted/30",
      )}
      {...hold.cardProps}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <MessageCircleQuestionIcon
          className={cn(
            "size-4 shrink-0",
            waitsOnOwner ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground",
          )}
          aria-hidden="true"
        />
        <h3 className="font-medium text-foreground">The {role} asked</h3>
        <span className="text-xs text-muted-foreground">
          {waitsOnOwner
            ? `Waiting on you · ${OWNER_REASON_LABELS[question.ownerReason ?? "unsupported"]}`
            : "Agent mode will answer this"}
        </span>
      </div>

      {question.questions.length === 0 ? (
        <p className="text-muted-foreground">The {role} is waiting for an answer in its chat.</p>
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          {question.questions.map((prompt) => {
            const draft = drafts[prompt.id];
            const selected = new Set(draft?.selectedOptionLabels ?? []);
            const custom = draft?.customAnswer ?? "";
            return (
              <fieldset
                key={prompt.id}
                className="flex min-w-0 flex-col gap-1.5"
                disabled={sending}
              >
                <legend className="mb-1 text-xs font-medium text-muted-foreground">
                  <RedactedInlineText text={prompt.header} />
                </legend>
                <p className="whitespace-pre-wrap wrap-anywhere text-foreground">
                  <RedactedInlineText text={prompt.question} />
                </p>
                {canAnswer && prompt.options.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    {prompt.options.map((option) => (
                      <label
                        key={option.label}
                        className={cn(
                          "flex cursor-pointer items-start gap-2 rounded-md border px-2.5 py-1.5",
                          selected.has(option.label)
                            ? "border-primary/50 bg-primary/8"
                            : "border-border/70 hover:bg-muted/50",
                        )}
                      >
                        <input
                          type={prompt.multiSelect ? "checkbox" : "radio"}
                          name={`${optionGroupId}-${prompt.id}`}
                          className="mt-0.5 shrink-0 accent-primary"
                          checked={selected.has(option.label) && custom.trim().length === 0}
                          onChange={() =>
                            setDrafts((current) => ({
                              ...current,
                              [prompt.id]: togglePendingUserInputOptionSelection(
                                prompt,
                                current[prompt.id],
                                option.label,
                              ),
                            }))
                          }
                        />
                        <span className="flex min-w-0 flex-col">
                          <span className="wrap-anywhere text-foreground">
                            <RedactedInlineText text={option.label} />
                          </span>
                          {option.description ? (
                            <span className="wrap-anywhere text-xs text-muted-foreground">
                              <RedactedInlineText text={option.description} />
                            </span>
                          ) : null}
                        </span>
                      </label>
                    ))}
                  </div>
                ) : null}
                {canAnswer ? (
                  <Textarea
                    size="sm"
                    rows={2}
                    value={custom}
                    aria-label={
                      prompt.options.length > 0
                        ? `Or type an answer to: ${prompt.header}`
                        : `Answer to: ${prompt.header}`
                    }
                    placeholder={
                      prompt.options.length > 0 ? "Or type your own answer…" : "Your answer…"
                    }
                    textareaClassName={VIBE_TEXTAREA_CLASS}
                    onChange={(event) => {
                      const value = event.target.value;
                      hold.markActive();
                      setDrafts((current) => ({
                        ...current,
                        [prompt.id]: setPendingUserInputCustomAnswer(current[prompt.id], value),
                      }));
                    }}
                  />
                ) : null}
              </fieldset>
            );
          })}
          {canAnswer ? (
            <div className="flex flex-wrap items-center justify-end gap-2">
              {autoAnswer && !sending ? (
                <div className="mr-auto">
                  <AgentModeAutoAnswerCountdown countdown={autoAnswer} />
                </div>
              ) : null}
              <Button type="submit" size="xs" disabled={answers === null || sending}>
                {status === "sending" ? "Sending…" : status === "sent" ? "Sent" : "Answer"}
              </Button>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">Answer this card in the {role} chat.</p>
          )}
        </form>
      )}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
