import { FOLLOW_UP_SUGGESTION_MAX_CHARS, TextGenerationError } from "@t3tools/contracts";
import {
  isProviderAuthenticationFailure,
  isTerminalProviderRefusal,
} from "@t3tools/shared/agentMode";
import * as Schema from "effect/Schema";

const isTextGenerationError = Schema.is(TextGenerationError);

/** Convert an Effect Schema to a flat JSON Schema object, inlining `$defs` when present. */
export function toJsonSchemaObject(schema: Schema.Top): unknown {
  const document = Schema.toJsonSchemaDocument(schema);
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    return { ...document.schema, $defs: document.definitions };
  }
  return document.schema;
}

function flattenJsonSchemaAllOf(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(flattenJsonSchemaAllOf);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }

  const source = value as Record<string, unknown>;
  const flattened = Object.fromEntries(
    Object.entries(source)
      .filter(([key]) => key !== "allOf")
      .map(([key, entry]) => [key, flattenJsonSchemaAllOf(entry)]),
  );
  if (!Array.isArray(source.allOf)) {
    return flattened;
  }

  // Effect Schema represents stacked refinements (for example an integer with
  // both minimum and maximum checks) as `allOf`. Codex structured outputs do
  // not accept that keyword, but do accept the same validation keywords on the
  // schema node itself. Effect's refinement fragments are independent objects,
  // so a shallow merge preserves their conjunction without weakening it.
  for (const conjunct of source.allOf) {
    const normalized = flattenJsonSchemaAllOf(conjunct);
    if (normalized !== null && typeof normalized === "object" && !Array.isArray(normalized)) {
      Object.assign(flattened, normalized);
    }
  }
  return flattened;
}

/** Convert Effect Schema output to the strict JSON-Schema subset accepted by Codex. */
export function toCodexJsonSchemaObject(schema: Schema.Top): unknown {
  return flattenJsonSchemaAllOf(toJsonSchemaObject(schema));
}

/** Truncate a text section to `maxChars`, appending a `[truncated]` marker when needed. */
export function limitSection(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const truncated = value.slice(0, maxChars);
  return `${truncated}\n\n[truncated]`;
}

/** Normalise a raw commit subject to imperative-mood, ≤72 chars, no trailing period. */
export function sanitizeCommitSubject(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  const withoutTrailingPeriod = singleLine.replace(/[.]+$/g, "").trim();
  if (withoutTrailingPeriod.length === 0) {
    return "Update project files";
  }

  if (withoutTrailingPeriod.length <= 72) {
    return withoutTrailingPeriod;
  }
  return withoutTrailingPeriod.slice(0, 72).trimEnd();
}

/** Normalise a raw PR title to a single line with a sensible fallback. */
export function sanitizePrTitle(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  if (singleLine.length > 0) {
    return singleLine;
  }
  return "Update project changes";
}

/** Normalise a raw thread title to a compact single-line sidebar-safe label. */
export function sanitizeThreadTitle(raw: string): string {
  const normalized = raw
    .trim()
    .split(/\r?\n/g)[0]
    ?.trim()
    .replace(/^['"`]+|['"`]+$/g, "")
    .trim()
    .replace(/\s+/g, " ");

  if (!normalized || normalized.trim().length === 0) {
    return "New thread";
  }

  if (normalized.length <= 50) {
    return normalized;
  }

  return `${normalized.slice(0, 47).trimEnd()}...`;
}

/**
 * The text of a one-field answer, when a model put the whole JSON object
 * inside that field (`{"summary": "..."}` as the summary). Small models do
 * this most when the text itself has quotes, sometimes without escaping them,
 * so a strict parse is tried first and a shape match second.
 */
export function unwrapJsonStringField(raw: string, key: string): string {
  let text = raw.trim();
  for (let depth = 0; depth < 2 && text.startsWith("{"); depth += 1) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return text;
      const value: unknown = (parsed as Record<string, unknown>)[key];
      if (typeof value !== "string") return text;
      text = value.trim();
      continue;
    } catch {
      const match = new RegExp(`^\\{\\s*"${key}"\\s*:\\s*"([\\s\\S]*)"\\s*\\}$`, "u").exec(text);
      if (match === null) return text;
      text = (match[1] ?? "")
        .replace(/\\n/g, "\n")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\")
        .trim();
    }
  }
  return text;
}

/**
 * Keep a drafted follow-up only when it can sit in the composer as one short
 * line. Labels and wrapping quotes models like to add are removed; anything
 * too long to be a quick reply is dropped rather than cut mid-sentence.
 */
