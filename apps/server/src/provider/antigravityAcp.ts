/**
 * Pure protocol and mapping helpers for Antigravity CLI over ACP (`agy acp`).
 *
 * `agy acp --stdio` exposes a persistent JSON-RPC 2.0 Agent Client Protocol
 * server over stdin/stdout with:
 * - `initialize` (using the host's existing CLI sign-in, without triggering interactive auth)
 * - `session/new`, `session/resume` (without history replay), and `session/close`
 * - in-session `session/set_config_option` (`model`, `thought_level`, `mode`) and `session/set_model`
 * - concurrent `session/prompt` (native mid-turn steering without restarting the server)
 * - in-process `session/cancel` (cancels the running turn while keeping the process warm)
 * - interactive `session/request_permission` and `elicitation/create` (`ask_question`)
 * - `session/update` streaming (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`,
 *   `tool_call_update`, `usage_update`, `config_option_update`, `current_mode_update`)
 *
 * @module provider/antigravityAcp
 */
import type {
  CanonicalRequestType,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderTurnUsage,
  ProviderUserInputAnswers,
  RuntimeMode,
  ToolLifecycleItemType,
  UserInputQuestion,
} from "@t3tools/contracts";
import { ANTIGRAVITY_QUOTA_WARNINGS } from "@t3tools/shared/agentMode";
import { automaticAnswerText } from "@t3tools/shared/agentModeAnswer";
import {
  ANTIGRAVITY_MCP_TOOL,
  ANTIGRAVITY_TOOL_OUTPUT_MAX_CHARS,
  normalizeAntigravityToolPayload,
  type AntigravityToolFields,
} from "@t3tools/shared/antigravityTools";
import type { AntigravityUsage } from "./antigravityProtocol.ts";

export interface AntigravityAcpConfigOption {
  readonly id: string;
  readonly category?: string;
  readonly currentValue?: string;
  readonly values: ReadonlyArray<string>;
}

export interface AntigravityAcpSessionMetadata {
  readonly sessionId?: string;
  readonly configOptions: ReadonlyArray<AntigravityAcpConfigOption>;
  readonly availableModelIds: ReadonlySet<string>;
  readonly currentModelId?: string;
  readonly availableModeIds: ReadonlySet<string>;
  readonly currentModeId?: string;
}

export interface AntigravityAcpPermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: string;
}

export interface AntigravityAcpElicitationOption {
  readonly label: string;
  readonly value: string | boolean;
}

export interface AntigravityAcpElicitationField {
  readonly id: string;
  readonly selectKey: string;
  readonly writeInKey?: string;
  readonly kind: "single-select" | "multi-select" | "boolean" | "text";
  readonly options: ReadonlyArray<AntigravityAcpElicitationOption>;
  readonly question: UserInputQuestion;
}

export interface AntigravityAcpElicitationRequest {
  readonly mode: string;
  readonly message?: string;
  readonly toolCallId?: string;
  readonly fields: ReadonlyArray<AntigravityAcpElicitationField>;
}

export interface AntigravityAcpDiffBlock {
  readonly type: "diff";
  readonly path: string;
  readonly oldText: string;
  readonly newText: string;
}

export interface AntigravityAcpToolCallUpdate {
  readonly toolCallId: string;
  readonly name?: string;
  readonly args?: unknown;
  readonly status?: "pending" | "in_progress" | "completed" | "failed";
  readonly kind?: string;
  readonly title?: string;
  readonly rawOutput?: unknown;
  readonly outputText?: string;
  readonly errorMessage?: string;
  readonly diffBlocks?: ReadonlyArray<AntigravityAcpDiffBlock>;
  readonly stepIndex?: number;
}

export interface AntigravityAcpUsage extends AntigravityUsage {
  readonly cacheWriteTokens: number;
}

export type AntigravityAcpRpcMessage =
  | {
      readonly kind: "response";
      readonly id: string | number;
      readonly result?: unknown;
      readonly error?: {
        readonly code?: number;
        readonly message: string;
        readonly data?: unknown;
      };
    }
  | {
      readonly kind: "request";
      readonly id: string | number;
      readonly method: string;
      readonly params: unknown;
    }
  | {
      readonly kind: "notification";
      readonly method: string;
      readonly params: unknown;
    }
  | {
      readonly kind: "malformed";
      readonly line: string;
    };

