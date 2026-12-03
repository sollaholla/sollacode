export const SOLLA_TOOLS_UPDATED_ACTIVITY_KIND = "solla.tools.updated";
export const SOLLA_TOOL_UPDATE_MESSAGE_ID_PREFIX = "solla-tool-update:";

const SOLLA_TOOL_UPDATE_TAG = "solla_tool_update";
const CHIP_LABEL_MAX_CHARS = 60;

export interface SollaToolUpdateItem {
  readonly name: string;
  readonly summary: string;
}

export interface ParsedSollaToolUpdate {
  readonly label: string;
  readonly toolNames: ReadonlyArray<string>;
  readonly prompt: string;
}

function shortened(text: string): string {
  return text.length <= CHIP_LABEL_MAX_CHARS ? text : `${text.slice(0, CHIP_LABEL_MAX_CHARS - 1)}…`;
}

function normalizeToolNames(toolNames: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  for (const name of toolNames) {
    const trimmed = name.trim();
    if (trimmed.length > 0) seen.add(trimmed);
  }
  return [...seen];
}

/**
 * Compact label for the collapsed chip shown in the chat timeline when Solla
 * notifies an active or resumed agent session about newly added host tools.
 */
export function formatSollaToolUpdateChipLabel(toolNames: ReadonlyArray<string>): string {
  const names = normalizeToolNames(toolNames);
  if (names.length === 0) return "Solla tools updated";
  if (names.length === 1) return shortened(`New Solla tool: ${names[0]}`);
  const listed = `${names.length} new Solla tools: ${names.join(", ")}`;
  return listed.length <= CHIP_LABEL_MAX_CHARS ? listed : `${names.length} new Solla tools`;
}

/**
 * Prompt block appended when Solla adds new host MCP tools (or grants new tool
 * capabilities) to an existing or resumed provider session since its initial
 * turn, handoff, or previous tool update.
 */
export function buildSollaToolUpdatePrompt(input: {
  readonly tools: ReadonlyArray<SollaToolUpdateItem>;
  readonly hasShellBridge: boolean;
}): string {
  const entries = input.tools
    .map((tool) => ({
      name: tool.name.trim(),
      summary: tool.summary.replace(/\s+/gu, " ").trim(),
    }))
    .filter((tool) => tool.name.length > 0);
  if (entries.length === 0) return "";

  const heading =
    entries.length === 1
      ? "Solla Code added a new host tool since your last tool update on this session:"
      : `Solla Code added ${entries.length} new host tools since your last tool update on this session:`;
  const listLines = entries.map((tool) =>
    tool.summary.length > 0 ? `- \`${tool.name}\`: ${tool.summary}` : `- \`${tool.name}\``,
  );
  const schemaHint = input.hasShellBridge
    ? "Prefer native `t3-code` MCP tools when present, or run `describe <tool_name>` on the `[Solla host tools]` client below before calling any of these new tools."
    : "Inspect each new tool's schema via the `t3-code` MCP server before calling it.";

  return [
    `<${SOLLA_TOOL_UPDATE_TAG}>`,
    heading,
    ...listLines,
    "",
    schemaHint,
    `</${SOLLA_TOOL_UPDATE_TAG}>`,
  ].join("\n");
}

const OUTER_TAG_PATTERN = new RegExp(
  `^\\s*<${SOLLA_TOOL_UPDATE_TAG}>\\s*([\\s\\S]*?)\\s*</${SOLLA_TOOL_UPDATE_TAG}>\\s*$`,
  "u",
);
const TOOL_BULLET_PATTERN = /^- `([^`\r\n]+)`(?::|\s|$)/gmu;

/** Strips the outer `<solla_tool_update>` XML wrapper for clean expanded chip display. */
export function stripSollaToolUpdateTags(prompt: string): string {
  const normalized = prompt.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
  const match = OUTER_TAG_PATTERN.exec(normalized);
  return match?.[1]?.trim() ?? normalized;
}

/** Parses a standalone `<solla_tool_update>` prompt block into its listed tool names. */
export function parseSollaToolUpdatePrompt(
  text: string,
): { readonly toolNames: ReadonlyArray<string>; readonly body: string } | null {
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
  const match = OUTER_TAG_PATTERN.exec(normalized);
  if (!match) return null;
  const body = match[1]?.trim() ?? "";
  if (body.length === 0) return null;
  const toolNames: string[] = [];
  for (const bullet of body.matchAll(TOOL_BULLET_PATTERN)) {
    const name = bullet[1]?.trim();
    if (name) toolNames.push(name);
  }
  return {
    toolNames: normalizeToolNames(toolNames),
    body,
  };
}

/** Parses a persisted `solla.tools.updated` thread activity for collapsed chip rendering. */
export function parseSollaToolUpdateActivity(activity: {
  readonly kind: string;
  readonly summary: string;
  readonly payload: unknown;
}): ParsedSollaToolUpdate | null {
  if (activity.kind !== SOLLA_TOOLS_UPDATED_ACTIVITY_KIND) return null;
  const payload =
    activity.payload && typeof activity.payload === "object" && !Array.isArray(activity.payload)
      ? (activity.payload as Record<string, unknown>)
      : null;
  const rawNames = Array.isArray(payload?.toolNames)
    ? payload.toolNames.filter((entry): entry is string => typeof entry === "string")
    : [];
  const normalizedRawNames = normalizeToolNames(rawNames);
  const rawPrompt = typeof payload?.prompt === "string" ? payload.prompt.trim() : "";
  const parsedPrompt = rawPrompt.length > 0 ? parseSollaToolUpdatePrompt(rawPrompt) : null;
  const validRawPrompt =
    rawPrompt.length > 0 && stripSollaToolUpdateTags(rawPrompt).length > 0 ? rawPrompt : "";
  const toolNames =
    normalizedRawNames.length > 0 ? normalizedRawNames : (parsedPrompt?.toolNames ?? []);
  const prompt =
    validRawPrompt.length > 0
      ? validRawPrompt
      : toolNames.length > 0
        ? buildSollaToolUpdatePrompt({
            tools: toolNames.map((name) => ({ name, summary: "" })),
            hasShellBridge: false,
          })
        : activity.summary.trim();
  if (prompt.length === 0 || stripSollaToolUpdateTags(prompt).length === 0) return null;
  const label =
    toolNames.length > 0
      ? formatSollaToolUpdateChipLabel(toolNames)
      : activity.summary.trim() || "Solla tools updated";
  return {
    label,
    toolNames,
    prompt,
  };
}
