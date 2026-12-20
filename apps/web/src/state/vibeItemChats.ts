import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { environmentThreadShells } from "./threads";
import { vibeEnvironment } from "./vibe";
import { isVibeItemChat, groupVibeItemChats, projectVibeChat } from "../vibeItemChats";

const empty = new Map<ThreadId, Set<ThreadId>>();
const emptyAtom = Atom.make({ groups: empty, ready: true });
export const vibeItemChatsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const threads = get(environmentThreadShells.environmentThreadsAtom(environmentId));
    const hasVibe = threads.some((t) => t.archivedAt === null && isVibeItemChat(t.id));
    const overview = hasVibe
      ? Option.getOrNull(
          AsyncResult.value(get(vibeEnvironment.overview({ environmentId, input: {} }))),
        )
      : null;
    return {
      groups: groupVibeItemChats(threads, overview?.boards ?? []),
      ready: !hasVibe || overview !== null,
    };
  }),
);
export function useVibeItemChats(environmentId?: EnvironmentId) {
  return useAtomValue(environmentId ? vibeItemChatsAtom(environmentId) : emptyAtom);
}
export const sidebarThreadsAtom = Atom.make((get) => {
  const threads = get(environmentThreadShells.threadShellsAtom);
  const groups = new Map<EnvironmentId, ReturnType<typeof groupVibeItemChats>>();
  return threads.map((t) => {
    let links = groups.get(t.environmentId);
    if (!links) {
      links = get(vibeItemChatsAtom(t.environmentId)).groups;
      groups.set(t.environmentId, links);
    }
    return projectVibeChat(t, links);
  });
});
