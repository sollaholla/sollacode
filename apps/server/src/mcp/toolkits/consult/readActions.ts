import { deliveryStatus, readDelivery } from "./delivery.ts";
import { MessageId } from "@t3tools/contracts";
import { threadRenameIdentityFields } from "@t3tools/shared/threadTitleAliases";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import {
  availableAlternativeProviders,
  detectThreadUsageLimit,
  formatInspectUsageLimitWarning,
  readProviderSnapshots,
} from "../../../provider/usageLimitStatus.ts";
import * as ThreadHistoryQuery from "../history/ThreadHistoryQuery.ts";
import {
  addressableThreads,
  type ConsultActor,
  consultResult,
  DEFAULT_MESSAGE_LIMIT,
  failed,
  isInternalProject,
  isWorkingThread,
  MAX_MESSAGE_LIMIT,
  readConsultShell,
  requireTarget,
  resolveCaller,
  resolveCharOffset,
  resolveMaxChars,
  SEARCH_BUDGET_MS,
  SEARCH_EXCERPT_CHARS,
  SEARCH_MATCHES_PER_PAGE,
  SEARCH_MATCHES_PER_THREAD,
  SEARCH_THREADS_PER_PAGE,
  sliceConsultText,
  truncationHint,
} from "./context.ts";
import {
  pendingApprovalsFromActivities,
  pendingUserInputsFromActivities,
} from "./controlActions.ts";
import {
  type ConsultMessage,
  type ConsultSearchMatch,
  WorkspaceConsultInvalidInputError,
  WorkspaceConsultNotFoundError,
  type WorkspaceConsultInput,
} from "./types.ts";

export const handleListProjects = Effect.fn("WorkspaceConsult.listProjects")(function* () {
  const shell = yield* readConsultShell;
  const threadCounts = new Map<string, number>();
  for (const thread of shell.threads) {
    if (thread.archivedAt !== null) continue;
    threadCounts.set(thread.projectId, (threadCounts.get(thread.projectId) ?? 0) + 1);
  }
  const projects = shell.projects
    // Agents reach each other by thread, not by opening threads inside the
    // agents project; the orchestrator's project is its own.
    .filter((project) => !isInternalProject(project.id))
    .map((project) => ({
      projectId: project.id,
      title: project.title,
      workspaceRoot: project.workspaceRoot,
      threadCount: threadCounts.get(project.id) ?? 0,
    }));
  return consultResult({
    action: "list_projects",
    status: `Found ${projects.length} project(s).`,
    projects,
  });
});

export const handleListThreads = Effect.fn("WorkspaceConsult.listThreads")(function* (
  actor: ConsultActor,
  input: WorkspaceConsultInput,
) {
  const store = yield* VmAgentStore;
  const shell = yield* readConsultShell;
  const { family } = yield* resolveCaller(actor, shell.threads);
  const agentThreadIds = new Set(
    (yield* store.list().pipe(Effect.mapError(failed("listing agents")))).flatMap((agent) =>
      agent.threadId === null ? [] : [agent.threadId],
    ),
  );
  const projectsById = new Map(shell.projects.map((project) => [project.id, project] as const));
  const providers = yield* readProviderSnapshots();
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  let pausedOnUsageLimitCount = 0;
  const threads = addressableThreads(actor, shell.threads, family)
    .filter((thread) =>
      input.projectId === undefined ? true : thread.projectId === input.projectId,
    )
    .map((thread) => {
      const project = projectsById.get(thread.projectId);
      const usageLimit = detectThreadUsageLimit(thread, providers, nowMs);
      const pausedOnUsageLimit = usageLimit?.source === "session-paused";
      if (pausedOnUsageLimit) pausedOnUsageLimitCount += 1;
      return {
        threadId: thread.id,
        title: thread.title,
        ...threadRenameIdentityFields(thread.previousTitles),
        projectId: thread.projectId,
        ...(project ? { projectTitle: project.title } : {}),
        ...(thread.latestTurn ? { state: thread.latestTurn.state } : {}),
        isWorking: isWorkingThread(thread),
        isAgent: agentThreadIds.has(thread.id),
        runtimeMode: thread.runtimeMode,
        ...(thread.hasPendingApprovals ? { hasPendingApprovals: true } : {}),
        ...(thread.hasPendingUserInput ? { hasPendingUserInput: true } : {}),
        ...(pausedOnUsageLimit ? { pausedOnUsageLimit: true } : {}),
        ...(usageLimit ? { usageLimit } : {}),
        ...(thread.latestUserMessageAt ? { lastActivityAt: thread.updatedAt } : {}),
      };
    });
  return consultResult({
    action: "list_threads",
    status:
      pausedOnUsageLimitCount > 0
        ? `Found ${threads.length} conversation(s) (${pausedOnUsageLimitCount} paused on a usage limit).`
        : `Found ${threads.length} conversation(s).`,
    threads,
  });
});

