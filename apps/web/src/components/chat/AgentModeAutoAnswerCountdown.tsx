import { useAtomValue } from "@effect/atom-react";
import {
  AUTO_ANSWER_ACTIVITY_HOLD_MS,
  autoAnswerCountdownFor,
  autoAnswerCountdownLabel,
  createAutoAnswerHolder,
  shouldHoldAutoAnswer,
  type AutoAnswerCountdown,
} from "@t3tools/client-runtime/state/agent-mode-auto-answers";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { PauseIcon, TimerIcon } from "lucide-react";
import * as AsyncResult from "effect/unstable/reactivity/AsyncResult";
import * as Option from "effect/Option";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { randomUUID } from "~/lib/utils";
import { agentModeAutoAnswerEnvironment } from "~/state/agentModeAutoAnswers";
import { useAtomCommand } from "~/state/use-atom-command";

/** Agent mode's countdown on one question, or null when none runs. */
export function useAgentModeAutoAnswer(
  environmentId: EnvironmentId,
  requestId: string,
): AutoAnswerCountdown | null {
  const atom = useMemo(
    () => agentModeAutoAnswerEnvironment.countdowns({ environmentId, input: {} }),
    [environmentId],
  );
  const view = Option.getOrNull(AsyncResult.value(useAtomValue(atom)));
  return useMemo(() => autoAnswerCountdownFor(view, requestId), [view, requestId]);
}

/** Whether this window is visible and focused, so the person can be looking at it. */
function useWindowAttentive(): boolean {
  const read = () =>
    typeof document === "undefined" ||
    (document.visibilityState === "visible" && document.hasFocus());
  const [attentive, setAttentive] = useState(read);
  useEffect(() => {
    const update = () => setAttentive(read());
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, []);
  return attentive;
}

/**
 * Holds a question's countdown while the person is on its card: the pointer
 * over it, or recent activity (a click, a key, typing an answer), while the
 * window is in front. Repeats the hold while it lasts and releases it when
 * they stop or the card goes away. Returns the handlers for the card and
 * `markActive` for activity outside it (typing in the composer).
 */
export function useAgentModeAutoAnswerHold(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly requestId: string;
  readonly counting: boolean;
}) {
  const hold = useAtomCommand(agentModeAutoAnswerEnvironment.hold, { reportFailure: false });
  const { environmentId, threadId, requestId } = input;
  const holderId = useMemo(() => `web:${randomUUID()}`, []);
  const holderRef = useRef<ReturnType<typeof createAutoAnswerHolder> | null>(null);
  const attentive = useWindowAttentive();
  const [pointerInside, setPointerInside] = useState(false);
  const [recentlyActive, setRecentlyActive] = useState(false);
  const activityTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (threadId === null) return;
    const holder = createAutoAnswerHolder({
      send: (held) => {
        void hold({ environmentId, input: { threadId, requestId, holderId, held } });
      },
    });
    holderRef.current = holder;
    return () => {
      holderRef.current = null;
      holder.dispose();
    };
  }, [environmentId, hold, holderId, requestId, threadId]);

  useEffect(
    () => () => {
      if (activityTimerRef.current !== null) window.clearTimeout(activityTimerRef.current);
    },
    [],
  );

  const shouldHold = shouldHoldAutoAnswer({
    counting: input.counting,
    attentive,
    pointerInside,
    recentlyActive,
  });
  useEffect(() => {
    holderRef.current?.setHeld(shouldHold);
  }, [shouldHold, threadId, requestId]);

  const markActive = useCallback(() => {
    setRecentlyActive(true);
    if (activityTimerRef.current !== null) window.clearTimeout(activityTimerRef.current);
    activityTimerRef.current = window.setTimeout(() => {
      activityTimerRef.current = null;
      setRecentlyActive(false);
    }, AUTO_ANSWER_ACTIVITY_HOLD_MS);
  }, []);

  return {
    markActive,
    cardProps: {
      onPointerEnter: () => setPointerInside(true),
      onPointerLeave: () => setPointerInside(false),
      onPointerDown: markActive,
      onKeyDown: markActive,
      onFocus: markActive,
    },
  };
}

/** "Answering with the recommended choice in 0:27", ticking once a second. */
export function AgentModeAutoAnswerCountdown(props: { readonly countdown: AutoAnswerCountdown }) {
  const { countdown } = props;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (countdown.held) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [countdown]);
  const Icon = countdown.held ? PauseIcon : TimerIcon;
  return (
    <p
      className="mt-2 flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground/75"
      data-agent-mode-countdown={countdown.held ? "held" : "running"}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <span>{autoAnswerCountdownLabel(countdown, now)}</span>
    </p>
  );
}
