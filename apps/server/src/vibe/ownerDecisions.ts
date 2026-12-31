// @effect-diagnostics nodeBuiltinImport:off - Stable IDs for stored cards.
/**
 * The owner's answers to Vibe roles' question cards, kept on the item.
 *
 * An answer is saved as it is handed to the asking chat, from the card the
 * server itself holds. The inspection check, the prompts and the item's
 * activity all read that record, so answering a card once is enough.
 */
import * as NodeCrypto from "node:crypto";
import {
  type IsoDateTime,
  type MessageId,
  type ProviderUserInputAnswers,
  type ThreadId,
  VIBE_ITEM_QUESTION_OPTION_DESCRIPTION_MAX_LENGTH,
  VIBE_MAX_NOTES_PER_ITEM,
  VIBE_NOTE_MAX_LENGTH,
  VibeItemId,
  type VibeQuestionRole,
  VibeReviewId,
} from "@t3tools/contracts";
import { ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX } from "@t3tools/shared/actionApproval";
import { isResponseApprovalRequestId } from "@t3tools/shared/responseApprovalPrompt";
import { splitQuestionPreference } from "@t3tools/shared/userMessagePresentation";
import { isVibeAutomatedPromptMessageId } from "@t3tools/shared/vibe";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  isChatReplySupersedeableUserInputRequestId,
  type OpenUserInputRequest,
} from "../agentMode/openUserInputRequests.ts";
import { ownerDecisionNoteId } from "../persistence/ownerDecisionNote.ts";
import type {
  VibeItemRecord,
  VibeOwnerDecisionRecord,
  VibeStoreShape,
} from "../persistence/Services/VibeStore.ts";
import { type CardWaiver, type OwnerCards, waiverApplies } from "./inspection.ts";
import { itemIdOfVibeThread, parseQuestions, vibeQuestionRole } from "./questionPolicy.ts";
import { ownerCriterionDigest, reviewCriteria } from "./reviewEvidence.ts";
import { optionWaivers, takesBackWaiver, type WordedWaiver } from "./waiverWording.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;

/** Message IDs of a board Steer, which the board also keeps as a steering note. */
export const VIBE_STEER_MESSAGE_ID_PREFIX = "vibe-steer:";
/**
 * Commands only the owner's own surfaces send: the chat and board card, a live
 * call, and a reply to a missed call. Anything else, such as Agent mode's
 * answerer or another chat answering for the owner, is not a decision.
 */
const OWNER_ANSWER_COMMAND_PREFIXES = [
  "thread.user-input.respond:",
  "agent-call:",
  "call-reply:",
] as const;
export const isOwnerAnswerCommand = (commandId: string | null) =>
  commandId !== null &&
  OWNER_ANSWER_COMMAND_PREFIXES.some((prefix) => commandId.startsWith(prefix));

/**
 * Whether a chat message is an instruction the owner wrote, on the board or in
 * the chat. A message that carries a card's answer back quotes the role's own
 * question, so it is not one.
 */
export const isOwnerInstructionMessageId = (messageId: string) =>
  messageId.startsWith(VIBE_STEER_MESSAGE_ID_PREFIX) ||
  !(
    isVibeAutomatedPromptMessageId(messageId) ||
    messageId.startsWith(ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX)
  );

export const isVibeSteerToBuilder = (threadId: string, messageId: string) =>
  messageId.startsWith(VIBE_STEER_MESSAGE_ID_PREFIX) && vibeQuestionRole(threadId) === "builder";

export const ownerDecisionId = (threadId: string, requestId: string) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([threadId, requestId]))
    .digest("hex")
    .slice(0, 16);

/** Stored cards stay bounded; a card this large is answered but not recorded. */
const CARD_MAX_BYTES = 128 * 1024;

function openCard(
  item: VibeItemRecord,
  role: VibeQuestionRole,
  threadId: ThreadId,
  request: OpenUserInputRequest,
) {
  const questions = parseQuestions(request.payload);
  if (questions.length === 0 || Buffer.byteLength(JSON.stringify(questions)) > CARD_MAX_BYTES)
    return null;
  return {
    decisionId: ownerDecisionId(threadId, request.requestId),
    itemId: item.itemId,
    threadId,
    requestId: request.requestId,
    role,
    scheduleRun: item.scheduleRunCount ?? 0,
    questions,
    criteria: Object.fromEntries(
      reviewCriteria(item).map(({ id, text }) => [id, ownerCriterionDigest(text)]),
    ),
    askedAt: request.createdAt,
  };
}

