import { makeRemoteThreadId, parseRemoteThreadId } from "@t3tools/shared/relayedEnvironments";
import {
  type EnvironmentId,
  type RelayedEnvironmentSource,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ServerEnvironment } from "../../../environment/ServerEnvironment.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import { RelayedEnvironments } from "../../../relay/RelayedEnvironments.ts";
import { resolveOwningVmAgent } from "../../../vm/owningAgent.ts";
import { handleAsk } from "./askAction.ts";
import {
  handleRespondApproval,
  handleRespondUserInput,
  handleSetRuntimeMode,
} from "./controlActions.ts";
import {
  ANOTHER_CHAT_LABEL,
  COMPUTER_CALL_TIMEOUT_MS,
  COMPUTER_LIST_TIMEOUT_MS,
  type ConsultActor,
  type ConsultAskLog,
  type ConsultCaller,
  type ConsultDirectReplyRegistry,
  type ConsultWaitRegistry,
  DEFAULT_WAIT_MS,
  DELEGATION_WORKER_THREAD_PREFIX,
  failed,
  MAX_WAIT_MS,
  processConsultDirectReplies,
  processConsultWaits,
  readLocalUpstream,
  senderLabelOf,
} from "./context.ts";
import {
  handleListProjects,
  handleListThreads,
  handleReadThread,
  handleSearchThreads,
} from "./readActions.ts";
import { callConnectedComputer } from "./remoteClient.ts";
import {
  type RemoteConsultCaller,
  type RemoteConsultRequest,
  WorkspaceConsultFailedError,
  WorkspaceConsultNotFoundError,
  WorkspaceConsultRefusedError,
  type WorkspaceConsultError,
  type WorkspaceConsultInput,
  type WorkspaceConsultResult,
} from "./types.ts";

const runConsult = Effect.fn("WorkspaceConsult.run")(function* (
  actor: ConsultActor,
  input: WorkspaceConsultInput,
  askLog: ConsultAskLog,
  waits: ConsultWaitRegistry,
  directReplies: ConsultDirectReplyRegistry = processConsultDirectReplies,
) {
  switch (input.action) {
    case "list_projects":
      return yield* handleListProjects();
    case "list_threads":
      return yield* handleListThreads(actor, input);
    case "read_thread":
      return yield* handleReadThread(actor, input);
    case "search_threads":
      return yield* handleSearchThreads(actor, input);
    case "ask":
      return yield* handleAsk(actor, input, askLog, waits, directReplies);
    case "set_runtime_mode":
      return yield* handleSetRuntimeMode(actor, input);
    case "respond_approval":
      return yield* handleRespondApproval(actor, input);
    case "respond_user_input":
      return yield* handleRespondUserInput(actor, input);
  }
});

