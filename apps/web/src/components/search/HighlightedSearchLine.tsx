import { getFiletypeFromFileName } from "@pierre/diffs";
import type { ProjectContentMatch } from "@t3tools/contracts";
import { memo, Suspense, use, type CSSProperties } from "react";

import type { DiffThemeName } from "~/lib/diffRendering";
import { ensureTokenContrast } from "~/lib/diffTokenContrast";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";

import { RenderErrorBoundary } from "../RenderErrorBoundary";

export interface SearchLineRange {
  readonly start: number;
  readonly end: number;
}

interface CodeToken {
  readonly content: string;
  readonly offset: number;
  readonly color?: string;
  readonly fontStyle?: number;
}

interface Segment {
  readonly content: string;
  readonly isMatch: boolean;
  readonly start: number;
  readonly end: number;
  readonly token: CodeToken;
}

// Conservative painted row backgrounds used to guarantee >= 4.5:1 WCAG AA
// contrast for Shiki tokens in both selected and unselected rows.
const SEARCH_ROW_SURFACE_HEX = {
  dark: {
    default: "#18181b",
    selected: "#3a3222",
  },
  light: {
    default: "#f4f4f5",
    selected: "#e5decb",
  },
} as const;

const DEFAULT_LEADING_CONTEXT_CHARS = 18;

export function computeSearchLineWindow(
  line: string,
  ranges: ReadonlyArray<SearchLineRange>,
  leadingContext = DEFAULT_LEADING_CONTEXT_CHARS,
): { readonly sliceStart: number; readonly elidedLeading: boolean } {
  const firstMatch = ranges[0];
  if (!firstMatch || firstMatch.start <= leadingContext + 4 || line.length <= leadingContext + 12) {
    return { sliceStart: 0, elidedLeading: false };
  }
  const sliceStart = Math.max(0, firstMatch.start - leadingContext);
  return { sliceStart, elidedLeading: sliceStart > 0 };
}

