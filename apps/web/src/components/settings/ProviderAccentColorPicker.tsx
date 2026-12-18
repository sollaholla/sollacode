"use client";

import { PipetteIcon, XIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

import { ColorSelector } from "../color-selector";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { normalizeProviderAccentColor } from "../../providerInstances";
import { cn } from "../../lib/utils";

const PROVIDER_ACCENT_SWATCHES = [
  "#2563eb",
  "#16a34a",
  "#ea580c",
  "#dc2626",
  "#7c3aed",
  "#0891b2",
] as const;

const FALLBACK_ACCENT_COLOR = PROVIDER_ACCENT_SWATCHES[0];

function clamp(value: number, min = 0, max = 1) {
  return Math.min(max, Math.max(min, value));
}

function hexToHsv(hex: string) {
  const normalized = normalizeProviderAccentColor(hex) ?? FALLBACK_ACCENT_COLOR;
  const numeric = Number.parseInt(normalized.slice(1), 16);
  const red = ((numeric >> 16) & 255) / 255;
  const green = ((numeric >> 8) & 255) / 255;
  const blue = (numeric & 255) / 255;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const delta = max - min;

  let hue = 0;
  if (delta !== 0) {
    if (max === red) {
      hue = ((green - blue) / delta) % 6;
    } else if (max === green) {
      hue = (blue - red) / delta + 2;
    } else {
      hue = (red - green) / delta + 4;
    }
    hue *= 60;
    if (hue < 0) hue += 360;
  }

  return {
    h: hue,
    s: max === 0 ? 0 : delta / max,
    v: max,
  };
}

function hsvToHex(hue: number, saturation: number, value: number) {
  const chroma = value * saturation;
  const x = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const match = value - chroma;
  const [red, green, blue] =
    hue < 60
      ? [chroma, x, 0]
      : hue < 120
        ? [x, chroma, 0]
        : hue < 180
          ? [0, chroma, x]
          : hue < 240
            ? [0, x, chroma]
            : hue < 300
              ? [x, 0, chroma]
              : [chroma, 0, x];

  return `#${[red, green, blue]
    .map((channel) =>
      Math.round((channel + match) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function parseHexColorInput(
  raw: string,
  options?: { readonly allowShort?: boolean },
): string | null {
  const trimmed = raw.trim();
  const fullMatch = /^#?([\da-f]{6})$/i.exec(trimmed);
  if (fullMatch) {
    return `#${fullMatch[1]!.toLowerCase()}`;
  }
  if (options?.allowShort) {
    const shortMatch = /^#?([\da-f]{3})$/i.exec(trimmed);
    if (shortMatch) {
      const [r, g, b] = shortMatch[1]!.toLowerCase().split("");
      return `#${r}${r}${g}${g}${b}${b}`;
    }
  }
  return null;
}

