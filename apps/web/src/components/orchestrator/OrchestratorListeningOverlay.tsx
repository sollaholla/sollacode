import { AudioLinesIcon, LoaderIcon, MicIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useOrchestratorSessionContext } from "../../orchestrator/OrchestratorSessionProvider";
import { smoothBubbleScale } from "../../orchestrator/bubblePresentation";
import {
  createVoiceSpeakerResolver,
  describeMobileVoice,
  resolveVoiceSpeaker,
  shouldShowVoiceOverlay,
  voiceOrbIntensity,
  type VoiceSpeaker,
} from "../../orchestrator/mobilePresentation";
import type { VoiceSessionState } from "../../orchestrator/realtimeSession";
import { GalacticOrb } from "./GalacticOrb";
import { useLatestRef } from "~/hooks/useLatestRef";

/**
 * A full-screen surface over the app while the orchestrator has the microphone.
 *
 * An open microphone is easy to forget about — the orb alone is a 56-pixel dot
 * beside a sidebar, and the reported experience was talking to something with
 * no idea whether it was listening. Covering the app while a session is live
 * makes the state impossible to miss and gives the transcript somewhere to go
 * that is legible from across a room.
 *
 * **Handhelds only.** On a desktop this took the screen away from the very work
 * the user was talking about, to say something the floating bubble already says
 * without owning anything. See `shouldShowVoiceOverlay`.
 *
 * Click-through is deliberate on the backdrop: the overlay is an indicator, not
 * a modal, and the user must be able to keep reading the thread underneath while
 * they talk about it.
 */
function readPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function usePrefersReducedMotion(): boolean {
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(readPrefersReducedMotion);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setPrefersReducedMotion(mediaQuery.matches);
    update();
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", update);
      return () => mediaQuery.removeEventListener("change", update);
    }
    mediaQuery.addListener(update);
    return () => mediaQuery.removeListener(update);
  }, []);

  return prefersReducedMotion;
}

export function OrchestratorListeningOverlay() {
  const session = useOrchestratorSessionContext();
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const transcriptLength = session?.transcript.length ?? 0;
  const prefersReducedMotion = usePrefersReducedMotion();
  // Re-checked on resize: rotating a tablet, or dragging a browser window
  // across a screen boundary, changes the answer.
  const [overlayAllowed, setOverlayAllowed] = useState(() => shouldShowVoiceOverlay());

  useEffect(() => {
    const update = () => setOverlayAllowed(shouldShowVoiceOverlay());
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  // Follow the conversation without the user having to reach for the screen.
  // Hooks run before the early returns below, so this cannot be moved down.
  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "end",
    });
  }, [prefersReducedMotion, transcriptLength]);

  if (session === null || !overlayAllowed) return null;

  // Connecting is deliberately included: the microphone is already open by the
  // time the session is configured, so hiding the overlay until "listening"
  // would leave the one moment the user most needs to see it uncovered.
  const live =
    session.state === "listening" || session.state === "speaking" || session.state === "connecting";
  if (!live) return null;

  const presentation = describeMobileVoice({
    state: session.state,
    canStart: session.canStart,
    canInterrupt: session.canInterrupt,
    working: session.working,
    error: session.error,
  });
  // The whole conversation, not a tail: the list scrolls now, and capping it at
  // six entries meant scrolling back simply had nothing to find.
  const recent = session.transcript;

  return (
    <div
      // Non-interactive by default so the app underneath keeps working; the
      // controls below re-enable pointer events for themselves.
      className="pointer-events-none fixed inset-0 z-40 flex flex-col items-center justify-center gap-8 bg-black/70 backdrop-blur-sm"
      aria-live="polite"
    >
      <div className="flex flex-col items-center gap-4">
        <VoiceOrb
          state={session.state}
          working={session.working}
          subscribeLevels={session.subscribeLevels}
        />
        <p className="text-2xl font-medium text-white">{presentation.title}</p>
        {presentation.hint.length > 0 ? (
          <p className="max-w-sm text-center text-sm text-white/70">{presentation.hint}</p>
        ) : null}
      </div>

      {recent.length > 0 ? (
        // `pointer-events-auto` is not optional here: the backdrop above is
        // deliberately click-through, and without re-enabling events on this
        // list a touch drag passes straight through it, so the transcript
        // cannot be scrolled at all. `overscroll-contain` keeps that drag from
        // chaining to the page underneath once it reaches an end.
        <div className="pointer-events-auto flex max-h-[32vh] w-full max-w-xl flex-col gap-2 overflow-y-auto overscroll-contain px-6">
          {recent.map((entry, index) => (
            <div
              // Append-only and never reordered, so the index is stable identity;
              // entries carry no id of their own.
              // oxlint-disable-next-line react/no-array-index-key
              key={`${index}-${entry.role}`}
              className={[
                "rounded-2xl px-4 py-2 text-sm",
                entry.role === "user"
                  ? "ml-auto max-w-[85%] bg-white/15 text-white"
                  : "mr-auto max-w-[85%] bg-white/5 text-white/90",
              ].join(" ")}
            >
              {entry.text}
            </div>
          ))}
          <div ref={transcriptEndRef} />
        </div>
      ) : null}

      <button
        type="button"
        onClick={() => session.stop()}
        className="pointer-events-auto rounded-full bg-white/15 px-6 py-3 text-sm font-medium text-white hover:bg-white/25"
      >
        Stop listening
      </button>
    </div>
  );
}
/**
 * The overlay's orb: who is talking, how loudly, and what it is doing.
 *
 * Levels arrive at animation-frame rate, so this subscribes and writes styles
 * onto the node directly rather than putting them through React — sixty
 * re-renders a second to move one shadow is not a trade worth making. The
 * component itself only re-renders when the *speaker* changes, which is a few
 * times a conversation.
 */
