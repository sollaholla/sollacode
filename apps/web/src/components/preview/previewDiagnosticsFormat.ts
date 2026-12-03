import type {
  PreviewAutomationConsoleEntry,
  PreviewAutomationNetworkEntry,
} from "@t3tools/contracts";

export type PreviewConsoleFilter = "all" | "errors" | "warnings";
export type PreviewNetworkFilter = "all" | "failed";

const MAX_BATCH_ERRORS_PER_PROMPT = 15;
const MAX_MESSAGE_CHARS_PER_ENTRY = 800;

export function isConsoleErrorLevel(level: string): boolean {
  const normalized = level.trim().toLowerCase();
  return normalized === "error" || normalized === "assert" || normalized === "exception";
}

export function isConsoleWarningLevel(level: string): boolean {
  const normalized = level.trim().toLowerCase();
  return normalized === "warning" || normalized === "warn";
}

export function countPreviewDiagnosticIssues(
  consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>,
  networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>,
): {
  readonly consoleErrorCount: number;
  readonly consoleWarnCount: number;
  readonly failedNetworkCount: number;
  readonly totalErrorCount: number;
} {
  let consoleErrorCount = 0;
  let consoleWarnCount = 0;
  for (const entry of consoleEntries) {
    if (isConsoleErrorLevel(entry.level)) consoleErrorCount += 1;
    else if (isConsoleWarningLevel(entry.level)) consoleWarnCount += 1;
  }
  let failedNetworkCount = 0;
  for (const entry of networkEntries) {
    if (entry.failed) failedNetworkCount += 1;
  }
  return {
    consoleErrorCount,
    consoleWarnCount,
    failedNetworkCount,
    totalErrorCount: consoleErrorCount + failedNetworkCount,
  };
}

export function filterConsoleEntries(
  entries: ReadonlyArray<PreviewAutomationConsoleEntry>,
  filter: PreviewConsoleFilter,
  query: string,
): ReadonlyArray<PreviewAutomationConsoleEntry> {
  const trimmedQuery = query.trim().toLowerCase();
  return entries.filter((entry) => {
    if (filter === "errors" && !isConsoleErrorLevel(entry.level)) return false;
    if (
      filter === "warnings" &&
      !isConsoleErrorLevel(entry.level) &&
      !isConsoleWarningLevel(entry.level)
    ) {
      return false;
    }
    if (trimmedQuery.length === 0) return true;
    return (
      entry.text.toLowerCase().includes(trimmedQuery) ||
      (entry.source?.toLowerCase().includes(trimmedQuery) ?? false) ||
      entry.level.toLowerCase().includes(trimmedQuery)
    );
  });
}

export function filterNetworkEntries(
  entries: ReadonlyArray<PreviewAutomationNetworkEntry>,
  filter: PreviewNetworkFilter,
  query: string,
): ReadonlyArray<PreviewAutomationNetworkEntry> {
  const trimmedQuery = query.trim().toLowerCase();
  return entries.filter((entry) => {
    if (filter === "failed" && !entry.failed) return false;
    if (trimmedQuery.length === 0) return true;
    const statusText = entry.status !== null ? String(entry.status) : "failed";
    return (
      entry.url.toLowerCase().includes(trimmedQuery) ||
      entry.method.toLowerCase().includes(trimmedQuery) ||
      statusText.includes(trimmedQuery) ||
      (entry.errorText?.toLowerCase().includes(trimmedQuery) ?? false)
    );
  });
}

function truncateLine(text: string): string {
  const cleaned = text.trim();
  if (cleaned.length <= MAX_MESSAGE_CHARS_PER_ENTRY) return cleaned;
  return `${cleaned.slice(0, MAX_MESSAGE_CHARS_PER_ENTRY)}…`;
}

function codeFenceForContent(text: string): string {
  const runs = text.match(/`+/g);
  const longest = runs ? Math.max(...runs.map((run) => run.length)) : 0;
  return "`".repeat(Math.max(3, longest + 1));
}

export function formatConsoleEntryForAgent(
  entry: PreviewAutomationConsoleEntry,
  pageUrl: string,
): string {
  const sourceSuffix = entry.source && entry.source !== "console" ? ` (${entry.source})` : "";
  const header = pageUrl
    ? `Browser console ${entry.level}${sourceSuffix} on ${pageUrl}:`
    : `Browser console ${entry.level}${sourceSuffix}:`;
  const body = truncateLine(entry.text);
  const fence = codeFenceForContent(body);
  return `${header}\n${fence}\n${body}\n${fence}`;
}

export function formatNetworkEntryForAgent(
  entry: PreviewAutomationNetworkEntry,
  pageUrl: string,
): string {
  const statusLabel =
    entry.status !== null
      ? `HTTP ${entry.status}`
      : entry.errorText
        ? `FAILED (${entry.errorText})`
        : "FAILED";
  const pageSuffix = pageUrl ? ` (on ${pageUrl})` : "";
  return `Browser network ${entry.failed ? "failure" : "request"}${pageSuffix}:\n\`${entry.method.toUpperCase()} ${entry.url}\` → ${statusLabel}`;
}

export function formatAllDiagnosticErrorsForAgent(
  consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>,
  networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>,
  pageUrl: string,
): string | null {
  const consoleErrors = consoleEntries.filter((entry) => isConsoleErrorLevel(entry.level));
  const failedNetwork = networkEntries.filter((entry) => entry.failed);
  if (consoleErrors.length === 0 && failedNetwork.length === 0) return null;

  const lines: string[] = [
    pageUrl ? `Browser diagnostics from ${pageUrl}:` : "Browser diagnostics:",
  ];

  if (consoleErrors.length > 0) {
    const shown = consoleErrors.slice(-MAX_BATCH_ERRORS_PER_PROMPT);
    lines.push("", `Console errors (${consoleErrors.length}):`);
    for (const entry of shown) {
      const source = entry.source && entry.source !== "console" ? ` [${entry.source}]` : "";
      lines.push(`- ${truncateLine(entry.text)}${source}`);
    }
    if (consoleErrors.length > shown.length) {
      lines.push(`- …and ${consoleErrors.length - shown.length} earlier console errors`);
    }
  }

  if (failedNetwork.length > 0) {
    const shown = failedNetwork.slice(-MAX_BATCH_ERRORS_PER_PROMPT);
    lines.push("", `Failed network requests (${failedNetwork.length}):`);
    for (const entry of shown) {
      const status =
        entry.status !== null ? `HTTP ${entry.status}` : entry.errorText || "Network error";
      lines.push(`- ${entry.method.toUpperCase()} ${entry.url} → ${status}`);
    }
    if (failedNetwork.length > shown.length) {
      lines.push(`- …and ${failedNetwork.length - shown.length} earlier failed requests`);
    }
  }

  return lines.join("\n");
}
