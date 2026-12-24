import { isProviderAvailable } from "@t3tools/shared/providerDriver";
import {
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ModelSelection,
  type OrchestrationCheckpointSummary,
  type OrchestrationMessage,
  type OrchestrationProposedPlan,
  type OrchestrationThreadActivity,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isProviderAuthenticationFailure,
  isTerminalProviderRefusal,
} from "@t3tools/shared/agentMode";
import { providerDriverHasSollaMcpTools } from "@t3tools/shared/providerDrivers";
import {
  accountUsageWindowsForDriver,
  percentLeftForModel,
} from "@t3tools/shared/providerUsageWindows";
import { hasChatSender } from "@t3tools/shared/senderIntroduction";
import { parseSpawnedChatNoticeMessageId } from "@t3tools/shared/spawnedChats";
import { providerReportsAccountLimitReached } from "../provider/providerCapabilities.ts";

import { contextRecoveryReminder } from "../provider/contextRecovery.ts";
import {
  PROVIDER_HANDOFF_PROMPT_MAX_CHARS,
  PROVIDER_HANDOFF_PROMPT_MIN_CHARS,
} from "../textGeneration/TextGenerationUtils.ts";
import {
  isSyntheticAgentLoopUserMessage,
  outstandingBackgroundTasks,
} from "./agentModeContinuation.ts";
import {
  derivePlanRefreshCurrentSteps,
  derivePlanRefreshProposedPlan,
  type PlanRefreshStep,
} from "./planRefresh.ts";

export const PROVIDER_HANDOFF_MAX_SERIALIZED_CHARS = 32_000;
export const PROVIDER_HANDOFF_MAX_MESSAGES = 24;
export const PROVIDER_HANDOFF_MAX_MESSAGE_CHARS = 2_000;
/** The person's requests listed from before the excerpt, the opening one included. */
export const PROVIDER_HANDOFF_MAX_EARLIER_REQUESTS = 20;
/** Each earlier request is cut to this; the opening request gets the full message cap. */
export const PROVIDER_HANDOFF_EARLIER_REQUEST_CHARS = 500;
/** Serialized room for the earlier requests, so they never crowd out the newest messages. */
export const PROVIDER_HANDOFF_EARLIER_REQUESTS_MAX_SERIALIZED_CHARS = 12_000;
export const PROVIDER_HANDOFF_TURN_MAX_SERIALIZED_CHARS = PROVIDER_SEND_TURN_MAX_INPUT_CHARS;

const METADATA_STRING_MAX_CHARS = 256;
const CONTINUITY_STRING_MAX_CHARS = 512;

export interface ProviderHandoffTarget {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly modelSelection: ModelSelection;
}

export interface GeneratedProviderHandoff {
  readonly prompt: string;
  readonly authoredByModel: string;
}

export interface ProviderHandoffSummaryInput {
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  readonly from: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
  };
  readonly to: ProviderHandoffTarget;
  /** Why the thread is changing hands: a person's switch, or a session recovery. */
  readonly reason: string;
  readonly generatedAt: string;
  readonly immediateRequirement?: string | null;
  readonly inProgressWork?: string | null;
  /** Optional handoff briefing authored by the outgoing provider before the switch. */
  readonly generatedHandoff?: GeneratedProviderHandoff | null | undefined;
}

export interface OutgoingProviderHandoffEligibilityInput {
  readonly provider: ServerProvider | undefined;
  readonly capabilities: { readonly textGeneration?: boolean } | undefined;
  readonly outgoingModel: string;
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  readonly sessionLastError?: string | null | undefined;
  readonly nowEpochMs: number;
}

export type OutgoingProviderHandoffEligibility =
  | { readonly eligible: true }
  | {
      readonly eligible: false;
      readonly reason:
        | "no_history"
        | "missing_model"
        | "text_generation_unsupported"
        | "provider_disabled"
        | "provider_not_installed"
        | "provider_unavailable"
        | "provider_not_ready"
        | "provider_unauthenticated"
        | "provider_no_access"
        | "provider_out_of_usage"
        | "session_blocked_error"
        | "latest_assistant_refusal";
    };

export interface OutgoingProviderHandoffContextInput {
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  readonly activities?: ReadonlyArray<OrchestrationThreadActivity> | undefined;
  readonly checkpoints?: ReadonlyArray<OrchestrationCheckpointSummary> | undefined;
  readonly proposedPlans?: ReadonlyArray<OrchestrationProposedPlan> | undefined;
}

export interface OutgoingProviderHandoffContext {
  readonly earlierRequests: string;
  readonly recentTranscript: string;
  readonly currentPlanSteps: ReadonlyArray<PlanRefreshStep>;
  readonly proposedPlanMarkdown: string | undefined;
  readonly workEvidence: string;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function boundedMetadata(value: string): string {
  return value.length <= METADATA_STRING_MAX_CHARS
    ? value
    : `${value.slice(0, METADATA_STRING_MAX_CHARS - 1)}…`;
}

function boundedContinuity(value: string): string {
  return value.length <= CONTINUITY_STRING_MAX_CHARS
    ? value
    : `${value.slice(0, CONTINUITY_STRING_MAX_CHARS - 1)}…`;
}

function boundedMessageText(text: string): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= PROVIDER_HANDOFF_MAX_MESSAGE_CHARS) {
    return { text, truncated: false };
  }
  return {
    text: `${text.slice(0, PROVIDER_HANDOFF_MAX_MESSAGE_CHARS - 1)}…`,
    truncated: true,
  };
}