function normalizeRanges(match: ProjectContentMatch): SearchLineRange[] {
  const ranges = match.matchRanges
    .map((range) => ({
      start: Math.max(0, Math.min(match.lineContent.length, range.start)),
      end: Math.max(0, Math.min(match.lineContent.length, range.end)),
    }))
    .filter((range) => range.end > range.start)
    .toSorted((left, right) => left.start - right.start);

  const merged: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function splitToken(
  line: string,
  token: CodeToken,
  ranges: ReadonlyArray<SearchLineRange>,
): Segment[] {
  const segments: Segment[] = [];
  const tokenEnd = token.offset + token.content.length;
  let cursor = token.offset;

  for (const range of ranges) {
    if (range.end <= cursor) continue;
    if (range.start >= tokenEnd) break;

    const matchStart = Math.max(cursor, range.start);
    if (matchStart > cursor) {
      segments.push({
        content: line.slice(cursor, matchStart),
        isMatch: false,
        start: cursor,
        end: matchStart,
        token,
      });
    }

    const matchEnd = Math.min(tokenEnd, range.end);
    segments.push({
      content: line.slice(matchStart, matchEnd),
      isMatch: true,
      start: matchStart,
      end: matchEnd,
      token,
    });
    cursor = matchEnd;
  }

  if (cursor < tokenEnd) {
    segments.push({
      content: line.slice(cursor, tokenEnd),
      isMatch: false,
      start: cursor,
      end: tokenEnd,
      token,
    });
  }
  return segments;
}

function tokenStyle(token: CodeToken, surfaceHex: string, includeColor: boolean): CSSProperties {
  const fontStyle = token.fontStyle ?? 0;
  const adjustedColor = includeColor ? ensureTokenContrast(token.color, surfaceHex) : undefined;
  return {
    ...(adjustedColor ? { color: adjustedColor } : {}),
    ...(fontStyle & 1 ? { fontStyle: "italic" } : {}),
    ...(fontStyle & 2 ? { fontWeight: 700 } : {}),
    ...(fontStyle & 4 ? { textDecoration: "underline" } : {}),
  };
}

function clipSegmentsToWindow(
  segments: ReadonlyArray<Segment>,
  sliceStart: number,
): ReadonlyArray<Segment> {
  if (sliceStart <= 0) return segments;
  const clipped: Segment[] = [];
  for (const segment of segments) {
    if (segment.end <= sliceStart) continue;
    if (segment.start < sliceStart) {
      const trim = sliceStart - segment.start;
      clipped.push({
        ...segment,
        start: sliceStart,
        content: segment.content.slice(trim),
      });
    } else {
      clipped.push(segment);
    }
  }
  return clipped;
}

function HighlightedTokens(props: {
  readonly line: string;
  readonly ranges: ReadonlyArray<SearchLineRange>;
  readonly tokens: ReadonlyArray<CodeToken>;
  readonly surfaceHex: string;
}) {
  const { sliceStart, elidedLeading } = computeSearchLineWindow(props.line, props.ranges);
  const segments = clipSegmentsToWindow(
    props.tokens.flatMap((token) => splitToken(props.line, token, props.ranges)),
    sliceStart,
  );

  return (
    <>
      {elidedLeading ? (
        <span className="text-muted-foreground" aria-hidden="true">
          …
        </span>
      ) : null}
      {segments.map((segment) =>
        segment.isMatch ? (
          <mark
            className="rounded-[2px] bg-gold-500/25 px-0.5 font-semibold text-foreground dark:bg-gold-400/28"
            key={`${segment.start}:${segment.end}:match`}
            style={tokenStyle(segment.token, props.surfaceHex, false)}
          >
            {segment.content}
          </mark>
        ) : (
          <span
            key={`${segment.start}:${segment.end}:code`}
            style={tokenStyle(segment.token, props.surfaceHex, true)}
          >
            {segment.content}
          </span>
        ),
      )}
    </>
  );
}

function firstLineTokens(
  highlighter: Awaited<ReturnType<typeof getSyntaxHighlighterPromise>>,
  line: string,
  language: string,
  themeName: DiffThemeName,
) {
  try {
    return highlighter.codeToTokens(line, { lang: language, theme: themeName }).tokens[0];
  } catch {
    return undefined;
  }
}

function SyntaxHighlightedTokens(props: {
  readonly line: string;
  readonly language: string;
  readonly ranges: ReadonlyArray<SearchLineRange>;
  readonly themeName: DiffThemeName;
  readonly surfaceHex: string;
}) {
  const highlighter = use(getSyntaxHighlighterPromise(props.language, props.themeName));
  const tokens = firstLineTokens(highlighter, props.line, props.language, props.themeName);

  return tokens ? (
    <HighlightedTokens
      line={props.line}
      ranges={props.ranges}
      tokens={tokens}
      surfaceHex={props.surfaceHex}
    />
  ) : (
    <HighlightedTokens
      line={props.line}
      ranges={props.ranges}
      tokens={[{ content: props.line, offset: 0 }]}
      surfaceHex={props.surfaceHex}
    />
  );
}

export const HighlightedSearchLine = memo(function HighlightedSearchLine(props: {
  readonly match: ProjectContentMatch;
  readonly path: string;
  /** Shiki theme name, from useTheme().diffThemeName. */
  readonly themeName: DiffThemeName;
  readonly resolvedTheme?: "light" | "dark";
  readonly selected?: boolean;
}) {
  const ranges = normalizeRanges(props.match);
  const theme = props.resolvedTheme ?? (props.themeName.includes("light") ? "light" : "dark");
  const surfaceHex = props.selected
    ? SEARCH_ROW_SURFACE_HEX[theme].selected
    : SEARCH_ROW_SURFACE_HEX[theme].default;
  const fallback = (
    <HighlightedTokens
      line={props.match.lineContent}
      ranges={ranges}
      tokens={[{ content: props.match.lineContent, offset: 0 }]}
      surfaceHex={surfaceHex}
    />
  );

  return (
    <RenderErrorBoundary fallback={fallback}>
      <Suspense fallback={fallback}>
        <SyntaxHighlightedTokens
          line={props.match.lineContent}
          language={getFiletypeFromFileName(props.path)}
          ranges={ranges}
          themeName={props.themeName}
          surfaceHex={surfaceHex}
        />
      </Suspense>
    </RenderErrorBoundary>
  );
});
