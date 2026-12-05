import { isAgentBuilderThreadId, isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { parseRemoteThreadId } from "@t3tools/shared/relayedEnvironments";
import {
  type EnvironmentId,
  type OrchestrationThreadShell,
  type ScopedThreadRef,
  type ThreadId,
  type VmAgent,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { parseThreadKey, threadKey } from "./entities.ts";
import type { VmAgentRegistryView } from "./vmAgents.ts";

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const graphemes =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/**
 * The monogram for a chat title: its first letter or digit, upper-cased. A
 * title made only of symbols falls back to its first grapheme (an emoji stays
 * whole); an empty title has no monogram.
 */
export function senderAvatarMonogram(title: string | undefined): string | null {
  const trimmed = title?.trim() ?? "";
  if (trimmed.length === 0) return null;
  let first: string | null = null;
  for (const { segment } of graphemes?.segment(trimmed) ??
    Array.from(trimmed, (segment) => ({ segment }))) {
    first ??= segment;
    if (LETTER_OR_DIGIT.test(segment)) return segment.toLocaleUpperCase();
  }
  return first;
}

/**
 * OKLCH hues a sender can be given: teal through orchid. Gold, amber and red
 * are left out on purpose. Gold is the user's own bubble, amber the
 * interrupted-tasks chip, and red an error, so a sender tinted with any of
 * them would read as one of those.
 */
export const SENDER_AVATAR_HUES = [165, 190, 215, 240, 262, 284, 306, 328] as const;

/** A stable palette hue for a sender, from an FNV-1a hash of its thread id. */
export function senderAvatarHue(senderThreadId: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < senderThreadId.length; index += 1) {
    hash ^= senderThreadId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return SENDER_AVATAR_HUES[(hash >>> 0) % SENDER_AVATAR_HUES.length] ?? 240;
}

/** Side-chat hops followed from a creating chat up to the chat that owns it. */
const MAX_CREATOR_HOPS = 8;

export type ThreadCreatorShell = Pick<
  OrchestrationThreadShell,
  "id" | "projectId" | "title" | "isSideChat" | "sideChatParentThreadId"
>;

/**
 * Where a message's sender lives: a chat on the same computer as the message,
 * or, for a message that came from another computer, the chat there.
 */
export function resolveSenderThreadRef(
  environmentId: EnvironmentId,
  senderThreadId: ThreadId,
): ScopedThreadRef {
  const remote = parseRemoteThreadId(senderThreadId);
  return remote === null
    ? { environmentId, threadId: senderThreadId }
    : { environmentId: remote.environmentId, threadId: remote.threadId };
}

/**
 * Names the chat that opened a thread (its `createdByThreadId`) for the
 * provenance chip: the Orchestrator only when the orchestrator thread itself
 * opened it, the agent that owns the creating chat (its own chat, one of its
 * side chats or a delegated worker), else the creating chat by title. An
 * orchestrator side chat is named by its own title, as the server stamps it.
 * Agents are read only when the walk ends in the agents project, so a thread
 * opened by an ordinary chat never needs the agent registry.
 */
export function resolveThreadCreatorLabel(input: {
  readonly createdByThreadId: ThreadId;
  readonly readThread: (threadId: ThreadId) => ThreadCreatorShell | null;
  readonly readAgents: () => ReadonlyArray<Pick<VmAgent, "threadId" | "name">>;
}): string {
  if (isOrchestratorThreadId(input.createdByThreadId)) return "Created by the Orchestrator";
  if (parseRemoteThreadId(input.createdByThreadId) !== null) {
    return "Created by a chat on another computer";
  }
  const creator = input.readThread(input.createdByThreadId);
  if (creator === null) return "Created by another chat";

  let root = creator;
  const visited = new Set<ThreadId>([root.id]);
  for (let hop = 0; hop < MAX_CREATOR_HOPS; hop += 1) {
    const parentId = root.isSideChat === true ? root.sideChatParentThreadId : null;
    if (parentId == null || visited.has(parentId)) break;
    const parent = input.readThread(parentId);
    if (parent === null) break;
    visited.add(parent.id);
    root = parent;
  }

  if (isAgentsProjectId(root.projectId) && !isAgentBuilderThreadId(root.id)) {
    const agent = input.readAgents().find((candidate) => candidate.threadId === root.id);
    if (agent !== undefined) return `Created by ${agent.name}`;
  }
  return `Created by “${creator.title}”`;
}

/**
 * One derived label per creating chat, shared by every thread it opened. The
 * value is a string, so rows re-render only when the name itself changes, not
 * on every turn of the creating chat or agent registry update.
 */
export function createThreadCreatorLabelAtoms(input: {
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<ThreadCreatorShell | null>;
  readonly agentsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<VmAgentRegistryView, unknown>>;
}) {
  const labelAtomFamily = Atom.family((key: string) => {
    const creatorRef = parseThreadKey(key);
    return Atom.make((get) =>
      resolveThreadCreatorLabel({
        createdByThreadId: creatorRef.threadId,
        readThread: (threadId) =>
          get(input.threadShellAtom({ environmentId: creatorRef.environmentId, threadId })),
        readAgents: () =>
          Option.match(AsyncResult.value(get(input.agentsAtom(creatorRef.environmentId))), {
            onNone: () => [],
            onSome: (view) => view.agents,
          }),
      }),
    ).pipe(Atom.withLabel(`thread-creator-label:${key}`));
  });
  return (creatorRef: ScopedThreadRef) => labelAtomFamily(threadKey(creatorRef));
}