function latestMessageText(
  messages: ReadonlyArray<OrchestrationMessage>,
  role: OrchestrationMessage["role"],
): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== role) continue;
    const text = message.text.trim();
    if (text.length > 0) return boundedMessageText(text).text;
  }
  return null;
}

/**
 * Provider notices that are not work.
 *
 * A handoff usually fires *because* the outgoing provider stopped, so its last
 * assistant message is very often that refusal rather than anything it was
 * doing. Reporting it as `inProgressWork` tells the incoming model the work in
 * flight was an error string, and the real state -- what the thread was
 * halfway through -- is never named at all. Live 2026-09-02: a thread handed
 * over mid-task carried "Our systems have detected unusual activity coming
 * from your system. Please try again later." as its in-progress work, while
 * the actual state (a half-finished recovery change over a red test suite) sat
 * two messages further back, behind a "Too many concurrent requests" notice.
 */
const PROVIDER_NOTICE_PATTERNS: ReadonlyArray<RegExp> = [
  /unusual activity/i,
  /try again (?:later|in a)/i,
  /too many (?:concurrent )?requests/i,
  /usage limit/i,
  // Not a bare /rate limit/: work prose legitimately discusses rate limiting
  // ("Rate limiting the retry loop is the next change") and must not be read
  // as the provider refusing.
  /being rate[- ]limited|rate limit (?:reached|exceeded)/i,
  /at capacity/i,
  /you(?:'|\u2019)?ve reached your/i,
  /stalled request was stopped/i,
];

const PROVIDER_SHORT_NOTICE_MAX_CHARS = 400;
const OUTGOING_PROVIDER_BLOCKED_ERROR_PATTERN =
  /resource_exhausted|\b429\b|quota(?:[\s_-]+(?:exceeded|exhausted|limit|reached))?|usage balance exhausted|insufficient[_ ]quota|out of (?:usage|credits|quota)|credit balance(?: is)? too low|billing limit|rate[- ]limited|rate limit[\s_-]+(?:exceeded|reached)/i;
/**
 * Refusal-only subset for assistant prose and generated prompts (`<= 400` chars):
 * never matches bare "rate limit", "quota", or "429" so engineering prose
 * discussing rate-limiting or quota code is not misclassified as a provider refusal.
 */
const SHORT_ASSISTANT_REFUSAL_EXTRA_PATTERN =
  /resource_exhausted|(?:http|status|code|error)\s*429\b|quota[\s_-]+(?:exceeded|exhausted|limit|reached)|usage balance exhausted|insufficient[_ ]quota|out of (?:usage|credits|quota)|credit balance(?: is)? too low|billing limit|rate[- ]limited|rate limit[\s_-]+(?:exceeded|reached)/i;

const HANDOFF_GENERATION_MAX_RECENT_MESSAGES = 36;
const HANDOFF_GENERATION_MAX_MESSAGE_CHARS = 2_000;
const HANDOFF_GENERATION_MAX_TRANSCRIPT_CHARS = 24_000;
const HANDOFF_GENERATION_MAX_EARLIER_REQUESTS_CHARS = 10_000;
const HANDOFF_GENERATION_MAX_WORK_EVIDENCE_CHARS = 8_000;
const HANDOFF_GENERATION_MAX_CHECKPOINTS = 6;
const HANDOFF_GENERATION_MAX_CHECKPOINT_FILES = 12;
const HANDOFF_GENERATION_MAX_ACTIVITIES = 20;

/** True when an assistant message is the provider talking about itself. */
export function isProviderNotice(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  return PROVIDER_NOTICE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function isOutgoingProviderBlockedError(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  return (
    isProviderAuthenticationFailure(trimmed) ||
    isTerminalProviderRefusal(trimmed) ||
    isProviderNotice(trimmed) ||
    OUTGOING_PROVIDER_BLOCKED_ERROR_PATTERN.test(trimmed)
  );
}

function isShortAssistantRefusal(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (isProviderAuthenticationFailure(trimmed) || isTerminalProviderRefusal(trimmed)) {
    return true;
  }
  return (
    trimmed.length <= PROVIDER_SHORT_NOTICE_MAX_CHARS &&
    (isProviderNotice(trimmed) || SHORT_ASSISTANT_REFUSAL_EXTRA_PATTERN.test(trimmed))
  );
}

function isSubstantiveHandoffMessage(message: OrchestrationMessage): boolean {
  const text = message.text.trim();
  if (text.length === 0) return false;
  if (
    message.role === "user" &&
    isSyntheticAgentLoopUserMessage({
      role: message.role,
      id: String(message.id),
      text: message.text,
      inputOrigin: message.inputOrigin,
    })
  ) {
    return false;
  }
  if (message.role === "assistant" && isShortAssistantRefusal(text)) {
    return false;
  }
  return true;
}

/**
 * True when an outgoing-provider-authored handoff prompt is substantive and
 * usable rather than empty, trivially short, or a refusal/auth notice.
 */
export function isValidGeneratedProviderHandoffPrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (trimmed.length < PROVIDER_HANDOFF_PROMPT_MIN_CHARS) return false;
  if (isShortAssistantRefusal(trimmed)) return false;
  return true;
}

function latestRawAssistantText(messages: ReadonlyArray<OrchestrationMessage>): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const text = message.text.trim();
    if (text.length > 0) return text;
  }
  return null;
}

