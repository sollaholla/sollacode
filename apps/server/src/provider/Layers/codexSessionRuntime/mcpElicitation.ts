import type { ProviderUserInputAnswers } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

import {
  CodexSessionRuntimeInvalidUserInputAnswersError,
  isCodexUserInputAnswerObject,
} from "./types.ts";

type McpFormElicitationPayload = Extract<
  EffectCodexSchema.McpServerElicitationRequestParams,
  { readonly mode: "form" }
>;
type McpFormProperty = McpFormElicitationPayload["requestedSchema"]["properties"][string];

interface McpElicitationOption {
  readonly label: string;
  readonly value: string | boolean;
}

function readableElicitationLabel(value: string): string {
  const normalized = value.trim().replaceAll(/[_-]+/g, " ");
  if (normalized.length === 0) return value;
  return `${normalized[0]!.toUpperCase()}${normalized.slice(1)}`;
}

function elicitationOptions(property: McpFormProperty): ReadonlyArray<McpElicitationOption> | null {
  if (property.type === "boolean") {
    return [
      { label: "Yes", value: true },
      { label: "No", value: false },
    ];
  }
  if (property.type !== "string") return null;
  if ("oneOf" in property) {
    return property.oneOf.map((option) => ({
      label: option.title,
      value: option.const,
    }));
  }
  if ("enum" in property) {
    return property.enum.map((value, index) => ({
      label:
        "enumNames" in property && Array.isArray(property.enumNames)
          ? (property.enumNames[index] ?? readableElicitationLabel(value))
          : readableElicitationLabel(value),
      value,
    }));
  }
  if (typeof property.default === "string" && property.default.trim().length > 0) {
    return [{ label: property.default.trim(), value: property.default.trim() }];
  }
  return null;
}

function elicitationHeader(propertyName: string, property: McpFormProperty): string {
  const candidate =
    typeof property.title === "string" && property.title.trim().length > 0
      ? property.title.trim()
      : readableElicitationLabel(propertyName);
  return candidate.slice(0, 12) || "Confirm";
}

/** Codex asking to run an MCP tool, rather than the MCP server asking the person something. */
export function isMcpToolApproval(payload: EffectCodexSchema.McpServerElicitationRequestParams) {
  const meta = payload._meta;
  return (
    typeof meta === "object" &&
    meta !== null &&
    "codex_approval_kind" in meta &&
    meta.codex_approval_kind === "mcp_tool_call"
  );
}

export function mcpFormElicitationQuestions(
  payload: EffectCodexSchema.McpServerElicitationRequestParams,
): ReadonlyArray<EffectCodexSchema.ToolRequestUserInputParams__ToolRequestUserInputQuestion> | null {
  if (payload.mode !== "form") return null;
  const entries = Object.entries(payload.requestedSchema.properties);
  if (entries.length === 0) return null;

  const questions = entries.map(([propertyName, property]) => {
    const options = elicitationOptions(property);
    const hasOptions = options !== null && options.length > 0;
    const isFreeTextString =
      !hasOptions && property.type === "string" && !("oneOf" in property) && !("enum" in property);
    if (!hasOptions && !isFreeTextString) return null;
    const header = elicitationHeader(propertyName, property);
    const propertyDescription =
      typeof property.description === "string" && property.description.trim().length > 0
        ? property.description.trim()
        : undefined;
    return {
      id: propertyName,
      header,
      question:
        entries.length === 1
          ? payload.message
          : `${payload.message}\n\n${propertyDescription ?? header}`,
      isOther: isFreeTextString,
      isSecret: false,
      options: (options ?? []).map((option) => ({
        label: option.label,
        description: `Select ${option.label}.`,
      })),
    } satisfies EffectCodexSchema.ToolRequestUserInputParams__ToolRequestUserInputQuestion;
  });

  return questions.every((question) => question !== null)
    ? questions.filter((question) => question !== null)
    : null;
}

function firstElicitationAnswer(value: ProviderUserInputAnswers[string]): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.find((entry): entry is string => typeof entry === "string");
  }
  if (isCodexUserInputAnswerObject(value)) {
    return value.answers[0];
  }
  return undefined;
}

export function mcpFormElicitationContent(
  payload: EffectCodexSchema.McpServerElicitationRequestParams,
  answers: ProviderUserInputAnswers,
): Record<string, string | boolean> | null {
  if (payload.mode !== "form") return null;
  const content: Record<string, string | boolean> = {};
  for (const [propertyName, property] of Object.entries(payload.requestedSchema.properties)) {
    const answer = firstElicitationAnswer(answers[propertyName]);
    if (property.type === "string" && !("oneOf" in property) && !("enum" in property)) {
      if (!answer) return null;
      const trimmed = answer.trim();
      if (
        trimmed.length === 0 ||
        (typeof property.minLength === "number" && trimmed.length < property.minLength) ||
        (typeof property.maxLength === "number" && trimmed.length > property.maxLength)
      ) {
        return null;
      }
      content[propertyName] = trimmed;
      continue;
    }
    const options = elicitationOptions(property);
    if (!answer || !options) return null;
    const normalized = answer.trim().toLowerCase();
    const selected = options.find(
      (option) =>
        option.label.trim().toLowerCase() === normalized ||
        String(option.value).trim().toLowerCase() === normalized,
    );
    if (!selected) return null;
    content[propertyName] = selected.value;
  }
  return content;
}

function toCodexUserInputAnswer(
  questionId: string,
  value: ProviderUserInputAnswers[string],
): Effect.Effect<
  EffectCodexSchema.ToolRequestUserInputResponse__ToolRequestUserInputAnswer,
  CodexSessionRuntimeInvalidUserInputAnswersError
> {
  if (typeof value === "string") {
    return Effect.succeed({ answers: [value] });
  }
  if (Array.isArray(value)) {
    const answers = value.filter((entry): entry is string => typeof entry === "string");
    return Effect.succeed({ answers });
  }
  if (isCodexUserInputAnswerObject(value)) {
    return Effect.succeed({ answers: value.answers });
  }
  return Effect.fail(new CodexSessionRuntimeInvalidUserInputAnswersError({ questionId }));
}

export function toCodexUserInputAnswers(
  answers: ProviderUserInputAnswers,
): Effect.Effect<
  EffectCodexSchema.ToolRequestUserInputResponse["answers"],
  CodexSessionRuntimeInvalidUserInputAnswersError
> {
  return Effect.forEach(
    Object.entries(answers),
    ([questionId, value]) =>
      toCodexUserInputAnswer(questionId, value).pipe(
        Effect.map((answer) => [questionId, answer] as const),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((entries) => Object.fromEntries(entries)));
}