export const ANTIGRAVITY_EFFORT_LEVELS: ReadonlySet<string> = new Set([
  "low",
  "medium",
  "high",
  "xhigh",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegative(value: number): number {
  return Math.max(0, Math.round(value));
}

/** Splits an Antigravity model slug into its base family and optional effort suffix. */
export function splitAntigravityAcpModel(model: string): {
  readonly family: string;
  readonly effort: string | undefined;
} {
  const match = /^(.*)-(low|medium|high|xhigh)$/.exec(model.trim());
  return match
    ? { family: match[1]!, effort: match[2]! }
    : { family: model.trim(), effort: undefined };
}

/** CLI arguments to launch `agy acp` over stdio. */
export function buildAntigravityAcpArgs(input: {
  readonly skipPermissions: boolean;
  readonly redirectLogToStderr: boolean;
}): ReadonlyArray<string> {
  return [
    "acp",
    "--stdio",
    ...(input.skipPermissions ? ["--dangerously-skip-permissions"] : []),
    ...(input.redirectLogToStderr ? ["--log-file", "/dev/stderr"] : []),
  ];
}

/** Maps Solla interaction + runtime modes to an `agy acp` session mode id. */
export function antigravityAcpModeForTurn(input: {
  readonly interactionMode: ProviderInteractionMode | undefined;
  readonly runtimeMode: RuntimeMode;
}): "plan" | "auto" | "accept-edits" | "default" {
  if (input.interactionMode === "plan") return "plan";
  switch (input.runtimeMode) {
    case "full-access":
    case "auto":
      return "auto";
    case "auto-accept-edits":
      return "accept-edits";
    case "approval-required":
      return "default";
  }
}

/** Parses one newline-delimited JSON-RPC 2.0 frame from `agy acp`. */
export function parseAntigravityAcpLine(line: string): AntigravityAcpRpcMessage | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: "malformed", line };
  }
  const record = asRecord(parsed);
  if (!record) return { kind: "malformed", line };

  const rawId = record.id;
  const hasId = typeof rawId === "string" || typeof rawId === "number";
  const method = asTrimmedString(record.method);

  if (method !== undefined) {
    if (hasId) {
      return { kind: "request", id: rawId, method, params: record.params };
    }
    return { kind: "notification", method, params: record.params };
  }

  if (hasId) {
    const rawError = asRecord(record.error);
    if (rawError) {
      const code = asFiniteNumber(rawError.code);
      const message = asTrimmedString(rawError.message) ?? "Antigravity ACP RPC failed.";
      return {
        kind: "response",
        id: rawId,
        error: {
          ...(code !== undefined ? { code } : {}),
          message,
          ...(rawError.data !== undefined ? { data: rawError.data } : {}),
        },
      };
    }
    return { kind: "response", id: rawId, result: record.result };
  }

  return { kind: "malformed", line };
}

/** Parses `configOptions` from `session/new`, `session/resume`, `session/set_config_option`, or `config_option_update`. */
export function parseAntigravityAcpConfigOptions(
  raw: unknown,
): ReadonlyArray<AntigravityAcpConfigOption> {
  if (!Array.isArray(raw)) return [];
  const parsed: AntigravityAcpConfigOption[] = [];
  for (const entry of raw) {
    const option = asRecord(entry);
    if (!option) continue;
    const id = asTrimmedString(option.id);
    if (!id) continue;
    const category = asTrimmedString(option.category);
    const currentValue = asTrimmedString(option.currentValue);
    const values: string[] = [];
    if (Array.isArray(option.options)) {
      for (const item of option.options) {
        const itemRecord = asRecord(item);
        if (!itemRecord) continue;
        const directValue = asTrimmedString(itemRecord.value);
        if (directValue !== undefined) {
          values.push(directValue);
          continue;
        }
        if (Array.isArray(itemRecord.options)) {
          for (const nested of itemRecord.options) {
            const nestedValue = asTrimmedString(asRecord(nested)?.value);
            if (nestedValue !== undefined) values.push(nestedValue);
          }
        }
      }
    }
    parsed.push({
      id,
      ...(category !== undefined ? { category } : {}),
      ...(currentValue !== undefined ? { currentValue } : {}),
      values,
    });
  }
  return parsed;
}

/** Parses session capabilities/options returned by `session/new` or `session/resume`. */
export function parseAntigravityAcpSessionMetadata(raw: unknown): AntigravityAcpSessionMetadata {
  const record = asRecord(raw);
  const sessionId = asTrimmedString(record?.sessionId);
  const configOptions = parseAntigravityAcpConfigOptions(record?.configOptions);

  const availableModelIds = new Set<string>();
  const modelsRecord = asRecord(record?.models);
  const currentModelId = asTrimmedString(modelsRecord?.currentModelId);
  if (Array.isArray(modelsRecord?.availableModels)) {
    for (const model of modelsRecord.availableModels) {
      const modelId = asTrimmedString(asRecord(model)?.modelId);
      if (modelId) availableModelIds.add(modelId);
    }
  }

  const availableModeIds = new Set<string>();
  const modesRecord = asRecord(record?.modes);
  const currentModeId = asTrimmedString(modesRecord?.currentModeId);
  if (Array.isArray(modesRecord?.availableModes)) {
    for (const mode of modesRecord.availableModes) {
      const id = asTrimmedString(asRecord(mode)?.id);
      if (id) availableModeIds.add(id);
    }
  }

  return {
    ...(sessionId !== undefined ? { sessionId } : {}),
    configOptions,
    availableModelIds,
    ...(currentModelId !== undefined ? { currentModelId } : {}),
    availableModeIds,
    ...(currentModeId !== undefined ? { currentModeId } : {}),
  };
}

export function findAcpConfigOption(
  options: ReadonlyArray<AntigravityAcpConfigOption>,
  id: string,
): AntigravityAcpConfigOption | undefined {
  return options.find((option) => option.id === id);
}

/** Extracts text output from ACP `rawOutput` or `content` blocks. */
function extractAcpToolOutput(
  rawOutput: unknown,
  rawContent: unknown,
): { readonly text: string | undefined; readonly errorMessage: string | undefined } {
  let text: string | undefined;
  let errorMessage: string | undefined;

  if (typeof rawOutput === "string") {
    text = rawOutput;
  } else {
    const outRecord = asRecord(rawOutput);
    if (outRecord) {
      const directOutput = asString(outRecord.output);
      if (directOutput !== undefined) {
        text = directOutput;
      }
      const errRecord = asRecord(outRecord.error);
      errorMessage =
        asTrimmedString(errRecord?.message) ??
        asTrimmedString(outRecord.errorMessage) ??
        (typeof outRecord.error === "string" ? asTrimmedString(outRecord.error) : undefined);
    }
  }

  if (text === undefined && Array.isArray(rawContent)) {
    const parts: string[] = [];
    for (const block of rawContent) {
      const blockRecord = asRecord(block);
      if (!blockRecord) continue;
      if (blockRecord.type === "content") {
        const inner = asRecord(blockRecord.content);
        if (inner?.type === "text" && typeof inner.text === "string") {
          parts.push(inner.text);
        }
      } else if (blockRecord.type === "text" && typeof blockRecord.text === "string") {
        parts.push(blockRecord.text);
      }
    }
    if (parts.length > 0) {
      text = parts.join("\n");
    }
  }

  return { text, errorMessage };
}