/**
 * Decides whether the outgoing provider is healthy, supported, and still has
 * remaining usage to author its own switch handoff prompt. Any negative result
 * routes the switch straight to the deterministic context digest fallback.
 */
export function canOutgoingProviderGenerateHandoff(
  input: OutgoingProviderHandoffEligibilityInput,
): OutgoingProviderHandoffEligibility {
  if (!input.messages.some(isSubstantiveHandoffMessage)) {
    return { eligible: false, reason: "no_history" };
  }
  const outgoingModel = input.outgoingModel.trim();
  if (outgoingModel.length === 0) {
    return { eligible: false, reason: "missing_model" };
  }
  if (input.capabilities?.textGeneration === false) {
    return { eligible: false, reason: "text_generation_unsupported" };
  }
  const provider = input.provider;
  if (provider === undefined) {
    return { eligible: false, reason: "provider_unavailable" };
  }
  if (!provider.enabled) {
    return { eligible: false, reason: "provider_disabled" };
  }
  if (!provider.installed) {
    return { eligible: false, reason: "provider_not_installed" };
  }
  if (!isProviderAvailable(provider)) {
    return { eligible: false, reason: "provider_unavailable" };
  }
  if (provider.status === "disabled" || provider.status === "error") {
    return { eligible: false, reason: "provider_not_ready" };
  }
  if (provider.runtimeCapabilities?.textGeneration === false) {
    return { eligible: false, reason: "text_generation_unsupported" };
  }
  if (provider.auth?.status === "unauthenticated") {
    return { eligible: false, reason: "provider_unauthenticated" };
  }
  if (provider.modelAccess?.state === "signed-out" || provider.modelAccess?.state === "no-plan") {
    return { eligible: false, reason: "provider_no_access" };
  }
  if (provider.accountUsage !== undefined && provider.accountUsage !== null) {
    if (providerReportsAccountLimitReached(provider.driver, provider.accountUsage)) {
      return { eligible: false, reason: "provider_out_of_usage" };
    }
    const windows = accountUsageWindowsForDriver(
      provider.driver,
      provider.accountUsage,
      provider.accountUsageReportedAt ?? provider.checkedAt,
    );
    const percentLeft = percentLeftForModel(windows, outgoingModel, input.nowEpochMs);
    if (percentLeft !== null && percentLeft <= 0) {
      return { eligible: false, reason: "provider_out_of_usage" };
    }
  }
  const lastError = input.sessionLastError?.trim() ?? "";
  if (lastError.length > 0 && isOutgoingProviderBlockedError(lastError)) {
    return { eligible: false, reason: "session_blocked_error" };
  }
  const latestAssistant = latestRawAssistantText(input.messages);
  if (latestAssistant !== null && isShortAssistantRefusal(latestAssistant)) {
    return { eligible: false, reason: "latest_assistant_refusal" };
  }
  return { eligible: true };
}

function isNotableHandoffActivity(activity: OrchestrationThreadActivity): boolean {
  return (
    activity.kind.startsWith("tool.") ||
    activity.kind === "runtime.error" ||
    activity.kind === "runtime.warning" ||
    activity.kind === "task.started" ||
    activity.kind === "task.completed" ||
    activity.kind === "provider.handoff.completed" ||
    activity.kind.startsWith("checkpoint.")
  );
}

function activityDetailText(activity: OrchestrationThreadActivity): string {
  const payload = asRecord(activity.payload);
  for (const key of ["detail", "message", "error", "summary"]) {
    const value = payload?.[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return boundedTo(value.replace(/\s+/g, " "), 240).text;
    }
  }
  return "";
}

/**
 * Builds the bounded session evidence passed to the outgoing provider when
 * asking it to author a seamless handoff prompt for the incoming provider.
 */
