import { ORCHESTRATOR_THREAD_ID, type OrchestratorVoiceProvider } from "@t3tools/contracts";
import { isVoiceRequestMessageId } from "@t3tools/shared/orchestratorIds";

import { entriesSinceLastBoundary } from "../conversationBoundary";
import type { ProposedPlanInput } from "../proposedPlan";
import type { RecentConversationEntry } from "../realtimeProtocol";
import type { ThreadHistoryActivityInput, ThreadHistoryMessageInput } from "../threadHistory";

export const MAX_TRANSCRIPT_ENTRIES = 40;
// Opening context is best-effort and races the microphone, so it gives up fast.
export const RECENT_HISTORY_FETCH_TIMEOUT_MS = 1_500;
// An explicit read_thread is the user waiting on an answer, not a startup race.
// Sharing the 1.5s budget made a large thread abort mid-fetch, and the model —
// handed a bare abort error — narrated a background load that does not exist
// ("it's still loading that thread's messages") and then had nothing to come
// back with, because nothing was actually running.
export const THREAD_READ_TIMEOUT_MS = 12_000;
export const MAX_RECENT_HISTORY_ENTRIES = 30;
/**
 * Budget for reading what a finished thread actually said.
 *
 * Deliberately not the 1.5s startup budget it used to share. That races the
 * microphone, so on any real thread it lost — and the announcement fell back to
 * telling the user it could not read the result, which is the one thing they
 * already know. This is a background fetch with nobody waiting on it, so it can
 * afford to succeed.
 */
export const COMPLETION_MESSAGE_FETCH_TIMEOUT_MS = 8_000;
export const BUBBLE_LEVEL_PUBLISH_INTERVAL_MS = 80;

/** Search and listing results are read aloud, so they stay small. */
export const PROJECT_TOOL_RESULT_LIMIT = 25;
export const PROJECT_LISTING_LIMIT = 60;

export interface ThreadSnapshotConnection {
  readonly httpBaseUrl: string;
  readonly bearerToken: string | null;
}

export interface ActiveVoiceSessionInfo {
  readonly model: string;
  readonly voice: string;
}

export interface VoiceAudioLevels {
  readonly mic: number;
  readonly assistant: number;
}

export interface VoiceTranscriptEntry {
  role: "user" | "assistant";
  text: string;
}

export interface RealtimeSettingPatch {
  readonly provider?: OrchestratorVoiceProvider;
  readonly model?: string;
  readonly voice?: string;
}

/**
 * Folds a flat project file index into something answerable out loud.
 *
 * `projects.listEntries` returns the whole indexed tree; reading that back is
 * useless. This narrows to one folder level — the immediate children of the
 * requested path — which is what "what's in this project?" actually means.
 */
export function summarizeProjectListing(
  entries: ReadonlyArray<{ readonly path: string }>,
  path: string | undefined,
): { directories: ReadonlyArray<string>; files: ReadonlyArray<string>; truncated: boolean } {
  const prefix = path === undefined ? "" : `${path.replace(/^\/+|\/+$/g, "")}/`;
  const directories = new Set<string>();
  const files: Array<string> = [];

  for (const entry of entries) {
    if (!entry.path.startsWith(prefix)) continue;
    const rest = entry.path.slice(prefix.length);
    if (rest.length === 0) continue;
    const slash = rest.indexOf("/");
    if (slash === -1) files.push(rest);
    else directories.add(rest.slice(0, slash));
  }

  const truncated = files.length > PROJECT_LISTING_LIMIT;
  return {
    directories: [...directories].sort().slice(0, PROJECT_LISTING_LIMIT),
    files: files.sort().slice(0, PROJECT_LISTING_LIMIT),
    truncated,
  };
}

function readString(source: object, key: string): string {
  return key in source && typeof (source as Record<string, unknown>)[key] === "string"
    ? ((source as Record<string, unknown>)[key] as string)
    : "";
}

/**
 * One thread's stored conversation, straight off the snapshot endpoint the UI
 * renders threads from.
 *
 * Decoded by hand rather than through the contract schema: this runs inside the
 * voice session's tool path, where a thread from a server one version ahead
 * must degrade to "the fields I recognize" instead of throwing and taking the
 * whole tool call with it.
 */
