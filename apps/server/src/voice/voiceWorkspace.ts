/**
 * The person's workspace as a live voice reaches it: chats, projects and tickets
 * found by the name they were called out loud, and boards short enough to speak
 * from. Shared by what a voice looks up and what it does.
 */
import {
  type EnvironmentId,
  type ProjectId,
  ThreadId,
  type VibeBoardSummary,
  type VibeItem,
} from "@t3tools/contracts";
import {
  resolveProjectReference,
  resolveThreadReference,
  type NamedThread,
} from "@t3tools/shared/threadRouting";
import {
  describeVibeMergeGroup,
  describeVibeStuckWait,
  describeVibeWaitTarget,
  findVibeStuckWaits,
  isVibeContained,
  isVibeMergeHeld,
  isVibeWaitingForMergeGroup,
  type VibeStuckWait,
} from "@t3tools/shared/vibe";
import { describeVibeAttention } from "@t3tools/shared/vibeAttention";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { type ConsultAskLog, consultAs } from "../mcp/toolkits/consult/handlers.ts";
import type {
  WorkspaceConsultInput,
  WorkspaceConsultResult,
} from "../mcp/toolkits/consult/types.ts";
import { describeMergeAfter } from "../vibe/mergeWaits.ts";
import { VibeBoards } from "../vibe/VibeBoards.ts";
import { formatUtcMinute } from "../vibe/waits.ts";

const MAX_LISTED_TICKETS = 40;
const MAX_LISTED_DONE = 8;
const MAX_CANDIDATES = 5;