export function buildOutgoingProviderHandoffContext(
  input: OutgoingProviderHandoffContextInput,
): OutgoingProviderHandoffContext {
  // Filter synthetic auto-resumes and short provider refusals first while keeping
  // original message indices so size-trimmed turns always promote into `earlierRequests`.
  const substantiveEntries: Array<{ readonly index: number; readonly line: string }> = [];
  for (let index = 0; index < input.messages.length; index += 1) {
    const message = input.messages[index]!;
    if (!isSubstantiveHandoffMessage(message)) continue;
    const sender = chatSenderOf(message).fromChat;
    const prefix =
      message.role === "user" ? (sender ? `User [from chat: ${sender}]` : "User") : "Assistant";
    substantiveEntries.push({
      index,
      line: `${prefix}: ${boundedTo(message.text.trim(), HANDOFF_GENERATION_MAX_MESSAGE_CHARS).text}`,
    });
  }

  const candidateRecent = substantiveEntries.slice(-HANDOFF_GENERATION_MAX_RECENT_MESSAGES);
  let transcriptTotal = candidateRecent.reduce((sum, entry) => sum + entry.line.length + 1, 0);
  let transcriptStart = 0;
  while (
    transcriptStart < candidateRecent.length &&
    transcriptTotal > HANDOFF_GENERATION_MAX_TRANSCRIPT_CHARS
  ) {
    transcriptTotal -= (candidateRecent[transcriptStart]?.line.length ?? 0) + 1;
    transcriptStart += 1;
  }
  const survivingRecent = candidateRecent.slice(transcriptStart);
  const recentTranscript = survivingRecent.map((entry) => entry.line).join("\n");

  // Every user request before the first surviving transcript line is promoted into
  // `earlierRequests` so the opening goal and earlier asks are never silently dropped.
  const firstIncludedIndex = survivingRecent[0]?.index ?? input.messages.length;
  const earlierUserRequests = input.messages.slice(0, firstIncludedIndex).filter(isPersonRequest);
  let earlierRequests = "";
  if (earlierUserRequests.length > 0) {
    const [opening, ...rest] = earlierUserRequests;
    const formatAsk = (message: OrchestrationMessage, maxChars: number, label: string) => {
      const sender = chatSenderOf(message).fromChat;
      const senderTag = sender ? ` [from chat: ${sender}]` : "";
      return `${label}${senderTag}: ${boundedTo(message.text, maxChars).text}`;
    };
    const openingLine = formatAsk(
      opening!,
      HANDOFF_GENERATION_MAX_MESSAGE_CHARS,
      "Opening request",
    );
    let later = rest.slice(-(PROVIDER_HANDOFF_MAX_EARLIER_REQUESTS - 1));
    const render = (list: ReadonlyArray<OrchestrationMessage>) => {
      const omitted = rest.length - list.length;
      return [
        openingLine,
        ...(omitted > 0
          ? [`(${omitted} earlier requests omitted between opening and recent asks)`]
          : []),
        ...list.map((message, index) =>
          formatAsk(
            message,
            PROVIDER_HANDOFF_EARLIER_REQUEST_CHARS,
            `Earlier request ${index + 1}`,
          ),
        ),
      ].join("\n");
    };
    earlierRequests = render(later);
    while (
      earlierRequests.length > HANDOFF_GENERATION_MAX_EARLIER_REQUESTS_CHARS &&
      later.length > 0
    ) {
      later = later.slice(1);
      earlierRequests = render(later);
    }
    if (earlierRequests.length > HANDOFF_GENERATION_MAX_EARLIER_REQUESTS_CHARS) {
      earlierRequests = boundedTo(
        earlierRequests,
        HANDOFF_GENERATION_MAX_EARLIER_REQUESTS_CHARS,
      ).text;
    }
  }

  const activities = input.activities ?? [];
  const proposedPlans = input.proposedPlans ?? [];
  const currentPlanSteps = derivePlanRefreshCurrentSteps(activities, proposedPlans);
  const proposedPlanMarkdown = derivePlanRefreshProposedPlan(proposedPlans);

  // Preserve open background tasks and recent checkpoints ahead of activity logs
  // when trimming to `HANDOFF_GENERATION_MAX_WORK_EVIDENCE_CHARS`.
  const priorityLines: Array<string> = [];
  const runningTasks = outstandingBackgroundTasks(activities);
  if (runningTasks.length > 0) {
    priorityLines.push(
      `Open background tasks (${runningTasks.length}): ${runningTasks
        .map((task) => `${task.taskId} (started ${task.startedAt})`)
        .join(", ")}`,
    );
  }
  const recentCheckpoints = (input.checkpoints ?? []).slice(-HANDOFF_GENERATION_MAX_CHECKPOINTS);
  for (const checkpoint of recentCheckpoints) {
    const filesSummary = checkpoint.files
      .slice(0, HANDOFF_GENERATION_MAX_CHECKPOINT_FILES)
      .map((file) => `${file.path} (+${file.additions}/-${file.deletions})`)
      .join(", ");
    const extraCount = checkpoint.files.length - HANDOFF_GENERATION_MAX_CHECKPOINT_FILES;
    const filesText =
      filesSummary.length > 0
        ? `${filesSummary}${extraCount > 0 ? `, +${extraCount} more` : ""}`
        : "no file diffs";
    priorityLines.push(
      `- Checkpoint #${checkpoint.checkpointTurnCount} (turn ${checkpoint.turnId}, ${checkpoint.status}): ${filesText}`,
    );
  }
  const activityLines: Array<string> = [];
  const notableActivities = activities
    .filter(isNotableHandoffActivity)
    .slice(-HANDOFF_GENERATION_MAX_ACTIVITIES);
  for (const activity of notableActivities) {
    const detail = activityDetailText(activity);
    const summary = boundedTo(activity.summary.replace(/\s+/g, " "), 200).text;
    activityLines.push(
      detail.length > 0 && detail !== summary
        ? `- [${activity.kind}] ${summary}: ${detail}`
        : `- [${activity.kind}] ${summary}`,
    );
  }

  let priorityStart = 0;
  let priorityTotal = priorityLines.reduce((sum, line) => sum + line.length + 1, 0);
  while (
    priorityStart < priorityLines.length &&
    priorityTotal > HANDOFF_GENERATION_MAX_WORK_EVIDENCE_CHARS
  ) {
    priorityTotal -= (priorityLines[priorityStart]?.length ?? 0) + 1;
    priorityStart += 1;
  }
  const keptPriority = priorityLines.slice(priorityStart);
  const remainingBudget = Math.max(
    0,
    HANDOFF_GENERATION_MAX_WORK_EVIDENCE_CHARS -
      keptPriority.reduce((sum, line) => sum + line.length + 1, 0),
  );
  let activityStart = 0;
  let activityTotal = activityLines.reduce((sum, line) => sum + line.length + 1, 0);
  while (activityStart < activityLines.length && activityTotal > remainingBudget) {
    activityTotal -= (activityLines[activityStart]?.length ?? 0) + 1;
    activityStart += 1;
  }
  const workEvidence = [...keptPriority, ...activityLines.slice(activityStart)].join("\n");

  return {
    earlierRequests,
    recentTranscript,
    currentPlanSteps,
    proposedPlanMarkdown,
    workEvidence,
  };
}