/** An ordinary question, as opposed to an approval, a sign-in or a contact change. */
export const isQuestionCard = (requestId: string) =>
  isChatReplySupersedeableUserInputRequestId(requestId) && !isResponseApprovalRequestId(requestId);

/**
 * Saves an item's open cards before its brief changes, so an answer given
 * afterwards is read against the criteria the card was asked about.
 */
export const keepOpenCards = Effect.fn("vibe.keepOpenCards")(function* (
  store: VibeStoreShape,
  item: VibeItemRecord,
) {
  const review = item.activeReviewId
    ? Option.getOrNull(yield* store.getReview(VibeReviewId.make(item.activeReviewId)))
    : null;
  for (const threadId of new Set([
    item.workerThreadId,
    item.advisorThreadId,
    review?.reviewerThreadId ?? null,
  ])) {
    const role = threadId === null ? null : vibeQuestionRole(threadId);
    if (threadId === null || role === null) continue;
    for (const request of yield* store.listOpenUserInputRequests(threadId)) {
      if (!isQuestionCard(request.requestId)) continue;
      const card = openCard(item, role, threadId, request);
      if (card) yield* store.saveOpenOwnerCard(card);
    }
  }
});

const ROLE_LABEL: Record<VibeQuestionRole, string> = {
  builder: "Builder",
  reviewer: "Reviewer",
  advisor: "Advisor",
};

const asked = (decision: Pick<VibeOwnerDecisionRecord, "questions" | "answers">) =>
  decision.questions.filter((question) => Object.hasOwn(decision.answers, question.id));

/** The chosen options and typed text in an answer. An answer equal to one option's label chose it. */
function answered(decision: Pick<VibeOwnerDecisionRecord, "questions" | "answers">) {
  const options: { readonly label: string; readonly description: string }[] = [];
  const typed: string[] = [];
  for (const question of asked(decision)) {
    for (const value of [decision.answers[question.id]!].flat()) {
      const matches = question.options.filter((option) => option.label === value.trim());
      if (matches.length === 1) options.push(matches[0]!);
      // Two options with one label cannot be told apart, so neither counts.
      else if (matches.length === 0) typed.push(value);
    }
  }
  return { options, typed: [...new Set(typed)] };
}

/**
 * What an option waives, read from what the owner could see. The board clips a
 * long description, so a waiver must read the same before and after the cut.
 */
function visibleWaivers(option: { readonly label: string; readonly description: string }) {
  const full = optionWaivers(option);
  if (option.description.length <= VIBE_ITEM_QUESTION_OPTION_DESCRIPTION_MAX_LENGTH) return full;
  const seen = optionWaivers({
    label: option.label,
    description: option.description
      .slice(0, VIBE_ITEM_QUESTION_OPTION_DESCRIPTION_MAX_LENGTH - 1)
      .replace(/[^.!?;\n]*$/u, ""),
  });
  return full.filter((waiver) =>
    seen.some((entry) => entry.criterion === waiver.criterion && entry.scope === waiver.scope),
  );
}

type Criterion = ReturnType<typeof reviewCriteria>[number];
const typedWaives = (criterion: Criterion) => (line: string) =>
  waiverApplies(line, line, criterion);

