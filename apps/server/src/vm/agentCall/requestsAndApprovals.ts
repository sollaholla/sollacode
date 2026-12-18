import { parseCredentialRequest } from "@t3tools/shared/credentialRequest";
import type { OrchestrationThread, TurnId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { isStaleRequestFailureDetail } from "../../orchestration/decider.ts";
import { KIMI_DRIVER_KIND } from "../../provider/acp/KimiAcpSupport.ts";

const decodeRequestId = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String }));
const decodeAnswerable = Schema.decodeUnknownOption(
  Schema.Struct({
    requestId: Schema.String,
    questions: Schema.Array(Schema.Struct({ id: Schema.String })),
  }),
);
const decodeQuestions = Schema.decodeUnknownOption(
  Schema.Struct({ questions: Schema.Array(Schema.Struct({ question: Schema.String })) }),
);
const decodeActionApproval = Schema.decodeUnknownOption(
  Schema.Struct({ actionApproval: Schema.Unknown }),
);
const decodeDetail = Schema.decodeUnknownOption(Schema.Struct({ detail: Schema.String }));

export type CallThreadActivity = Pick<
  OrchestrationThread["activities"][number],
  "kind" | "summary" | "payload" | "turnId" | "createdAt"
>;

export const requestIdOf = (activity: Pick<CallThreadActivity, "payload">) =>
  Option.match(decodeRequestId(activity.payload), {
    onNone: () => null,
    onSome: ({ requestId }) => requestId,
  });

/** A respond failure that marks its request stale or unknown, the decider's rule. */
const isStaleRequestFailure = (activity: Pick<CallThreadActivity, "payload">) =>
  Option.exists(decodeDetail(activity.payload), isStaleRequestFailureDetail);

/**
 * The newest request of one family still open in the window: no resolution
 * and no stale respond failure. `answered` requests count as resolved: the
 * call answered them and their resolution has not landed yet. With
 * `latestTurnId`, a request raised by an earlier turn is over too, the
 * composer's rule: that turn ended (a follow-up replaced it) without
 * resolving it, so nothing can answer it any more.
 */
export function openRequest(
  activities: ReadonlyArray<CallThreadActivity>,
  family: "approval" | "user-input",
  options: {
    readonly answered?: ReadonlySet<string>;
    readonly latestTurnId?: TurnId | undefined;
    readonly requestId?: string;
  } = {},
): CallThreadActivity | undefined {
  const resolved = new Set(options.answered);
  for (const activity of activities)
    if (
      activity.kind === `${family}.resolved` ||
      (activity.kind === `provider.${family}.respond.failed` && isStaleRequestFailure(activity))
    ) {
      const requestId = requestIdOf(activity);
      if (requestId !== null) resolved.add(requestId);
    }
  return activities.findLast((activity) => {
    if (activity.kind !== `${family}.requested`) return false;
    if (
      options.latestTurnId !== undefined &&
      activity.turnId !== null &&
      activity.turnId !== options.latestTurnId
    )
      return false;
    const requestId = requestIdOf(activity);
    return (
      requestId !== null &&
      !resolved.has(requestId) &&
      (options.requestId === undefined || requestId === options.requestId)
    );
  });
}

/**
 * Providers whose questions take only one of their own option labels: free
 * text dismisses the question (see kimiQuestionAnswerOptionId), so the
 * person's words go to the chat as a message instead.
 */
export const OPTION_ONLY_PROVIDERS: ReadonlySet<string> = new Set([KIMI_DRIVER_KIND]);

/**
 * The question a spoken answer can fill: an open user-input request that is
 * not an action approval (see `spokenApprovalDecision`), from a
 * provider that keeps free-text answers (`providerName` is the thread
 * session's). The words go to every question, as one typed answer in the
 * composer would.
 */
export function voiceAnswerableRequest(
  activity: CallThreadActivity,
  providerName: string | null,
): { readonly requestId: string; readonly questionIds: ReadonlyArray<string> } | null {
  if (
    activity.kind !== "user-input.requested" ||
    isActionApprovalRequest(activity) ||
    isCredentialRequest(activity)
  )
    return null;
  if (providerName !== null && OPTION_ONLY_PROVIDERS.has(providerName)) return null;
  return Option.match(decodeAnswerable(activity.payload), {
    onNone: () => null,
    onSome: ({ requestId, questions }) =>
      questions.length === 0
        ? null
        : { requestId, questionIds: questions.map((question) => question.id) },
  });
}

