import { Tool, Toolkit } from "effect/unstable/ai";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  ReadSharedEvidenceError,
  ReadSharedEvidenceInput,
  ReadSharedEvidenceResult,
} from "./types.ts";

export const ReadSharedEvidenceTool = Tool.make("read_shared_evidence", {
  description:
    "Retrieve exact pages, line ranges, search matches, or the original image from a bounded shared tool result using its evidenceId. Strictly scoped to the chat that produced the evidence; cross-chat retrieval is refused and expired entries fail honestly.",
  parameters: ReadSharedEvidenceInput,
  success: ReadSharedEvidenceResult,
  failure: ReadSharedEvidenceError,
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Title, "Read shared evidence")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const SharedEvidenceToolkit = Toolkit.make(ReadSharedEvidenceTool);