/** Calls one connected computer as the chat behind `invocation`. */
const callComputerAs = Effect.fn("WorkspaceConsult.callComputerAs")(function* (
  callerThreadId: ThreadId,
  callerEnvironmentId: EnvironmentId,
  managesAgents: boolean,
  source: RelayedEnvironmentSource,
  input: WorkspaceConsultInput,
  timeoutMs: number,
  waits: ConsultWaitRegistry,
) {
  const environment = yield* ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  const { environmentId: _here, ...rest } = input;
  const base: RemoteConsultCaller = {
    environmentId: callerEnvironmentId,
    computer: descriptor.label,
    threadId: callerThreadId,
    label: ANOTHER_CHAT_LABEL,
    upstreamDepth: 0,
    waitingThreadIds: [],
    delegated: false,
    managesAgents,
  };
  // Only questions and thread-control actions need caller identity and access ceiling.
  const needsCallerIdentity =
    input.action === "ask" ||
    input.action === "set_runtime_mode" ||
    input.action === "respond_approval" ||
    input.action === "respond_user_input";
  if (!needsCallerIdentity) {
    return yield* callConnectedComputer(source, { input: rest, caller: base }, timeoutMs);
  }
  const projection = yield* ProjectionSnapshotQuery;
  const store = yield* VmAgentStore;
  const thread = yield* projection
    .getThreadShellById(callerThreadId)
    .pipe(Effect.mapError(failed("reading the calling chat")));
  const agent = yield* resolveOwningVmAgent({
    threadId: callerThreadId,
    getAgentByThreadId: store.getByThreadId,
    getThreadShellById: projection.getThreadShellById,
  }).pipe(Effect.mapError(failed("resolving the calling chat")));
  const upstream = yield* readLocalUpstream(callerThreadId, waits);
  const callerThreadShell = Option.getOrUndefined(thread);
  const caller: RemoteConsultCaller = {
    ...base,
    label: senderLabelOf(callerThreadId, callerThreadShell, Option.getOrUndefined(agent)?.name),
    upstreamDepth: upstream.depth,
    waitingThreadIds: [...upstream.chats].flatMap((id) => {
      const remote = parseRemoteThreadId(id);
      return remote?.environmentId === source.environmentId ? [remote.threadId] : [];
    }),
    delegated: upstream.delegated || callerThreadId.startsWith(DELEGATION_WORKER_THREAD_PREFIX),
    runtimeMode: callerThreadShell?.runtimeMode ?? "approval-required",
    interactionMode: callerThreadShell?.interactionMode ?? "default",
  };
  return yield* callConnectedComputer(source, { input: rest, caller }, timeoutMs);
});

const located = (source: RelayedEnvironmentSource) => ({
  environmentId: source.environmentId,
  computer: source.label,
});

/** Time for one `ask` on another computer: its own wait, plus the network around it. */
const callTimeoutFor = (input: WorkspaceConsultInput): number =>
  input.action === "ask"
    ? Math.min(MAX_WAIT_MS, Math.max(0, Math.trunc(input.waitMs ?? DEFAULT_WAIT_MS))) +
      COMPUTER_CALL_TIMEOUT_MS
    : COMPUTER_CALL_TIMEOUT_MS;

const failureDetail = (error: WorkspaceConsultError): string => error.message;

/** A search across computers remembers where each one got to, under this key for here. */
const HERE_CURSOR = "here";
const SearchCursor = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeSearchCursorOption = Schema.decodeUnknownOption(SearchCursor);
const decodeSearchCursor = (cursor: string) => Option.getOrNull(decodeSearchCursorOption(cursor));
const encodeSearchCursor = Schema.encodeSync(SearchCursor);

/**
 * A thread or project is reached the same way wherever it lives: lists and
 * searches cover every connected computer, and a thread or project not found
 * here is looked for on them.
 */