const SPOKEN_YES =
  /^(?:(?:yes|yeah|yep|yup|sure|ok|okay|approve|approved|confirm|confirmed|correct|absolutely|definitely)(?: please| it| that| thanks| thank you)?|go ahead|go for it|do it|send it|please do|sounds good|that's fine|that is fine|that's right)$/u;
const SPOKEN_NO =
  /\b(?:no|nope|nah|don't|dont|do not|stop|wait|hold on|cancel|decline|declined|deny|reject|not now)\b/u;
const SPOKEN_YES_WORD = /\b(?:yes|yeah|yep|yup|sure|ok|okay|approve|go ahead)\b/u;
const POLITE_PHRASE = /^(?:please|thanks|thank you)$/u;
const UNSURE_WORDS =
  /\b(?:but|if|maybe|actually|instead|change|except|only|unless|first|why|what)\b/u;
/** A reply longer than this is saying more than yes or no. */
const MAX_DECISION_WORDS = 8;

const normalizedSpeech = (words: string) =>
  words
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/[^\p{L}\p{N}' ,.!?]/gu, " ")
    .trim();

/**
 * Whether the person's reply to an approval read out on a call decides it.
 * Matched here rather than judged by the voice, so what the call's model
 * believes, or was told by a page it read, cannot approve anything. Every
 * phrase of the reply must say yes. Anything unclear is null, which leaves the
 * card open: "yes, but change the subject", or the read-out's own "say yes
 * ... or no" coming back through a speaker.
 */
export function spokenApprovalDecision(words: string): "approve" | "decline" | null {
  const said = normalizedSpeech(words);
  if (!said || said.split(/\s+/u).length > MAX_DECISION_WORDS || UNSURE_WORDS.test(said))
    return null;
  const phrases = said
    .split(/[,.!?]+/u)
    .map((phrase) => phrase.trim())
    .filter((phrase) => phrase.length > 0 && !POLITE_PHRASE.test(phrase));
  const yes = phrases.filter((phrase) => SPOKEN_YES.test(phrase)).length;
  if (SPOKEN_NO.test(said)) return SPOKEN_YES_WORD.test(said) ? null : "decline";
  return yes > 0 && yes === phrases.length ? "approve" : null;
}

/**
 * The decision in several stretches of speech. One clear yes or no decides it,
 * so "Approve" then "it says it's still waiting" approves, but any stretch that
 * hesitates or pulls the other way leaves the card open.
 */
export function spokenApprovalDecisionAmong(
  replies: ReadonlyArray<string>,
): "approve" | "decline" | null {
  const decisions = new Set(replies.map(spokenApprovalDecision));
  const approved = decisions.has("approve");
  const declined = decisions.has("decline");
  if (approved === declined) return null;
  if (declined) return "decline";
  const hesitates = (reply: string) => {
    const said = normalizedSpeech(reply);
    return SPOKEN_NO.test(said) || UNSURE_WORDS.test(said);
  };
  return replies.some(hesitates) ? null : "approve";
}

/** What the person is asked, from a user-input or approval activity. */
export function requestText(activity: CallThreadActivity): string {
  const questions = Option.match(decodeQuestions(activity.payload), {
    onNone: () => "",
    onSome: ({ questions }) => questions.map((entry) => entry.question.trim()).join(" "),
  });
  if (questions) return questions;
  const detail = Option.match(decodeDetail(activity.payload), {
    onNone: () => "",
    onSome: ({ detail }) => detail.trim(),
  });
  return detail ? `${activity.summary}: ${detail}` : activity.summary;
}

export const isActionApprovalRequest = (activity: Pick<CallThreadActivity, "payload">) =>
  Option.isSome(decodeActionApproval(activity.payload));

/** A sign-in request is answered on its card: a password must never be spoken. */
export const isCredentialRequest = (activity: Pick<CallThreadActivity, "payload">) =>
  parseCredentialRequest(activity.payload) !== null;
