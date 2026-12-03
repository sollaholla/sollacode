import {
  type ComposerReferenceKind,
  composerReferenceLabel,
  findComposerReferenceLinks,
} from "@t3tools/shared/composerReferences";
import { INLINE_TERMINAL_CONTEXT_PLACEHOLDER } from "~/lib/terminalContext";

export type IOSWebKitEnvironment = {
  readonly userAgent: string;
  readonly platform: string;
  readonly maxTouchPoints: number;
};

/**
 * iOS browsers all use WebKit. iPadOS can identify itself as macOS when the
 * user requests a desktop site, so touch capability is part of the check.
 */
export function shouldUseNativeIOSComposer(environment: IOSWebKitEnvironment): boolean {
  if (!/AppleWebKit/i.test(environment.userAgent)) return false;
  if (/iPhone|iPad|iPod/i.test(environment.userAgent)) return true;
  return environment.platform === "MacIntel" && environment.maxTouchPoints > 1;
}

interface NativeComposerSpan {
  readonly start: number;
  readonly end: number;
  readonly nativeStart: number;
  readonly nativeEnd: number;
  readonly kind: "text" | "terminal" | ComposerReferenceKind;
}

/** Give references a readable inline label while keeping terminal contexts separate. */
export function projectNativeComposerPrompt(prompt: string) {
  const spans: NativeComposerSpan[] = [];
  let text = "";
  let cursor = 0;
  let terminal = prompt.indexOf(INLINE_TERMINAL_CONTEXT_PLACEHOLDER);

  const append = (end: number, visible: string, kind: NativeComposerSpan["kind"]) => {
    spans.push({
      start: cursor,
      end,
      nativeStart: text.length,
      nativeEnd: text.length + visible.length,
      kind,
    });
    text += visible;
    cursor = end;
  };

  const appendPlainText = (end: number) => {
    if (terminal !== -1 && terminal < cursor) {
      terminal = prompt.indexOf(INLINE_TERMINAL_CONTEXT_PLACEHOLDER, cursor);
    }
    while (terminal !== -1 && terminal < end) {
      if (cursor < terminal) append(terminal, prompt.slice(cursor, terminal), "text");
      append(terminal + 1, "", "terminal");
      terminal = prompt.indexOf(INLINE_TERMINAL_CONTEXT_PLACEHOLDER, cursor);
    }
    if (cursor < end) append(end, prompt.slice(cursor, end), "text");
  };

  for (const token of findComposerReferenceLinks(prompt)) {
    appendPlainText(token.start);
    append(token.end, `@${composerReferenceLabel(token.label)}`, token.reference.kind);
  }
  appendPlainText(prompt.length);
  return { text, spans };
}

function promptOffsetAt(spans: readonly NativeComposerSpan[], offset: number): number {
  for (const span of spans) {
    // Empty terminal spans resolve to the right, matching the native caret.
    if (span.nativeEnd <= offset) continue;
    const within = offset - span.nativeStart;
    if (span.kind === "text") return span.start + within;
    return 2 * within < span.nativeEnd - span.nativeStart ? span.start : span.end;
  }
  return spans.at(-1)?.end ?? 0;
}

/** Convert a textarea offset back to the prompt, snapping to a mention edge. */
export function nativeComposerOffsetToPromptOffset(prompt: string, offset: number): number {
  return promptOffsetAt(projectNativeComposerPrompt(prompt).spans, Math.max(0, Math.floor(offset)));
}

/** Convert a canonical prompt offset to the visible textarea string. */
export function promptOffsetToNativeComposerOffset(prompt: string, offset: number): number {
  const { text, spans } = projectNativeComposerPrompt(prompt);
  const bounded = Math.max(0, Math.floor(offset));
  for (const span of spans) {
    if (span.end <= bounded) continue;
    const within = bounded - span.start;
    if (span.kind === "text") return span.nativeStart + within;
    return 2 * within < span.end - span.start ? span.nativeStart : span.nativeEnd;
  }
  return text.length;
}

/**
 * Project Safari's completed edit back into the draft. Editing any part of a
 * mention replaces the whole token. Terminal contexts survive textarea edits.
 */
export function mergeNativeComposerText(
  previousPrompt: string,
  nextNativeText: string,
  nativeCaret?: number,
): { prompt: string; correction?: { text: string; cursor: number } } {
  const { text: previousNativeText, spans } = projectNativeComposerPrompt(previousPrompt);
  if (previousNativeText === nextNativeText) return { prompt: previousPrompt };

  let start = 0;
  const sharedLength = Math.min(previousNativeText.length, nextNativeText.length);
  while (start < sharedLength && previousNativeText[start] === nextNativeText[start]) {
    start += 1;
  }
  // Repeated letters can put the same edit on either side of a chip edge.
  // Prefer the location indicated by Safari when the text after its caret agrees.
  if (
    nativeCaret !== undefined &&
    nativeCaret < start &&
    previousNativeText.endsWith(nextNativeText.slice(nativeCaret))
  ) {
    start = nativeCaret;
  }

  let previousEnd = previousNativeText.length;
  let nextEnd = nextNativeText.length;
  while (
    previousEnd > start &&
    nextEnd > start &&
    previousNativeText[previousEnd - 1] === nextNativeText[nextEnd - 1]
  ) {
    previousEnd -= 1;
    nextEnd -= 1;
  }

  let editStart = start;
  let editEnd = previousEnd;
  for (const span of spans) {
    if (span.kind === "text" || span.kind === "terminal") continue;
    if (span.nativeStart < start && start < span.nativeEnd) editStart = span.nativeStart;
    if (span.nativeStart < previousEnd && previousEnd < span.nativeEnd) editEnd = span.nativeEnd;
  }

  const promptStart = promptOffsetAt(spans, editStart);
  const promptEnd = promptOffsetAt(spans, editEnd);
  const replacement = nextNativeText.slice(start, nextEnd);
  const terminalContexts = spans
    .filter(
      (span) => span.kind === "terminal" && span.start >= promptStart && span.end <= promptEnd,
    )
    .map(() => INLINE_TERMINAL_CONTEXT_PLACEHOLDER)
    .join("");
  const prompt =
    previousPrompt.slice(0, promptStart) +
    replacement +
    terminalContexts +
    previousPrompt.slice(promptEnd);

  if (editStart === start && editEnd === previousEnd) return { prompt };
  return {
    prompt,
    correction: {
      text: projectNativeComposerPrompt(prompt).text,
      cursor: editStart + replacement.length,
    },
  };
}