/** The criteria an answer waives, before checking that the waiver still holds. */
function wordedWaivers(
  decision: Pick<VibeOwnerDecisionRecord, "questions" | "answers">,
  criteria: ReadonlyArray<Criterion>,
): ReadonlyArray<WordedWaiver> {
  const { options, typed } = answered(decision);
  const readings = options.map((option) => ({
    text: `${option.label}\n${option.description}`,
    waivers: visibleWaivers(option),
  }));
  return criteria.flatMap((criterion): ReadonlyArray<WordedWaiver> => {
    // Owner criteria are attested, never waived.
    if (criterion.required === "owner") return [];
    const fromOptions = readings.flatMap(({ waivers }) =>
      waivers.filter((waiver) => waiver.criterion === criterion.id),
    );
    const lines = typed
      .flatMap((text) => text.split(/\r?\n/u))
      .filter((line) => typedWaives(criterion)(line));
    if (fromOptions.length === 0 && lines.length === 0) return [];
    // Another choice or typed line on the same card can contradict the waiver.
    const contradicted = [
      ...readings
        .filter(({ waivers }) => !waivers.some((waiver) => waiver.criterion === criterion.id))
        .map(({ text }) => text),
      ...typed,
    ].some((text) => takesBackWaiver(text, criterion.id, typedWaives(criterion)));
    if (contradicted) return [];
    return [
      {
        criterion: criterion.id,
        scope: fromOptions.some((waiver) => waiver.scope === "part") ? "part" : "whole",
        text: [...fromOptions.map((waiver) => waiver.text), ...lines].join(" "),
      },
    ];
  });
}

/** A card belongs to one item and, for recurring items, one run of it. */
const thisRun = (item: VibeItemRecord, decisions: ReadonlyArray<VibeOwnerDecisionRecord>) =>
  decisions.filter(
    (decision) =>
      decision.itemId === item.itemId && decision.scheduleRun === (item.scheduleRunCount ?? 0),
  );

function waiversOf(
  decision: VibeOwnerDecisionRecord,
  criteria: ReadonlyArray<Criterion>,
): ReadonlyArray<CardWaiver> {
  const byId = new Map(criteria.map((criterion) => [criterion.id, criterion]));
  return wordedWaivers(decision, criteria).map(({ criterion, scope, text }) => ({
    card: decision.decisionId,
    criterion,
    text,
    state:
      decision.criteria[criterion] !== ownerCriterionDigest(byId.get(criterion)!.text)
        ? "changed"
        : Object.hasOwn(decision.reversed, criterion)
          ? "withdrawn"
          : scope,
  }));
}

/** The item's answered cards in the form the inspection check verifies citations against. */
export function ownerCards(
  item: VibeItemRecord,
  decisions: ReadonlyArray<VibeOwnerDecisionRecord>,
): OwnerCards {
  const current = thisRun(item, decisions);
  const criteria = reviewCriteria(item);
  return {
    ids: current.map((decision) => decision.decisionId),
    waivers: current.flatMap((decision) => waiversOf(decision, criteria)),
  };
}

/** Decisions listed in a prompt or status reply, newest kept; ones that waive something come first. */
const LISTED_MAX = 12;
function listed(item: VibeItemRecord, decisions: ReadonlyArray<VibeOwnerDecisionRecord>) {
  const criteria = reviewCriteria(item);
  const rows = thisRun(item, decisions).map((decision) => ({
    decision,
    waivers: waiversOf(decision, criteria),
  }));
  const kept = new Set(
    [...rows]
      .toReversed()
      .toSorted((a, b) => Number(b.waivers.length > 0) - Number(a.waivers.length > 0))
      .slice(0, LISTED_MAX),
  );
  return rows.filter((row) => kept.has(row));
}

const questionText = (decision: VibeOwnerDecisionRecord) =>
  asked(decision)
    .map((question) => question.question || question.header)
    .join(" / ");
function answerText(decision: Pick<VibeOwnerDecisionRecord, "questions" | "answers">) {
  const { options, typed } = answered(decision);
  return [
    ...options.map(({ label, description }) => (description ? `${label}: ${description}` : label)),
    ...typed,
  ].join("\n");
}

/** The item activity entry for an answered card. */
const decisionNote = (decision: VibeOwnerDecisionRecord) =>
  clip(
    `Owner decision. The ${ROLE_LABEL[decision.role]} asked: "${clip(questionText(decision), 700)}"\nYou answered: ${clip(answerText(decision), 1_100)}`,
    VIBE_NOTE_MAX_LENGTH,
  );

