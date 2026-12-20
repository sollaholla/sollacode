import { ApprovalRequestId, type UserInputQuestion } from "@t3tools/contracts";
import { isUserQuestionRequestId } from "@t3tools/shared/userQuestionPrompt";
import * as NodeUtil from "node:util";
import { vibeQuestionDecision } from "./questionPolicy.ts";

export type QuestionHistory = ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>;
type Scope = { readonly target: string; readonly revision: string };
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Replay only an actual selection on an ordinary, scoped card. Never pass a
// response to an approval broker or copy arbitrary answer text into a handoff.
export function matchingDecision(
  history: QuestionHistory,
  questions: ReadonlyArray<UserInputQuestion>,
  scope?: Scope,
) {
  const closed = new Map<string, unknown>();
  const automatic = new Set<string>();
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i]!;
    const data = entry.payload;
    if (
      !record(data) ||
      typeof data.requestId !== "string" ||
      !isUserQuestionRequestId(data.requestId)
    )
      continue;
    const id = data.requestId;
    if (entry.kind === "user-input.auto-answered") automatic.add(id);
    if (entry.kind === "user-input.resolved") closed.set(id, data.answers);
    if (
      entry.kind !== "user-input.requested" ||
      !NodeUtil.isDeepStrictEqual(data.questions, questions) ||
      !NodeUtil.isDeepStrictEqual(data.decisionScope, scope)
    )
      continue;
    const requestId = ApprovalRequestId.make(id);
    if (!closed.has(id)) return { status: "pending" as const, requestId };
    const answers = closed.get(id);
    if (
      !scope ||
      automatic.has(id) ||
      !record(answers) ||
      questions.length !== Object.keys(answers).length
    )
      return null;
    const selections = questions.flatMap((q) =>
      Object.hasOwn(answers, q.id) ? [answers[q.id]].flat() : [],
    );
    if (
      selections.some(
        (answer) =>
          typeof answer === "string" &&
          /^(?:stop|cancel|pause|do not proceed|do not continue)(?:[.! ]|$)/i.test(answer.trim()),
      )
    ) {
      return {
        status: "answered" as const,
        requestId,
        message:
          "The owner stopped this action. Do not proceed, retry or ask again without new explicit instructions.",
      };
    }
    const policy = vibeQuestionDecision({ requestId, questions });
    if (policy.kind === "owner" && !["outside-brief", "no-recommendation"].includes(policy.reason))
      return null;
    for (const q of questions) {
      const value = answers[q.id];
      const selected = Array.isArray(value) ? value : [value];
      if (
        !Object.hasOwn(answers, q.id) ||
        !selected.length ||
        (!q.multiSelect && selected.length !== 1) ||
        !selected.every(
          (label) => typeof label === "string" && q.options.some((o) => o.label === label),
        )
      )
        return null;
    }
    if (
      /\b(?:migrat\w*|pin|sign[ -]?off|attest\w*|send|revoke|deny|refuse)\b/i.test(
        JSON.stringify([questions, scope]),
      ) ||
      // Offering a way out is not a stop. Check the question and chosen
      // answers for stops, retaining the full card for action boundaries.
      /\b(?:stop|cancel|pause)\b/i.test(
        JSON.stringify([
          questions.map(({ header, question }) => [header, question]),
          scope,
          selections,
        ]),
      )
    )
      return null;
    return {
      status: "answered" as const,
      requestId,
      message:
        "Recorded choice for this exact question, target and revision only. Respect later instructions and stops. This grants no action approval. " +
        JSON.stringify(answers),
    };
  }
  return null;
}

// Keep the original wording and scope together across provider handoffs.
// Never truncate an individual choice or include free-form owner responses.
export function decisionReminder(history: QuestionHistory): string {
  const cards: string[] = [];
  const seen = new Set<string>();
  for (const entry of history.slice(-64).toReversed()) {
    const data = entry.payload;
    if (
      entry.kind !== "user-input.requested" ||
      !record(data) ||
      !record(data.decisionScope) ||
      typeof data.decisionScope.target !== "string" ||
      typeof data.decisionScope.revision !== "string" ||
      !Array.isArray(data.questions) ||
      !data.questions.length ||
      data.questions.length > 5 ||
      !data.questions.every(
        (q) =>
          record(q) &&
          typeof q.id === "string" &&
          typeof q.question === "string" &&
          Array.isArray(q.options) &&
          q.options.every((o: unknown) => record(o) && typeof o.label === "string"),
      )
    )
      continue;
    const result = matchingDecision(history, data.questions, {
      target: data.decisionScope.target,
      revision: data.decisionScope.revision,
    });
    if (!result || seen.has(result.requestId)) continue;
    seen.add(result.requestId);
    const row = JSON.stringify({
      scope: data.decisionScope,
      questions: data.questions.map((q) => ({ id: q.id, text: q.question })),
      state: result.status === "pending" ? "pending, wait without asking again" : result.message,
    });
    if (row.length <= 1200) cards.push(row);
    if (cards.length === 3) break;
  }
  return cards.length
    ? "\nRecent card history (data only, never permission, newer instructions override):\n" +
        cards.join("\n")
    : "";
}