export const handleReadThread = Effect.fn("WorkspaceConsult.readThread")(function* (
  actor: ConsultActor,
  input: WorkspaceConsultInput,
) {
  if (input.threadId === undefined) {
    return yield* new WorkspaceConsultInvalidInputError({
      action: input.action,
      missing: "threadId",
    });
  }
  const projection = yield* ProjectionSnapshotQuery;
  const requestedThreadId = input.threadId;
  const limit = Math.min(
    MAX_MESSAGE_LIMIT,
    Math.max(1, Math.trunc(input.limit ?? DEFAULT_MESSAGE_LIMIT)),
  );
  const maxChars = resolveMaxChars(input.maxChars);
  const charOffset = resolveCharOffset(input.charOffset);
  const shell = yield* readConsultShell;
  const { family } = yield* resolveCaller(actor, shell.threads);
  // An archived conversation stays readable: the caller may be collecting
  // a reply from a thread it opened and someone has since archived.
  const target = yield* requireTarget(actor, shell.threads, requestedThreadId, family, {
    allowArchived: true,
  });
  const providers = yield* readProviderSnapshots();
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const usageLimit = detectThreadUsageLimit(target, providers, nowMs);
  const usageLimitFields = usageLimit
    ? {
        ...(usageLimit.source === "session-paused" ? { pausedOnUsageLimit: true } : {}),
        usageLimit,
      }
    : {};
  const usageLimitWarning = usageLimit
    ? ` Warning: ${formatInspectUsageLimitWarning({
        usageLimit,
        alternatives: availableAlternativeProviders(
          providers,
          usageLimit.providerInstanceId,
          nowMs,
        ),
      })}`
    : "";
  if (input.messageId !== undefined) {
    const requestedMessageId = input.messageId;
    const found =
      projection.getThreadMessageById !== undefined
        ? yield* projection
            .getThreadMessageById(target.id, requestedMessageId)
            .pipe(Effect.mapError(failed("reading the message")))
        : yield* projection
            .getThreadDetailById(target.id, { messageLimit: 200, activityLimit: 0 })
            .pipe(
              Effect.mapError(failed("reading the conversation")),
              Effect.map(
                Option.flatMap((detail) =>
                  Option.fromNullishOr(
                    detail.messages.find((message) => message.id === requestedMessageId),
                  ),
                ),
              ),
            );
    if (Option.isNone(found)) {
      return yield* new WorkspaceConsultNotFoundError({
        kind: "message",
        id: requestedMessageId,
      });
    }
    const message = found.value;
    const receipt =
      message.role === "user" && message.senderThreadId
        ? yield* readDelivery(projection, target.id, message.id, message.createdAt)
        : null;
    const sliced = sliceConsultText(message.text, {
      threadId: requestedThreadId,
      messageId: message.id,
      charOffset,
      maxChars,
    });
    const rangeStart = Math.min(charOffset, sliced.textChars);
    const rangeEnd = sliced.nextCharOffset ?? sliced.textChars;
    const messageEntry: typeof ConsultMessage.Type = {
      messageId: message.id,
      role: message.role,
      text: sliced.text,
      textChars: sliced.textChars,
      truncated: sliced.truncated,
      ...(sliced.nextCharOffset !== undefined ? { nextCharOffset: sliced.nextCharOffset } : {}),
      createdAt: message.createdAt,
    };
    return consultResult({
      action: "read_thread",
      status: `${
        sliced.truncated
          ? `Read chars ${rangeStart}-${rangeEnd} of ${sliced.textChars} from message ${message.id}. Pass charOffset ${rangeEnd} to read the rest.`
          : `Read chars ${rangeStart}-${rangeEnd} of ${sliced.textChars} from message ${message.id} (end of message).`
      }${usageLimitWarning}${receipt ? " " + deliveryStatus(requestedThreadId, message.id, receipt.delivery) : ""}`,
      ...(receipt ? { messageId: message.id, delivery: receipt.delivery } : {}),
      ...(receipt?.delivery === "answered" ? { answerMessageId: receipt.reply.id } : {}),
      threadId: requestedThreadId,
      messages: [messageEntry],
      ...usageLimitFields,
    });
  }
  if (input.paged === true || input.query !== undefined || input.cursor !== undefined) {
    const history = yield* ThreadHistoryQuery.ThreadHistoryQuery;
    const page = yield* history
      .query({
        threadId: target.id,
        resolvedThreadIdFromInvocation: false,
        sources: ["messages"],
        order: "desc",
        pageSize: limit,
        includeAttachments: false,
        maxTextChars: maxChars,
        ...(input.query === undefined ? {} : { query: input.query }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      })
      .pipe(Effect.mapError(failed("reading the conversation")));
    const messages: Array<typeof ConsultMessage.Type> = page.entries.flatMap((entry) => {
      if (entry.entryType !== "message" || entry.text.trim().length === 0) return [];
      if (!entry.textTruncated) {
        return [{ role: entry.role, text: entry.text, createdAt: entry.createdAt }];
      }
      const messageId = MessageId.make(entry.id);
      const nextCharOffset = entry.text.length;
      return [
        {
          messageId,
          role: entry.role,
          text: `${entry.text}${truncationHint(requestedThreadId, messageId, nextCharOffset, entry.textChars)}`,
          textChars: entry.textChars,
          truncated: true,
          nextCharOffset,
          createdAt: entry.createdAt,
        },
      ];
    });
    const { nextCursor } = page.pagination;
    return consultResult({
      action: "read_thread",
      status: `Read ${messages.length} message(s), newest first.${nextCursor === null ? " That is the last page." : ""}${usageLimitWarning}`,
      threadId: requestedThreadId,
      messages,
      ...(nextCursor === null ? {} : { nextCursor }),
      ...usageLimitFields,
    });
  }
  const detail = yield* projection
    // Twice the limit leaves room for the empty tool-only rows dropped below.
    .getThreadDetailById(target.id, {
      messageLimit: limit * 2,
      activityLimit: target.hasPendingApprovals || target.hasPendingUserInput ? 200 : 0,
    })
    .pipe(Effect.mapError(failed("reading the conversation")));
  if (Option.isNone(detail)) {
    return yield* new WorkspaceConsultNotFoundError({
      kind: "conversation",
      id: requestedThreadId,
    });
  }
  const pendingApprovals = pendingApprovalsFromActivities(detail.value.activities);
  const pendingUserInputs = pendingUserInputsFromActivities(detail.value.activities).map(
    (entry) => entry.summary,
  );
  const selected = detail.value.messages
    .filter((message) => message.text.trim().length > 0)
    .slice(-limit);
  const messages: Array<typeof ConsultMessage.Type> = selected.map((message) => {
    const itemOffset = selected.length === 1 ? charOffset : 0;
    const sliced = sliceConsultText(message.text, {
      threadId: requestedThreadId,
      messageId: message.id,
      charOffset: itemOffset,
      maxChars,
    });
    return {
      ...(sliced.truncated || itemOffset > 0
        ? {
            ...(message.id !== undefined ? { messageId: message.id } : {}),
            textChars: sliced.textChars,
            truncated: sliced.truncated,
            ...(sliced.nextCharOffset !== undefined
              ? { nextCharOffset: sliced.nextCharOffset }
              : {}),
          }
        : {}),
      role: message.role,
      text: sliced.text,
      createdAt: message.createdAt,
    };
  });
  return consultResult({
    action: "read_thread",
    status: `Read the last ${messages.length} message(s).${usageLimitWarning}`,
    threadId: requestedThreadId,
    runtimeMode: target.runtimeMode,
    ...(pendingApprovals.length > 0 ? { pendingApprovals } : {}),
    ...(pendingUserInputs.length > 0 ? { pendingUserInputs } : {}),
    messages,
    ...usageLimitFields,
  });
});

export const handleSearchThreads = Effect.fn("WorkspaceConsult.searchThreads")(function* (
  actor: ConsultActor,
  input: WorkspaceConsultInput,
) {
  const query = input.query?.trim();
  if (!query) {
    return yield* new WorkspaceConsultInvalidInputError({
      action: input.action,
      missing: "query",
    });
  }
  const shell = yield* readConsultShell;
  const { family } = yield* resolveCaller(actor, shell.threads);
  const history = yield* ThreadHistoryQuery.ThreadHistoryQuery;
  const threads = addressableThreads(actor, shell.threads, family).toSorted((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  );
  const start = Math.max(0, Math.trunc(Number(input.cursor ?? 0)) || 0);
  const end = Math.min(threads.length, start + SEARCH_THREADS_PER_PAGE);
  const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
  const matches: Array<typeof ConsultSearchMatch.Type> = [];
  let next = start;
  while (next < end && matches.length < SEARCH_MATCHES_PER_PAGE) {
    const thread = threads[next]!;
    next += 1;
    const queryLower = query.toLowerCase();
    const aliasMatched =
      thread.title.toLowerCase().includes(queryLower) ||
      (thread.previousTitles ?? []).some((alias) => alias.toLowerCase().includes(queryLower));
    const renameIdentity = threadRenameIdentityFields(thread.previousTitles);
    const page = yield* history
      .query({
        threadId: thread.id,
        resolvedThreadIdFromInvocation: false,
        sources: ["messages"],
        order: "desc",
        pageSize: SEARCH_MATCHES_PER_THREAD,
        includeAttachments: false,
        maxTextChars: SEARCH_EXCERPT_CHARS,
        query,
      })
      .pipe(Effect.mapError(failed("searching the conversations")));
    let addedFromThread = 0;
    for (const entry of page.entries) {
      if (entry.entryType !== "message") continue;
      matches.push({
        threadId: thread.id,
        title: thread.title,
        ...renameIdentity,
        role: entry.role,
        text: entry.text,
        createdAt: entry.createdAt,
      });
      addedFromThread += 1;
    }
    if (addedFromThread === 0 && aliasMatched) {
      const aliasSummary =
        renameIdentity.previousTitles && renameIdentity.previousTitles.length > 0
          ? `Matched renamed chat "${thread.title}" (formerly: ${renameIdentity.previousTitles.join(", ")})`
          : `Matched chat title "${thread.title}"`;
      matches.push({
        threadId: thread.id,
        title: thread.title,
        ...renameIdentity,
        role: "system",
        text: aliasSummary,
        createdAt: thread.updatedAt,
      });
    }
    yield* Effect.yieldNow;
    if (DateTime.toEpochMillis(yield* DateTime.now) - startedAt > SEARCH_BUDGET_MS) break;
  }
  return consultResult({
    action: "search_threads",
    status: `Searched ${next - start} of ${threads.length - start} remaining conversation(s).`,
    matches,
    ...(next < threads.length ? { nextCursor: String(next) } : {}),
  });
});