const ANTIGRAVITY_ACP_DIFF_BLOCKS_MAX = 20;
const ANTIGRAVITY_ACP_DIFF_TEXT_MAX_CHARS = 512_000;

/** Extracts ACP `{ type: "diff", path, oldText, newText }` blocks from `update.content`. */
function extractAcpDiffBlocks(
  rawContent: unknown,
): ReadonlyArray<AntigravityAcpDiffBlock> | undefined {
  if (!Array.isArray(rawContent)) return undefined;
  const blocks: AntigravityAcpDiffBlock[] = [];
  for (const block of rawContent) {
    if (blocks.length >= ANTIGRAVITY_ACP_DIFF_BLOCKS_MAX) break;
    const record = asRecord(block);
    if (!record || record.type !== "diff") continue;
    const blockPath = asTrimmedString(record.path);
    const newText = asString(record.newText);
    if (!blockPath || newText === undefined) continue;
    const oldText = asString(record.oldText) ?? "";
    blocks.push({
      type: "diff",
      path: blockPath,
      oldText: oldText.slice(0, ANTIGRAVITY_ACP_DIFF_TEXT_MAX_CHARS),
      newText: newText.slice(0, ANTIGRAVITY_ACP_DIFF_TEXT_MAX_CHARS),
    });
  }
  return blocks.length > 0 ? blocks : undefined;
}