export function VoiceOrb({
  state,
  working = false,
  subscribeLevels,
}: {
  state: VoiceSessionState;
  /** The assistant is mid-tool-call: holding the floor with nothing audible. */
  working?: boolean;
  subscribeLevels: (
    listener: (levels: { readonly mic: number; readonly assistant: number }) => void,
  ) => () => void;
}) {
  const orbRef = useRef<HTMLDivElement | null>(null);
  const prefersReducedMotion = usePrefersReducedMotion();
  // Seeded from the state rather than hardcoded to `idle`: the first frame is
  // rendered before any level has arrived, and a connecting session that opens
  // as an idle-purple microphone is wrong in exactly the moment the overlay is
  // there to explain. The loop below refines it once levels start.
  const [speaker, setSpeaker] = useState<VoiceSpeaker>(() =>
    resolveVoiceSpeaker({ state, micLevel: 0, assistantLevel: 0, working }),
  );
  // Read inside the animation loop without making them dependencies; re-running
  // the loop on every change would restart the smoothing mid-swell.
  const stateRef = useLatestRef(state);
  const workingRef = useLatestRef(working);

  useEffect(() => {
    if (!prefersReducedMotion) return;
    setSpeaker(resolveVoiceSpeaker({ state, micLevel: 0, assistantLevel: 0, working }));
  }, [prefersReducedMotion, state, working]);

  useEffect(() => {
    let levels = { mic: 0, assistant: 0 };
    let scale = 1;
    let frame: number | null = null;
    let currentSpeaker: VoiceSpeaker = resolveVoiceSpeaker({
      state: stateRef.current,
      micLevel: 0,
      assistantLevel: 0,
      working: workingRef.current,
    });
    // Held, not raw: raw resolution flips speaker on every inter-word level
    // dip, which strobed the icon while the assistant talked.
    const resolveSpeaker = createVoiceSpeakerResolver();

    const applyReducedMotionState = () => {
      const nextSpeaker = resolveSpeaker(
        {
          state: stateRef.current,
          micLevel: levels.mic,
          assistantLevel: levels.assistant,
          working: workingRef.current,
        },
        performance.now(),
      );
      if (nextSpeaker !== currentSpeaker) {
        currentSpeaker = nextSpeaker;
        setSpeaker(nextSpeaker);
      }
      const node = orbRef.current;
      if (node !== null) {
        node.style.transform = "scale(1)";
        node.style.setProperty("--orb-intensity", "0");
      }
    };

    const unsubscribe = subscribeLevels((next) => {
      levels = next;
      if (prefersReducedMotion) {
        applyReducedMotionState();
      }
    });

    if (prefersReducedMotion) {
      applyReducedMotionState();
      return () => {
        unsubscribe();
      };
    }

    const tick = () => {
      const nextSpeaker = resolveSpeaker(
        {
          state: stateRef.current,
          micLevel: levels.mic,
          assistantLevel: levels.assistant,
          working: workingRef.current,
        },
        performance.now(),
      );
      if (nextSpeaker !== currentSpeaker) {
        currentSpeaker = nextSpeaker;
        setSpeaker(nextSpeaker);
      }

      const intensity = voiceOrbIntensity({
        speaker: nextSpeaker,
        micLevel: levels.mic,
        assistantLevel: levels.assistant,
      });
      // The same response curve the desktop orb uses, so the two surfaces move
      // alike rather than each having their own feel.
      scale = smoothBubbleScale(scale, 1 + intensity * 0.55);
      const node = orbRef.current;
      if (node !== null) {
        node.style.transform = `scale(${scale.toFixed(3)})`;
        node.style.setProperty("--orb-intensity", intensity.toFixed(3));
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);

    return () => {
      unsubscribe();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [prefersReducedMotion, subscribeLevels]);

  return (
    <div className="relative flex size-56 items-center justify-center">
      {/* The orb scales with the voice through the ref (see the loop above);
          the galaxy itself is drawn by `GalacticOrb`, shared with the
          desktop bubble and the phone route so all three surfaces are one
          object at three sizes. */}
      <GalacticOrb
        ref={orbRef}
        size={112}
        tint={speaker}
        animated={!prefersReducedMotion}
        className="transition-opacity duration-300"
        {...(prefersReducedMotion ? {} : { style: { willChange: "transform, opacity" } })}
      >
        <span data-voice-speaker={speaker} className="flex items-center justify-center">
          {speaker === "assistant" ? (
            <AudioLinesIcon size={28} strokeWidth={1.9} />
          ) : speaker === "waiting" || speaker === "connecting" ? (
            <LoaderIcon
              size={28}
              strokeWidth={1.9}
              className="animate-spin motion-reduce:animate-none"
            />
          ) : (
            <MicIcon size={28} strokeWidth={1.9} />
          )}
        </span>
      </GalacticOrb>
    </div>
  );
}
