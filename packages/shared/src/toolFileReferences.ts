import { readImageToolOutputPath } from "./filePreview.ts";
import { normalizeToolActivityPayload } from "./toolActivity.ts";

function fileToolRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Paths in structured file-tool metadata. Output objects can also supply display hints. */
export function toolFileReferencePaths(
  value: unknown,
  { includeOutput = true }: { includeOutput?: boolean } = {},
): ReadonlyArray<string> {
  const stored = fileToolRecord(value);
  if (!stored) return [];
  const payload = normalizeToolActivityPayload(stored);
  const itemType = typeof payload.itemType === "string" ? payload.itemType : "";
  if (["command_execution", "collab_agent_tool_call", "web_search"].includes(itemType)) return [];
  const paths = new Set<string>();
  const imagePath = readImageToolOutputPath(payload);
  if (imagePath) paths.add(imagePath);

  const data = fileToolRecord(payload.data);
  const item = fileToolRecord(data?.item);
  const detail = typeof payload.detail === "string" ? payload.detail : "";
  const invocation =
    detail.length <= 20_000 ? /^\s*Read\s*:\s*(\{[^]*\})\s*$/iu.exec(detail) : null;
  let invocationInput: Record<string, unknown> | null = null;
  if (invocation?.[1]) {
    try {
      invocationInput = fileToolRecord(JSON.parse(invocation[1]));
    } catch {
      // A partial tool call has no structured input yet.
    }
  }

  const isFileTool =
    ["image_view", "image_generation", "file_read", "file_write"].includes(itemType) ||
    payload.requestKind === "file-read" ||
    data?.kind === "read" ||
    (typeof payload.title === "string" &&
      /^(?:read|read file|read image|view image|image view)$/iu.test(payload.title)) ||
    invocationInput !== null;
  if (!isFileTool) return [...paths];

  for (const source of [
    payload,
    fileToolRecord(payload.input),
    fileToolRecord(payload.arguments),
    includeOutput ? fileToolRecord(payload.output) : null,
    data,
    fileToolRecord(data?.rawInput),
    item,
    fileToolRecord(item?.input),
    fileToolRecord(item?.arguments),
    invocationInput,
  ]) {
    if (!source) continue;
    for (const key of [
      "path",
      "filePath",
      "file_path",
      "savedPath",
      "saved_path",
      "absolutePath",
      "absolute_path",
    ]) {
      const candidate = source[key];
      if (typeof candidate === "string" && candidate.length <= 1024) paths.add(candidate);
    }
  }
  return [...paths];
}
