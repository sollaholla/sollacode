import {
  WebPageErrorBundle,
  WebPageErrorName,
  type WebPageErrorDiagnostic,
} from "@t3tools/contracts";
import { isDynamicImportFailure } from "../routes/-rootErrorRecovery.logic";

type Frame = NonNullable<WebPageErrorDiagnostic["frame"]>;

// Rejections can be any value, including a proxy or an object with throwing accessors.
export function errorField(value: unknown, key: string): unknown {
  try {
    if (value !== null && typeof value === "object") return Reflect.get(value, key);
  } catch {
    // Keep the rest of the diagnostic when just one field is inaccessible.
  }
  return undefined;
}

function shortText(value: unknown): string {
  return typeof value === "string" ? value.slice(0, 512) : "";
}

export function routeTemplate(path: string): WebPageErrorDiagnostic["route"] {
  if (path === "/" || path === "/pair" || path === "/orchestrator" || path === "/vibe") return path;
  if (/^\/settings(?:\/|$)/u.test(path)) return "/settings";
  if (/^\/draft\/[^/]+$/u.test(path)) return "/draft/$draftId";
  if (/^\/agents\/[^/]+$/u.test(path)) return "/agents/$agentId";
  if (/^\/agents\/[^/]+\/[^/]+$/u.test(path)) return "/agents/$environmentId/$agentId";
  if (/^\/vibe\/[^/]+\/[^/]+$/u.test(path)) return "/vibe/$environmentId/$projectId";
  if (/^\/call\/[^/]+\/[^/]+$/u.test(path)) return "/call/$environmentId/$callId";
  return /^\/[^/]+\/[^/]+$/u.test(path) ? "/$environmentId/$threadId" : "other";
}

function diagnosticMessage(
  kind: WebPageErrorDiagnostic["kind"],
  name: WebPageErrorDiagnostic["name"],
  text: string,
): WebPageErrorDiagnostic["message"] {
  // Substituting URLs and emails would still leave arbitrary prompt text and tokens.
  if (name === "QuotaExceededError" || /quota(?:\s+has\s+been|\s+is)?\s*exceeded/iu.test(text)) {
    return "Storage quota exceeded";
  }
  if (kind === "module-error" || name === "ChunkLoadError" || isDynamicImportFailure(text)) {
    return "Module load failed";
  }
  if (
    name === "NetworkError" ||
    /load failed|failed to fetch|network request failed/iu.test(text)
  ) {
    return "Network request failed";
  }
  if (/maximum call stack size exceeded|too much recursion/iu.test(text)) {
    return "Maximum call stack size exceeded";
  }
  if (/maximum update depth exceeded|minified React error #185\b/iu.test(text)) {
    return "Maximum update depth exceeded";
  }
  if (/too many re-renders|minified React error #301\b/iu.test(text)) return "Too many re-renders";
  if (/undefined is not an object|cannot read propert(?:ies|y) .*undefined/iu.test(text)) {
    return "Cannot read properties of undefined";
  }
  if (/null is not an object|cannot read propert(?:ies|y) .*null/iu.test(text)) {
    return "Cannot read properties of null";
  }
  if (/is not a function/iu.test(text)) return "Not a function";
  if (/can't find variable|is not defined/iu.test(text)) return "Undefined variable";
  if (/unexpected token/iu.test(text)) return "Unexpected token";
  if (/^script error\.?$/iu.test(text)) return "Script error";
  return "Unknown error";
}

function position(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 999_999_999;
}

function assetFrame(source: unknown, line?: unknown, column?: unknown): Frame | undefined {
  if (typeof source !== "string" || source.length > 2_048) return;
  const match = /^(?:https?:\/\/[^/?#\s]+)?\/assets\/([\w-]{1,90}\.js)(?:[?#]|$)/u.exec(source);
  if (!match) return;
  // The page version identifies the release. Never copy a caller-controlled filename.
  const asset = match[1]!.replace(/-[\w-]{8}\.js$/u, ".js");
  return {
    bundle: WebPageErrorBundle.literals.find((bundle) => bundle === asset) ?? "other",
    ...(position(line) ? { line } : {}),
    ...(position(column) ? { column } : {}),
  };
}

function stackFrame(stack: unknown): Frame | undefined {
  if (typeof stack !== "string") return;
  // Safari uses fn@url:line:column, Chromium uses at fn (url:line:column).
  for (const line of stack.slice(0, 4_096).split("\n", 10)) {
    const match = /(?:^|[\s@(])((?:https?:\/\/|\/assets\/)\S+):(\d{1,9}):(\d{1,9})\)?$/u.exec(line);
    if (!match) continue;
    const frame = assetFrame(match[1], Number(match[2]), Number(match[3]));
    if (frame) return frame;
  }
  return undefined;
}

export function webPageErrorDiagnostic(
  kind: WebPageErrorDiagnostic["kind"],
  elapsedMs: number,
  path: string,
  error: unknown,
  event?: Event,
): WebPageErrorDiagnostic {
  const text =
    shortText(typeof error === "string" ? error : errorField(error, "message")) ||
    shortText(errorField(event, "message"));
  const rawName = errorField(error, "name");
  const prefix = /^(?:Uncaught (?:\(in promise\) )?)?(\w{1,48}):/u.exec(text)?.[1];
  const name =
    WebPageErrorName.literals.find((value) => value === rawName) ??
    WebPageErrorName.literals.find((value) => value === prefix) ??
    "Error";
  const script = (event?.target as Element | null)?.tagName === "SCRIPT";
  const frame =
    stackFrame(errorField(error, "stack")) ??
    assetFrame(
      errorField(event, "filename"),
      errorField(event, "lineno"),
      errorField(event, "colno"),
    ) ??
    (script ? assetFrame(errorField(event?.target, "src")) : undefined);
  return {
    kind,
    elapsedMs,
    name,
    message: script ? "Script load failed" : diagnosticMessage(kind, name, text),
    route: routeTemplate(path),
    ...(frame ? { frame } : {}),
  };
}