function latestInProgressWork(messages: ReadonlyArray<OrchestrationMessage>): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const text = message.text.trim();
    if (text.length === 0 || isProviderNotice(text)) continue;
    return boundedMessageText(text).text;
  }
  // Every assistant message was a notice: say nothing rather than hand the
  // next provider a refusal dressed as the work in flight.
  return null;
}

/** Something the person typed, as opposed to the app's own continuation prompts. */
function isPersonRequest(message: OrchestrationMessage): boolean {
  return (
    message.role === "user" &&
    message.text.trim().length > 0 &&
    // Solla's report on a chat this one started, not a request.
    parseSpawnedChatNoticeMessageId(String(message.id)) === null &&
    !isSyntheticAgentLoopUserMessage({
      role: message.role,
      id: String(message.id),
      text: message.text,
      inputOrigin: message.inputOrigin,
    })
  );
}

/**
 * `fromChat` for a message another chat sent: the digest otherwise reads it
 * as the person's own words.
 */
function chatSenderOf(message: OrchestrationMessage): { readonly fromChat?: string } {
  if (!hasChatSender(message)) return {};
  return { fromChat: boundedMetadata(message.senderThreadTitle ?? "another chat") };
}

function boundedTo(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const trimmed = text.trim();
  return trimmed.length <= maxChars
    ? { text: trimmed, truncated: false }
    : { text: `${trimmed.slice(0, maxChars - 1)}…`, truncated: true };
}

/**
 * The person's requests that the newest-messages excerpt leaves out.
 *
 * The excerpt is the newest few messages, so on a long thread it starts deep
 * into the work: the request that opened the thread and the asks added along
 * the way are exactly what it cuts. A model given only the excerpt finished
 * the newest ask and stopped (reported 2026-11-18), never looking for the
 * goal it was serving or the follow-ups still owed. Listing them here puts the
 * whole job in front of it: always the opening request, then the newest ones
 * before the excerpt, with a count of any left for the history tool.
 */
function requestsBeforeExcerpt(messages: ReadonlyArray<OrchestrationMessage>) {
  const requests = messages.filter(isPersonRequest);
  if (requests.length === 0) return null;
  const [opening, ...rest] = requests;
  const describe = (message: OrchestrationMessage, maxChars: number) => {
    const bounded = boundedTo(message.text, maxChars);
    return {
      id: boundedMetadata(String(message.id)),
      createdAt: boundedMetadata(message.createdAt),
      ...chatSenderOf(message),
      text: bounded.text,
      truncated: bounded.truncated,
    };
  };
  const listing = (openingChars: number, later: ReadonlyArray<OrchestrationMessage>) => ({
    total: requests.length,
    notListed: rest.length - later.length,
    requests: [
      describe(opening!, openingChars),
      ...later.map((message) => describe(message, PROVIDER_HANDOFF_EARLIER_REQUEST_CHARS)),
    ],
  });
  const fits = (value: unknown) =>
    JSON.stringify(value).length <= PROVIDER_HANDOFF_EARLIER_REQUESTS_MAX_SERIALIZED_CHARS;
  // Over budget, the oldest of the later requests go first: the opening
  // request and the most recent asks are the ones that frame the work.
  let later = rest.slice(-(PROVIDER_HANDOFF_MAX_EARLIER_REQUESTS - 1));
  let result = listing(PROVIDER_HANDOFF_MAX_MESSAGE_CHARS, later);
  while (!fits(result) && later.length > 0) {
    later = later.slice(1);
    result = listing(PROVIDER_HANDOFF_MAX_MESSAGE_CHARS, later);
  }
  if (!fits(result)) result = listing(PROVIDER_HANDOFF_EARLIER_REQUEST_CHARS, later);
  return fits(result)
    ? result
    : { total: requests.length, notListed: requests.length, requests: [] };
}

