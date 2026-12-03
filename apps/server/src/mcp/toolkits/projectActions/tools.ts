import * as Crypto from "effect/Crypto";
import { Tool, Toolkit } from "effect/unstable/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectActionsError, ProjectActionsInput, ProjectActionsResult } from "./types.ts";

/**
 * The calling chat's project actions: the commands on the top bar's Actions
 * button. An agent saves one when the person asks for it, usually from the
 * Add Action dialog's AI tab or `/action`.
 */
export const ProjectActionsTool = Tool.make("project_actions", {
  description:
    "Read and save this chat's project actions: the commands people run from the top bar's Actions button, like starting a dev server or running tests. list shows the saved actions; add saves a new one (name and command required); update changes one by actionId, keeping fields you omit. Look at the project first (package.json scripts, README, Makefile) so the command actually works from the project root. Saving does not run it. Keyboard shortcuts are set by the person in the Actions menu.",
  parameters: ProjectActionsInput,
  success: ProjectActionsResult,
  failure: ProjectActionsError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProjectionSnapshotQuery,
    OrchestrationEngineService,
    Crypto.Crypto,
  ],
})
  .annotate(Tool.Title, "Save project actions")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const ProjectActionsToolkit = Toolkit.make(ProjectActionsTool);
