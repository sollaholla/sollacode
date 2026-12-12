/**
 * What `workspace_consult ask` already told a chat about a chat it started.
 *
 * A chat that follows up on its spawned chat with a waiting `ask` gets that
 * turn's reply as the tool's result. A "finished" notice for the same turn a
 * moment later would be the same news twice, as a message that starts
 * another turn. The consult toolkit records its waits and answers here and
 * the notice service reads them. Only watched chats are recorded, so this
 * holds at most one small entry per spawned chat.
 *
 * @module spawnedChats/askWaits
 */
import { processSpawnedChats, type SpawnedChatIndex } from "./SpawnedChatWatches.ts";

export interface AskWaits {
  /** Asks still waiting on a chat's reply: target → asker → how many. */
  readonly live: Map<string, Map<string, number>>;
  /** The turn whose reply an ask last carried back: target → asker and turn. */
  readonly answered: Map<string, { readonly askerThreadId: string; readonly turnId: string }>;
  /** The blocked notice key an ask already reported directly: target → asker and key. */
  readonly reported?: Map<string, { readonly askerThreadId: string; readonly key: string }>;
}

const fallbackReported = new WeakMap<
  AskWaits,
  Map<string, { readonly askerThreadId: string; readonly key: string }>
>();

const reportedMapOf = (waits: AskWaits) => {
  if (waits.reported !== undefined) return waits.reported;
  let map = fallbackReported.get(waits);
  if (map === undefined) {
    map = new Map();
    fallbackReported.set(waits, map);
  }
  return map;
};

export const processAskWaits: AskWaits = {
  live: new Map(),
  answered: new Map(),
  reported: new Map(),
};

const watchedBy = (index: SpawnedChatIndex, target: string, asker: string) =>
  index.byChild.get(target)?.spawnerThreadId === asker;

export function beginAskWait(
  target: string,
  asker: string,
  waits: AskWaits = processAskWaits,
  index: SpawnedChatIndex = processSpawnedChats,
): void {
  if (!watchedBy(index, target, asker)) return;
  const askers = waits.live.get(target) ?? new Map<string, number>();
  askers.set(asker, (askers.get(asker) ?? 0) + 1);
  waits.live.set(target, askers);
}

export function endAskWait(target: string, asker: string, waits: AskWaits = processAskWaits): void {
  const askers = waits.live.get(target);
  const open = askers?.get(asker);
  if (askers === undefined || open === undefined) return;
  if (open > 1) askers.set(asker, open - 1);
  else askers.delete(asker);
  if (askers.size === 0) waits.live.delete(target);
}

export function noteAskAnswered(
  target: string,
  asker: string,
  turnId: string,
  waits: AskWaits = processAskWaits,
  index: SpawnedChatIndex = processSpawnedChats,
): void {
  if (watchedBy(index, target, asker)) waits.answered.set(target, { askerThreadId: asker, turnId });
}

export const isAskWaiting = (target: string, asker: string, waits: AskWaits = processAskWaits) =>
  (waits.live.get(target)?.get(asker) ?? 0) > 0;

export const wasAnsweredByAsk = (
  target: string,
  asker: string,
  turnId: string,
  waits: AskWaits = processAskWaits,
) => {
  const answer = waits.answered.get(target);
  return answer?.askerThreadId === asker && answer.turnId === turnId;
};

export function noteAskReported(
  target: string,
  asker: string,
  key: string,
  waits: AskWaits = processAskWaits,
  index: SpawnedChatIndex = processSpawnedChats,
): void {
  if (watchedBy(index, target, asker)) {
    reportedMapOf(waits).set(target, { askerThreadId: asker, key });
  }
}

export const wasReportedByAsk = (
  target: string,
  asker: string,
  key: string,
  waits: AskWaits = processAskWaits,
) => {
  const report = reportedMapOf(waits).get(target);
  return report?.askerThreadId === asker && report.key === key;
};