/** Parses an ACP `tool_call` or `tool_call_update` update object. */
export function parseAntigravityAcpToolCallUpdate(
  update: Record<string, unknown>,
): AntigravityAcpToolCallUpdate | null {
  const toolCallId = asTrimmedString(update.toolCallId);
  if (!toolCallId) return null;
  const name = asTrimmedString(update.name);
  const args = update.args !== undefined ? update.args : update.rawInput;
  const rawStatus = asTrimmedString(update.status);
  const status =
    rawStatus === "pending" ||
    rawStatus === "in_progress" ||
    rawStatus === "completed" ||
    rawStatus === "failed"
      ? rawStatus
      : undefined;
  const kind = asTrimmedString(update.kind);
  const title = asTrimmedString(update.title);
  const { text: outputText, errorMessage } = extractAcpToolOutput(update.rawOutput, update.content);
  const diffBlocks = extractAcpDiffBlocks(update.content);
  const meta = asRecord(update._meta);
  const rawStepIndex =
    asFiniteNumber(update.stepIndex) ??
    asFiniteNumber(update.step_index) ??
    asFiniteNumber(meta?.stepIndex) ??
    asFiniteNumber(meta?.step_index);
  const stepIndex =
    rawStepIndex !== undefined && Number.isSafeInteger(rawStepIndex) && rawStepIndex >= 0
      ? rawStepIndex
      : undefined;

  return {
    toolCallId,
    ...(name !== undefined ? { name } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
    ...(outputText !== undefined ? { outputText } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    ...(diffBlocks !== undefined ? { diffBlocks } : {}),
    ...(stepIndex !== undefined ? { stepIndex } : {}),
  };
}

function fallbackItemTypeForAcpKind(kind: string | undefined): ToolLifecycleItemType {
  switch (kind) {
    case "execute":
      return "command_execution";
    case "edit":
    case "delete":
    case "move":
      return "file_change";
    case "search":
    case "fetch":
      return "web_search";
    default:
      return "dynamic_tool_call";
  }
}

/** Normalizes a merged ACP tool call update using `antigravityTools.ts`. */
export function normalizeAntigravityAcpToolCall(input: {
  readonly itemId: string;
  readonly merged: AntigravityAcpToolCallUpdate;
}): {
  readonly itemType: ToolLifecycleItemType;
  readonly status: "inProgress" | "completed" | "failed";
  readonly title: string;
  readonly detail: string | undefined;
  readonly data: Record<string, unknown>;
} {
  const { merged } = input;
  const boundedOutput = merged.outputText?.slice(0, ANTIGRAVITY_TOOL_OUTPUT_MAX_CHARS);
  const payload = normalizeAntigravityToolPayload({
    ...(boundedOutput?.trim() ? { detail: boundedOutput } : {}),
    data: {
      toolCallId: input.itemId,
      ...(merged.name !== undefined ? { name: merged.name } : {}),
      ...(merged.args !== undefined ? { arguments: merged.args } : {}),
      ...(boundedOutput !== undefined ? { output: boundedOutput } : {}),
      ...(merged.diffBlocks !== undefined ? { content: merged.diffBlocks } : {}),
      ...(merged.kind !== undefined ? { kind: merged.kind } : {}),
    },
  });
  const normalized: AntigravityToolFields = payload;
  const isTerminal = merged.status === "completed" || merged.status === "failed";
  const failed =
    merged.status === "failed" || Boolean(merged.errorMessage) || normalized.status === "failed";
  const detail = merged.errorMessage ?? normalized.detail;
  return {
    itemType: normalized.itemType ?? fallbackItemTypeForAcpKind(merged.kind),
    status: failed ? "failed" : isTerminal ? "completed" : "inProgress",
    title: normalized.title ?? merged.title ?? merged.name ?? "Tool call",
    detail: detail?.trim() ? detail.trim() : undefined,
    data: (payload.data as Record<string, unknown>) ?? { toolCallId: input.itemId },
  };
}

/** Parses `usage` returned by ACP `session/prompt`. */
export function parseAntigravityAcpPromptUsage(raw: unknown): AntigravityAcpUsage | null {
  const record = asRecord(raw);
  if (!record) return null;
  const inputTokens = nonNegative(asFiniteNumber(record.inputTokens) ?? 0);
  const outputTokens = nonNegative(asFiniteNumber(record.outputTokens) ?? 0);
  const thinkingTokens = nonNegative(asFiniteNumber(record.thoughtTokens) ?? 0);
  const cacheReadTokens = nonNegative(asFiniteNumber(record.cachedReadTokens) ?? 0);
  const cacheWriteTokens = nonNegative(asFiniteNumber(record.cachedWriteTokens) ?? 0);
  const totalTokens = nonNegative(asFiniteNumber(record.totalTokens) ?? 0);
  if (
    inputTokens +
      outputTokens +
      thinkingTokens +
      cacheReadTokens +
      cacheWriteTokens +
      totalTokens ===
    0
  ) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
  };
}

export function sumAntigravityAcpUsage(
  a: AntigravityAcpUsage | null,
  b: AntigravityAcpUsage | null,
): AntigravityAcpUsage | null {
  if (a === null) return b;
  if (b === null) return a;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    thinkingTokens: a.thinkingTokens + b.thinkingTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

export function acpUsageTotalTokens(usage: AntigravityAcpUsage): number {
  const sum =
    usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens;
  return Math.max(usage.totalTokens, sum);
}

export function antigravityAcpTurnUsage(
  usage: AntigravityAcpUsage,
  model: string | null | undefined,
): ProviderTurnUsage | null {
  const inputTokens = nonNegative(usage.inputTokens);
  const cachedInputTokens = nonNegative(usage.cacheReadTokens);
  const cacheWriteTokens = nonNegative(usage.cacheWriteTokens);
  const outputTokens = nonNegative(usage.outputTokens);
  if (inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens === 0) return null;
  const reasoningTokens = Math.min(nonNegative(usage.thinkingTokens), outputTokens);
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(model?.trim() ? { model: model.trim() } : {}),
  };
}

/** Whether `initialize` says this `agy` can connect to an HTTP MCP server a client hands it. */
export function antigravitySupportsHttpMcp(initializeResult: unknown): boolean {
  const capabilities = asRecord(asRecord(initializeResult)?.agentCapabilities);
  return asRecord(capabilities?.mcpCapabilities)?.http === true;
}

/** `server · tool` for an MCP call. AGY's own title names the tool and leaves out the server. */
function antigravityMcpCallLabel(
  name: unknown,
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (name !== ANTIGRAVITY_MCP_TOOL) return undefined;
  const server = asTrimmedString(args?.ServerName);
  const tool = asTrimmedString(args?.ToolName);
  return server && tool ? `${server} · ${tool}` : undefined;
}

/**
 * The one-time allow option of a permission request, when the request is for a tool on exactly
 * `serverName`. Undefined means the person decides: another tool, another server however similar
 * its name, inputs that disagree, or a request without a one-time option. Standing permission is
 * never given, since AGY could keep it by name. The shape was recorded from agy 1.6.4.
 */
export function allowOnceForAntigravityMcpServer(
  rawParams: unknown,
  serverName: string,
): string | undefined {
  const params = asRecord(rawParams);
  const toolCall = asRecord(params?.toolCall);
  if (toolCall?.name !== ANTIGRAVITY_MCP_TOOL) return undefined;
  const inputs = [toolCall.args, toolCall.rawInput].filter((input) => input !== undefined);
  if (inputs.length === 0) return undefined;
  if (!inputs.every((input) => asRecord(input)?.ServerName === serverName)) return undefined;
  return parseAntigravityPermissionRequest(rawParams).options.find(
    (option) => option.kind === "allow_once",
  )?.optionId;
}

/** Parses `session/request_permission` params from `agy acp`. */
export function parseAntigravityPermissionRequest(rawParams: unknown): {
  readonly requestType: Extract<
    CanonicalRequestType,
    "exec_command_approval" | "file_read_approval" | "file_change_approval" | "dynamic_tool_call"
  >;
  readonly detail: string;
  readonly options: ReadonlyArray<AntigravityAcpPermissionOption>;
  readonly toolCall: unknown;
} {
  const params = asRecord(rawParams);
  const toolCall = asRecord(params?.toolCall);
  const kind = asTrimmedString(toolCall?.kind);
  const requestType: Extract<
    CanonicalRequestType,
    "exec_command_approval" | "file_read_approval" | "file_change_approval" | "dynamic_tool_call"
  > =
    kind === "execute"
      ? "exec_command_approval"
      : kind === "read"
        ? "file_read_approval"
        : kind === "edit" || kind === "delete" || kind === "move"
          ? "file_change_approval"
          : "dynamic_tool_call";

  const args = asRecord(toolCall?.args) ?? asRecord(toolCall?.rawInput);
  const detail =
    asTrimmedString(args?.CommandLine) ??
    antigravityMcpCallLabel(toolCall?.name, args) ??
    asTrimmedString(toolCall?.title) ??
    asTrimmedString(toolCall?.name) ??
    "Approve tool call";

  const options: AntigravityAcpPermissionOption[] = [];
  if (Array.isArray(params?.options)) {
    for (const entry of params.options) {
      const record = asRecord(entry);
      const optionId = asTrimmedString(record?.optionId);
      if (!optionId) continue;
      const name = asTrimmedString(record?.name);
      const optionKind = asTrimmedString(record?.kind);
      options.push({
        optionId,
        ...(name !== undefined ? { name } : {}),
        ...(optionKind !== undefined ? { kind: optionKind } : {}),
      });
    }
  }

  return { requestType, detail, options, toolCall: params?.toolCall ?? rawParams };
}

/** Picks the ACP permission option id matching a Solla approval decision. */
export function selectAntigravityPermissionOptionId(
  options: ReadonlyArray<AntigravityAcpPermissionOption>,
  decision: ProviderApprovalDecision,
): string | undefined {
  if (decision === "cancel") return undefined;
  const preferredKinds =
    decision === "acceptForSession"
      ? ["allow_always", "allow_once"]
      : decision === "accept"
        ? ["allow_once", "allow_always"]
        : ["reject_once", "reject_always"];
  for (const kind of preferredKinds) {
    const found = options.find((option) => option.kind === kind);
    if (found) return found.optionId;
  }
  const fallbackPattern = decision === "decline" ? /deny|reject/i : /allow|approve/i;
  return options.find((option) => fallbackPattern.test(option.optionId))?.optionId;
}

function parseElicitationOptionsFromSchema(
  schema: Record<string, unknown>,
): ReadonlyArray<AntigravityAcpElicitationOption> | null {
  const rawOneOf = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : null;
  if (rawOneOf) {
    const options: AntigravityAcpElicitationOption[] = [];
    for (const entry of rawOneOf) {
      const record = asRecord(entry);
      const value = asString(record?.const);
      if (value === undefined) continue;
      const label = asTrimmedString(record?.title) ?? value;
      options.push({ label, value });
    }
    return options.length > 0 ? options : null;
  }

  if (Array.isArray(schema.enum)) {
    const enumNames = Array.isArray(schema.enumNames) ? schema.enumNames : [];
    const options: AntigravityAcpElicitationOption[] = [];
    for (let i = 0; i < schema.enum.length; i += 1) {
      const value = asString(schema.enum[i]);
      if (value === undefined) continue;
      const rawName = enumNames[i];
      const label = asTrimmedString(rawName) ?? value;
      options.push({ label, value });
    }
    return options.length > 0 ? options : null;
  }

  return null;
}

function isPlainStringElicitationProperty(schema: Record<string, unknown>): boolean {
  return (
    schema.type === "string" &&
    !Array.isArray(schema.oneOf) &&
    !Array.isArray(schema.anyOf) &&
    !Array.isArray(schema.enum)
  );
}

/**
 * Parses an Antigravity ACP `elicitation/create` form request (used by AGY's
 * native `ask_question` tool) into canonical Solla `UserInputQuestion`s.
 *
 * Sibling `*_other` string properties are paired with their primary question so
 * Solla's own custom-answer input maps directly to AGY's write-in field without
 * rendering a redundant second question.
 */
export function parseAntigravityElicitationRequest(
  rawParams: unknown,
): AntigravityAcpElicitationRequest | null {
  const params = asRecord(rawParams);
  if (!params) return null;

  const mode = asTrimmedString(params.mode) ?? "form";
  if (mode !== "form") return null;

  const requestedSchema = asRecord(params.requestedSchema);
  const properties = asRecord(requestedSchema?.properties);
  if (!properties) return null;

  const propertyEntries = Object.entries(properties);
  if (propertyEntries.length === 0) return null;

  const writeInKeys = new Set<string>();
  const writeInByPrimary = new Map<string, string>();
  for (const [key, rawValue] of propertyEntries) {
    if (!key.endsWith("_other")) continue;
    const baseKey = key.slice(0, -"_other".length);
    if (!baseKey || !(baseKey in properties)) continue;
    const prop = asRecord(rawValue);
    if (!prop || !isPlainStringElicitationProperty(prop)) continue;
    writeInKeys.add(key);
    writeInByPrimary.set(baseKey, key);
  }

  const message = asTrimmedString(params.message);
  const toolCallId = asTrimmedString(params.toolCallId);
  const fields: AntigravityAcpElicitationField[] = [];

  for (const [key, rawValue] of propertyEntries) {
    if (writeInKeys.has(key)) continue;
    const prop = asRecord(rawValue);
    if (!prop) continue;

    const promptText =
      asTrimmedString(prop.title) ?? asTrimmedString(prop.description) ?? message ?? key;
    const writeInKey = writeInByPrimary.get(key);
    const type = asTrimmedString(prop.type);

    if (type === "array") {
      const items = asRecord(prop.items);
      const options = items ? parseElicitationOptionsFromSchema(items) : null;
      if (!options) continue;
      fields.push({
        id: key,
        selectKey: key,
        ...(writeInKey ? { writeInKey } : {}),
        kind: "multi-select",
        options,
        question: {
          id: key,
          header: "Question",
          question: promptText,
          options: options.map((option) => ({ label: option.label, description: option.label })),
          multiSelect: true,
        },
      });
      continue;
    }

    if (type === "boolean") {
      const options: ReadonlyArray<AntigravityAcpElicitationOption> = [
        { label: "Yes", value: true },
        { label: "No", value: false },
      ];
      fields.push({
        id: key,
        selectKey: key,
        ...(writeInKey ? { writeInKey } : {}),
        kind: "boolean",
        options,
        question: {
          id: key,
          header: "Question",
          question: promptText,
          options: options.map((option) => ({ label: option.label, description: option.label })),
          multiSelect: false,
        },
      });
      continue;
    }

    if (type === "string" || type === undefined) {
      const options = parseElicitationOptionsFromSchema(prop);
      if (options) {
        fields.push({
          id: key,
          selectKey: key,
          ...(writeInKey ? { writeInKey } : {}),
          kind: "single-select",
          options,
          question: {
            id: key,
            header: "Question",
            question: promptText,
            options: options.map((option) => ({ label: option.label, description: option.label })),
            multiSelect: false,
          },
        });
      } else if (type === "string") {
        fields.push({
          id: key,
          selectKey: key,
          kind: "text",
          options: [],
          question: {
            id: key,
            header: "Question",
            question: promptText,
            options: [],
            multiSelect: false,
          },
        });
      }
    }
  }

  if (fields.length === 0) return null;
  return {
    mode,
    ...(message ? { message } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    fields,
  };
}

function normalizeAnswerValues(value: ProviderUserInputAnswers[string]): ReadonlyArray<string> {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => {
      if (typeof entry !== "string") return [];
      const trimmed = entry.trim();
      return trimmed.length > 0 ? [trimmed] : [];
    });
  }
  const record = asRecord(value);
  if (record && Array.isArray(record.answers)) {
    return record.answers.flatMap((entry) => {
      if (typeof entry !== "string") return [];
      const trimmed = entry.trim();
      return trimmed.length > 0 ? [trimmed] : [];
    });
  }
  return [];
}

