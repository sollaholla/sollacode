import type { RuntimeMode } from "@t3tools/contracts";

import type { OrchestratorWorld, ThreadSnapshot } from "../events";
import {
  describeCandidate,
  describeProjectReference,
  resolveProjectReference,
  resolveThreadReference,
  type ProjectReference,
} from "@t3tools/shared/threadRouting";
import {
  compactTerminals,
  terminalsForThread,
  type OrchestratorTerminalRecord,
} from "../terminals";
import {
  OrchestratorToolError,
  type OrchestratorToolContext,
  type SpokenThreadSummary,
  type ToolResult,
} from "./types";

// ── Permissions ──────────────────────────────────────────────────

/**
 * How permissive each access mode is. Used to detect a *raise*, which is
 * confirmed unconditionally — handing an agent broader filesystem and command
 * access is not something a misheard sentence should be able to do, even for a
 * user who turned confirmations off for everything else.
 */
const RUNTIME_MODE_PERMISSIVENESS: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

export function raisesPermissions(from: string, to: RuntimeMode): boolean {
  const before = RUNTIME_MODE_PERMISSIVENESS[from as RuntimeMode];
  // An unrecognised current mode is treated as the most restrictive, so the
  // change is confirmed rather than waved through.
  return RUNTIME_MODE_PERMISSIVENESS[to] > (before ?? 0);
}

// ── Thread summaries & ages ──────────────────────────────────────

/**
 * How long ago something happened, in words a voice can use.
 *
 * Deliberately coarse: "about 3 hours ago" is what the user wants to hear, and
 * a precise duration read aloud is noise. Returns null for a timestamp that
 * cannot be parsed, so a malformed value is omitted rather than announced as
 * "NaN minutes ago".
 */
