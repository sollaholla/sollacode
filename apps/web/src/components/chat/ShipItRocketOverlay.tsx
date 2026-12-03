import { useEffect } from "react";
import { createPortal } from "react-dom";

export interface ShipItRocketLaunch {
  readonly id: number;
  readonly originX: number | null;
}

interface ShipItRocketOverlayProps {
  readonly launch: ShipItRocketLaunch | null;
  readonly onComplete: (launchId: number) => void;
}

const LAUNCH_FALLBACK_TIMEOUT_MS = 1_650;

/**
 * One-shot rocket takeoff celebration overlay shown when the user confirms a
 * "Ship it" CTA. Unmounts itself cleanly once the finite launch animation
 * finishes so zero idle animations or timers remain active.
 */
export function ShipItRocketOverlay({ launch, onComplete }: ShipItRocketOverlayProps) {
  useEffect(() => {
    if (launch === null) return;
    const timer = window.setTimeout(() => onComplete(launch.id), LAUNCH_FALLBACK_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [launch, onComplete]);

  if (launch === null || typeof document === "undefined") {
    return null;
  }

  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1024;
  const leftPx =
    launch.originX !== null && Number.isFinite(launch.originX)
      ? Math.min(Math.max(64, launch.originX), Math.max(64, viewportWidth - 64))
      : Math.round(viewportWidth / 2);

  return createPortal(
    <div
      key={launch.id}
      data-ship-it-rocket-overlay={launch.id}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[9999] overflow-hidden"
    >
      <div
        className="ship-it-rocket-launch fixed bottom-16"
        style={{ left: `${leftPx}px` }}
        onAnimationEnd={(event) => {
          if (event.target === event.currentTarget) {
            onComplete(launch.id);
          }
        }}
      >
        <div className="relative flex flex-col items-center">
          <svg
            viewBox="0 0 64 96"
            width="58"
            height="86"
            fill="none"
            className="drop-shadow-[0_0_16px_rgba(251,146,60,0.72)]"
          >
            {/* Exhaust flame */}
            <path
              className="ship-it-rocket-flame"
              d="M32 94C25 83 22 73 25 65H39C42 73 39 83 32 94Z"
              fill="url(#ship-it-flame-outer)"
            />
            <path
              className="ship-it-rocket-flame"
              d="M32 85C28.5 78 27 72 28.8 66H35.2C37 72 35.5 78 32 85Z"
              fill="url(#ship-it-flame-inner)"
            />
            {/* Side fins */}
            <path d="M20 47L9 61L20 63V47Z" fill="#ea580c" />
            <path d="M44 47L55 61L44 63V47Z" fill="#ea580c" />
            {/* Fuselage */}
            <path
              d="M32 6C23 16 19 29 19 46V63H45V46C45 29 41 16 32 6Z"
              fill="url(#ship-it-body)"
              stroke="#fb923c"
              strokeWidth="1.5"
            />
            {/* Nose cone highlight */}
            <path d="M32 6C27 12 24 18 22.5 24H41.5C40 18 37 12 32 6Z" fill="#f97316" />
            {/* Porthole window */}
            <circle cx="32" cy="36" r="6.5" fill="#0ea5e9" stroke="#fef3c7" strokeWidth="2.2" />
            <circle cx="30" cy="34" r="2" fill="#e0f2fe" />
            {/* Engine nozzle */}
            <rect x="24" y="62" width="16" height="5" rx="2" fill="#78350f" />
            <defs>
              <linearGradient
                id="ship-it-body"
                x1="19"
                y1="10"
                x2="45"
                y2="62"
                gradientUnits="userSpaceOnUse"
              >
                <stop stopColor="#fffbeb" />
                <stop offset="1" stopColor="#fde68a" />
              </linearGradient>
              <linearGradient
                id="ship-it-flame-outer"
                x1="32"
                y1="65"
                x2="32"
                y2="94"
                gradientUnits="userSpaceOnUse"
              >
                <stop stopColor="#fb923c" />
                <stop offset="0.55" stopColor="#f59e0b" />
                <stop offset="1" stopColor="#ef4444" stopOpacity="0.15" />
              </linearGradient>
              <linearGradient
                id="ship-it-flame-inner"
                x1="32"
                y1="66"
                x2="32"
                y2="85"
                gradientUnits="userSpaceOnUse"
              >
                <stop stopColor="#fef9c3" />
                <stop offset="1" stopColor="#fbbf24" stopOpacity="0.4" />
              </linearGradient>
            </defs>
          </svg>
          <span className="ship-it-rocket-trail mt-1 h-24 w-2 rounded-full bg-gradient-to-b from-amber-300/80 via-orange-500/45 to-transparent blur-[2px]" />
        </div>
      </div>
    </div>,
    document.body,
  );
}