function matchElicitationOption(
  options: ReadonlyArray<AntigravityAcpElicitationOption>,
  candidate: string,
): AntigravityAcpElicitationOption | undefined {
  const normalized = candidate.trim().toLowerCase();
  if (!normalized) return undefined;
  return options.find(
    (option) =>
      option.label.trim().toLowerCase() === normalized ||
      String(option.value).trim().toLowerCase() === normalized,
  );
}

/**
 * Maps Solla `ProviderUserInputAnswers` back to an MCP/ACP `elicitation/create`
 * `content` payload, routing matched option labels to their `const` values and
 * custom answers (or appended notes like "Ask fewer questions") to `*_other`.
 * An `automatic` answer keeps its option and says there who chose it.
 */
export function buildAntigravityElicitationContent(
  request: AntigravityAcpElicitationRequest,
  answers: ProviderUserInputAnswers,
  options?: { readonly automatic?: boolean | undefined },
): Record<string, string | boolean | ReadonlyArray<string>> | null {
  const content: Record<string, string | boolean | ReadonlyArray<string>> = {};

  for (const field of request.fields) {
    const values = normalizeAnswerValues(answers[field.id]);
    if (values.length === 0) continue;

    if (field.kind === "text") {
      content[field.selectKey] = values.join("\n");
      continue;
    }

    if (field.kind === "boolean") {
      const normalized = values[0]!.toLowerCase();
      if (normalized === "yes" || normalized === "true") {
        content[field.selectKey] = true;
      } else if (normalized === "no" || normalized === "false") {
        content[field.selectKey] = false;
      } else if (field.writeInKey) {
        content[field.writeInKey] = values.join("\n");
      }
      continue;
    }

    if (field.kind === "single-select") {
      const rawAnswer = values[0]!;
      const directMatch = matchElicitationOption(field.options, rawAnswer);
      if (directMatch) {
        content[field.selectKey] = directMatch.value;
        continue;
      }
      // Handle an option label followed by an appended note (for example
      // "Ask fewer questions" appended after `\n\n`).
      const splitIndex = rawAnswer.indexOf("\n\n");
      if (splitIndex > 0) {
        const firstPart = rawAnswer.slice(0, splitIndex).trim();
        const notePart = rawAnswer.slice(splitIndex + 2).trim();
        const splitMatch = matchElicitationOption(field.options, firstPart);
        if (splitMatch) {
          content[field.selectKey] = splitMatch.value;
          if (notePart.length > 0 && field.writeInKey) {
            content[field.writeInKey] = notePart;
          }
          continue;
        }
      }
      if (field.writeInKey) {
        content[field.writeInKey] = values.join("\n");
      } else {
        content[field.selectKey] = rawAnswer;
      }
      continue;
    }

    // multi-select
    const selectedValues: string[] = [];
    const writeIns: string[] = [];
    for (const value of values) {
      const matched = matchElicitationOption(field.options, value);
      if (matched) {
        selectedValues.push(String(matched.value));
      } else {
        writeIns.push(value);
      }
    }
    if (selectedValues.length > 0) {
      content[field.selectKey] = Array.from(new Set(selectedValues));
    }
    if (writeIns.length > 0) {
      if (field.writeInKey) {
        content[field.writeInKey] = writeIns.join("\n");
      } else if (selectedValues.length === 0) {
        content[field.selectKey] = writeIns;
      }
    }
  }

  if (options?.automatic) {
    for (const field of request.fields) {
      const values = normalizeAnswerValues(answers[field.id]);
      const statementKey = field.kind === "text" ? field.selectKey : field.writeInKey;
      if (values.length > 0 && statementKey) content[statementKey] = automaticAnswerText(values);
    }
  }

  return Object.keys(content).length > 0 ? content : null;
}

