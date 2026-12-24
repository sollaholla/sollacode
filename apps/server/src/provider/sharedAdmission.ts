/**
 * Who goes next when shared mode's one agent is busy.
 *
 * People come first. Work that Solla starts by itself, such as Vibe builds and scheduled
 * tasks, runs one at a time and is the only work that waits to save usage.
 */
import { isVibePromptMessageId, type ProviderSendTurnInput } from "@t3tools/contracts";
import { VM_AGENT_TASK_MESSAGE_ID_PREFIX } from "@t3tools/shared/automaticMessages";

import { isSyntheticAgentLoopUserMessage } from "../orchestration/agentModeContinuation.ts";

/** People who may go ahead of waiting background work before some of it gets a turn. */
const MAX_PEOPLE_IN_A_ROW = 3;

export interface WaitingTurn {
  /** Solla started it, not a person. */
  readonly background: boolean;
  /** A person pressed Send now, which puts it ahead of everything and ends its wait for usage. */
  readonly urgent: boolean;
  /** Waiting for the account to have usage to spare. */
  readonly paced: boolean;
}

export interface AdmissionLimits {
  /** Requests the agent may work on at once. */
  readonly active: number;
  /** How many of those may be background work. */
  readonly background: number;
}

/**
 * Goes by the message, not the chat: a person can write in a Vibe chat too. A message that
 * can't be placed counts as a person's, because holding one of those back does more harm.
 */
export function isBackgroundTurn(input: Pick<ProviderSendTurnInput, "messageId">): boolean {
  const id = input.messageId;
  return (
    id !== undefined &&
    (isVibePromptMessageId(id) ||
      id.startsWith(VM_AGENT_TASK_MESSAGE_ID_PREFIX) ||
      isSyntheticAgentLoopUserMessage({ role: "user", id }))
  );
}

export const givesWay = (turn: WaitingTurn) => turn.background && !turn.urgent;

/** The queue as it will be served. Arrival order holds within each group. */
export function admissionOrder<T extends WaitingTurn>(
  waiting: ReadonlyArray<T>,
  peopleInARow: number,
): T[] {
  const rank = (turn: T) => (turn.urgent ? 0 : !turn.background ? 1 : turn.paced ? 3 : 2);
  const order = [...waiting].sort((a, b) => rank(a) - rank(b));
  if (peopleInARow < MAX_PEOPLE_IN_A_ROW) return order;
  const owed = order.findIndex((turn) => rank(turn) === 2);
  const firstPerson = order.findIndex((turn) => rank(turn) === 1);
  if (owed > firstPerson && firstPerson !== -1) {
    order.splice(firstPerson, 0, ...order.splice(owed, 1));
  }
  return order;
}

/**
 * The turn that may start now. One that can't, for whatever reason, never holds up the ones
 * behind it. `canStart` is the caller's own say, asked last.
 */
export function nextTurn<T extends WaitingTurn>(input: {
  readonly waiting: ReadonlyArray<T>;
  readonly peopleInARow: number;
  readonly active: number;
  readonly activeBackground: number;
  readonly limits: AdmissionLimits;
  readonly canStart?: (turn: T) => boolean;
}): T | undefined {
  const { limits, canStart } = input;
  if (input.active >= limits.active) return undefined;
  return admissionOrder(input.waiting, input.peopleInARow).find(
    (turn) =>
      (!givesWay(turn) || (!turn.paced && input.activeBackground < limits.background)) &&
      (canStart?.(turn) ?? true),
  );
}

/** The new count of people served in a row, for `admissionOrder`. */
export function countPeopleInARow<T extends WaitingTurn>(
  peopleInARow: number,
  started: T,
  stillWaiting: ReadonlyArray<T>,
): number {
  const backgroundWaits = stillWaiting.some((turn) => givesWay(turn) && !turn.paced);
  return givesWay(started) || !backgroundWaits ? 0 : peopleInARow + 1;
}
