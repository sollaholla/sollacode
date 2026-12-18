import { useCallback, useEffect, useRef, useState } from "react";
import type { DesktopOrchestratorBubbleState } from "@t3tools/contracts";

import { getClientSettings } from "../../hooks/useSettings";
import { createWorkingAmbience, type WorkingAmbience } from "../workingAmbience";
import { resolveVoiceCuePolicy } from "../voiceCues";
import { createScreenWakeLock, findWakeLockRequester } from "../screenWakeLock";
import type { VoiceSessionState } from "../realtimeSession";
import {
  beginVoiceCaptureSystemAudioMute,
  shouldMuteSystemAudioForOrchestrator,
} from "../systemAudioMute";
import { useLatestRef } from "~/hooks/useLatestRef";
import { BUBBLE_LEVEL_PUBLISH_INTERVAL_MS, type VoiceAudioLevels } from "./threadSnapshot";

export interface OrchestratorBubbleBridge {
  readonly working: boolean;
  readonly isWorking: () => boolean;
  readonly clearWorking: () => void;
  readonly updateWorking: (isWorking: boolean, status: VoiceSessionState) => void;
  readonly subscribeLevels: (listener: (levels: VoiceAudioLevels) => void) => () => void;
  readonly publishBubbleStatus: (status: VoiceSessionState) => void;
  readonly publishBubbleLevels: (levels: VoiceAudioLevels) => void;
}

/**
 * Mirrors voice session status and audio levels to the desktop floating bubble
 * and in-process level subscribers.
 *
 * The bubble window cannot host the WebRTC session, so this renderer streams
 * it a compact state: status immediately, audio levels throttled.
 */
export function useOrchestratorBubbleBridge(floatingBubble: boolean): OrchestratorBubbleBridge {
  const bubbleStateRef = useRef<DesktopOrchestratorBubbleState>({
    status: "idle",
    micLevel: 0,
    assistantLevel: 0,
  });
  const lastLevelPublishRef = useRef(0);

  const publishBubbleState = useCallback((next: DesktopOrchestratorBubbleState) => {
    bubbleStateRef.current = next;
    const bridge = window.desktopBridge?.orchestratorBubble;
    if (bridge === undefined) return;
    void bridge.publishState(next).catch(() => undefined);
  }, []);

  /**
   * Set while the assistant holds the floor silently, so the orb can stop
   * showing an open microphone during a tool call. Held in a ref because both
   * the status publisher and the working callback need it without either
   * re-running on the other's change.
   */
  const bubbleWorkingRef = useRef(false);
  // Flips a few times a turn, not per frame, so it is cheap to render from.
  const [working, setWorking] = useState(false);

  const publishBubbleStatus = useCallback(
    (status: VoiceSessionState) => {
      // "Working" only ever overrides "listening": while connecting there is
      // nothing to wait on yet, and while speaking the answer is its own
      // signal that the floor is taken.
      const resolved =
        status === "listening" && bubbleWorkingRef.current ? ("working" as const) : status;
      // Levels follow the *resolved* status: swelling to the user's voice while
      // the orb is telling them it cannot hear them says both things at once.
      const live = resolved === "listening" || resolved === "speaking";
      publishBubbleState({
        status: resolved,
        micLevel: live ? bubbleStateRef.current.micLevel : 0,
        assistantLevel: live ? bubbleStateRef.current.assistantLevel : 0,
      });
    },
    [publishBubbleState],
  );

  const isWorking = useCallback(() => bubbleWorkingRef.current, []);

  const clearWorking = useCallback(() => {
    bubbleWorkingRef.current = false;
    setWorking(false);
  }, []);

  const updateWorking = useCallback(
    (nextWorking: boolean, status: VoiceSessionState) => {
      bubbleWorkingRef.current = nextWorking;
      setWorking(nextWorking);
      // Republish immediately: the session state has not changed, so
      // nothing else will, and the orb would keep the stale icon until
      // the next transition.
      publishBubbleStatus(status);
    },
    [publishBubbleStatus],
  );

  /**
   * Everything watching the live levels. A Set so a component remounting twice
   * — React strict mode does exactly that — cannot leave a stale listener.
   */
  const levelListenersRef = useRef(new Set<(levels: VoiceAudioLevels) => void>());
  const subscribeLevels = useCallback((listener: (levels: VoiceAudioLevels) => void) => {
    levelListenersRef.current.add(listener);
    return () => {
      levelListenersRef.current.delete(listener);
    };
  }, []);

  const publishBubbleLevels = useCallback(
    (levels: VoiceAudioLevels) => {
      // Fanned out before the throttle below: the desktop bubble is behind IPC
      // and has to be rate-limited, but an in-process subscriber painting a
      // shadow wants every frame it can get.
      for (const listener of levelListenersRef.current) listener(levels);
      const now = Date.now();
      if (now - lastLevelPublishRef.current < BUBBLE_LEVEL_PUBLISH_INTERVAL_MS) {
        bubbleStateRef.current = {
          ...bubbleStateRef.current,
          micLevel: levels.mic,
          assistantLevel: levels.assistant,
        };
        return;
      }
      lastLevelPublishRef.current = now;
      publishBubbleState({
        status: bubbleStateRef.current.status,
        micLevel: levels.mic,
        assistantLevel: levels.assistant,
      });
    },
    [publishBubbleState],
  );

  // The bubble exists independent of any live session: it is the always-there
  // way back to the orchestrator. The server-held setting decides.
  useEffect(() => {
    const bridge = window.desktopBridge?.orchestratorBubble;
    if (bridge === undefined) return;
    void bridge.setVisible(floatingBubble).catch(() => undefined);
  }, [floatingBubble]);

  return {
    working,
    isWorking,
    clearWorking,
    updateWorking,
    subscribeLevels,
    publishBubbleStatus,
    publishBubbleLevels,
  };
}