/** Max consecutive transient 401 auth retries before surfacing a fatal auth error; resets on success. */
export const ANTIGRAVITY_AUTH_RETRY_MAX_ATTEMPTS = 5;
export const ANTIGRAVITY_AUTH_RETRY_BASE_DELAY_MS = 2_000;
export const ANTIGRAVITY_AUTH_RETRY_MAX_DELAY_MS = 30_000;

export const ANTIGRAVITY_AUTH_CONTINUATION_PROMPT =
  "Your previous step was interrupted by a temporary authentication error (UNAUTHENTICATED 401). The session has been reconnected — continue from where you left off without repeating completed work.";

const ANTIGRAVITY_AUTH_CANONICAL_PREFIX = "unauthenticated (code 401):";
const ANTIGRAVITY_ASSISTANT_AUTH_ERROR_PATTERN = /^unauthenticated\s*\(code 401\)\s*:/i;
const ANTIGRAVITY_STDERR_OR_RPC_AUTH_ERROR_PATTERN = /\bunauthenticated\s*\(code 401\)/i;

/** Exponential backoff before retry attempt `attempt` (1-based): 2s, 4s, 8s, 16s, 30s. */
export function antigravityAuthRetryDelayMs(attempt: number): number {
  const step = Math.max(0, Math.trunc(attempt) - 1);
  return Math.min(
    ANTIGRAVITY_AUTH_RETRY_MAX_DELAY_MS,
    ANTIGRAVITY_AUTH_RETRY_BASE_DELAY_MS * 2 ** step,
  );
}

