import {
  compareParsedStrictSemver,
  parseStrictSemver,
  type ParsedStrictSemver,
} from "@t3tools/shared/semver";

export const VIBE_RELEASE_VERSION_MAX_LENGTH = 64;

const STRICT_NUMERIC_IDENTIFIER = /^(?:0|[1-9]\d*)$/;
const DOTTED_NUMERIC_VERSION = /^(v?)((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))+)$/i;
const TRAILING_NUMERIC_SUFFIX = /^(.*?)([.-])(0|[1-9]\d*)$/;
const BARE_CALENDAR_DATE = /^\d{4}[-.]\d{2}[-.]\d{2}$/;
const BARE_YEAR_MONTH = /^\d{4}-\d{1,2}$/;

const clampVersion = (value: string): string =>
  value.length <= VIBE_RELEASE_VERSION_MAX_LENGTH
    ? value
    : value.slice(0, VIBE_RELEASE_VERSION_MAX_LENGTH);

const appendBoundedSuffix = (base: string, suffix: string): string => {
  const maxBaseLength = Math.max(1, VIBE_RELEASE_VERSION_MAX_LENGTH - suffix.length);
  const clippedBase = base.slice(0, maxBaseLength).replace(/[.-]+$/u, "");
  return clampVersion(
    `${clippedBase.length > 0 ? clippedBase : base.slice(0, maxBaseLength)}${suffix}`,
  );
};

/**
 * Increments a release version label by one patch/prerelease/build step while
 * preserving its existing prefix and formatting conventions (bounded to 64 chars).
 */
export function incrementVibeReleaseVersion(rawVersion: string): string {
  const trimmed = rawVersion.trim();
  if (trimmed.length === 0) {
    return "v0.0.1";
  }

  const parsedSemver = parseStrictSemver(trimmed);
  if (parsedSemver !== null) {
    const prefix = /^(v)/i.exec(trimmed)?.[1] ?? "";
    if (parsedSemver.prerelease.length > 0) {
      const lastSegment = parsedSemver.prerelease.at(-1)!;
      const nextPrerelease = STRICT_NUMERIC_IDENTIFIER.test(lastSegment)
        ? [...parsedSemver.prerelease.slice(0, -1), (BigInt(lastSegment) + 1n).toString()]
        : [...parsedSemver.prerelease, "1"];
      const candidate = `${prefix}${parsedSemver.major}.${parsedSemver.minor}.${parsedSemver.patch}-${nextPrerelease.join(".")}`;
      if (candidate.length <= VIBE_RELEASE_VERSION_MAX_LENGTH) {
        return candidate;
      }
    }
    return clampVersion(
      `${prefix}${parsedSemver.major}.${parsedSemver.minor}.${parsedSemver.patch + 1n}`,
    );
  }

  const dottedMatch = DOTTED_NUMERIC_VERSION.exec(trimmed);
  if (dottedMatch) {
    const prefix = dottedMatch[1] ?? "";
    const parts = (dottedMatch[2] ?? "").split(".");
    const lastPart = parts.at(-1);
    if (lastPart !== undefined && STRICT_NUMERIC_IDENTIFIER.test(lastPart)) {
      const nextParts = [...parts.slice(0, -1), (BigInt(lastPart) + 1n).toString()];
      const candidate = `${prefix}${nextParts.join(".")}`;
      if (candidate.length <= VIBE_RELEASE_VERSION_MAX_LENGTH) {
        return candidate;
      }
    }
  }

  if (!BARE_CALENDAR_DATE.test(trimmed) && !BARE_YEAR_MONTH.test(trimmed)) {
    const trailingMatch = TRAILING_NUMERIC_SUFFIX.exec(trimmed);
    if (trailingMatch) {
      const head = trailingMatch[1] ?? "";
      const separator = trailingMatch[2] ?? ".";
      const numeric = trailingMatch[3] ?? "0";
      if (head.length > 0) {
        const nextNumeric = (BigInt(numeric) + 1n).toString();
        const suffix = `${separator}${nextNumeric}`;
        const candidate = `${head}${suffix}`;
        return candidate.length <= VIBE_RELEASE_VERSION_MAX_LENGTH
          ? candidate
          : appendBoundedSuffix(head, suffix);
      }
    }
  }

  return appendBoundedSuffix(trimmed, ".1");
}

