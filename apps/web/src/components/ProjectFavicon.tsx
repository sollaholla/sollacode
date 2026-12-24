import type { EnvironmentId } from "@t3tools/contracts";
import {
  getProjectFaviconCacheKey,
  isProjectFaviconFallbackUrl,
} from "@t3tools/shared/projectFavicon";
import { FolderIcon } from "lucide-react";
import type { ComponentType } from "react";
import { useState } from "react";
import { useAssetUrl } from "../assets/assetUrls";
import { cn } from "~/lib/utils";

const loadedProjectFaviconSrcs = new Map<string, string>();

const MONOGRAM_PALETTES = [
  "bg-gradient-to-b from-amber-500/18 to-amber-500/10 text-amber-900 ring-amber-500/25 dark:from-amber-400/20 dark:to-amber-400/10 dark:text-amber-200 dark:ring-amber-400/25",
  "bg-gradient-to-b from-sky-500/18 to-sky-500/10 text-sky-900 ring-sky-500/25 dark:from-sky-400/20 dark:to-sky-400/10 dark:text-sky-200 dark:ring-sky-400/25",
  "bg-gradient-to-b from-emerald-500/18 to-emerald-500/10 text-emerald-900 ring-emerald-500/25 dark:from-emerald-400/20 dark:to-emerald-400/10 dark:text-emerald-200 dark:ring-emerald-400/25",
  "bg-gradient-to-b from-violet-500/18 to-violet-500/10 text-violet-900 ring-violet-500/25 dark:from-violet-400/20 dark:to-violet-400/10 dark:text-violet-200 dark:ring-violet-400/25",
  "bg-gradient-to-b from-rose-500/18 to-rose-500/10 text-rose-900 ring-rose-500/25 dark:from-rose-400/20 dark:to-rose-400/10 dark:text-rose-200 dark:ring-rose-400/25",
  "bg-gradient-to-b from-cyan-500/18 to-cyan-500/10 text-cyan-900 ring-cyan-500/25 dark:from-cyan-400/20 dark:to-cyan-400/10 dark:text-cyan-200 dark:ring-cyan-400/25",
  "bg-gradient-to-b from-orange-500/18 to-orange-500/10 text-orange-900 ring-orange-500/25 dark:from-orange-400/20 dark:to-orange-400/10 dark:text-orange-200 dark:ring-orange-400/25",
  "bg-gradient-to-b from-indigo-500/18 to-indigo-500/10 text-indigo-900 ring-indigo-500/25 dark:from-indigo-400/20 dark:to-indigo-400/10 dark:text-indigo-200 dark:ring-indigo-400/25",
] as const;

function extractProjectNameFromCwd(cwd: string): string {
  const trimmed = cwd.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const segments = trimmed.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? "";
}

/**
 * Resolves the uppercase first letter (or digit) to render in the default
 * project monogram badge, falling back to `null` when no label is available.
 */
export function resolveProjectMonogramLetter(
  projectName: string | null | undefined,
  cwd: string,
): string | null {
  const source = (projectName?.trim() || extractProjectNameFromCwd(cwd)).trim();
  if (!source) return null;
  const match = source.match(/[\p{L}\p{N}]/u);
  if (!match?.[0]) return null;
  return match[0].toLocaleUpperCase();
}

function monogramPaletteClass(seed: string): string {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = (hash >>> 0) % MONOGRAM_PALETTES.length;
  return MONOGRAM_PALETTES[index] ?? MONOGRAM_PALETTES[0];
}