export const consultAs = Effect.fn("WorkspaceConsult.as")(function* (
  invocation: ConsultCaller,
  input: WorkspaceConsultInput,
  askLog: ConsultAskLog,
  waits: ConsultWaitRegistry = processConsultWaits,
  directReplies: ConsultDirectReplyRegistry = processConsultDirectReplies,
) {
  const relays = yield* RelayedEnvironments;
  const { managesAgents } = invocation;
  const callComputer = (
    source: RelayedEnvironmentSource,
    call: WorkspaceConsultInput,
    timeoutMs: number,
  ) =>
    callComputerAs(
      invocation.threadId,
      invocation.environmentId,
      managesAgents,
      source,
      call,
      timeoutMs,
      waits,
    );
  const tagged = (source: RelayedEnvironmentSource, result: WorkspaceConsultResult) => ({
    ...result,
    ...(result.threadId === undefined ? {} : located(source)),
    ...(result.threads === undefined
      ? {}
      : { threads: result.threads.map((thread) => ({ ...thread, ...located(source) })) }),
    ...(result.matches === undefined
      ? {}
      : { matches: result.matches.map((match) => ({ ...match, ...located(source) })) }),
    ...(result.projects === undefined
      ? {}
      : { projects: result.projects.map((project) => ({ ...project, ...located(source) })) }),
  });

  // Named another computer: that one answers.
  if (input.environmentId !== undefined && input.environmentId !== invocation.environmentId) {
    const source = yield* relays.get(input.environmentId);
    if (Option.isNone(source)) {
      return yield* new WorkspaceConsultNotFoundError({
        kind: "connected computer",
        id: input.environmentId,
      });
    }
    const result = yield* callComputer(source.value, input, callTimeoutFor(input));
    return tagged(source.value, {
      ...result,
      ...(result.threads === undefined && result.projects === undefined
        ? {}
        : { computers: [{ ...located(source.value), reachable: true }] }),
    });
  }

  const actor: ConsultActor = {
    kind: "local",
    threadId: invocation.threadId,
    managesAgents,
    ...(invocation.readsEverything === true ? { readsEverything: true } : {}),
  };
  // Named this one: nothing else is consulted.
  if (input.environmentId !== undefined) {
    return yield* runConsult(actor, input, askLog, waits, directReplies);
  }

  if (input.action === "search_threads") {
    const { cursor, ...search } = input;
    const resuming = cursor === undefined ? null : decodeSearchCursor(cursor);
    const part = (key: string) =>
      resuming === null || resuming[key] === undefined
        ? search
        : { ...search, cursor: resuming[key] };
    const wanted = (key: string) => resuming === null || resuming[key] !== undefined;
    const here: WorkspaceConsultResult = wanted(HERE_CURSOR)
      ? yield* runConsult(actor, part(HERE_CURSOR), askLog, waits)
      : { action: "search_threads", status: "", matches: [] };
    const sources = (yield* relays.sources).filter((source) => wanted(source.environmentId));
    const answers = yield* Effect.forEach(
      sources,
      (source) =>
        callComputer(source, part(source.environmentId), COMPUTER_LIST_TIMEOUT_MS).pipe(
          Effect.map((result) => ({ source, result: tagged(source, result) })),
          Effect.catch(() => Effect.succeed({ source, result: null })),
        ),
      { concurrency: "unbounded" },
    );
    const remaining = {
      ...(here.nextCursor === undefined ? {} : { [HERE_CURSOR]: here.nextCursor }),
      ...Object.fromEntries(
        answers.flatMap(({ source, result }) =>
          result?.nextCursor === undefined ? [] : [[source.environmentId, result.nextCursor]],
        ),
      ),
    };
    const unreachable = answers.flatMap(({ source, result }) =>
      result === null ? [source.label] : [],
    );
    const merged: WorkspaceConsultResult = {
      action: "search_threads",
      status: [
        here.status,
        ...answers.flatMap(({ source, result }) =>
          result === null ? [] : [`${source.label}: ${result.status}`],
        ),
        ...(unreachable.length > 0 ? [`Could not reach ${unreachable.join(", ")}.`] : []),
      ]
        .filter((line) => line.length > 0)
        .join(" "),
      matches: [...(here.matches ?? []), ...answers.flatMap(({ result }) => result?.matches ?? [])],
      ...(Object.keys(remaining).length > 0 ? { nextCursor: encodeSearchCursor(remaining) } : {}),
    };
    return merged;
  }

  if (input.action === "list_threads" || input.action === "list_projects") {
    const here = yield* runConsult(actor, input, askLog, waits);
    const sources = yield* relays.sources;
    if (sources.length === 0) return here;
    const answers = yield* Effect.forEach(
      sources,
      (source) =>
        callComputer(source, input, COMPUTER_LIST_TIMEOUT_MS).pipe(
          Effect.map((result) => ({ source, result: tagged(source, result), error: null })),
          Effect.catch((error) =>
            Effect.succeed({ source, result: null, error: failureDetail(error) }),
          ),
        ),
      { concurrency: "unbounded" },
    );
    const reachedSummary = answers.flatMap(({ source, result }) => {
      if (result === null) return [];
      const count = result.threads?.length ?? result.projects?.length ?? 0;
      const pausedCount =
        result.threads?.filter((thread) => thread.pausedOnUsageLimit === true).length ?? 0;
      return [
        pausedCount > 0
          ? `${count} on ${source.label} (${pausedCount} paused on a usage limit)`
          : `${count} on ${source.label}`,
      ];
    });
    const unreachable = answers.flatMap(({ source, error }) =>
      error === null ? [] : [source.label],
    );
    return {
      ...here,
      status: [
        here.status,
        ...(reachedSummary.length > 0
          ? [`Connected computers: ${reachedSummary.join(", ")}.`]
          : []),
        ...(unreachable.length > 0 ? [`Could not reach ${unreachable.join(", ")}.`] : []),
      ].join(" "),
      computers: answers.map(({ source, error }) => ({
        ...located(source),
        reachable: error === null,
        ...(error === null ? {} : { detail: error }),
      })),
      ...(input.action === "list_threads"
        ? {
            threads: [
              ...(here.threads ?? []),
              ...answers.flatMap(({ result }) => result?.threads ?? []),
            ],
          }
        : {
            projects: [
              ...(here.projects ?? []),
              ...answers.flatMap(({ result }) => result?.projects ?? []),
            ],
          }),
    };
  }

  return yield* runConsult(actor, input, askLog, waits, directReplies).pipe(
    Effect.catchTag("WorkspaceConsultNotFoundError", (notFound) =>
      Effect.gen(function* () {
        // Not here, so nothing was sent: safe to try the connected computers.
        const unreachable: Array<string> = [];
        for (const source of yield* relays.sources) {
          const answer = yield* callComputer(source, input, callTimeoutFor(input)).pipe(
            Effect.map((result) => tagged(source, result)),
            Effect.map(Option.some),
            Effect.catchTags({
              WorkspaceConsultNotFoundError: () => Effect.succeed(Option.none()),
              WorkspaceConsultFailedError: () => {
                unreachable.push(source.label);
                return Effect.succeed(Option.none());
              },
            }),
          );
          if (Option.isSome(answer)) return answer.value;
        }
        if (unreachable.length > 0) {
          return yield* new WorkspaceConsultFailedError({
            operation: `looking for ${notFound.id}`,
            detail: `it is not on this computer, and ${unreachable.join(", ")} could not be reached`,
          });
        }
        return yield* notFound;
      }),
    ),
  );
});