export function antigravityAuthExhaustedMessage(maxAttempts: number): string {
  const count = Math.max(0, Math.trunc(maxAttempts));
  if (count === 0) {
    return "Antigravity authentication failed (UNAUTHENTICATED 401). Sign in to Antigravity again before retrying.";
  }
  return `Antigravity authentication failed (UNAUTHENTICATED 401) after ${count} retry ${count === 1 ? "attempt" : "attempts"}. Sign in to Antigravity again before retrying.`;
}

const ANTIGRAVITY_NATIVE_LOG_LINE_PATTERN =
  /^(?:ERROR:\s+logging before google\.Init:|Log file created at:|Running on machine:|Binary:\s+Built with|Log line format:\s+\[IWEF\]|[IWEF]\d{4}\s+(?:\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+)?\S+:\d+\])/;

/**
 * True when an `agy acp --log-file /dev/stderr` line is native Go glog output
 * (which can contain ACP handshake JSON, account emails, and `quotaProject=`
 * metadata) rather than a direct CLI error message.
 */
export function isAntigravityNativeLogLine(line: string): boolean {
  return ANTIGRAVITY_NATIVE_LOG_LINE_PATTERN.test(line);
}

/** True when an ACP RPC error or `agy` stderr line reports a Google 401 UNAUTHENTICATED failure. */
export function isAntigravityUnauthenticatedErrorText(text: string): boolean {
  if (ANTIGRAVITY_STDERR_OR_RPC_AUTH_ERROR_PATTERN.test(text)) return true;
  return /\b401\b/.test(text) && /invalid authentication credentials/i.test(text);
}

export const ANTIGRAVITY_INSUFFICIENT_CREDITS_MESSAGE =
  "Your AI credits balance is too low to continue.";
/**
 * agy prints this, behind its warning marker, when a model request fails in
 * transit and it gives up on the turn. It is a transient upstream failure, not
 * a reply: shown as one, it read as the agent's answer and nothing retried.
 */
export const ANTIGRAVITY_NETWORK_ERROR_MESSAGE =
  "There was a network issue connecting to the server, please try again.";
const ANTIGRAVITY_QUOTA_PREFIXES = ANTIGRAVITY_QUOTA_WARNINGS.map((warning) =>
  warning.toLowerCase(),
);

export type AntigravityAssistantChunkClassification =
  | "auth-error"
  | "usage-error"
  | "network-error"
  | "retryable-api-error"
  | "fatal-api-error"
  | "prefix"
  | "none";

const ANTIGRAVITY_API_STATUS_ERROR_PATTERN = /^([A-Z][A-Z0-9_]{1,39})[ \t]*\(code (\d{3})\)[ \t]*:/;
const ANTIGRAVITY_API_REQUEST_FAILED_PATTERN = /^request failed[ \t]*\(code (\d{3})\)[ \t]*:/i;
const ANTIGRAVITY_API_REQUEST_FAILED_EMPTY_BODY_PATTERN =
  /^request failed with empty body[ \t]*\(code (\d{3})\)(?:[ \t.!?,;]*$|[ \t.!?,;]*\r?\n)/i;
const ANTIGRAVITY_REQUEST_FAILED_BASE = "request failed";
const ANTIGRAVITY_REQUEST_FAILED_EMPTY_BODY_BASE = "request failed with empty body";

function isRetryableAntigravityApiStatus(status: string | null, code: number): boolean {
  if (code === 404 || code === 429 || (code >= 500 && code <= 599)) {
    return true;
  }
  return status === "ABORTED" && code === 409;
}

function isAntigravityCodeParenPrefix(rest: string): boolean {
  if (rest.length === 0) return true;
  if ("(code ".startsWith(rest)) return true;
  if (!rest.startsWith("(code ")) return false;
  const afterCode = rest.slice("(code ".length);
  if (/^\d{1,3}$/.test(afterCode)) return true;
  if (/^\d{3}\)[ \t]*$/.test(afterCode)) return true;
  return false;
}