export function ProjectFavicon(input: {
  environmentId: EnvironmentId;
  cwd: string;
  projectName?: string | null | undefined;
  className?: string | undefined;
  fallbackIcon?: ComponentType<{ className?: string }>;
}) {
  const src = useAssetUrl(input.environmentId, {
    _tag: "project-favicon",
    cwd: input.cwd,
  });
  const monogramLetter = input.fallbackIcon
    ? null
    : resolveProjectMonogramLetter(input.projectName, input.cwd);
  const monogramSeed =
    input.projectName?.trim() || extractProjectNameFromCwd(input.cwd) || input.cwd;
  const FallbackIcon = input.fallbackIcon ?? FolderIcon;

  if (!src || isProjectFaviconFallbackUrl(src)) {
    return (
      <ProjectFaviconFallback
        className={input.className}
        icon={FallbackIcon}
        monogramLetter={monogramLetter}
        monogramSeed={monogramSeed}
      />
    );
  }

  const cacheKey = getProjectFaviconCacheKey(input.environmentId, input.cwd, src);

  return (
    <ProjectFaviconImage
      key={cacheKey}
      cacheKey={cacheKey}
      src={src}
      className={input.className}
      fallbackIcon={FallbackIcon}
      monogramLetter={monogramLetter}
      monogramSeed={monogramSeed}
    />
  );
}

function ProjectFaviconFallback({
  className,
  icon: Icon,
  monogramLetter,
  monogramSeed,
}: {
  readonly className?: string | undefined;
  readonly icon: ComponentType<{ className?: string }>;
  readonly monogramLetter: string | null;
  readonly monogramSeed: string;
}) {
  if (monogramLetter) {
    return (
      <span
        aria-hidden
        data-project-monogram={monogramLetter}
        className={cn(
          "inline-flex size-3.5 shrink-0 items-center justify-center rounded-[30%] shadow-[inset_0_1px_0_rgba(255,255,255,0.22)] ring-1 ring-inset select-none",
          monogramPaletteClass(monogramSeed),
          className,
        )}
      >
        {/* The letter is part of the drawing: its size is in viewBox units and scales with the icon. */}
        <svg viewBox="0 0 16 16" className="size-full overflow-visible">
          <text
            x="8"
            y="8.4"
            textAnchor="middle"
            dominantBaseline="central"
            fill="currentColor"
            fontSize="9.75"
            fontWeight="650"
            fontFamily="inherit"
          >
            {monogramLetter}
          </text>
        </svg>
      </span>
    );
  }
  return <Icon className={cn("size-3.5 shrink-0 text-muted-foreground/50", className)} />;
}

function ProjectFaviconImage({
  cacheKey,
  src,
  className,
  fallbackIcon: FallbackIcon,
  monogramLetter,
  monogramSeed,
}: {
  readonly cacheKey: string;
  readonly src: string;
  readonly className?: string | undefined;
  readonly fallbackIcon: ComponentType<{ className?: string }>;
  readonly monogramLetter: string | null;
  readonly monogramSeed: string;
}) {
  const [displayedSrc, setDisplayedSrc] = useState<string | null>(
    () => loadedProjectFaviconSrcs.get(cacheKey) ?? null,
  );
  const isLoading = displayedSrc !== src;
  const handleLoadError = (failedSrc: string) => {
    if (loadedProjectFaviconSrcs.get(cacheKey) === failedSrc) {
      loadedProjectFaviconSrcs.delete(cacheKey);
    }
    setDisplayedSrc((currentSrc) => (currentSrc === failedSrc ? null : currentSrc));
  };

  return (
    <>
      {displayedSrc === null ? (
        <ProjectFaviconFallback
          className={className}
          icon={FallbackIcon}
          monogramLetter={monogramLetter}
          monogramSeed={monogramSeed}
        />
      ) : null}
      {displayedSrc ? (
        <img
          src={displayedSrc}
          alt=""
          className={cn("size-3.5 shrink-0 rounded-[37.5%] object-contain", className)}
          onError={() => handleLoadError(displayedSrc)}
        />
      ) : null}
      {isLoading ? (
        <img
          src={src}
          alt=""
          className="hidden"
          onLoad={() => {
            loadedProjectFaviconSrcs.set(cacheKey, src);
            setDisplayedSrc(src);
          }}
          onError={() => handleLoadError(src)}
        />
      ) : null}
    </>
  );
}
