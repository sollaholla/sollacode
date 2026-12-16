/**
 * The pure countdown book behind Agent mode answers: which questions answer
 * when, which are held, and what is due. Times are epoch milliseconds passed
 * in by the caller, so the reactor owns the clock and tests drive it.
 *
 * Hold semantics: while any holder's hold is unexpired the countdown is
 * paused at what it had left. When the last hold is released or lapses, it
 * resumes with that remainder, but never less than {@link RESUME_FLOOR_MS},
 * so moving the pointer off a card with two seconds left doesn't answer
 * before the person can come back. A fresh 30 s on every release would let a
 * drifting pointer postpone the answer forever, which defeats Agent mode.
 */
import type { AgentModeAutoAnswer, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** How long Agent mode waits before answering a question for the person. */
export const AGENT_MODE_ANSWER_DELAY_MS = 30_000;
/**
 * A question this much older than its event's arrival is replayed history,
 * not one just raised: it is remembered as open (so switching modes still
 * counts it down) but no countdown starts from the live stream. Questions
 * genuinely open at startup are found by the startup scan instead.
 */
export const AGENT_MODE_LIVE_REQUEST_MAX_AGE_MS = 10 * 60_000;
/** A hold lapses this long after its last heartbeat (clients repeat every 3 s). */
export const HOLD_TTL_MS = 8_000;
/** The least time left when a held countdown resumes. */
export const RESUME_FLOOR_MS = 10_000;

export interface ScheduledAnswer {
  readonly threadId: ThreadId;
  readonly requestId: string;
}

interface Entry<A extends ScheduledAnswer> {
  readonly answer: A;
  /** Null while held. */
  answerAt: number | null;
  /** What was left when the hold began; meaningful only while held. */
  remainingMs: number;
  readonly holders: Map<string, number>;
}

export function makeAutoAnswerSchedule<A extends ScheduledAnswer>() {
  const entries = new Map<string, Entry<A>>();

  const resume = (entry: Entry<A>, now: number) => {
    entry.answerAt = now + Math.max(entry.remainingMs, RESUME_FLOOR_MS);
  };

  return {
    has(requestId: string) {
      return entries.has(requestId);
    },
    /** Starts (or restarts) a countdown that answers at `answerAt`. */
    schedule(answer: A, answerAt: number) {
      entries.set(answer.requestId, { answer, answerAt, remainingMs: 0, holders: new Map() });
    },
    /** Stops one countdown. True when there was one. */
    cancel(requestId: string) {
      return entries.delete(requestId);
    },
    /** Stops every countdown in a chat, returning what was counting down. */
    cancelThread(threadId: ThreadId): ReadonlyArray<A> {
      const cancelled: Array<A> = [];
      for (const [requestId, entry] of entries) {
        if (entry.answer.threadId !== threadId) continue;
        entries.delete(requestId);
        cancelled.push(entry.answer);
      }
      return cancelled;
    },
    /** Stops every countdown. True when there was one. */
    cancelAll() {
      const had = entries.size > 0;
      entries.clear();
      return had;
    },
    /**
     * Records a hold heartbeat or a release. Returns whether the countdown's
     * visible state changed (paused or resumed), so repeats publish nothing.
     */
    hold(input: {
      readonly threadId: ThreadId;
      readonly requestId: string;
      readonly holderId: string;
      readonly held: boolean;
      readonly now: number;
    }): boolean {
      const entry = entries.get(input.requestId);
      if (entry === undefined || entry.answer.threadId !== input.threadId) return false;
      const wasHeld = entry.holders.size > 0;
      if (input.held) {
        entry.holders.set(input.holderId, input.now + HOLD_TTL_MS);
        if (wasHeld) return false;
        entry.remainingMs = Math.max(0, (entry.answerAt ?? input.now) - input.now);
        entry.answerAt = null;
        return true;
      }
      entry.holders.delete(input.holderId);
      if (!wasHeld || entry.holders.size > 0) return false;
      resume(entry, input.now);
      return true;
    },
    /**
     * Lapses expired holds and takes every countdown that has run out.
     * `changed` says whether anything still counting down changed state.
     */
    advance(now: number): { readonly due: ReadonlyArray<A>; readonly changed: boolean } {
      const due: Array<A> = [];
      let changed = false;
      for (const [requestId, entry] of entries) {
        if (entry.holders.size > 0) {
          for (const [holderId, expiresAt] of entry.holders) {
            if (expiresAt <= now) entry.holders.delete(holderId);
          }
          if (entry.holders.size > 0) continue;
          resume(entry, now);
          changed = true;
        }
        if (entry.answerAt !== null && entry.answerAt <= now) {
          entries.delete(requestId);
          due.push(entry.answer);
        }
      }
      return { due, changed };
    },
    /** The next moment `advance` has work to do, or null when nothing waits. */
    nextWakeAt(): number | null {
      let next: number | null = null;
      for (const entry of entries.values()) {
        const times =
          entry.holders.size > 0 ? [...entry.holders.values()] : [entry.answerAt ?? Infinity];
        for (const at of times) if (next === null || at < next) next = at;
      }
      return next === Infinity ? null : next;
    },
    /** What clients show, with time left measured from `now`. */
    snapshot(now: number): ReadonlyArray<AgentModeAutoAnswer> {
      return [...entries.values()].map((entry) => {
        const held = entry.holders.size > 0;
        return {
          threadId: entry.answer.threadId,
          requestId: entry.answer.requestId,
          answerAt:
            entry.answerAt === null
              ? null
              : DateTime.formatIso(DateTime.makeUnsafe(entry.answerAt)),
          remainingMs: held ? entry.remainingMs : Math.max(0, (entry.answerAt ?? now) - now),
          held,
        };
      });
    },
  };
}
