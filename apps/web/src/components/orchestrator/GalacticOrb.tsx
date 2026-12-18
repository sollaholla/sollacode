import { type CSSProperties, type ReactNode, type Ref, useEffect, useRef } from "react";

import { isIosWebKit } from "../../browser/isIosWebKit";
import { cn } from "../../lib/utils";
import { ORCHESTRATOR_ORB } from "@t3tools/client-runtime/state/agent-appearance";
import type { VoiceSessionState } from "~/orchestrator/realtimeSession";
import { orbClipUrl, orbLayerUrl } from "../agents/agentOrbAssets";
import "./galactic-orb.css";

export type OrbTint = "connecting" | "assistant" | "user" | "waiting" | "idle" | "error";

/** The orb is always black and gold; what it is doing shows in the light around it. */
const HALOS: Record<OrbTint, string> = {
  idle: "#b9770f",
  assistant: "#ffc83a",
  user: "#ffe9a0",
  waiting: "#e8962a",
  connecting: "#8d6a34",
  error: "#fb4a6d",
};

/**
 * The orchestrator: black glass and gold, a burning eye in a sphere. At rest it
 * is stacked stills and costs nothing; while `animated`, a pre-rendered clip of
 * the galaxy turning in 3D plays between them and the glass.
 */
export function GalacticOrb({
  size,
  tint,
  animated = false,
  intensity = 0,
  scale = 1,
  className,
  style,
  ref,
  children,
}: {
  /** Sphere diameter. The corona and halo extend only 12% beyond each edge. */
  readonly size: number;
  readonly tint: OrbTint;
  /** Pause every decorative layer, for previews and reduced motion. */
  readonly animated?: boolean;
  readonly intensity?: number;
  readonly scale?: number;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly ref?: Ref<HTMLDivElement>;
  readonly children?: ReactNode;
}) {
  const clipRef = useRef<HTMLVideoElement>(null);
  const mountClip = !isIosWebKit();
  const vars = {
    "--orb-size": `${size}px`,
    "--orb-edge": HALOS[tint],
    "--orb-intensity": intensity,
    transform: `scale(${scale})`,
    ...style,
  } as CSSProperties;

  // Only `animated` (plus page visibility / reduced motion) touches the clip.
  // It changes when a session starts or ends; anything following speech would
  // change many times a minute and show as a jump.
  useEffect(() => {
    const clip = clipRef.current;
    if (!clip) return;
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => {
      const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (animated && !hidden && !preference.matches) void clip.play().catch(() => undefined);
      else clip.pause();
    };
    sync();
    preference.addEventListener?.("change", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      preference.removeEventListener?.("change", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [animated]);

  useEffect(() => {
    if (!mountClip) return;
    const clip = clipRef.current;
    const clipSrc = orbClipUrl(ORCHESTRATOR_ORB);
    if (clip && clip.getAttribute("src") !== clipSrc) {
      clip.setAttribute("src", clipSrc);
    }
    return () => {
      if (!clip || clip.isConnected) return;
      try {
        clip.pause();
        clip.removeAttribute("src");
        clip.load();
      } catch {
        // Minimal test DOM implementations may omit media reload hooks.
      }
    };
  }, [mountClip]);

  return (
    <div
      ref={ref}
      className={cn("galactic-orb", className)}
      style={vars}
      data-orb-tint={tint}
      data-orb-animated={animated || undefined}
    >
      <div className="galactic-orb__halo" aria-hidden />
      <img
        className="galactic-orb__corona"
        src={orbLayerUrl(ORCHESTRATOR_ORB, "corona")}
        fetchPriority="low"
        alt=""
        draggable={false}
      />
      <div className="galactic-orb__sphere" aria-hidden>
        <img
          src={orbLayerUrl(ORCHESTRATOR_ORB, "deep")}
          alt=""
          draggable={false}
          fetchPriority="low"
        />
        <img
          src={orbLayerUrl(ORCHESTRATOR_ORB, "dust")}
          alt=""
          draggable={false}
          fetchPriority="low"
        />
        {/* Always here on non-iOS so pausing keeps its place; skipped on iOS WebKit
            where CoreMedia/AVPlayer hardware decoders contribute to Jetsam kills. */}
        {mountClip ? (
          <video
            ref={clipRef}
            src={orbClipUrl(ORCHESTRATOR_ORB)}
            muted
            loop
            playsInline
            preload="none"
          />
        ) : null}
        <img
          src={orbLayerUrl(ORCHESTRATOR_ORB, "glass")}
          alt=""
          draggable={false}
          fetchPriority="low"
        />
      </div>
      <div className="galactic-orb__glyph">{children}</div>
    </div>
  );
}

export function resolveVoiceOrbTint(
  state: VoiceSessionState,
  working: boolean,
  live: boolean,
): OrbTint {
  if (!live) return state === "error" ? "error" : "idle";
  if (state === "connecting") return "connecting";
  if (working) return "waiting";
  if (state === "speaking") return "assistant";
  return "user";
}
