import { agentOrb, type AgentAvatarMood } from "@t3tools/client-runtime/state/agent-appearance";
import {
  AGENT_AVATAR_TURN_EASING,
  agentAvatarMoodGesture,
  hasAgentAvatarRestingMotion,
  isAgentAvatarMovingMood,
  scheduleAgentAvatarMotion,
  type AgentAvatarGesture,
} from "@t3tools/client-runtime/state/agent-avatar-motion";
import { memo, useEffect, useRef } from "react";

import { isIosWebKit } from "../../browser/isIosWebKit";
import { useReleaseImageOnUnmount } from "../../lib/useReleaseImageOnUnmount";
import { cn } from "../../lib/utils";
import { orbClipUrl, orbLayerUrl } from "./agentOrbAssets";

/** One observer for every avatar on screen; disconnects once none are mounted. */
const visibilityListeners = new WeakMap<Element, (visible: boolean) => void>();
let sharedObserver: IntersectionObserver | undefined;
let observedCount = 0;
function observeVisibility(element: Element, listener: (visible: boolean) => void): () => void {
  sharedObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) visibilityListeners.get(entry.target)?.(entry.isIntersecting);
  });
  const observer = sharedObserver;
  visibilityListeners.set(element, listener);
  observedCount += 1;
  observer.observe(element);
  return () => {
    observer.unobserve(element);
    visibilityListeners.delete(element);
    observedCount = Math.max(0, observedCount - 1);
    if (observedCount === 0 && sharedObserver === observer) {
      observer.disconnect();
      sharedObserver = undefined;
    }
  };
}

const prefersReducedMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches === true;

/**
 * Releases a detached `<video>` element's media pipeline so Safari/WebKit
 * immediately reclaims its AVPlayer decoder and IOSurface buffers.
 */
function releaseVideoDecoder(clip: HTMLVideoElement | null): void {
  if (!clip || clip.isConnected) return;
  try {
    clip.pause();
    clip.removeAttribute("src");
    clip.load();
  } catch {
    // Minimal test DOM implementations may omit media reload hooks.
  }
}

/**
 * Decorative identity; the adjacent agent name and presence label supply
 * accessible text. Stacked images, so at rest every move is a transform on the
 * compositor and nothing repaints. While `live`, working, or talking, the
 * pre-rendered clip of the galaxy turning in 3D plays between the stills and
 * the glass, only while it can be seen, and at one steady speed.
 */
