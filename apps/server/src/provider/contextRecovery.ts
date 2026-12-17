/**
 * Context-recovery reminders.
 *
 * Two events drop a model into a thread it cannot fully see: an auto-compaction
 * replaces earlier turns with a summary, and a provider handoff starts a fresh
 * runtime holding only a bounded digest. In both cases the *full* transcript is
 * still on disk, but a model that was never told so treats the summary as the
 * whole record — answering from the digest instead of reading what actually
 * happened.
 *
 * These strings are the reminder. Where the runtime exposes Solla's history
 * tool they name it explicitly, because a vague "you may have lost context"
 * prompts an apology rather than a lookup. Where it does not — Deep Code,
 * Antigravity, external bridges — they point at the workspace instead, so the
 * model verifies from files, git history, and tests rather than stalling on a
 * tool that is not on the wire.
 */

export const CONTEXT_RECOVERY_TOOL_NAME = "mcp__t3-code__thread_history_query";

export type ContextRecoveryReason = "compaction" | "provider-handoff";

/**
 * Whether the runtime being reminded can actually call the history tool.
 *
 * Only some adapters mount Solla's credential-bound MCP server (Codex, Claude,
 * Cursor, Grok, OpenCode). Deep Code, Antigravity, and external/custom bridges
 * spawn their own CLI and never receive it. Naming a tool that is not on the
 * wire reads as a broken or denied integration: the model stops working, tells
 * the user it is blocked, and asks them to paste history the digest already
 * carries. Defaults to available; pass false only for a runtime that really
 * lacks the tool. See `providerDriverHasSollaMcpTools`.
 */
export interface ContextRecoveryOptions {
  readonly threadHistoryToolAvailable?: boolean;
}

const REASON_PREAMBLE: Record<ContextRecoveryReason, string> = {
  compaction: "This thread was compacted; earlier turns are no longer verbatim in context.",
  "provider-handoff":
    "You were handed this thread from another provider; the digest above is only a bounded excerpt of the newest messages.",
};

const REASON_CLOSING: Record<ContextRecoveryReason, string> = {
  compaction:
    'Prefer querying it over guessing, asking the user to repeat themselves, or assuming work was undone. Before finishing, verify the summary covers every user ask from the opening request onward (query roles ["user"] where vague).',
  "provider-handoff":
    'Before acting, rebuild the whole job: read the opening request and every later request (query roles ["user"], order "asc" for any omitted) plus surrounding replies. Treat every ask, constraint, and preference as still owed unless the record shows it delivered, verify current state yourself, then do the current request and carry on with anything else owed until complete or genuinely blocked on the user.',
};

const HANDOFF_CLOSING_WITHOUT_TOOL =
  "Do not ask the user to paste, repeat, or summarize earlier context, and do not report yourself blocked while the workspace can be inspected. Rebuild the whole job from the opening and later requests in the digest, verify current state from files, git history, and tests, treat earlier asks as still owed unless that evidence shows it delivered, and continue with anything owed (asking only one concrete undeterminable question if needed).";

const HISTORY_TOOL_LINE = `Full thread history is searchable via \`${CONTEXT_RECOVERY_TOOL_NAME}\`.`;

const WORKSPACE_ONLY_HISTORY_LINE =
  "Full history is on the host (query via `thread_history_query` if `[Solla host tools]` is present; otherwise no native history tool is exposed). The workspace is the record you can inspect: read named files, check git log/status/diff, and run focused tests.";

const STALE_FAILURE_LINE_WITH_TOOL =
  "Prior missing-tool/credential/integration errors describe that earlier session; check exposed tools and make a fresh read-only call before treating any old failure as a blocker.";

const STALE_FAILURE_LINE_WITHOUT_TOOL =
  "Prior missing-tool/credential/integration errors describe that earlier session; check exposed tools and attempt read-only work before calling anything blocked, reporting only concrete current errors.";

/**
 * The reminder text for a given loss-of-context event.
 *
 * Compaction phrases it as a standing capability rather than an instruction to
 * search now: most turns after a compaction do not need history, and a hard
 * "look this up first" would burn a tool call on every one of them. A handoff
 * gets the directive form instead — see REASON_CLOSING — and swaps in the
 * workspace-directed lines when the incoming runtime has no history tool.
 */
export function contextRecoveryReminder(
  reason: ContextRecoveryReason,
  options: ContextRecoveryOptions = {},
): string {
  const toolAvailable = options.threadHistoryToolAvailable !== false;
  const closing =
    reason === "provider-handoff" && !toolAvailable
      ? HANDOFF_CLOSING_WITHOUT_TOOL
      : REASON_CLOSING[reason];
  return [
    REASON_PREAMBLE[reason],
    toolAvailable ? HISTORY_TOOL_LINE : WORKSPACE_ONLY_HISTORY_LINE,
    toolAvailable ? STALE_FAILURE_LINE_WITH_TOOL : STALE_FAILURE_LINE_WITHOUT_TOOL,
    closing,
  ].join(" ");
}

/**
 * Wraps the reminder so it reads as an out-of-band note rather than something
 * the user typed. Mirrors the `<system-reminder>` convention the runtime
 * already uses for injected context.
 */
export function contextRecoveryReminderBlock(
  reason: ContextRecoveryReason,
  options: ContextRecoveryOptions = {},
): string {
  return `<system-reminder>\n${contextRecoveryReminder(reason, options)}\n</system-reminder>`;
}

/**
 * Prepends the reminder to the next outgoing prompt.
 *
 * Returns the prompt untouched when no reminder is pending, so the common path
 * allocates nothing. An empty prompt still carries the reminder: a turn with
 * only attachments is exactly the kind that benefits from the model knowing it
 * can go read what came before.
 */
export function withContextRecoveryReminder(
  promptText: string,
  reason: ContextRecoveryReason | undefined,
): string {
  if (reason === undefined) return promptText;
  const block = contextRecoveryReminderBlock(reason);
  return promptText.length > 0 ? `${block}\n\n${promptText}` : block;
}

/**
 * Prepended to the recovery prompt when the previous session was abandoned
 * for a *named* reason (context overflow, an oversized tool result). Without
 * it the fresh session sees only the digest, repeats the same step, overflows
 * again, and the thread loops through reset after reset -- an image read that
 * exceeded the window did exactly that five times in a row on 2026-09-17.
 */
export function historyResetReminderBlock(reason: string): string {
  const trimmed = reason.trim().replace(/\s+/g, " ");
  const sentence = /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
  return `<system-reminder>\nThis session was restarted with a summary because the provider rejected the previous session's context: ${sentence} Do not repeat the step that caused it. Read large files in slices (head, grep, jq, offsets), downscale or crop images before viewing them, and keep every single tool result well under the model's context window; one result that exceeds it ends the session again.\n</system-reminder>`;
}
