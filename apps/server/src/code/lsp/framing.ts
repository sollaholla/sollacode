export const IDLE_TTL_MS = 5 * 60 * 1000;
export const LSP_REQUEST_TIMEOUT_MS = 6_000;
export const MAX_DIAGNOSTICS = 200;
export const MAX_COMPLETIONS = 80;

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * Pure parser for LSP `Content-Length: N\r\n\r\n<json>` framed chunks.
 * Exported for unit testing.
 */
export function extractLspFrames(buffer: Buffer): {
  readonly messages: ReadonlyArray<JsonRpcMessage>;
  readonly remainder: Buffer;
} {
  const messages: JsonRpcMessage[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const headerEnd = buffer.indexOf("\r\n\r\n", offset, "utf8");
    if (headerEnd < 0) break;
    const headerText = buffer.subarray(offset, headerEnd).toString("utf8");
    const lengthMatch = /Content-Length:\s*(\d+)/i.exec(headerText);
    if (!lengthMatch) {
      offset = headerEnd + 4;
      continue;
    }
    const contentLength = Number.parseInt(lengthMatch[1]!, 10);
    const bodyStart = headerEnd + 4;
    if (buffer.length - bodyStart < contentLength) break;
    const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
    offset = bodyStart + contentLength;
    try {
      const parsed = JSON.parse(bodyText) as JsonRpcMessage;
      if (parsed && typeof parsed === "object") {
        messages.push(parsed);
      }
    } catch {
      // ignore malformed frame
    }
  }

  return {
    messages,
    remainder: offset > 0 ? buffer.subarray(offset) : buffer,
  };
}

export function encodeLspFrame(payload: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8");
  return Buffer.concat([header, body]);
}

export function mapLspCompletionKind(kind: number | undefined): string {
  switch (kind) {
    case 2:
    case 3:
    case 4:
      return "function";
    case 5:
    case 10:
      return "property";
    case 6:
      return "variable";
    case 7:
    case 22:
      return "class";
    case 8:
    case 13:
    case 25:
      return "type";
    case 9:
      return "namespace";
    case 14:
      return "keyword";
    case 21:
      return "constant";
    default:
      return "text";
  }
}