export const AgentGlyph = memo(function AgentGlyph(props: {
  readonly agentId: string;
  readonly online: boolean;
  readonly avatarColor?: number | null | undefined;
  /** What the agent is doing; offline agents sleep whatever this says. */
  readonly mood?: AgentAvatarMood | undefined;
  /** Always play the 3D clip while visible and online, regardless of mood. */
  readonly live?: boolean | undefined;
  readonly className?: string;
}) {
  const { agentId, online, avatarColor } = props;
  const mood = props.mood ?? "idle";
  const playClip =
    online && !isIosWebKit() && (props.live === true || isAgentAvatarMovingMood(mood));
  const rootRef = useRef<HTMLSpanElement>(null);
  const deepRef = useRef<HTMLImageElement>(null);
  const dustRef = useRef<HTMLImageElement>(null);
  const glassRef = useRef<HTMLImageElement>(null);
  const clipRef = useRef<HTMLVideoElement>(null);
  const playing = useRef<ReadonlyArray<Animation>>([]);
  const angles = useRef({ deep: 0, dust: 0 });
  const moodRef = useRef(mood);
  const orb = agentOrb(agentId, avatarColor).name;
  const deepSrc = orbLayerUrl(orb, "deep");
  const dustSrc = orbLayerUrl(orb, "dust");
  const glassSrc = orbLayerUrl(orb, "glass");

  useReleaseImageOnUnmount(deepRef, deepSrc);
  useReleaseImageOnUnmount(dustRef, dustSrc);
  useReleaseImageOnUnmount(glassRef, glassSrc);

  const play = useRef((gesture: AgentAvatarGesture) => {
    const root = rootRef.current;
    if (!root || typeof root.animate !== "function") return;
    for (const animation of playing.current) animation.cancel();
    const started: Animation[] = [];
    const options = { duration: gesture.duration };
    if (gesture.root) started.push(root.animate([...gesture.root] as Keyframe[], options));
    if (gesture.turn && !clipRef.current) {
      for (const [layer, element] of [
        ["deep", deepRef.current],
        ["dust", dustRef.current],
      ] as const) {
        if (!element) continue;
        const from = angles.current[layer];
        const to = from + gesture.turn[layer];
        const turning = element.animate(
          [{ transform: `rotate(${from}deg)` }, { transform: `rotate(${to}deg)` }],
          { ...options, easing: AGENT_AVATAR_TURN_EASING },
        );
        // The layer stays where the turn left it, with nothing left running.
        turning.onfinish = () => {
          angles.current[layer] = to % 360;
          element.style.transform = `rotate(${to % 360}deg)`;
        };
        started.push(turning);
      }
    }
    playing.current = started;
  }).current;

  useEffect(() => {
    const previous = moodRef.current;
    moodRef.current = mood;
    if (previous === mood || !online || prefersReducedMotion()) return;
    const gesture = agentAvatarMoodGesture(mood);
    if (gesture) play(gesture);
  }, [mood, online, play]);

  const hasRestingMotion = hasAgentAvatarRestingMotion(mood);

  useEffect(() => {
    const root = rootRef.current;
    if (!online || !root || (!playClip && !hasRestingMotion)) {
      for (const animation of playing.current) animation.cancel();
      playing.current = [];
      return;
    }
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    let visible = false;
    let cancel: (() => void) | undefined;
    const update = () => {
      const shown = visible && document.visibilityState !== "hidden" && !preference.matches;
      const clip = clipRef.current;
      if (clip) {
        // A paused clip costs nothing, and its last frame simply stays.
        if (shown) void clip.play().catch(() => undefined);
        else clip.pause();
        return;
      }
      if (!shown || !hasRestingMotion || typeof root.animate !== "function") {
        cancel?.();
        cancel = undefined;
        return;
      }
      cancel ??= scheduleAgentAvatarMotion(
        agentId,
        {
          play,
          rest: () => {
            for (const animation of playing.current) animation.cancel();
            playing.current = [];
          },
        },
        { avatarColor, mood: () => moodRef.current },
      );
    };
    const stopObserving = observeVisibility(root, (isVisible) => {
      visible = isVisible;
      update();
    });
    preference.addEventListener("change", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      stopObserving();
      preference.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", update);
      cancel?.();
    };
  }, [agentId, avatarColor, hasRestingMotion, playClip, online, play]);

  useEffect(() => {
    if (!playClip) return;
    const clip = clipRef.current;
    const clipSrc = orbClipUrl(orb);
    if (clip && clip.getAttribute("src") !== clipSrc) {
      clip.setAttribute("src", clipSrc);
    }
    return () => {
      releaseVideoDecoder(clip);
    };
  }, [orb, playClip]);

  const image = "pointer-events-none absolute inset-0 size-full select-none object-contain";
  return (
    <span
      ref={rootRef}
      aria-hidden="true"
      data-agent-avatar={agentId}
      data-orb={orb}
      data-online={online}
      data-mood={online ? mood : "sleeping"}
      className={cn("relative inline-block size-7 shrink-0", props.className)}
    >
      <span
        className={cn(
          // Clipped, so a turning square never overhangs into a scroll container.
          "absolute inset-0 overflow-hidden rounded-full",
          !online && "brightness-[.62] saturate-[.3]",
        )}
      >
        <img
          ref={deepRef}
          src={deepSrc}
          fetchPriority="low"
          decoding="async"
          alt=""
          draggable={false}
          width={80}
          height={80}
          className={image}
        />
        <img
          ref={dustRef}
          src={dustSrc}
          fetchPriority="low"
          decoding="async"
          alt=""
          draggable={false}
          width={80}
          height={80}
          className={image}
        />
        {playClip ? (
          <video
            ref={clipRef}
            src={orbClipUrl(orb)}
            muted
            loop
            playsInline
            preload="metadata"
            className="pointer-events-none absolute inset-0 size-full rounded-full object-cover"
          />
        ) : null}
      </span>
      <img
        ref={glassRef}
        src={glassSrc}
        fetchPriority="low"
        decoding="async"
        alt=""
        draggable={false}
        width={80}
        height={80}
        className={image}
      />
    </span>
  );
});