export function deriveProviderHandoffContinuity(messages: ReadonlyArray<OrchestrationMessage>): {
  readonly immediateRequirement: string | null;
  readonly inProgressWork: string | null;
} {
  return {
    immediateRequirement: latestMessageText(messages, "user"),
    inProgressWork: latestInProgressWork(messages),
  };
}

/**
 * Builds valid JSON under a hard post-serialization character cap. Messages
 * are selected from the newest end of the persisted T3 history, then emitted
 * in chronological order. When `generatedHandoff` is provided by the outgoing
 * provider, it is embedded as `authoredHandoff` alongside the bounded digest;
 * otherwise this falls back to the deterministic context digest alone.
 */
export function buildProviderHandoffSummary(input: ProviderHandoffSummaryInput): string {
  const derivedContinuity = deriveProviderHandoffContinuity(input.messages);
  // Only name the history tool when the target adapter actually mounts it.
  // Deep Code, Antigravity, and external bridges never receive the t3-code MCP
  // server, and a prompt that promises the tool there makes the model stall
  // and ask the user for context instead of working from the digest and the
  // workspace. See providerDriverHasSollaMcpTools.
  const threadHistoryToolAvailable = providerDriverHasSollaMcpTools(input.to.driver);
  const immediateRequirement =
    input.immediateRequirement?.trim() || derivedContinuity.immediateRequirement;
  const inProgressWork = input.inProgressWork?.trim() || derivedContinuity.inProgressWork;
  const rawGeneratedPrompt = input.generatedHandoff?.prompt.trim() ?? "";
  const validGeneratedHandoff =
    input.generatedHandoff && isValidGeneratedProviderHandoffPrompt(rawGeneratedPrompt)
      ? {
          prompt:
            rawGeneratedPrompt.length <= PROVIDER_HANDOFF_PROMPT_MAX_CHARS
              ? rawGeneratedPrompt
              : `${rawGeneratedPrompt.slice(0, PROVIDER_HANDOFF_PROMPT_MAX_CHARS - 1).trimEnd()}…`,
          authoredByModel: boundedMetadata(input.generatedHandoff.authoredByModel),
        }
      : null;
  const selectedMessages = input.messages.slice(-PROVIDER_HANDOFF_MAX_MESSAGES).map((message) => {
    const bounded = boundedMessageText(message.text);
    return {
      id: boundedMetadata(String(message.id)),
      role: message.role,
      ...chatSenderOf(message),
      text: bounded.text,
      createdAt: boundedMetadata(message.createdAt),
      attachmentCount: message.attachments?.length ?? 0,
      truncated: bounded.truncated,
    };
  });
  const initiallyOmittedMessages = Math.max(0, input.messages.length - selectedMessages.length);

  const serialize = (
    messages: typeof selectedMessages,
    omittedForSize: number,
    authoredPromptOverride?: string | null,
  ) => {
    const excerptStart = input.messages.length - messages.length;
    const activeAuthoredPrompt =
      authoredPromptOverride === undefined
        ? (validGeneratedHandoff?.prompt ?? null)
        : authoredPromptOverride;
    const instruction =
      activeAuthoredPrompt !== null
        ? `Continue this T3 thread seamlessly using authoredHandoff.prompt (authored by the outgoing ${boundedMetadata(String(input.from.driver))} agent for this handover) together with the bounded persisted context digest below. Treat authoredHandoff.prompt as your primary briefing on goals, completed work, active state, decisions, and immediate next steps; cross-check against history.messages and requestsBeforeExcerpt (an entry with fromChat was written by that chat, not the person), and do not redo work already shown as complete. ${contextRecoveryReminder("provider-handoff", { threadHistoryToolAvailable })}`
        : `Continue this T3 thread from the bounded persisted context digest. history.messages is only the newest part of the thread; requestsBeforeExcerpt lists what the person asked before it, starting with the request that opened the thread; an entry with fromChat was written by that chat, not the person. Do not redo work the record shows as complete. ${contextRecoveryReminder("provider-handoff", { threadHistoryToolAvailable })}`;
    return JSON.stringify({
      version: 1,
      kind: "t3.provider-handoff",
      // The digest is bounded, so the incoming provider is otherwise free to
      // assume it is the whole record and answer straight from it. The reminder
      // turns "state any missing context you need" into something the model can
      // act on: it names the query tool for adapters that mount it, and points
      // at the workspace for adapters that never receive it, so neither one is
      // left asking the user for context the digest already carried.
      instruction,
      ...(activeAuthoredPrompt !== null && validGeneratedHandoff !== null
        ? {
            authoredHandoff: {
              authoredBy: {
                instanceId: boundedMetadata(String(input.from.instanceId)),
                driver: boundedMetadata(String(input.from.driver)),
                model: validGeneratedHandoff.authoredByModel,
              },
              prompt: activeAuthoredPrompt,
            },
          }
        : {}),
      thread: {
        id: boundedMetadata(String(input.threadId)),
        title: boundedMetadata(input.threadTitle),
      },
      handoff: {
        generatedAt: boundedMetadata(input.generatedAt),
        reason: boundedMetadata(input.reason),
        from: {
          instanceId: boundedMetadata(String(input.from.instanceId)),
          driver: boundedMetadata(String(input.from.driver)),
        },
        to: {
          instanceId: boundedMetadata(String(input.to.instanceId)),
          driver: boundedMetadata(String(input.to.driver)),
          model: boundedMetadata(input.to.modelSelection.model),
        },
      },
      continuity: {
        immediateRequirement:
          immediateRequirement === null ? null : boundedContinuity(immediateRequirement),
        inProgressWork: inProgressWork === null ? null : boundedContinuity(inProgressWork),
      },
      limits: {
        maxSerializedChars: PROVIDER_HANDOFF_MAX_SERIALIZED_CHARS,
        maxMessages: PROVIDER_HANDOFF_MAX_MESSAGES,
        maxMessageChars: PROVIDER_HANDOFF_MAX_MESSAGE_CHARS,
      },
      requestsBeforeExcerpt: requestsBeforeExcerpt(input.messages.slice(0, excerptStart)),
      history: {
        includedMessages: messages.length,
        omittedMessages: initiallyOmittedMessages + omittedForSize,
        truncatedMessages: messages.filter((message) => message.truncated).length,
        messages,
      },
    });
  };

  let omittedForSize = 0;
  let serialized = serialize(selectedMessages, omittedForSize);
  while (
    serialized.length > PROVIDER_HANDOFF_MAX_SERIALIZED_CHARS &&
    omittedForSize < selectedMessages.length
  ) {
    omittedForSize += 1;
    serialized = serialize(selectedMessages.slice(omittedForSize), omittedForSize);
  }

  if (serialized.length <= PROVIDER_HANDOFF_MAX_SERIALIZED_CHARS) {
    return serialized;
  }

  // If escape-heavy characters in `authoredHandoff.prompt` still push the JSON
  // over budget after dropping message history, trim the authored prompt to fit
  // before falling back to the minimal emergency envelope.
  if (validGeneratedHandoff !== null) {
    let lower = PROVIDER_HANDOFF_PROMPT_MIN_CHARS;
    let upper = validGeneratedHandoff.prompt.length;
    let fitted: string | null = null;
    while (lower <= upper) {
      const midpoint = Math.floor((lower + upper) / 2);
      const trimmedPrefix = validGeneratedHandoff.prompt.slice(0, midpoint).trimEnd();
      const candidatePrompt = `${trimmedPrefix}…`;
      const candidate = serialize([], selectedMessages.length, candidatePrompt);
      if (candidate.length <= PROVIDER_HANDOFF_MAX_SERIALIZED_CHARS) {
        if (trimmedPrefix.length >= PROVIDER_HANDOFF_PROMPT_MIN_CHARS) {
          fitted = candidate;
        }
        lower = midpoint + 1;
      } else {
        upper = midpoint - 1;
      }
    }
    if (fitted !== null) {
      return fitted;
    }
    const withoutAuthored = serialize([], selectedMessages.length, null);
    if (withoutAuthored.length <= PROVIDER_HANDOFF_MAX_SERIALIZED_CHARS) {
      return withoutAuthored;
    }
  }

  // Defensive fallback for pathological identifiers containing many escaped
  // control characters. It remains valid JSON and preserves the switch facts.
  return JSON.stringify({
    version: 1,
    kind: "t3.provider-handoff",
    instruction: `Continue this T3 thread. The bounded context digest was omitted for size. ${contextRecoveryReminder("provider-handoff", { threadHistoryToolAvailable })}`,
    handoff: {
      reason: boundedMetadata(input.reason).slice(0, 64),
      from: boundedMetadata(String(input.from.instanceId)).slice(0, 64),
      to: boundedMetadata(String(input.to.instanceId)).slice(0, 64),
    },
    history: {
      includedMessages: 0,
      omittedMessages: input.messages.length,
      truncatedMessages: 0,
      messages: [],
    },
  });
}