export interface UseVoiceDeviceEffectsInput {
  readonly state: VoiceSessionState;
  readonly working: boolean;
  readonly pushToTalkMutesSystemAudio: boolean;
  readonly toggle: () => void;
}

/**
 * Owns browser and desktop hardware side effects tied to voice activity:
 * working ambience audio, screen wake lock, push-to-talk system audio mute,
 * and floating-bubble toggle requests.
 */
export function useVoiceDeviceEffects(input: UseVoiceDeviceEffectsInput): void {
  const { state, working, pushToTalkMutesSystemAudio, toggle } = input;

  // The sound of the orchestrator at work: while a request runs and the voice
  // is quiet, a hum and soft blips, so a wait is audibly work. A quick lookup
  // finishes inside the delay and stays silent.
  const ambienceRef = useRef<{ context: AudioContext; sounds: WorkingAmbience } | null>(null);
  useEffect(() => {
    if (!working || state !== "listening") {
      ambienceRef.current?.sounds.setActive(false);
      return;
    }
    let pump: ReturnType<typeof setInterval> | null = null;
    const delay = setTimeout(() => {
      let current = ambienceRef.current;
      if (current === null) {
        const AudioContextConstructor =
          window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioContextConstructor === undefined) return;
        const context = new AudioContextConstructor();
        current = {
          context,
          sounds: createWorkingAmbience({
            context,
            destination: context.destination,
            volume: () => {
              const cues = resolveVoiceCuePolicy(getClientSettings());
              return cues.enabled ? cues.volume : 0;
            },
          }),
        };
        ambienceRef.current = current;
      }
      const playing = current;
      void playing.context.resume().catch(() => undefined);
      playing.sounds.setActive(true);
      playing.sounds.pump();
      pump = setInterval(() => playing.sounds.pump(), 100);
    }, 700);
    return () => {
      clearTimeout(delay);
      if (pump !== null) clearInterval(pump);
      ambienceRef.current?.sounds.setActive(false);
    };
  }, [state, working]);

  useEffect(
    () => () => {
      const current = ambienceRef.current;
      ambienceRef.current = null;
      current?.sounds.dispose();
      void current?.context.close().catch(() => undefined);
    },
    [],
  );

  // Hold the screen awake for as long as the microphone is open.
  //
  // Locking the phone mid-conversation suspends the page, and with it the
  // WebRTC connection — the indicator stays lit, the model stops answering, and
  // coming back shows the chat ended. No web API keeps a browser voice session
  // alive in the background, so the only real remedy is stopping the lock from
  // happening while a session is live. Best-effort by nature: the platform may
  // have no wake lock, or may refuse one.
  useEffect(() => {
    const live = state === "listening" || state === "speaking" || state === "connecting";
    if (!live) return;
    const lock = createScreenWakeLock(findWakeLockRequester());
    void lock.acquire();
    // The browser drops the lock whenever the page hides and does not restore
    // it on return, so re-acquiring here is required rather than defensive.
    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) void lock.acquire();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      lock.release();
    };
  }, [state]);

  const systemAudioMuteLeaseRef = useRef<object | null>(null);
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (
      bridge === undefined ||
      !shouldMuteSystemAudioForOrchestrator({
        state,
        working,
        enabled: pushToTalkMutesSystemAudio,
      })
    ) {
      return;
    }
    const lease = {};
    systemAudioMuteLeaseRef.current = lease;
    const release = beginVoiceCaptureSystemAudioMute({
      setMuted: (muted) => bridge.setVoiceCaptureSystemAudioMuted({ owner: "orchestrator", muted }),
      superseded: () =>
        systemAudioMuteLeaseRef.current !== null && systemAudioMuteLeaseRef.current !== lease,
    });
    return () => {
      if (systemAudioMuteLeaseRef.current === lease) systemAudioMuteLeaseRef.current = null;
      release();
    };
  }, [pushToTalkMutesSystemAudio, state, working]);

  // The floating orb is the microphone control, but it lives in a window that
  // cannot host a session — so its taps arrive here. Held in a ref so the
  // subscription is made once rather than resubscribing on every state change.
  const toggleRef = useLatestRef(toggle);
  useEffect(() => {
    const bridge = window.desktopBridge?.orchestratorBubble;
    if (bridge?.onVoiceToggleRequested === undefined) return;
    return bridge.onVoiceToggleRequested(() => toggleRef.current());
  }, []);
}