export function describeAge(iso: string, now: number): string | undefined {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return undefined;
  const seconds = Math.round((now - at) / 1_000);
  // Clock skew between the client and the environment can put a fresh failure
  // slightly in the future; "just now" is the honest reading of that.
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `about ${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `about ${days} day${days === 1 ? "" : "s"} ago`;
}

/** Both age fields or neither, so a bad timestamp is omitted rather than voiced. */
function describeFailureAge(
  errorAt: string | null,
  now: number,
): { errorAt?: string; errorAge?: string } {
  if (errorAt === null) return {};
  const age = describeAge(errorAt, now);
  return age === undefined ? {} : { errorAt, errorAge: age };
}

/** The parent of a side chat, when it is still present in the world. */
function findThreadById(
  world: OrchestratorWorld,
  environmentId: string,
  threadId: string,
): ThreadSnapshot | undefined {
  for (const snapshot of world.values()) {
    if (snapshot.environmentId === environmentId && snapshot.threadId === threadId) return snapshot;
  }
  return undefined;
}

export function summarize(
  snapshot: ThreadSnapshot,
  now: number = Date.now(),
  world?: OrchestratorWorld,
  terminals: ReadonlyArray<OrchestratorTerminalRecord> = [],
): SpokenThreadSummary {
  const parent =
    snapshot.isSideChat && snapshot.sideChatParentThreadId !== null && world !== undefined
      ? findThreadById(world, snapshot.environmentId, snapshot.sideChatParentThreadId)
      : undefined;
  return {
    threadId: snapshot.threadId,
    title: snapshot.title,
    // Settled outranks a stale error, but not live work or an unreachable host —
    // both of those are facts about right now, where "settled" is a note the
    // user left. A thread marked finished that still carried a provider error
    // used to read as "error" here while the sidebar showed it settled.
    status: snapshot.environmentUnreachable
      ? "unreachable"
      : snapshot.isWorking
        ? "working"
        : snapshot.settled
          ? "settled"
          : snapshot.hasError
            ? "error"
            : "idle",
    // Reported alongside the status, not folded into it: a settled thread that
    // errored is still a thread that errored, and the error fields below stay
    // present so nothing is hidden by the label.
    settled: snapshot.settled,
    waitingOn: snapshot.waitingOn,
    isWorking: snapshot.isWorking,
    model: snapshot.model,
    provider: snapshot.provider,
    accessMode: snapshot.accessMode,
    interactionMode: snapshot.interactionMode,
    effort: snapshot.effort,
    project: snapshot.projectName.length > 0 ? snapshot.projectName : snapshot.workspaceName,
    // Spread rather than set to null: an absent key reads to the model as "no
    // failure", where an explicit null invites it to narrate one.
    ...(snapshot.lastError === null ? {} : { error: snapshot.lastError }),
    ...(snapshot.failureKind === null ? {} : { failureKind: snapshot.failureKind }),
    isSideChat: snapshot.isSideChat,
    // Only when the parent is actually in the world: naming a thread the user
    // cannot open is worse than saying nothing about it.
    ...(parent === undefined ? {} : { sideChatOf: parent.title }),
    ...(snapshot.backgroundAgentName === null
      ? {}
      : { backgroundAgent: snapshot.backgroundAgentName }),
    ...describeFailureAge(snapshot.errorAt, now),
    terminals: compactTerminals(terminalsForThread(terminals, snapshot)),
  };
}

// ── Target & project resolution ──────────────────────────────────

/**
 * Either the thread the user meant, or the question to ask them.
 *
 * Routing is the step most likely to go wrong, but asking about *every* message
 * was worse than the problem — so the ask is now reserved for the case where
 * the name genuinely fits more than one thread. Everything else resolves and
 * proceeds.
 */
export type TargetResolution =
  | { readonly ok: true; readonly thread: ThreadSnapshot; readonly confident: boolean }
  | { readonly ok: false; readonly result: ToolResult };

export function resolveTarget(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
  action: string,
): TargetResolution {
  // `threadId` is still accepted: the model has seen it in earlier sessions and
  // ids resolve through the same path anyway.
  const raw = args.thread ?? args.threadId ?? args.title;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new OrchestratorToolError(
      "Which thread? Pass the name the user used, or an id from list_threads.",
    );
  }
  const query = raw.trim();
  const projectHint = typeof args.project === "string" ? args.project.trim() : undefined;

  const resolution = resolveThreadReference(
    context.world,
    query,
    projectHint !== undefined && projectHint.length > 0 ? { projectHint } : {},
  );

  if (resolution.kind === "resolved") {
    return { ok: true, thread: resolution.thread, confident: resolution.confident };
  }

  if (resolution.kind === "ambiguous") {
    const options = resolution.candidates.map((thread) => ({
      threadId: thread.threadId,
      title: thread.title,
      project: thread.projectName,
      status: thread.isWorking ? "working" : "idle",
      describe: describeCandidate(thread),
    }));
    return {
      ok: false,
      result: {
        value: {
          ok: false,
          ambiguous: true,
          heard: query,
          candidates: options,
          say: `"${query}" matches ${options.length} threads: ${options.map((option) => option.describe).join("; ")}. Ask the user which one they mean, using what tells them apart — the project, or what each is doing. Then call again with that thread.`,
        },
        outcome: "needs-confirmation",
        detail: `"${query}" matched ${options.length} threads`,
      },
    };
  }

  const suggestions = resolution.suggestions.map((thread) => describeCandidate(thread));
  return {
    ok: false,
    result: {
      value: {
        ok: false,
        notFound: true,
        heard: query,
        suggestions,
        say:
          suggestions.length > 0
            ? `Nothing is open called "${query}". The closest are: ${suggestions.join("; ")}. Ask the user whether they meant one of those; do not ${action} anything until they say.`
            : `Nothing is open called "${query}". Tell the user that, and offer to list what is open.`,
      },
      outcome: "error",
      detail: `no thread matching "${query}"`,
    },
  };
}

export type ProjectChoice =
  | { readonly ok: true; readonly project: ProjectReference }
  | { readonly ok: false; readonly result: ToolResult };

/**
 * Picks the project a call is about.
 *
 * With one project there is nothing to ask about, so it never asks — that kind
 * of question, with exactly one possible answer, is the friction the user
 * objected to. With several and none named, it asks, because that genuinely is
 * underdetermined.
 */
export function chooseProject(
  projects: ReadonlyArray<ProjectReference>,
  requested: unknown,
): ProjectChoice {
  const name = typeof requested === "string" ? requested.trim() : "";
  const labels = projects.map((entry) => describeProjectReference(entry, projects));
  if (name.length === 0) {
    const only = projects[0];
    if (projects.length === 1 && only !== undefined) return { ok: true, project: only };
    return {
      ok: false,
      result: {
        value: {
          ok: false,
          needsProject: true,
          projects: labels,
          say: `Ask which project they mean: ${labels.join(", ")}.`,
        },
        outcome: "needs-confirmation",
        detail: "project not specified",
      },
    };
  }

  const resolution = resolveProjectReference(projects, name);
  if (resolution.kind === "resolved") return { ok: true, project: resolution.project };
  if (resolution.kind === "ambiguous") {
    return {
      ok: false,
      result: {
        value: {
          ok: false,
          needsProject: true,
          projects: resolution.candidates.map((entry) => describeProjectReference(entry, projects)),
          say: `"${name}" matches more than one project. Ask which: ${resolution.candidates.map((entry) => describeProjectReference(entry, projects)).join(", ")}.`,
        },
        outcome: "needs-confirmation",
        detail: `"${name}" matched several projects`,
      },
    };
  }
  return {
    ok: false,
    result: {
      value: {
        ok: false,
        notFound: true,
        suggestions: resolution.suggestions.map((entry) =>
          describeProjectReference(entry, projects),
        ),
        say: `There is no project called "${name}". Say what does exist and ask which they meant.`,
      },
      outcome: "error",
      detail: `no project matching "${name}"`,
    },
  };
}

// ── Argument validation ──────────────────────────────────────────

/**
 * Titles are what the user sees in the sidebar, and they come from speech — so
 * a stray newline or a whole dictated paragraph must not become one.
 */
const MAX_THREAD_TITLE_LENGTH = 80;

export function readTitle(value: unknown): string {
  if (typeof value !== "string") {
    throw new OrchestratorToolError("A new title is required.");
  }
  const title = value.replace(/\s+/g, " ").trim();
  if (title.length === 0) {
    throw new OrchestratorToolError("A thread title cannot be empty.");
  }
  if (title.length > MAX_THREAD_TITLE_LENGTH) {
    throw new OrchestratorToolError(
      `That title is ${title.length} characters; keep it under ${MAX_THREAD_TITLE_LENGTH}.`,
    );
  }
  return title;
}

export function readOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new OrchestratorToolError(`${field} must be a non-empty string.`);
  }
  return value.trim();
}

/** Parses a closed set, reporting the whole set rather than just "invalid". */
export function readEnum<T extends string>(
  value: unknown,
  allowed: ReadonlyArray<T>,
  field: string,
): T | undefined {
  const raw = readOptionalString(value, field);
  if (raw === undefined) return undefined;
  const match = allowed.find((candidate) => candidate === raw);
  if (match === undefined) {
    throw new OrchestratorToolError(
      `${field} must be one of: ${allowed.join(", ")}. Got "${raw}".`,
    );
  }
  return match;
}
