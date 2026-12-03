// @effect-diagnostics globalTimers:off globalDate:off - UI countdown and pointer-driven hold heartbeats

import {
  AGENT_MODE_AUTO_ANSWER_HOLD_HEARTBEAT_MS,
  WS_METHODS,
  type AgentModeAutoAnswer,
} from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";
import * as Stream from "effect/Stream";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { resubscribeVmStreamOnApplicationActive } from "./vmAgents.ts";

/**
 * Agent mode's countdowns on open questions, as clients show them. The server
 * owns each deadline; a client receives the time left and counts down from
 * the moment it arrived, so device clocks never skew it.
 */
export interface AgentModeAutoAnswersView {
  /** `Date.now()` when this snapshot arrived. */
  readonly receivedAt: number;
  readonly entries: ReadonlyArray<AgentModeAutoAnswer>;
}

export interface AutoAnswerCountdown {
  readonly requestId: string;
  /** Local `Date.now()` the answer is due at; null while held. */
  readonly deadline: number | null;
  /** Time left; frozen while held. */
  readonly remainingMs: number;
  readonly held: boolean;
}

export function createAgentModeAutoAnswerEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    /** Keyed by the empty payload: one stream per environment. */
    countdowns: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:agent-mode:auto-answers",
      tag: WS_METHODS.agentModeAutoAnswersSubscribe,
      transform: (stream) =>
        resubscribeVmStreamOnApplicationActive(stream).pipe(
          Stream.map(
            (snapshot): AgentModeAutoAnswersView => ({
              receivedAt: Date.now(),
              entries: snapshot.entries,
            }),
          ),
        ),
    }),
    hold: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-mode:auto-answer-hold",
      tag: WS_METHODS.agentModeAutoAnswerHold,
      scheduler: createAtomCommandScheduler(),
    }),
  };
}

/** The countdown on one question, if Agent mode is counting one down. */
export function autoAnswerCountdownFor(
  view: AgentModeAutoAnswersView | null | undefined,
  requestId: string,
): AutoAnswerCountdown | null {
  const entry = view?.entries.find((candidate) => candidate.requestId === requestId);
  if (!view || !entry) return null;
  return {
    requestId,
    deadline: entry.held ? null : view.receivedAt + entry.remainingMs,
    remainingMs: entry.remainingMs,
    held: entry.held,
  };
}

/** Milliseconds left at local time `now`. */
export function autoAnswerRemainingMs(countdown: AutoAnswerCountdown, now: number): number {
  return countdown.deadline === null
    ? countdown.remainingMs
    : Math.max(0, countdown.deadline - now);
}

/** "0:27": whole seconds left, rounded up so it never shows 0:00 early. */
export function formatAutoAnswerCountdown(remainingMs: number): string {
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** What a question card says about its countdown. */
export function autoAnswerCountdownLabel(countdown: AutoAnswerCountdown, now: number): string {
  if (countdown.held) return "Paused while you're on it";
  return `Answering with the recommended choice in ${formatAutoAnswerCountdown(
    autoAnswerRemainingMs(countdown, now),
  )}`;
}

/** Touching, clicking, or typing into a question holds it this long after. */
export const AUTO_ANSWER_ACTIVITY_HOLD_MS = 15_000;

/**
 * Whether a client should hold a question's countdown. Presence is the pointer
 * over the card or recent activity on it (a click, a key, a touch, typing an
 * answer), and only while the window is in front of the person: a caret left
 * in a background window must not pin a countdown forever.
 */
export function shouldHoldAutoAnswer(input: {
  readonly counting: boolean;
  readonly attentive: boolean;
  readonly pointerInside: boolean;
  readonly recentlyActive: boolean;
}): boolean {
  return input.counting && input.attentive && (input.pointerInside || input.recentlyActive);
}

/**
 * Keeps a hold alive while the person is on a question card: `setHeld(true)`
 * sends a hold and repeats it every heartbeat; `setHeld(false)` releases.
 * `dispose` releases too, so an unmounted card never pins a countdown.
 */
export function createAutoAnswerHolder(options: {
  readonly send: (held: boolean) => void;
  readonly heartbeatMs?: number;
}) {
  let timer: ReturnType<typeof setInterval> | null = null;
  const stop = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  return {
    setHeld(held: boolean) {
      if (held === (timer !== null)) return;
      if (held) {
        options.send(true);
        timer = setInterval(
          () => options.send(true),
          options.heartbeatMs ?? AGENT_MODE_AUTO_ANSWER_HOLD_HEARTBEAT_MS,
        );
      } else {
        stop();
        options.send(false);
      }
    },
    dispose() {
      if (timer === null) return;
      stop();
      options.send(false);
    },
  };
}