export async function fetchThreadContents(
  connection: ThreadSnapshotConnection,
  threadId: string,
  timeoutMs: number = RECENT_HISTORY_FETCH_TIMEOUT_MS,
): Promise<{
  readonly messages: ReadonlyArray<ThreadHistoryMessageInput>;
  readonly activities: ReadonlyArray<ThreadHistoryActivityInput>;
  readonly proposedPlans: ReadonlyArray<ProposedPlanInput>;
}> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const base = connection.httpBaseUrl.replace(/\/+$/, "");
    const response = await fetch(
      `${base}/api/orchestration/threads/${encodeURIComponent(threadId)}`,
      {
        signal: controller.signal,
        ...(connection.bearerToken === null
          ? { credentials: "include" as const }
          : { headers: { authorization: `Bearer ${connection.bearerToken}` } }),
      },
    );
    if (!response.ok) throw new Error("That thread could not be read.");
    // Anything past here is decoding, which cannot hang.
    const payload: unknown = await response.json();
    const thread =
      typeof payload === "object" &&
      payload !== null &&
      "thread" in payload &&
      typeof payload.thread === "object" &&
      payload.thread !== null
        ? (payload.thread as Record<string, unknown>)
        : null;
    if (thread === null) return { messages: [], activities: [], proposedPlans: [] };

    const rawMessages = Array.isArray(thread.messages) ? thread.messages : [];
    const messages: Array<ThreadHistoryMessageInput> = [];
    for (const message of rawMessages) {
      if (typeof message !== "object" || message === null) continue;
      const turnId =
        "turnId" in message && typeof message.turnId === "string" ? message.turnId : null;
      messages.push({
        id: readString(message, "id"),
        role: readString(message, "role"),
        text: readString(message, "text"),
        turnId,
        streaming: "streaming" in message && message.streaming === true,
        createdAt: readString(message, "createdAt"),
      });
    }

    const rawActivities = Array.isArray(thread.activities) ? thread.activities : [];
    const activities: Array<ThreadHistoryActivityInput> = [];
    for (const activity of rawActivities) {
      if (typeof activity !== "object" || activity === null) continue;
      const turnId =
        "turnId" in activity && typeof activity.turnId === "string" ? activity.turnId : null;
      activities.push({
        kind: readString(activity, "kind"),
        summary: readString(activity, "summary"),
        tone: readString(activity, "tone"),
        turnId,
        createdAt: readString(activity, "createdAt"),
      });
    }

    const rawPlans = Array.isArray(thread.proposedPlans) ? thread.proposedPlans : [];
    const proposedPlans: Array<ProposedPlanInput> = [];
    for (const plan of rawPlans) {
      if (typeof plan !== "object" || plan === null) continue;
      const markdown = readString(plan, "planMarkdown");
      if (markdown.trim().length === 0) continue;
      proposedPlans.push({
        planId: readString(plan, "id"),
        planMarkdown: markdown,
        // Absent or null both mean outstanding; only a real timestamp means it
        // has already been acted on.
        implementedAt:
          "implementedAt" in plan && typeof plan.implementedAt === "string"
            ? plan.implementedAt
            : null,
        // Closed when the person implemented a different plan instead.
        closedAt: "closedAt" in plan && typeof plan.closedAt === "string" ? plan.closedAt : null,
        createdAt: readString(plan, "createdAt"),
      });
    }

    return { messages, activities, proposedPlans };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Best-effort read of a thread's recent exchanges — the orchestrator's by
 * default, an agent's for an agent call — folded into the voice session's
 * opening instructions so speech continues the typed conversation. Bounded and
 * fallible by design: a slow or failed fetch must never delay or block the
 * microphone.
 */
export async function fetchRecentThreadHistory(
  connection: ThreadSnapshotConnection,
  threadId: string = ORCHESTRATOR_THREAD_ID,
  timeoutMs: number = RECENT_HISTORY_FETCH_TIMEOUT_MS,
): Promise<ReadonlyArray<RecentConversationEntry>> {
  try {
    const { messages } = await fetchThreadContents(connection, threadId, timeoutMs);
    const entries: Array<RecentConversationEntry & { readonly createdAt: string }> = [];
    for (const message of messages) {
      if (message.role !== "user" && message.role !== "assistant") continue;
      if (message.streaming || message.text.trim().length === 0) continue;
      // A call's own requests repeat what its spoken lines already say.
      if (isVoiceRequestMessageId(message.id ?? "")) continue;
      entries.push({ role: message.role, text: message.text, createdAt: message.createdAt });
    }
    // Only the conversation in progress. The orchestrator has one permanent
    // thread, so without this the "recent" history is a slice of whatever was
    // last said — often a finished exchange from hours ago, which the model
    // then tried to resume. A long silence is the boundary between sittings.
    // A conversation begins when the *user* comes back, not when the
    // orchestrator finally says something — an announcement fired hours after
    // the exchange it belongs to would otherwise orphan the question it answers.
    const current = entriesSinceLastBoundary(entries, {
      opensConversation: (entry) => entry.role === "user",
    });
    return current.slice(-MAX_RECENT_HISTORY_ENTRIES);
  } catch {
    // Opening context is best-effort: a session without it still works.
    return [];
  }
}