function isLightHexColor(hex: string): boolean {
  const normalized = normalizeProviderAccentColor(hex) ?? FALLBACK_ACCENT_COLOR;
  const numeric = Number.parseInt(normalized.slice(1), 16);
  const red = (numeric >> 16) & 255;
  const green = (numeric >> 8) & 255;
  const blue = numeric & 255;
  // Relative luminance (WCAG sRGB threshold ~0.55 keeps dark ink on yellow/pastel fills).
  const luminance = (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
  return luminance > 0.62;
}

export function ProviderCustomColorPanel(props: {
  readonly value: string;
  readonly onCommit: (value: string) => void;
}) {
  const { onCommit } = props;
  const [hsv, setHsv] = useState(() => hexToHsv(props.value));
  const currentColor = hsvToHex(hsv.h, hsv.s, hsv.v);
  const [hexDraft, setHexDraft] = useState(currentColor);
  const isEditingHexRef = useRef(false);

  useEffect(() => {
    if (isEditingHexRef.current) return;
    const nextHsv = hexToHsv(props.value);
    setHsv(nextHsv);
    setHexDraft(hsvToHex(nextHsv.h, nextHsv.s, nextHsv.v));
  }, [props.value]);

  const commitHsv = useCallback(
    (nextHsv: typeof hsv) => {
      const nextColor = hsvToHex(nextHsv.h, nextHsv.s, nextHsv.v);
      setHsv(nextHsv);
      setHexDraft(nextColor);
      onCommit(nextColor);
    },
    [onCommit],
  );

  const updateFromPlane = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const bounds = event.currentTarget.getBoundingClientRect();
      const saturation = clamp((event.clientX - bounds.left) / bounds.width);
      const value = 1 - clamp((event.clientY - bounds.top) / bounds.height);
      commitHsv({ ...hsv, s: saturation, v: value });
    },
    [commitHsv, hsv],
  );

  const updateFromHue = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const bounds = event.currentTarget.getBoundingClientRect();
      commitHsv({ ...hsv, h: clamp((event.clientX - bounds.left) / bounds.width) * 360 });
    },
    [commitHsv, hsv],
  );

  const handlePlaneKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 0.15 : 0.05;
      switch (event.key) {
        case "ArrowRight":
          event.preventDefault();
          commitHsv({ ...hsv, s: clamp(hsv.s + step) });
          return;
        case "ArrowLeft":
          event.preventDefault();
          commitHsv({ ...hsv, s: clamp(hsv.s - step) });
          return;
        case "ArrowUp":
          event.preventDefault();
          commitHsv({ ...hsv, v: clamp(hsv.v + step) });
          return;
        case "ArrowDown":
          event.preventDefault();
          commitHsv({ ...hsv, v: clamp(hsv.v - step) });
          return;
        case "PageUp":
          event.preventDefault();
          commitHsv({ ...hsv, v: clamp(hsv.v + 0.15) });
          return;
        case "PageDown":
          event.preventDefault();
          commitHsv({ ...hsv, v: clamp(hsv.v - 0.15) });
          return;
        case "Home":
          event.preventDefault();
          commitHsv(event.shiftKey ? { ...hsv, v: 0 } : { ...hsv, s: 0 });
          return;
        case "End":
          event.preventDefault();
          commitHsv(event.shiftKey ? { ...hsv, v: 1 } : { ...hsv, s: 1 });
          return;
        default:
          return;
      }
    },
    [commitHsv, hsv],
  );

  const handleHueKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 15 : 5;
      switch (event.key) {
        case "ArrowRight":
        case "ArrowUp":
          event.preventDefault();
          commitHsv({ ...hsv, h: (hsv.h + step) % 360 });
          return;
        case "ArrowLeft":
        case "ArrowDown":
          event.preventDefault();
          commitHsv({ ...hsv, h: (hsv.h - step + 360) % 360 });
          return;
        case "PageUp":
          event.preventDefault();
          commitHsv({ ...hsv, h: (hsv.h + 30) % 360 });
          return;
        case "PageDown":
          event.preventDefault();
          commitHsv({ ...hsv, h: (hsv.h - 30 + 360) % 360 });
          return;
        case "Home":
          event.preventDefault();
          commitHsv({ ...hsv, h: 0 });
          return;
        case "End":
          event.preventDefault();
          commitHsv({ ...hsv, h: 359 });
          return;
        default:
          return;
      }
    },
    [commitHsv, hsv],
  );

  const commitHexDraftOrReset = useCallback(
    (rawValue: string) => {
      const parsed = parseHexColorInput(rawValue, { allowShort: true });
      if (parsed) {
        setHsv(hexToHsv(parsed));
        setHexDraft(parsed);
        onCommit(parsed);
      } else {
        setHexDraft(currentColor);
      }
    },
    [currentColor, onCommit],
  );

  const handlePointerDown = (handler: (event: PointerEvent<HTMLDivElement>) => void) => {
    return (event: PointerEvent<HTMLDivElement>) => {
      event.currentTarget.setPointerCapture(event.pointerId);
      handler(event);
    };
  };

  return (
    <div className="w-56 bg-popover">
      <div
        role="slider"
        tabIndex={0}
        aria-label="Accent color saturation and brightness"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(hsv.s * 100)}
        aria-valuetext={`Saturation ${Math.round(hsv.s * 100)}%, brightness ${Math.round(hsv.v * 100)}%, ${currentColor}`}
        className="relative h-36 cursor-crosshair touch-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        style={{
          backgroundColor: `hsl(${hsv.h} 100% 50%)`,
          backgroundImage:
            "linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent)",
        }}
        onPointerDown={handlePointerDown(updateFromPlane)}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            updateFromPlane(event);
          }
        }}
        onKeyDown={handlePlaneKeyDown}
      >
        <span
          className="pointer-events-none absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgb(0_0_0/0.35)]"
          style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%` }}
        />
      </div>
      <div className="grid min-w-0 gap-3 p-3">
        <div
          role="slider"
          tabIndex={0}
          aria-label="Accent color hue"
          aria-valuemin={0}
          aria-valuemax={360}
          aria-valuenow={Math.round(hsv.h)}
          aria-valuetext={`${Math.round(hsv.h)} degrees`}
          className="relative h-3 cursor-pointer touch-none rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          style={{
            background: "linear-gradient(to right, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)",
          }}
          onPointerDown={handlePointerDown(updateFromHue)}
          onPointerMove={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              updateFromHue(event);
            }
          }}
          onKeyDown={handleHueKeyDown}
        >
          <span
            className="pointer-events-none absolute top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgb(0_0_0/0.35)]"
            style={{ left: `${(hsv.h / 360) * 100}%`, backgroundColor: currentColor }}
          />
        </div>
        <input
          value={hexDraft}
          onFocus={() => {
            isEditingHexRef.current = true;
          }}
          onChange={(event) => {
            const raw = event.currentTarget.value;
            setHexDraft(raw);
            const parsed = parseHexColorInput(raw);
            if (parsed) {
              setHsv(hexToHsv(parsed));
              onCommit(parsed);
            }
          }}
          onBlur={(event) => {
            isEditingHexRef.current = false;
            commitHexDraftOrReset(event.currentTarget.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitHexDraftOrReset(event.currentTarget.value);
            }
          }}
          className="h-11 w-full min-w-0 rounded-md border border-input bg-background px-2 font-mono text-base text-foreground outline-none transition-colors focus:border-ring sm:h-8 sm:text-xs pointer-coarse:h-11 pointer-coarse:text-base"
          aria-label="Custom hex accent color"
          spellCheck={false}
        />
      </div>
    </div>
  );
}

function ProviderCustomColorPicker(props: {
  readonly displayName: string;
  readonly value: string | undefined;
  readonly selected: boolean;
  readonly onCommit: (value: string) => void;
}) {
  const normalized = normalizeProviderAccentColor(props.value) ?? FALLBACK_ACCENT_COLOR;

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn(
              "relative flex size-6 cursor-pointer items-center justify-center rounded-full text-white transition-transform duration-200 max-md:size-11 pointer-coarse:size-11 active:scale-90",
              "hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
            )}
            aria-label={`Choose custom accent color for ${props.displayName}`}
          >
            <span
              className={cn(
                "flex size-6 items-center justify-center rounded-full transition-colors",
                !props.selected && "border border-border/80 bg-muted text-foreground",
              )}
              style={
                props.selected
                  ? {
                      backgroundColor: normalized,
                      boxShadow: `inset 0 0 0 2px var(--card), 0 0 0 2px ${normalized}`,
                    }
                  : undefined
              }
            >
              <PipetteIcon
                className={cn(
                  "size-3",
                  props.selected
                    ? isLightHexColor(normalized)
                      ? "text-zinc-900"
                      : "text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.4)]"
                    : "text-foreground/80",
                )}
                aria-hidden
              />
            </span>
          </button>
        }
      />
      <PopoverPopup
        side="bottom"
        align="start"
        sideOffset={6}
        className="overflow-hidden rounded-md p-0 [--viewport-inline-padding:0px] [&_[data-slot=popover-viewport]]:p-0"
      >
        <ProviderCustomColorPanel value={normalized} onCommit={props.onCommit} />
      </PopoverPopup>
    </Popover>
  );
}

export function ProviderAccentColorPicker(props: {
  readonly displayName: string;
  readonly value: string | undefined;
  readonly onCommit: (value: string) => void;
  readonly description?: string;
  readonly commitDelayMs?: number;
}) {
  const { commitDelayMs = 0, description, displayName, onCommit, value } = props;
  const [optimisticValue, setOptimisticValue] = useState(() => value ?? "");
  const commitTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingCommitRef = useRef<string | null>(null);
  const onCommitRef = useRef(onCommit);

  useEffect(() => {
    onCommitRef.current = onCommit;
  }, [onCommit]);

  useEffect(() => {
    if (pendingCommitRef.current !== null) return;
    setOptimisticValue(value ?? "");
  }, [value]);

  useEffect(() => {
    return () => {
      if (commitTimeoutRef.current !== null) {
        clearTimeout(commitTimeoutRef.current);
      }
      const pendingCommit = pendingCommitRef.current;
      if (pendingCommit !== null) {
        onCommitRef.current(pendingCommit);
      }
    };
  }, []);

  const commitAccentColor = useCallback(
    (value: string) => {
      const normalizedValue = normalizeProviderAccentColor(value) ?? "";
      setOptimisticValue(normalizedValue);

      if (commitDelayMs <= 0) {
        pendingCommitRef.current = null;
        if (commitTimeoutRef.current !== null) {
          clearTimeout(commitTimeoutRef.current);
          commitTimeoutRef.current = null;
        }
        onCommit(normalizedValue);
        return;
      }

      pendingCommitRef.current = normalizedValue;
      if (commitTimeoutRef.current !== null) {
        clearTimeout(commitTimeoutRef.current);
      }
      commitTimeoutRef.current = setTimeout(() => {
        commitTimeoutRef.current = null;
        const pendingCommit = pendingCommitRef.current;
        pendingCommitRef.current = null;
        if (pendingCommit !== null) {
          onCommitRef.current(pendingCommit);
        }
      }, commitDelayMs);
    },
    [commitDelayMs, onCommit],
  );

  const normalized = normalizeProviderAccentColor(optimisticValue);
  const selectedValue =
    normalized &&
    PROVIDER_ACCENT_SWATCHES.includes(normalized as (typeof PROVIDER_ACCENT_SWATCHES)[number])
      ? normalized
      : "";
  const customSelected = Boolean(normalized && selectedValue === "");

  return (
    <div className="grid gap-2">
      <span className="text-xs font-medium text-foreground">Accent color</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2 max-md:gap-3 pointer-coarse:gap-3">
        <ProviderCustomColorPicker
          displayName={displayName}
          value={normalized}
          selected={customSelected}
          onCommit={commitAccentColor}
        />
        <ColorSelector
          key={selectedValue}
          colors={[...PROVIDER_ACCENT_SWATCHES]}
          defaultValue={selectedValue}
          size="lg"
          onColorSelect={commitAccentColor}
          className="flex-wrap gap-1.5 max-md:gap-5 pointer-coarse:gap-5"
        />
        {normalized ? (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7 shrink-0 text-muted-foreground max-md:size-11 pointer-coarse:size-11"
            onClick={() => commitAccentColor("")}
            aria-label={`Clear accent color for ${displayName}`}
          >
            <XIcon className="size-3.5" aria-hidden />
          </Button>
        ) : null}
      </div>
      {description ? <span className="text-xs text-muted-foreground">{description}</span> : null}
    </div>
  );
}