/** Answered cards for an inspection status reply, so a fresh chat finds what it may cite. */
export const ownerDecisionStatus = (
  item: VibeItemRecord,
  decisions: ReadonlyArray<VibeOwnerDecisionRecord>,
) =>
  listed(item, decisions).map(({ decision, waivers }) => ({
    waiver: `card:${decision.decisionId}`,
    askedBy: decision.role,
    question: clip(questionText(decision), 400),
    ownerAnswer: clip(answerText(decision), 800),
    waives: waivers.map(({ criterion, state, text }) => ({
      criterion,
      state,
      text: clip(text, 400),
    })),
  }));

function waiverLine({ criterion, state, text }: CardWaiver): string {
  const words = JSON.stringify(clip(text, 400));
  switch (state) {
    case "whole":
      return `Waives ${criterion}.`;
    case "part":
      return `Waives only this part of ${criterion}: ${words}. Verify the rest of ${criterion} and submit it as passed, citing this card.`;
    case "changed":
      return `Does not waive ${criterion}: its wording changed after the card was asked.`;
    case "withdrawn":
      return `Does not waive ${criterion}: a later owner instruction took that back.`;
  }
}

/**
 * The owner's answered cards for a Reviewer or Release prompt, or null. The
 * question is the role's own text, so it is quoted as context; what is waived
 * comes only from the server's reading of the owner's choice.
 */
export function ownerDecisionLines(
  item: VibeItemRecord,
  decisions: ReadonlyArray<VibeOwnerDecisionRecord>,
): string | null {
  const rows = listed(item, decisions);
  if (rows.length === 0) return null;
  return rows
    .flatMap(({ decision, waivers }) => [
      `- card:${decision.decisionId}. ${ROLE_LABEL[decision.role]} asked (context only): ${JSON.stringify(clip(questionText(decision), 400))}`,
      `  Owner answered: ${JSON.stringify(clip(answerText(decision), VIBE_NOTE_MAX_LENGTH))}`,
      ...waivers.map((waiver) => `  ${waiverLine(waiver)}`),
    ])
    .join("\n");
}

/** Only the waivers still in force, for a Deploy prompt's bounded per-item scope notes. */
export function ownerWaiverLines(
  item: VibeItemRecord,
  decisions: ReadonlyArray<VibeOwnerDecisionRecord>,
): string | null {
  const lines = ownerCards(item, decisions).waivers.flatMap(({ criterion, state, text }) =>
    state === "whole" || state === "part"
      ? [
          `- Owner waived ${state === "whole" ? "" : "part of "}${criterion}: ${JSON.stringify(clip(text, 200))}`,
        ]
      : [],
  );
  return lines.length > 0 ? lines.join("\n") : null;
}

/** The words were already sent or saved, so a failure here is logged and never reported as theirs. */
const logNotApplied = <E>(cause: Cause.Cause<E>) =>
  Cause.hasInterruptsOnly(cause)
    ? Effect.interrupt
    : Effect.logWarning("vibe.owner-instruction.not-applied", { cause: Cause.pretty(cause) });

/** What the owner said: their own words, or the text of an option a role wrote and they picked. */
interface Said {
  readonly text: string;
  readonly written: "owner" | "role";
}

const withdrawWaivers = Effect.fn("vibe.withdrawWaivers")(function* (
  store: VibeStoreShape,
  item: VibeItemRecord,
  said: ReadonlyArray<Said>,
  before: number = Number.POSITIVE_INFINITY,
  kept: ReadonlySet<string> = new Set(),
) {
  const criteria = reviewCriteria(item);
  for (const decision of yield* store.listOwnerDecisions(item.itemId)) {
    if (decision.answeredSequence >= before) continue;
    const reversed = wordedWaivers(decision, criteria).flatMap(({ criterion }) => {
      const target = criteria.find((entry) => entry.id === criterion);
      return target &&
        !kept.has(criterion) &&
        !Object.hasOwn(decision.reversed, criterion) &&
        said.some(({ text, written }) =>
          takesBackWaiver(text, criterion, typedWaives(target), written),
        )
        ? [criterion]
        : [];
    });
    if (reversed.length > 0)
      yield* store.reverseOwnerDecision({
        decisionId: decision.decisionId,
        criteria: reversed,
        at: yield* nowIso,
      });
  }
});