interface HighestSemverEntry {
  readonly raw: string;
  readonly parsed: ParsedStrictSemver;
}

function findHighestPriorSemver(priorVersions: ReadonlyArray<string>): HighestSemverEntry | null {
  let highest: HighestSemverEntry | null = null;
  for (const raw of priorVersions) {
    const parsed = parseStrictSemver(raw);
    if (parsed === null) continue;
    if (highest === null || compareParsedStrictSemver(parsed, highest.parsed) > 0) {
      highest = { raw, parsed };
    }
  }
  return highest;
}

export interface PriorVibeReleaseVersionSummary {
  /** Latest (or highest semver) prior shipped/claimed version to advance past, if any. */
  readonly latestVersion: string | null;
  /** Monotonic next version suggested for the upcoming release, if a prior version exists. */
  readonly suggestedNextVersion: string | null;
}

export interface ResolvedVibeReleaseVersion {
  readonly version: string | null;
  readonly autoAdjusted: boolean;
  readonly previousVersion: string | null;
}

/**
 * Resolves an auto-inferred Vibe release version so it strictly advances past
 * prior shipped (and in-flight claimed) release versions in the same scope and
 * never reuses an already-used version label.
 *
 * `priorVersions` must be ordered newest-first.
 */
export function resolveMonotonicVibeReleaseVersion(input: {
  readonly candidate: string | null | undefined;
  readonly priorVersions: ReadonlyArray<string>;
}): ResolvedVibeReleaseVersion {
  const trimmedCandidate = input.candidate?.trim().slice(0, VIBE_RELEASE_VERSION_MAX_LENGTH) ?? "";
  const candidate = trimmedCandidate.length > 0 ? trimmedCandidate : null;

  const normalizedPriors: Array<string> = [];
  for (const raw of input.priorVersions) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      normalizedPriors.push(trimmed);
    }
  }

  if (normalizedPriors.length === 0) {
    return {
      version: candidate,
      autoAdjusted: false,
      previousVersion: null,
    };
  }

  const latestVersion = normalizedPriors[0]!;
  const highestSemver = findHighestPriorSemver(normalizedPriors);
  const usedLower = new Set(normalizedPriors.map((entry) => entry.toLowerCase()));

  const collidesWithPrior = (value: string): boolean => {
    if (usedLower.has(value.toLowerCase())) {
      return true;
    }
    const parsed = parseStrictSemver(value);
    if (parsed !== null && highestSemver !== null) {
      return compareParsedStrictSemver(parsed, highestSemver.parsed) <= 0;
    }
    return false;
  };

  const nextAvailableFrom = (base: string): string => {
    let next = incrementVibeReleaseVersion(base);
    for (let step = 0; step < 1_024 && collidesWithPrior(next); step += 1) {
      next = incrementVibeReleaseVersion(next);
    }
    if (collidesWithPrior(next)) {
      let suffix = 1;
      let fallback = appendBoundedSuffix(base, `.${suffix}`);
      while (collidesWithPrior(fallback) && suffix < 10_000) {
        suffix += 1;
        fallback = appendBoundedSuffix(base, `.${suffix}`);
      }
      return fallback;
    }
    return next;
  };

  if (candidate === null) {
    const base = highestSemver?.raw ?? latestVersion;
    return {
      version: nextAvailableFrom(base),
      autoAdjusted: true,
      previousVersion: base,
    };
  }

  const candidateSemver = parseStrictSemver(candidate);
  if (candidateSemver !== null) {
    if (
      highestSemver !== null &&
      compareParsedStrictSemver(candidateSemver, highestSemver.parsed) <= 0
    ) {
      return {
        version: nextAvailableFrom(highestSemver.raw),
        autoAdjusted: true,
        previousVersion: highestSemver.raw,
      };
    }
    if (!collidesWithPrior(candidate)) {
      return {
        version: candidate,
        autoAdjusted: false,
        previousVersion: highestSemver?.raw ?? latestVersion,
      };
    }
    return {
      version: nextAvailableFrom(highestSemver?.raw ?? candidate),
      autoAdjusted: true,
      previousVersion: highestSemver?.raw ?? candidate,
    };
  }

  if (!usedLower.has(candidate.toLowerCase())) {
    return {
      version: candidate,
      autoAdjusted: false,
      previousVersion: latestVersion,
    };
  }

  return {
    version: nextAvailableFrom(candidate),
    autoAdjusted: true,
    previousVersion: candidate,
  };
}

