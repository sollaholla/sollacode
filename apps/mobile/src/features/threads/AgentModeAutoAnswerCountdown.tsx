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
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { uuidv4 } from "../../lib/uuid";
import { agentModeAutoAnswerEnvironment } from "../../state/agentModeAutoAnswers";
import { useAtomCommand } from "../../state/use-atom-command";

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

/** Whether the app is in front of the person. */
function useAppActive(): boolean {
  const [active, setActive] = useState(() => AppState.currentState === "active");
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) =>
      setActive(state === "active"),
    );
    return () => subscription.remove();
  }, []);
  return active;
}

/**
 * Touch has no hover, so touching the card or typing in it holds the
 * countdown for a while after the last touch or keystroke, while the app is
 * in front. Returns the handlers to attach to the card and its text fields.
 */
export function useAgentModeAutoAnswerTouchHold(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly requestId: string;
  readonly counting: boolean;
}) {
  const hold = useAtomCommand(agentModeAutoAnswerEnvironment.hold, { reportFailure: false });
  const { environmentId, threadId, requestId } = input;
  const holderId = useMemo(() => `mobile:${uuidv4()}`, []);
  const holderRef = useRef<ReturnType<typeof createAutoAnswerHolder> | null>(null);
  const attentive = useAppActive();
  const [recentlyActive, setRecentlyActive] = useState(false);
  const activityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
      if (activityTimerRef.current !== null) clearTimeout(activityTimerRef.current);
    },
    [],
  );

  const shouldHold = shouldHoldAutoAnswer({
    counting: input.counting,
    attentive,
    pointerInside: false,
    recentlyActive,
  });
  useEffect(() => {
    holderRef.current?.setHeld(shouldHold);
  }, [shouldHold, threadId, requestId]);

  const markActive = useCallback(() => {
    setRecentlyActive(true);
    if (activityTimerRef.current !== null) clearTimeout(activityTimerRef.current);
    activityTimerRef.current = setTimeout(() => {
      activityTimerRef.current = null;
      setRecentlyActive(false);
    }, AUTO_ANSWER_ACTIVITY_HOLD_MS);
  }, []);

  return { onTouchStart: markActive, onFocus: markActive, onChangeText: markActive };
}

/** "Answering with the recommended choice in 0:27", ticking once a second. */
export function AgentModeAutoAnswerCountdown(props: { readonly countdown: AutoAnswerCountdown }) {
  const { countdown } = props;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (countdown.held) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [countdown]);
  return (
    <Text className="font-sans text-sm text-neutral-500 dark:text-neutral-400">
      {autoAnswerCountdownLabel(countdown, now)}
    </Text>
  );
}
