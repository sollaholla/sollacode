import { isBrowserAccountSyncThrottledError } from "./browserSessionErrors.ts";

const MAX_ERROR_NAME_CHARS = 64;
const MAX_ERROR_MESSAGE_CHARS = 160;
const MAX_REMEMBERED_FAILURES = 64;
export const ACCOUNT_FAILURE_REPORT_INTERVAL_MS = 60 * 60 * 1_000;

const COOKIE_REFUSED_PREFIX = "Failed to set cookie";
const DETAILS_WITHHELD = "Details withheld";

export interface AccountFailureSummary {
  readonly errorName: string;
  readonly errorMessage: string;
}

export interface AccountFailureReport extends AccountFailureSummary {
  readonly operation: string;
  /** Identical failures held back since this one was last logged. */
  readonly repeatsSinceLastReport: number;
}

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

function describeError(error: Error): string {
  if (isBrowserAccountSyncThrottledError(error)) return error.message;

  const message = textOf(error.message);
  const networkCode = /net::ERR_[A-Z0-9_]{1,60}/.exec(message)?.[0];
  if (networkCode !== undefined) return networkCode;

  if (message.startsWith(COOKIE_REFUSED_PREFIX)) {
    // Electron joins its sentence straight onto the codes ("...charactersEXCLUDE_X"),
    // so there is no word boundary to match on.
    const codes = message.match(/EXCLUDE_[A-Z_]{1,60}/g) ?? [];
    return codes.length === 0
      ? COOKIE_REFUSED_PREFIX
      : `${COOKIE_REFUSED_PREFIX}: ${codes.join(", ")}`;
  }

  const { code, syscall } = error as NodeJS.ErrnoException;
  if (/^(?:E[A-Z0-9]{1,31}|ERR_[A-Z0-9_]{1,60})$/.test(textOf(code))) {
    return /^[a-z]{1,16}$/.test(textOf(syscall)) ? `${code} ${syscall}` : textOf(code);
  }
  return DETAILS_WITHHELD;
}

/**
 * What a failed account check may say in the logs.
 *
 * Raw messages carry account emails (JSON parse errors), addresses with tokens
 * (fetch) and profile folder names (file errors). So the text is built from parts
 * recognised as safe, and anything unrecognised is withheld rather than redacted.
 */
export function summarizeAccountFailure(cause: unknown): AccountFailureSummary {
  if (!(cause instanceof Error)) {
    return { errorName: "NonErrorThrown", errorMessage: DETAILS_WITHHELD };
  }
  const name = textOf(cause.name);
  return {
    errorName:
      name.length <= MAX_ERROR_NAME_CHARS && /^[A-Z][A-Za-z]*(?:Error|Exception)$/.test(name)
        ? name
        : "Error",
    errorMessage: describeError(cause).slice(0, MAX_ERROR_MESSAGE_CHARS),
  };
}

/**
 * Decides which failures are worth a log line: a new or different one at once, an
 * identical one at most hourly with a count of what was held back. Returns null
 * for a repeat that should stay quiet.
 */
export function makeAccountFailureLog() {
  const remembered = new Map<string, { reportedAt: number; repeats: number }>();

  return (operation: string, cause: unknown, nowMs: number): AccountFailureReport | null => {
    const summary = summarizeAccountFailure(cause);
    const key = [operation, summary.errorName, summary.errorMessage].join("\u0000");
    const known = remembered.get(key);
    if (known !== undefined) {
      const elapsed = nowMs - known.reportedAt;
      // A negative age means the computer's clock was set back; report and start over.
      if (elapsed >= 0 && elapsed < ACCOUNT_FAILURE_REPORT_INTERVAL_MS) {
        known.repeats += 1;
        return null;
      }
      remembered.delete(key);
    } else if (remembered.size >= MAX_REMEMBERED_FAILURES) {
      // Re-inserted on every report, so the first entry is the one reported longest ago.
      const oldest = remembered.keys().next().value;
      if (oldest !== undefined) remembered.delete(oldest);
    }
    remembered.set(key, { reportedAt: nowMs, repeats: 0 });
    return { operation, ...summary, repeatsSinceLastReport: known?.repeats ?? 0 };
  };
}