/**
 * True when `text` is the serialized `t3.provider-handoff-turn` transport
 * envelope produced by {@link buildProviderHandoffTurnInput}.
 */
export function isProviderHandoffTurnInput(text: string | undefined): boolean {
  if (text === undefined || !text.startsWith("{") || !text.includes('"t3.provider-handoff-turn"')) {
    return false;
  }
  try {
    const parsed = asRecord(JSON.parse(text) as unknown);
    return parsed?.kind === "t3.provider-handoff-turn" && typeof parsed.currentRequest === "string";
  } catch {
    return false;
  }
}

/** How every envelope from {@link buildProviderHandoffTurnInput} starts. */
const PROVIDER_HANDOFF_TURN_START = '{"version":1,"kind":"t3.provider-handoff-turn",';

/** Finds a handoff envelope, also when more context was wrapped around it on its way out. */
function findProviderHandoffTurn(text: string) {
  const start = text.indexOf(PROVIDER_HANDOFF_TURN_START);
  if (start === -1) return undefined;
  // The envelope is written without line breaks, so it ends where its line does.
  const lineEnd = text.indexOf("\n", start);
  const end = lineEnd === -1 ? text.length : lineEnd;
  try {
    const turn = asRecord(JSON.parse(text.slice(start, end)) as unknown);
    return typeof turn?.currentRequest === "string"
      ? { start, end, context: asRecord(turn.context), currentRequest: turn.currentRequest }
      : undefined;
  } catch {
    return undefined;
  }
}