/**
 * Withdraws the waivers a later owner instruction takes back. `before` is the
 * instruction's event sequence; cards answered after it are left alone.
 */
export const applyOwnerInstruction = (
  store: VibeStoreShape,
  item: VibeItemRecord,
  text: string,
  before?: number,
) =>
  withdrawWaivers(store, item, [{ text, written: "owner" }], before).pipe(
    Effect.catchCause(logNotApplied),
  );

/** The owner's instruction in a Vibe role's chat, applied to that chat's item. */
export const applyOwnerChatInstruction = Effect.fn("vibe.applyOwnerChatInstruction")(function* (
  store: VibeStoreShape,
  input: { readonly threadId: ThreadId; readonly text: string; readonly sequence: number },
) {
  if (vibeQuestionRole(input.threadId) === null) return;
  const item = Option.getOrNull(
    yield* store.getItem(VibeItemId.make(itemIdOfVibeThread(input.threadId))),
  );
  if (item) yield* applyOwnerInstruction(store, item, input.text, input.sequence);
}, Effect.catchCause(logNotApplied));

/** The owner's words per question, or null when the card was dismissed. */
function ownerAnswers(
  questions: VibeOwnerDecisionRecord["questions"],
  answers: ProviderUserInputAnswers,
): VibeOwnerDecisionRecord["answers"] | null {
  const kept = questions.flatMap(({ id }): ReadonlyArray<readonly [string, string | string[]]> => {
    if (!Object.hasOwn(answers, id)) return [];
    const { answer } = splitQuestionPreference(answers[id]);
    if (typeof answer === "string") return answer.trim() ? [[id, answer]] : [];
    if (!Array.isArray(answer)) return [];
    const values = answer.filter(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    return values.length > 0 ? [[id, values]] : [];
  });
  return kept.length > 0 ? Object.fromEntries(kept) : null;
}

/**
 * Saves the owner's answer to a Vibe card, before it is delivered.
 * Returns the saved decision's ID, or null when there is nothing to record: not
 * a Vibe role's question, dismissed, superseded, or already answered.
 */
const saveOwnerAnswer = Effect.fn("vibe.saveOwnerAnswer")(function* (
  store: VibeStoreShape,
  input: {
    readonly threadId: ThreadId;
    readonly requestId: string;
    readonly answers: ProviderUserInputAnswers;
    readonly sequence: number;
    readonly messageId?: MessageId;
    /** The card, when it is closed already: the owner changes an automatic answer. */
    readonly request?: OpenUserInputRequest;
  },
) {
  const { threadId, requestId, sequence } = input;
  const role = vibeQuestionRole(threadId);
  if (role === null || !isQuestionCard(requestId)) return null;
  const request =
    input.request ??
    (yield* store.listOpenUserInputRequests(threadId)).find(
      (entry) => entry.requestId === requestId,
    );
  if (!request) return null;
  const item = Option.getOrNull(
    yield* store.getItem(VibeItemId.make(itemIdOfVibeThread(threadId))),
  );
  const card = item && openCard(item, role, threadId, request);
  if (!item || !card) return null;
  const answers = ownerAnswers(card.questions, input.answers);
  if (answers === null) return null;
  const answeredAt = yield* nowIso;
  const decision: VibeOwnerDecisionRecord = {
    ...card,
    answers,
    answeredAt,
    answeredSequence: sequence,
    messageId: input.messageId ?? null,
    reversed: {},
  };
  const saved = yield* store.saveOwnerDecision(decision, {
    noteId: ownerDecisionNoteId(card.decisionId),
    itemId: item.itemId,
    kind: "system",
    text: decisionNote(decision),
    createdAt: answeredAt,
  });
  if (!saved) return null;
  yield* store.pruneNotes(item.itemId, VIBE_MAX_NOTES_PER_ITEM);
  // The newest decision wins over an earlier card's waiver.
  const { options, typed } = answered(decision);
  const waived = new Set(
    options.flatMap((option) => visibleWaivers(option).map((entry) => entry.criterion)),
  );
  const said = [
    ...options.map(
      ({ label, description }): Said => ({
        text: `${label}\n${description}`,
        written: "role",
      }),
    ),
    ...typed.map((text): Said => ({ text, written: "owner" })),
  ];
  yield* withdrawWaivers(store, item, said, sequence, waived);
  // A steer can overtake a queued answer; messages sent after it still win.
  for (const message of yield* store.listUserMessagesAfter({ threadId, sequence })) {
    if (message.messageId !== input.messageId && isOwnerInstructionMessageId(message.messageId))
      yield* applyOwnerInstruction(store, item, message.text, message.sequence);
  }
  return card.decisionId;
});

/** The option an owner picks by continuing a waiting ticket, worded as any other card's waiver. */
const CONTINUE_ANYWAY = "Continue anyway";

/**
 * Records that the owner chose to go on without what a ticket waited for, as an answered card like
 * any other: the Builder cites it, the inspection check verifies it, the Reviewer reads it, and a
 * later owner instruction can take it back. Runs in the caller's transaction.
 */
export const recordContinueAnyway = Effect.fn("vibe.recordContinueAnyway")(function* (
  store: VibeStoreShape,
  input: {
    readonly item: VibeItemRecord & { readonly workerThreadId: ThreadId };
    /** When the wait was set, which tells its card from the one of an earlier wait. */
    readonly setAt: string;
    readonly waitedFor: string;
    readonly criteria: ReadonlyArray<string>;
    readonly now: IsoDateTime;
  },
) {
  const { item, setAt, waitedFor, criteria, now } = input;
  const requestId = `vibe-wait:${setAt}`;
  const threadId = item.workerThreadId;
  const decision: VibeOwnerDecisionRecord = {
    decisionId: ownerDecisionId(threadId, requestId),
    itemId: item.itemId,
    threadId,
    requestId,
    role: "builder",
    scheduleRun: item.scheduleRunCount ?? 0,
    questions: [
      {
        id: "continue",
        header: "Waiting",
        question: `This ticket waits for ${waitedFor}. Go on without it?`,
        options: [{ label: CONTINUE_ANYWAY, description: `Waives ${criteria.join(", ")}.` }],
        multiSelect: false,
      },
    ],
    criteria: Object.fromEntries(
      reviewCriteria(item).map(({ id, text }) => [id, ownerCriterionDigest(text)]),
    ),
    askedAt: setAt,
    answers: { continue: CONTINUE_ANYWAY },
    answeredAt: now,
    answeredSequence: yield* store.latestEventSequence(),
    messageId: null,
    reversed: {},
  };
  yield* store.saveOwnerDecision(decision, {
    noteId: ownerDecisionNoteId(decision.decisionId),
    itemId: item.itemId,
    kind: "system",
    text: clip(
      `Owner decision. You chose to continue without ${waitedFor}. Skipped: ${criteria.join(", ")}.`,
      VIBE_NOTE_MAX_LENGTH,
    ),
    createdAt: now,
  });
  // It is never delivered through a card, so nothing else would make it final.
  yield* store.confirmOwnerDecision(decision.decisionId, now);
  yield* store.pruneNotes(item.itemId, VIBE_MAX_NOTES_PER_ITEM);
});

/**
 * Records the owner's answer around its delivery. `deliver` reports whether the
 * answer reached the asking chat; one that did not is dropped again, so the
 * card can be answered afresh. Recording never stops an answer from arriving.
 */
export const recordOwnerAnswer = <E, R>(
  store: VibeStoreShape,
  input: Parameters<typeof saveOwnerAnswer>[1],
  deliver: Effect.Effect<boolean, E, R>,
): Effect.Effect<boolean, E, R> =>
  Effect.gen(function* () {
    const logged = <A, E1>(effect: Effect.Effect<A, E1>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("vibe.owner-decision.not-recorded", {
                threadId: input.threadId,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(null)),
        ),
      );
    const decisionId = yield* saveOwnerAnswer(store, input).pipe(logged);
    if (decisionId === null) return yield* deliver;
    const drop = store.dropOwnerAnswer(decisionId).pipe(logged);
    const delivered = yield* deliver.pipe(
      Effect.onError((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : drop)),
    );
    yield* delivered ? store.confirmOwnerDecision(decisionId, yield* nowIso).pipe(logged) : drop;
    return delivered;
  });
