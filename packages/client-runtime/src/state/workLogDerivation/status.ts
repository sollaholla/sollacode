import { isToolLifecycleItemType } from "@t3tools/shared/providerRuntime";

import { type WorkLogEntry } from "./types.ts";

// Entries never change after derivation; the failure heuristic scans the
// whole detail text, and the timeline asks it of every work row per render.
const toolFailureByWorkLogEntry = new WeakMap<WorkLogEntry, boolean>();

export function workLogEntryIsToolLike(entry: WorkLogEntry): boolean {
  if (entry.tone === "tool" || entry.tone === "thinking" || entry.tone === "error") {
    return true;
  }
  if (entry.command !== undefined && entry.command.trim().length > 0) {
    return true;
  }
  if (entry.requestKind !== undefined) {
    return true;
  }
  return entry.itemType !== undefined && isToolLifecycleItemType(entry.itemType);
}

/**
 * The thought text of an untitled reasoning row, or null when the entry is
 * something else.
 */
export function workLogEntryThoughtText(entry: WorkLogEntry): string | null {
  if (entry.sourceActivityKind !== "reasoning.updated") {
    return null;
  }
  if (entry.toolTitle !== undefined) {
    return null;
  }
  const text = entry.detail?.trim() ?? "";
  return text.length > 0 ? text : null;
}

/**
 * A thought the model wrote for the reader: an untitled reasoning row whose
 * text is the thought itself.
 *
 * Titled reasoning is something else wearing the same activity kind — a bridge
 * narrating its own state ("Delivering your message to the browser"), or a
 * provider's summary heading — so it stays an ordinary work row. A thought is
 * pulled out of the work group entirely and drawn in the timeline, because
 * reasoning folded behind the work disclosure is reasoning nobody reads.
 *
 * The test is the absence of a provider title, not the row's heading text. The
 * host defaults an untitled reasoning row's summary to "Thinking", so reading
 * the heading also matched a row that carried the literal title "Thinking"
 * over a placeholder body — which drew a paragraph in the transcript saying
 * only "Thinking" (seen live 2026-09-03).
 */
export function workLogEntryIsThought(entry: WorkLogEntry): boolean {
  return workLogEntryThoughtText(entry) !== null;
}

/** Heuristic: providers often emit successful lifecycle status while error text lives in `detail` / `command`. */
function toolDetailTextLooksLikeFailure(text: string): boolean {
  const t = text.toLowerCase();
  if (t.includes("file not found")) {
    return true;
  }
  if (t.includes("no files found")) {
    return true;
  }
  if (
    t.includes("enoent") ||
    t.includes("no such file or directory") ||
    t.includes("no such file")
  ) {
    return true;
  }
  if (t.includes("cannot find path") && t.includes("because it does not exist")) {
    return true;
  }
  if (t.includes("commandnotfoundexception")) {
    return true;
  }
  if (t.includes("is not recognized as the name of a cmdlet")) {
    return true;
  }
  if (t.includes("is not recognized") && t.includes("the term '")) {
    return true;
  }
  if (t.includes("a parameter cannot be found that matches parameter name")) {
    return true;
  }
  if (t.includes("command not found")) {
    return true;
  }
  if (/<exited with exit code\s+[1-9]\d*\s*>/i.test(text)) {
    return true;
  }
  if (/exit(?:ed)? with exit code\s+[1-9]\d*/i.test(text)) {
    return true;
  }
  if (/exit code\s*[:\s]\s*[1-9]\d*\b/i.test(text)) {
    return true;
  }
  return false;
}

/** True when the row should show a failure affordance (explicit status/tone or error-shaped tool output). */
export function workEntryIndicatesToolFailure(entry: WorkLogEntry): boolean {
  const cached = toolFailureByWorkLogEntry.get(entry);
  if (cached !== undefined) {
    return cached;
  }
  const failed = deriveWorkEntryIndicatesToolFailure(entry);
  toolFailureByWorkLogEntry.set(entry, failed);
  return failed;
}

function deriveWorkEntryIndicatesToolFailure(entry: WorkLogEntry): boolean {
  if (entry.tone === "error") {
    return true;
  }
  const ls = entry.toolLifecycleStatus;
  if (ls === "failed" || ls === "declined") {
    return true;
  }
  if (!workLogEntryIsToolLike(entry)) {
    return false;
  }
  const parts: string[] = [];
  if (entry.detail) {
    parts.push(entry.detail);
  }
  if (entry.command) {
    parts.push(entry.command);
  }
  const blob = parts.join("\n");
  if (blob.length === 0) {
    return false;
  }
  return toolDetailTextLooksLikeFailure(blob);
}

/** Tool/command row completed without failure (blue check affordance). */
export function workEntryIndicatesToolSuccess(entry: WorkLogEntry): boolean {
  if (!workLogEntryIsToolLike(entry)) {
    return false;
  }
  if (workEntryIndicatesToolFailure(entry)) {
    return false;
  }
  if (entry.tone === "thinking") {
    return false;
  }
  const ls = entry.toolLifecycleStatus;
  if (ls === "failed" || ls === "declined") {
    return false;
  }
  if (ls === "inProgress") {
    return false;
  }
  if (ls === "stopped") {
    return false;
  }
  return true;
}

/** Tool-like row with neither clear success nor failure (empty, incomplete, in progress, etc.). */
export function workEntryIndicatesToolNeutralStatus(entry: WorkLogEntry): boolean {
  if (!workLogEntryIsToolLike(entry)) {
    return false;
  }
  if (entry.tone === "thinking") {
    return false;
  }
  if (workEntryIndicatesToolFailure(entry)) {
    return false;
  }
  if (workEntryIndicatesToolSuccess(entry)) {
    return false;
  }
  return true;
}
