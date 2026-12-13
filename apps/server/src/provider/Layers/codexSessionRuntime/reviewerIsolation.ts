import * as Effect from "effect/Effect";
import type * as CodexSchema from "effect-codex-app-server/schema";
import { ReviewerIsolationError } from "./types.ts";

export const disabledReviewerFeatures = [
  "apps",
  "plugins",
  "shell_tool",
  "unified_exec",
  "node_repl",
  "multi_agent",
  "hooks",
  "computer_use",
];

// Config overrides alone cannot attest to the effective tool set on resume.
// Refuse an incomplete inventory rather than issuing a turn against it.
export function checkReviewerInventory(
  servers: CodexSchema.V2ListMcpServerStatusResponse,
  features: CodexSchema.V2ExperimentalFeatureListResponse,
): Effect.Effect<void, ReviewerIsolationError> {
  const server = servers.data[0];
  if (
    servers.nextCursor != null ||
    servers.data.length !== 1 ||
    server?.name !== "t3-code" ||
    server.pluginId != null ||
    features.nextCursor != null ||
    !features.data.some((feature) => feature.name === "shell_tool" && !feature.enabled) ||
    features.data.some(
      (feature) => feature.enabled && disabledReviewerFeatures.includes(feature.name),
    )
  ) {
    return Effect.fail(
      new ReviewerIsolationError({
        message:
          "Codex could not verify background-only review tools. Review requires only the scoped Solla server with desktop and execution tools disabled.",
      }),
    );
  }
  return Effect.void;
}