export function sanitizeFollowUpSuggestion(raw: string): string {
  const normalized = unwrapJsonStringField(raw, "suggestion")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:me|user|you|person|suggestion|reply)\s*:\s*/i, "")
    .replace(/^["'`\u201c\u2018]+|["'`\u201d\u2019]+$/g, "")
    .trim();
  if (normalized.length === 0 || normalized.length > FOLLOW_UP_SUGGESTION_MAX_CHARS) return "";
  return normalized;
}

export const MESSAGE_SUMMARY_MAX_CHARS = 400;
export const PROVIDER_HANDOFF_PROMPT_MIN_CHARS = 40;
export const PROVIDER_HANDOFF_PROMPT_MAX_CHARS = 12_000;
const PROVIDER_HANDOFF_SHORT_REFUSAL_MAX_CHARS = 400;
const PROVIDER_HANDOFF_SHORT_REFUSAL_PATTERN =
  /unusual activity|try again (?:later|in a)|too many (?:concurrent )?requests|usage limit|rate[- ]limited|rate limit[\s_-]+(?:reached|exceeded)|at capacity|you(?:'|\u2019)?ve reached your|resource_exhausted|(?:http|status|code|error)\s*429\b|quota[\s_-]+(?:exceeded|exhausted|limit|reached)|usage balance exhausted|insufficient[_ ]quota|out of (?:usage|credits|quota)|credit balance(?: is)? too low|billing limit/i;

/** A summary short enough for a text bubble, or empty when the model ran long. */
export function sanitizeMessageSummary(raw: string): string {
  const normalized = unwrapJsonStringField(raw, "summary")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim()
    .replace(/^summary\s*:\s*/i, "")
    .replace(/^["\u201c]+|["\u201d]+$/g, "")
    .trim();
  if (normalized.length === 0 || normalized.length > MESSAGE_SUMMARY_MAX_CHARS) return "";
  return normalized;
}

/**
 * Normalize an outgoing-provider-authored handoff prompt, rejecting empty,
 * trivially short, or provider-refusal outputs so callers fall back cleanly
 * to the deterministic context digest.
 */
export function sanitizeProviderHandoffPrompt(raw: string): string {
  const normalized = unwrapJsonStringField(raw, "handoffPrompt").replace(/\r\n/g, "\n").trim();
  if (
    normalized.length < PROVIDER_HANDOFF_PROMPT_MIN_CHARS ||
    isProviderAuthenticationFailure(normalized) ||
    isTerminalProviderRefusal(normalized) ||
    (normalized.length <= PROVIDER_HANDOFF_SHORT_REFUSAL_MAX_CHARS &&
      PROVIDER_HANDOFF_SHORT_REFUSAL_PATTERN.test(normalized))
  ) {
    return "";
  }
  if (normalized.length <= PROVIDER_HANDOFF_PROMPT_MAX_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, PROVIDER_HANDOFF_PROMPT_MAX_CHARS - 1).trimEnd()}…`;
}

export function sanitizeCorrectedVoiceTranscript(generated: string, original: string): string {
  let corrected = generated.trim();
  if (!original.trimStart().startsWith("{") && corrected.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(corrected);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        Object.keys(parsed).length === 1 &&
        "transcript" in parsed &&
        typeof parsed.transcript === "string"
      ) {
        corrected = parsed.transcript.trim();
      }
    } catch {
      // The corrected transcript can legitimately contain JSON-like prose.
    }
  }
  const fallback = normalizeHighConfidenceVoiceTranscriptRecognitionArtifacts(original);
  if (corrected.length === 0 || corrected.length > 8_000) return fallback;
  return normalizeHighConfidenceVoiceTranscriptRecognitionArtifacts(corrected, original);
}

/**
 * Repair a recognition artifact only when the transcript itself makes the UI
 * meaning unambiguous. "Lip" is valid ordinary speech, so it must remain
 * untouched unless nearby truncation and hover/expansion language identifies
 * the phonetically similar UI term "ellipsis".
 */
function normalizeHighConfidenceVoiceTranscriptRecognitionArtifacts(
  transcript: string,
  original = transcript,
): string {
  const withSpokenListMarkers = transcript
    .replace(
      /(^|[.!?]\s+)((?:and|also|then)\s+)?\.2(?=\s*(?:$|[.!?]))/gi,
      (_match, boundary: string, lead: string | undefined) => `${boundary}${lead ?? ""}point two`,
    )
    .replace(
      /(^|[.!?]\s+)((?:and|also|then)\s+)?\.2(?=\s+(?!(?:seconds?|secs?|milliseconds?|minutes?|hours?|percent|percentage|pixels?|px|em|rem|volts?|amps?|meters?|metres?|inches?|degrees?|kb|mb|gb|hz|fps)\b)[a-z])/gi,
      (_match, boundary: string, lead: string | undefined) => `${boundary}${lead ?? ""}point two,`,
    );
  const hasEllipsisContext = (value: string) =>
    /\b(?:content|description|label|message|notification|preview|text|title|transcript(?:ion)?)\b[^.!?\n]{0,180}\b(?:short(?:ened)?(?:\s+(?:form|preview|version))?|truncat(?:e|ed|es|ing|ion))\b[^.!?\n]{0,80}\bwith\s+(?:a\s+)?lip\b[^.!?\n]{0,140}\b(?:expand(?:s|ed|ing)?|hover(?:s|ed|ing)?)\b/i.test(
      value,
    );
  if (!hasEllipsisContext(original) && !hasEllipsisContext(withSpokenListMarkers)) {
    return withSpokenListMarkers;
  }

  return withSpokenListMarkers
    .replace(
      /\b((?:short(?:ened)?(?:\s+(?:form|preview|version))?|truncat(?:e|ed|es|ing|ion))[^.!?\n]{0,48}\bwith)\s+(?:a\s+)?lip\b/gi,
      "$1 an ellipsis",
    )
    .replace(/\ban ellipsis\s*,?\s+but then\b/gi, "an ellipsis, but then")
    .replace(/\bwhen\s+hover\s+over\b/gi, "when you hover over")
    .replace(/\bwhen you hover over it\s*,?\s+(expands?\b)/gi, "when you hover over it, it $1");
}

const PLAN_REFRESH_MAX_STEPS = 40;
const PLAN_REFRESH_MAX_STEP_CHARS = 200;

/**
 * Normalizes a generated task list before it replaces the visible plan.
 *
 * The model is asked for a bounded, well-formed list, but the plan panel is
 * user-facing state and a bad generation should degrade rather than corrupt it:
 * blank steps are dropped, runaway text is truncated, and the count is capped.
 * More than one `inProgress` is collapsed to the first, since the panel's whole
 * reading is "this is the thing being worked on now".
 */
export function sanitizePlanRefreshSteps(
  raw: ReadonlyArray<{ step: string; status: "pending" | "inProgress" | "completed" }>,
): ReadonlyArray<{ step: string; status: "pending" | "inProgress" | "completed" }> {
  const steps: Array<{ step: string; status: "pending" | "inProgress" | "completed" }> = [];
  let seenInProgress = false;

  for (const entry of raw) {
    const text = entry.step.replace(/\s+/g, " ").trim();
    if (text.length === 0) continue;

    const step =
      text.length <= PLAN_REFRESH_MAX_STEP_CHARS
        ? text
        : `${text.slice(0, PLAN_REFRESH_MAX_STEP_CHARS - 3).trimEnd()}...`;

    let status = entry.status;
    if (status === "inProgress") {
      if (seenInProgress) status = "pending";
      else seenInProgress = true;
    }

    steps.push({ step, status });
    if (steps.length >= PLAN_REFRESH_MAX_STEPS) break;
  }

  return steps;
}

/** CLI name to human-readable label, e.g. "codex" → "Codex CLI (`codex`)" */
function cliLabel(cliName: string): string {
  const capitalized = cliName.charAt(0).toUpperCase() + cliName.slice(1);
  return `${capitalized} CLI (\`${cliName}\`)`;
}

/**
 * Normalize an unknown error from a CLI text generation process into a
 * typed `TextGenerationError`. Parameterized by CLI name so both Codex
 * and Claude (and future providers) can share the same logic.
 */
export function normalizeCliError(
  cliName: string,
  operation: string,
  error: unknown,
  fallback: string,
): TextGenerationError {
  if (isTextGenerationError(error)) {
    return error;
  }

  if (error instanceof Error) {
    const lower = error.message.toLowerCase();
    if (
      error.message.includes(`Command not found: ${cliName}`) ||
      lower.includes(`spawn ${cliName}`) ||
      lower.includes("enoent")
    ) {
      return new TextGenerationError({
        operation,
        detail: `${cliLabel(cliName)} is required but not available on PATH.`,
        cause: error,
      });
    }
    return new TextGenerationError({
      operation,
      detail: fallback,
      cause: error,
    });
  }

  return new TextGenerationError({
    operation,
    detail: fallback,
    cause: error,
  });
}