function isAntigravityApiStatusPrefix(text: string): boolean {
  if (/^[A-Z][A-Z0-9_]{0,39}$/.test(text)) return true;
  const match = /^([A-Z][A-Z0-9_]{1,39})([ \t]*)(.*)$/s.exec(text);
  if (!match) return false;
  const space = match[2] ?? "";
  const rest = match[3] ?? "";
  if (rest.length === 0) return space.length > 0;
  return isAntigravityCodeParenPrefix(rest);
}

function isAntigravityRequestFailedPrefix(text: string): boolean {
  const lower = text.toLowerCase();
  if (ANTIGRAVITY_REQUEST_FAILED_BASE.startsWith(lower)) return true;
  if (!lower.startsWith(ANTIGRAVITY_REQUEST_FAILED_BASE)) return false;

  const afterBase = lower.slice(ANTIGRAVITY_REQUEST_FAILED_BASE.length);
  const baseRestMatch = /^([ \t]*)(.*)$/s.exec(afterBase);
  if (baseRestMatch) {
    const space = baseRestMatch[1] ?? "";
    const rest = baseRestMatch[2] ?? "";
    if (rest.length === 0 && space.length > 0) return true;
    if (rest.length > 0 && isAntigravityCodeParenPrefix(rest)) return true;
  }

  if (ANTIGRAVITY_REQUEST_FAILED_EMPTY_BODY_BASE.startsWith(lower)) return true;
  if (lower.startsWith(ANTIGRAVITY_REQUEST_FAILED_EMPTY_BODY_BASE)) {
    const afterEmpty = lower.slice(ANTIGRAVITY_REQUEST_FAILED_EMPTY_BODY_BASE.length);
    const emptyRestMatch = /^([ \t]*)(.*)$/s.exec(afterEmpty);
    if (emptyRestMatch) {
      const space = emptyRestMatch[1] ?? "";
      const rest = emptyRestMatch[2] ?? "";
      if (rest.length === 0 && space.length > 0) return true;
      if (rest.length > 0 && isAntigravityCodeParenPrefix(rest)) return true;
    }
  }

  return false;
}

/** Recognizes CLI errors sent through ACP assistant text, including split warnings. */
export function classifyAntigravityAssistantChunk(
  bufferedText: string,
): AntigravityAssistantChunkClassification {
  const trimmed = bufferedText.trimStart();
  if (trimmed.length === 0) return "none";

  const startsWithWarningIcon = trimmed.startsWith("⚠");
  const stripped = trimmed.replace(/^⚠️?[ \t]*/u, "");
  if (stripped.length === 0) {
    return startsWithWarningIcon ? "prefix" : "none";
  }

  if (ANTIGRAVITY_ASSISTANT_AUTH_ERROR_PATTERN.test(stripped)) {
    return "auth-error";
  }

  // Require the CLI warning marker and a structured CLI error shape. Ordinary replies can quote them.
  if (startsWithWarningIcon) {
    if (stripped.trimEnd() === ANTIGRAVITY_INSUFFICIENT_CREDITS_MESSAGE) {
      return "usage-error";
    }
    if (ANTIGRAVITY_INSUFFICIENT_CREDITS_MESSAGE.startsWith(stripped)) {
      return "prefix";
    }
    if (stripped.trimEnd() === ANTIGRAVITY_NETWORK_ERROR_MESSAGE) {
      return "network-error";
    }
    if (ANTIGRAVITY_NETWORK_ERROR_MESSAGE.startsWith(stripped)) {
      return "prefix";
    }

    const statusMatch = ANTIGRAVITY_API_STATUS_ERROR_PATTERN.exec(stripped);
    if (statusMatch) {
      const status = statusMatch[1] ?? "";
      const code = Number(statusMatch[2]);
      return isRetryableAntigravityApiStatus(status, code)
        ? "retryable-api-error"
        : "fatal-api-error";
    }

    const requestFailedMatch =
      ANTIGRAVITY_API_REQUEST_FAILED_PATTERN.exec(stripped) ??
      ANTIGRAVITY_API_REQUEST_FAILED_EMPTY_BODY_PATTERN.exec(stripped);
    if (requestFailedMatch) {
      const code = Number(requestFailedMatch[1]);
      return isRetryableAntigravityApiStatus(null, code)
        ? "retryable-api-error"
        : "fatal-api-error";
    }
  }

  const lower = stripped.toLowerCase();
  if (ANTIGRAVITY_QUOTA_PREFIXES.some((prefix) => lower.startsWith(prefix))) return "usage-error";
  if (ANTIGRAVITY_QUOTA_PREFIXES.some((prefix) => prefix.startsWith(lower))) return "prefix";

  if (
    startsWithWarningIcon &&
    (isAntigravityApiStatusPrefix(stripped) || isAntigravityRequestFailedPrefix(stripped))
  ) {
    return "prefix";
  }

  const normalizedPrefix = stripped
    .replace(/\s+/gu, " ")
    .replace(/\s*\(/gu, " (")
    .trimEnd()
    .toLowerCase();
  if (
    normalizedPrefix.length > 0 &&
    normalizedPrefix.length < ANTIGRAVITY_AUTH_CANONICAL_PREFIX.length &&
    ANTIGRAVITY_AUTH_CANONICAL_PREFIX.startsWith(normalizedPrefix)
  ) {
    return "prefix";
  }

  return "none";
}