/** Why a voice can't do or read something, in words it can pass on. */
export class VoiceRefusedError extends Schema.TaggedErrorClass<VoiceRefusedError>()(
  "VoiceRefusedError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}
export const refuse = (reason: string) => Effect.fail(new VoiceRefusedError({ reason }));

type ChatRow = NonNullable<WorkspaceConsultResult["threads"]>[number];
type ProjectRow = NonNullable<WorkspaceConsultResult["projects"]>[number];

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

const chatLabel = (chat: ChatRow) =>
  [
    `"${chat.title}"`,
    ...(chat.projectTitle && chat.projectTitle !== chat.title ? [`in ${chat.projectTitle}`] : []),
    ...(chat.computer ? [`on ${chat.computer}`] : []),
    chat.isWorking ? "working" : "idle",
  ].join(", ");

const byNewest = (left: ChatRow, right: ChatRow) =>
  (right.lastActivityAt ?? "").localeCompare(left.lastActivityAt ?? "");

/** What keeps a ticket from going on, or null when nothing does. */
export function ticketWaitsFor(item: VibeItem, stuck?: VibeStuckWait): string | null {
  if (item.openQuestions?.some((question) => question.askedAfterReviewRound === undefined))
    return "an answer from the person";
  if (item.attention !== null) return describeVibeAttention(item.attention, item).sentence;
  if (item.wait?.state === "waiting" && item.wait.target.kind !== "item") {
    const { target, sentence } = item.wait;
    return clip(
      [describeVibeWaitTarget(target, formatUtcMinute), ...(sentence ? [sentence] : [])].join(": "),
      200,
    );
  }
  if (item.mergeWait?.state === "waiting") return `"${item.mergeWait.targetItemTitle}" to merge`;
  if (item.mergeAfter && (item.status === "ready-to-release" || isVibeContained(item))) {
    // The hold is over, so what keeps it is the ticket that holds the board.
    const behind = stuck && stuck.itemId !== item.itemId && !isVibeMergeHeld(item);
    return clip(
      behind ? describeVibeStuckWait(item, stuck) : describeMergeAfter(item, item.mergeAfter),
      200,
    );
  }
  if (isVibeWaitingForMergeGroup(item)) return clip(describeVibeMergeGroup(item), 200);
  if (item.resourceWait?.state === "waiting")
    return `${item.resourceWait.resource}, number ${item.resourceWait.position} in line`;
  if (item.computerWait) return "this computer to have time to check it, then it goes on by itself";
  return item.spaceWait === undefined ? null : "free disk space";
}

const ticketRow = (item: VibeItem, stuck?: VibeStuckWait) => {
  const waitsFor = ticketWaitsFor(item, stuck);
  return {
    title: item.title,
    stage: item.status,
    ...(waitsFor === null ? {} : { waitsFor }),
  };
};

const boardState = ({ status, snoozedUntil, counts, activeTitles }: VibeBoardSummary) => ({
  status,
  ...(snoozedUntil ? { snoozedUntil } : {}),
  tickets: counts,
  workingOn: activeTitles.slice(0, MAX_CANDIDATES),
});

export type VoiceWorkspace = Effect.Success<typeof makeVoiceWorkspace>;

export const makeVoiceWorkspace = Effect.gen(function* () {
  const environment = yield* ServerEnvironment;
  const boards = yield* VibeBoards;
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof consultAs>>>();
  const askLog: ConsultAskLog = new Map();

  /**
   * One consult call as the chat a voice speaks for. `reads` widens what it can
   * see to that chat itself and the orchestrator's, and is never set to send.
   */
  const consult = Effect.fn("voice.consult")(function* (
    speaksFor: ThreadId,
    input: WorkspaceConsultInput,
    { reads }: { readonly reads: boolean },
  ) {
    return yield* consultAs(
      {
        threadId: speaksFor,
        environmentId: yield* environment.getEnvironmentId,
        managesAgents: false,
        ...(reads ? { readsEverything: true } : {}),
      },
      input,
      askLog,
    ).pipe(Effect.provideContext(context));
  });

  /** The chat the person means. Several that fit are listed back, unless `newest` settles it. */
  const findChat = Effect.fn("voice.findChat")(function* (
    speaksFor: ThreadId,
    name: string,
    options: { readonly newest?: boolean } = {},
  ) {
    const { threads = [] } = yield* consult(speaksFor, { action: "list_threads" }, { reads: true });
    const world = new Map<string, NamedThread & { readonly chat: ChatRow }>(
      threads.map((chat) => [
        `${chat.environmentId ?? ""}:${chat.threadId}`,
        {
          threadId: chat.threadId,
          title: chat.title,
          projectName: chat.projectTitle ?? "",
          workspaceName: "",
          chat,
        },
      ]),
    );
    const found = resolveThreadReference(world, name);
    if (found.kind === "resolved" && (found.confident || options.newest === true))
      return found.thread.chat;
    const fits = (
      found.kind === "ambiguous"
        ? found.candidates
        : found.kind === "resolved"
          ? [found.thread]
          : found.suggestions
    )
      .map(({ chat }) => chat)
      .toSorted(byNewest);
    const [first] = fits;
    if (found.kind === "ambiguous" && options.newest === true && first !== undefined) return first;
    const listed = fits.slice(0, MAX_CANDIDATES).map(chatLabel).join("; ");
    return yield* refuse(
      found.kind === "not-found"
        ? `No chat is called "${name}".${listed ? ` The closest are: ${listed}.` : ""}`
        : `"${name}" could be: ${listed}. Ask the person which one they mean.`,
    );
  });

  const listProjects = Effect.fn("voice.listProjects")(function* (speaksFor: ThreadId) {
    const { projects = [] } = yield* consult(
      speaksFor,
      { action: "list_projects" },
      { reads: true },
    );
    return projects;
  });

  /** The project the person means, on this computer or a connected one. */
  const findProject = Effect.fn("voice.findProject")(function* (speaksFor: ThreadId, name: string) {
    const projects = yield* listProjects(speaksFor);
    const found = resolveProjectReference(
      projects.map((project) => ({
        projectId: project.projectId,
        environmentId: project.environmentId ?? "",
        environmentName: project.computer ?? "",
        name: project.title,
        workspaceName: project.workspaceRoot.split(/[\\/]/u).at(-1) ?? "",
      })),
      name,
    );
    if (found.kind === "resolved") {
      const project = projects.find(
        (row) =>
          row.projectId === found.project.projectId &&
          (row.environmentId ?? "") === found.project.environmentId,
      );
      if (project !== undefined) return project;
    }
    const close =
      found.kind === "ambiguous"
        ? found.candidates
        : found.kind === "not-found"
          ? found.suggestions
          : [];
    const listed = close
      .slice(0, MAX_CANDIDATES)
      .map(
        (project) =>
          `"${project.name}"${project.environmentName ? ` on ${project.environmentName}` : ""}`,
      )
      .join("; ");
    return yield* refuse(
      found.kind === "ambiguous"
        ? `"${name}" could be: ${listed}. Ask the person which one they mean.`
        : `No project is called "${name}".${listed ? ` The closest are: ${listed}.` : ""}`,
    );
  });

  /** A project whose Vibe board this computer runs. */
  const findBoardProject = Effect.fn("voice.findBoardProject")(function* (
    speaksFor: ThreadId,
    name: string,
  ) {
    const project = yield* findProject(speaksFor, name);
    if (project.environmentId !== undefined)
      return yield* refuse(
        `"${project.title}" is on ${project.computer ?? "another computer"}, and its board can only be reached from there.`,
      );
    return project;
  });

  /** Projects by name or computer, with the state of the boards this computer runs. */
  const describeProjects = Effect.fn("voice.describeProjects")(function* (
    speaksFor: ThreadId,
    query: string | undefined,
  ) {
    const needle = query?.toLowerCase();
    const [projects, overview] = yield* Effect.all(
      [listProjects(speaksFor), Effect.option(boards.overview)],
      { concurrency: "unbounded" },
    );
    const states = new Map<ProjectId, VibeBoardSummary>(
      overview._tag === "Some"
        ? overview.value.boards.map((board) => [board.projectId, board])
        : [],
    );
    const describe = (project: ProjectRow) => {
      const board = project.environmentId === undefined ? states.get(project.projectId) : undefined;
      return {
        name: project.title,
        ...(project.computer === undefined ? {} : { computer: project.computer }),
        chats: project.threadCount,
        ...(board === undefined ? {} : { board: boardState(board) }),
      };
    };
    return {
      projects: projects
        .filter(
          (project) =>
            needle === undefined ||
            [project.title, project.computer].some((text) => text?.toLowerCase().includes(needle)),
        )
        .map(describe),
    };
  });

  /** One board, or one ticket on it in full. */
  const readBoard = Effect.fn("voice.readBoard")(function* (
    speaksFor: ThreadId,
    projectName: string,
    ticket: string | undefined,
  ) {
    const project = yield* findBoardProject(speaksFor, projectName);
    const { board, items, blockerWait } = yield* boards.snapshot(project.projectId);
    const stuckWaits = findVibeStuckWaits({
      items,
      boardStatus: board.status,
      autoDequeue: board.autoDequeue !== false,
      blockerWait,
      nowMs: yield* Clock.currentTimeMillis,
    });
    const row = (item: VibeItem) => ticketRow(item, stuckWaits.get(item.itemId));
    if (ticket !== undefined) {
      const found = resolveThreadReference(
        new Map(
          items.map((item) => [
            item.itemId,
            { threadId: item.itemId, title: item.title, projectName: "", workspaceName: "", item },
          ]),
        ),
        ticket,
      );
      if (found.kind !== "resolved") {
        const close = found.kind === "ambiguous" ? found.candidates : found.suggestions;
        return {
          project: project.title,
          problem:
            found.kind === "ambiguous"
              ? `Several tickets fit "${ticket}".`
              : `No ticket is called "${ticket}".`,
          closest: close.slice(0, MAX_CANDIDATES).map(({ item }) => row(item)),
        };
      }
      const { item, notes } = yield* boards.itemDetail(found.thread.item.itemId);
      return {
        project: project.title,
        ...row(item),
        description: clip(item.description, 1_500),
        ...(item.submittedSummary === null ? {} : { summary: clip(item.submittedSummary, 1_000) }),
        reviewRounds: item.reviewRound,
        latestNotes: notes
          .slice(-6)
          .map((note) => ({ at: note.createdAt, text: clip(note.text, 400) })),
      };
    }
    const open = items.filter((item) => item.status !== "done");
    const done = items
      .filter((item) => item.status === "done")
      .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    return {
      project: project.title,
      status: board.status,
      ...(board.snoozedUntil ? { snoozedUntil: board.snoozedUntil } : {}),
      openTickets: open.length,
      doneTickets: done.length,
      tickets: open.slice(0, MAX_LISTED_TICKETS).map(row),
      latestDone: done.slice(0, MAX_LISTED_DONE).map((item) => item.title),
    };
  });

  return { consult, findChat, findProject, findBoardProject, describeProjects, readBoard };
});

/** Where a chat found by name is, for calls that take both. */
export const located = (chat: ChatRow | ProjectRow): { readonly environmentId?: EnvironmentId } =>
  chat.environmentId === undefined ? {} : { environmentId: chat.environmentId };