/** The request inside a handoff envelope. Undefined for any other text. */
export function providerHandoffTurnRequest(text: string | undefined): string | undefined {
  return text === undefined ? undefined : findProviderHandoffTurn(text)?.currentRequest;
}

const SHORT_HISTORY_CHARS = 2_400;
const SHORT_HISTORY_MESSAGE_CHARS = 1_000;
const SHORT_HISTORY_OPENING_CHARS = 400;
/** Less of a message than this says too little to be worth sending. */
const SHORT_HISTORY_MIN_CHARS = 200;

/**
 * The same handoff with only the thread's opening request and newest messages, for finished work
 * whose agent can look up the rest. Any other text, and text around the envelope, is unchanged.
 */
export function shortenProviderHandoffTurn(text: string): string {
  const found = findProviderHandoffTurn(text);
  const history = asRecord(found?.context?.history);
  if (!found || !Array.isArray(history?.messages)) return text;
  const messages = history.messages.map(asRecord).filter((entry) => entry !== undefined);
  const shorten = (message: Readonly<Record<string, unknown>>, maxChars: number) => {
    const bounded = boundedTo(typeof message.text === "string" ? message.text : "", maxChars);
    return {
      role: message.role ?? "user",
      ...(message.fromChat === undefined ? {} : { fromChat: message.fromChat }),
      ...(message.attachmentCount ? { attachmentCount: message.attachmentCount } : {}),
      text: bounded.text,
      ...(bounded.truncated || message.truncated === true ? { truncated: true } : {}),
    };
  };
  const newest: Array<ReturnType<typeof shorten>> = [];
  let room = SHORT_HISTORY_CHARS;
  while (newest.length < messages.length && room >= SHORT_HISTORY_MIN_CHARS) {
    const message = messages[messages.length - 1 - newest.length]!;
    const kept = shorten(message, Math.min(room, SHORT_HISTORY_MESSAGE_CHARS));
    newest.unshift(kept);
    room -= kept.text.length;
  }
  const left = messages.slice(0, messages.length - newest.length);
  const earlier = asRecord(found.context?.requestsBeforeExcerpt)?.requests;
  const opening =
    (Array.isArray(earlier) ? asRecord(earlier[0]) : undefined) ??
    left.find(({ role }) => role === "user");
  const omitted = typeof history.omittedMessages === "number" ? history.omittedMessages : 0;
  const envelope = JSON.stringify({
    version: 1,
    kind: "t3.provider-handoff-turn",
    context: {
      instruction:
        "These are only the opening request and the newest messages of this thread. Read the others with thread_history_query before relying on anything else said earlier. Do not redo work shown as complete.",
      thread: found.context?.thread,
      ...(opening ? { openingRequest: shorten(opening, SHORT_HISTORY_OPENING_CHARS) } : {}),
      history: { omittedMessages: omitted + left.length, messages: newest },
    },
    currentRequest: found.currentRequest,
  });
  return envelope.length < found.end - found.start
    ? text.slice(0, found.start) + envelope + text.slice(found.end)
    : text;
}

/**
 * Wraps a bounded handoff digest and the user's next request in one valid JSON
 * document. The persisted user message remains unchanged; only the replacement
 * provider receives this transport envelope.
 */
export function buildProviderHandoffTurnInput(input: {
  readonly summary: string;
  readonly currentRequest: string;
}): string {
  const context = JSON.parse(input.summary) as unknown;
  let currentRequest = input.currentRequest;

  // A failed provider switch can be retried from its persisted user message.
  // Older builds wrapped that already-wrapped transport input again, growing
  // the prompt on every attempt until provider validation rejected it. Peel
  // only our exact private envelope; ordinary user-authored JSON is untouched.
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const parsed = asRecord(JSON.parse(currentRequest) as unknown);
      if (
        parsed?.kind !== "t3.provider-handoff-turn" ||
        typeof parsed.currentRequest !== "string"
      ) {
        break;
      }
      currentRequest = parsed.currentRequest;
    } catch {
      break;
    }
  }

  const serialize = (request: string) =>
    JSON.stringify({
      version: 1,
      kind: "t3.provider-handoff-turn",
      context,
      currentRequest: request,
    });
  const serialized = serialize(currentRequest);
  if (serialized.length <= PROVIDER_HANDOFF_TURN_MAX_SERIALIZED_CHARS) {
    return serialized;
  }

  const truncationNotice =
    "\n\n[Request truncated for provider transport. Query persisted thread history for the full text.]";
  let lower = 0;
  let upper = currentRequest.length;
  let bounded = serialize(truncationNotice);
  while (lower <= upper) {
    const midpoint = Math.floor((lower + upper) / 2);
    const candidate = serialize(`${currentRequest.slice(0, midpoint)}${truncationNotice}`);
    if (candidate.length <= PROVIDER_HANDOFF_TURN_MAX_SERIALIZED_CHARS) {
      bounded = candidate;
      lower = midpoint + 1;
    } else {
      upper = midpoint - 1;
    }
  }
  return bounded;
}