/** Summarizes prior release versions in a scope for the Release Agent prompt. */
export function summarizePriorVibeReleaseVersions(
  priorVersions: ReadonlyArray<string>,
): PriorVibeReleaseVersionSummary {
  const normalizedPriors = priorVersions
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (normalizedPriors.length === 0) {
    return {
      latestVersion: null,
      suggestedNextVersion: null,
    };
  }
  const highestSemver = findHighestPriorSemver(normalizedPriors);
  const latestVersion = highestSemver?.raw ?? normalizedPriors[0]!;
  const resolved = resolveMonotonicVibeReleaseVersion({
    candidate: null,
    priorVersions: normalizedPriors,
  });
  return {
    latestVersion,
    suggestedNextVersion: resolved.version,
  };
}

/**
 * What a landing changed, for deciding whether its release gets a version:
 * `build` and `unknown` are versioned, `non-build` is recorded as skipped.
 */
export type VibeLandedChanges = "build" | "non-build" | "unknown";

const NON_BUILD_ROOT_DIRECTORIES = new Set(["docs", "doc", "documentation"]);
const PROSE_EXTENSIONS = new Set([".md", ".mdx", ".markdown", ".rst", ".adoc", ".txt"]);
const METADATA_FILE_STEMS = new Set([
  "license",
  "licence",
  "notice",
  "authors",
  "contributors",
  "codeowners",
  "changelog",
]);

/**
 * True for paths that never reach a project's build: anything in a root-level
 * docs folder, and prose or repository metadata files at the repository root
 * (README.md, CHANGELOG.md, LICENSE). Prose elsewhere can ship (bundled skills,
 * resources), so it counts as build-affecting, as do source, tests, scripts and
 * CI workflows.
 */
export function isVibeNonBuildPath(path: string): boolean {
  const segments = path.replaceAll("\\", "/").split("/").filter(Boolean);
  const name = segments.at(-1)?.toLowerCase();
  if (name === undefined) return false;
  if (segments.length > 1) {
    return NON_BUILD_ROOT_DIRECTORIES.has(segments[0]!.toLowerCase());
  }
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot) : "";
  const stem = dot > 0 ? name.slice(0, dot) : name;
  if (extension === ".txt") return METADATA_FILE_STEMS.has(stem);
  return (
    PROSE_EXTENSIONS.has(extension) ||
    (METADATA_FILE_STEMS.has(stem) && (extension === "" || PROSE_EXTENSIONS.has(extension)))
  );
}

/** Classifies a landing's changed paths; `null` (unreadable) counts as `unknown`. */
export function classifyVibeLandedChanges(paths: ReadonlyArray<string> | null): VibeLandedChanges {
  if (paths === null) return "unknown";
  if (paths.length === 0) return "non-build";
  return paths.every(isVibeNonBuildPath) ? "non-build" : "build";
}

/** First version a scope gets when nothing earlier carries one. */
export const VIBE_FIRST_RELEASE_VERSION = incrementVibeReleaseVersion("");