/**
 * Handles a call from a chat on another computer, under every limit a chat here
 * has. It only ever answers from this computer, so a call goes one hop.
 */
export const handleRemoteConsult = Effect.fn("WorkspaceConsult.handleRemote")(function* (
  request: RemoteConsultRequest,
  askLog: ConsultAskLog,
  waits: ConsultWaitRegistry = processConsultWaits,
  directReplies: ConsultDirectReplyRegistry = processConsultDirectReplies,
) {
  const environment = yield* ServerEnvironment;
  const { caller, input } = request;
  if (caller.environmentId === (yield* environment.getEnvironmentId)) {
    return yield* new WorkspaceConsultRefusedError({
      reason: "That connection leads back to the same computer.",
    });
  }
  const { environmentId: _here, ...local } = input;
  return yield* runConsult(
    {
      kind: "remote",
      managesAgents: caller.managesAgents === true,
      threadId: makeRemoteThreadId(caller.environmentId, caller.threadId),
      senderThreadId: makeRemoteThreadId(
        caller.environmentId,
        caller.threadId,
        caller.upstreamDepth,
      ),
      label: `${caller.label.trim() || ANOTHER_CHAT_LABEL} (${caller.computer})`,
      upstream: {
        chats: new Set(caller.waitingThreadIds),
        senders: new Set(caller.waitingThreadIds),
        depth: caller.upstreamDepth,
        delegated: caller.delegated,
      },
      runtimeMode: caller.runtimeMode,
      interactionMode: caller.interactionMode,
    },
    local,
    askLog,
    waits,
    directReplies,
  );
});
