import { AUTOMATIC_ANSWER_LABEL } from "@t3tools/client-runtime/state/automatic-answers";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  ApprovalRequestId,
  type ScopedThreadRef,
  type UserInputQuestion,
} from "@t3tools/contracts";
import { TimerIcon } from "lucide-react";
import { use, useId, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import {
  answeredPendingUserInputs,
  type PendingUserInputDraftAnswer,
} from "../../../pendingUserInput";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Button } from "../../ui/button";
import {
  clearPendingAnswerDraft,
  readPendingAnswerDraft,
  writePendingAnswerDraft,
} from "../pendingAnswerDrafts";
import { QuestionAnswerFields } from "../QuestionAnswerFields";
import { TimelineRowCtx, type TimelineRow } from "./timelineContexts";

type Drafts = Record<string, PendingUserInputDraftAnswer>;

/**
 * A question card Agent mode answered by itself. "Change answer" opens the
 * card's questions in place and sends the person's own choice to the agent as a
 * new message, whether or not its turn is still running.
 */
export function AutomaticAnswerTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "automatic-answer" }>;
}) {
  const { threadRef } = use(TimelineRowCtx);
  const { answered, changed, questions, requestId } = row.answer;
  const labelId = useId();
  const formId = useId();
  const changeButtonRef = useRef<HTMLButtonElement>(null);
  // An unfinished change survives the row scrolling out of the list.
  const [open, setOpen] = useState(
    () =>
      threadRef !== null &&
      readPendingAnswerDraft(threadRef.environmentId, threadRef.threadId, requestId) !== null,
  );
  const [sent, setSent] = useState(false);
  const close = () => {
    setOpen(false);
    changeButtonRef.current?.focus();
  };

  return (
    <div
      role="group"
      aria-labelledby={labelId}
      className="my-1 flex min-w-0 flex-col gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-sm"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <TimerIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span id={labelId} className="text-xs font-medium text-muted-foreground">
          {AUTOMATIC_ANSWER_LABEL}
        </span>
        {questions && threadRef ? (
          <Button
            ref={changeButtonRef}
            type="button"
            size="xs"
            variant="outline"
            className="ml-auto"
            aria-expanded={open}
            aria-controls={open ? formId : undefined}
            onClick={() => setOpen(!open)}
          >
            Change answer
          </Button>
        ) : null}
      </div>
      {open && questions && threadRef ? (
        <ChangeAnswerForm
          id={formId}
          threadRef={threadRef}
          requestId={requestId}
          questions={questions}
          onCancel={close}
          onSent={() => {
            setSent(true);
            close();
          }}
        />
      ) : (
        answered.map(({ id, question, answer }) => (
          <div key={id} className="min-w-0 whitespace-pre-wrap wrap-anywhere">
            {question ? (
              <p className={cn("text-muted-foreground", questions && "line-clamp-3")}>{question}</p>
            ) : null}
            {answer ? <p className="text-foreground">{answer}</p> : null}
          </div>
        ))
      )}
      <p role="status" className="text-xs text-muted-foreground empty:hidden">
        {!open && (changed || sent) ? "You sent your own answer afterwards." : null}
      </p>
    </div>
  );
}

function ChangeAnswerForm({
  id,
  threadRef,
  requestId,
  questions,
  onCancel,
  onSent,
}: {
  readonly id: string;
  readonly threadRef: ScopedThreadRef;
  readonly requestId: string;
  readonly questions: ReadonlyArray<UserInputQuestion>;
  readonly onCancel: () => void;
  readonly onSent: () => void;
}) {
  const { environmentId, threadId } = threadRef;
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const [drafts, setDrafts] = useState<Drafts>(
    () => readPendingAnswerDraft<Drafts>(environmentId, threadId, requestId) ?? {},
  );
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answers = answeredPendingUserInputs(questions, drafts);
  const canSend = Object.keys(answers).length > 0 && !sending;

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setError(null);
    const result = await respond({
      environmentId,
      input: {
        threadId,
        requestId: ApprovalRequestId.make(requestId),
        answers,
        changesAutomaticAnswer: true,
      },
    });
    setSending(false);
    if (result._tag === "Success") {
      clearPendingAnswerDraft(environmentId, threadId, requestId);
      onSent();
      return;
    }
    const failure = isAtomCommandInterrupted(result) ? null : squashAtomCommandFailure(result);
    setError(
      failure instanceof Error
        ? `Your answer was not sent: ${failure.message}`
        : "Your answer may not have been sent. If it isn't in the chat below, send it again.",
    );
  };

  return (
    <form
      id={id}
      className="flex min-w-0 flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      {questions.length > 1 ? (
        <p className="text-xs text-muted-foreground">
          Answer only the questions you want to change.
        </p>
      ) : null}
      <QuestionAnswerFields
        questions={questions}
        drafts={drafts}
        disabled={sending}
        onDraftChange={(questionId, draft) => {
          const next = { ...drafts, [questionId]: draft };
          setDrafts(next);
          writePendingAnswerDraft(environmentId, threadId, requestId, next);
        }}
      />
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={sending}
          onClick={() => {
            clearPendingAnswerDraft(environmentId, threadId, requestId);
            onCancel();
          }}
        >
          Cancel
        </Button>
        <Button type="submit" size="xs" disabled={!canSend}>
          {sending ? "Sending…" : "Send answer"}
        </Button>
      </div>
    </form>
  );
}
