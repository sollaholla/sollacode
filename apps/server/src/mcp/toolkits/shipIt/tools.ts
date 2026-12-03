import * as Crypto from "effect/Crypto";
import { Tool, Toolkit } from "effect/unstable/ai";

import { ServerSettingsService } from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ShipItError, ShipItInput, ShipItResult } from "./types.ts";

/**
 * Presents a glowing "Ship it" call-to-action button above the chat when the
 * agent is asking whether the user wants to deploy or ship something, or
 * auto-approves immediately in Agent mode when Agent mode auto-ship is enabled.
 */
export const PresentShipItTool = Tool.make("present_ship_it", {
  description:
    "Present a glowing 'Ship it' call-to-action button above the chat when asking the user if they want to deploy, release, or ship something. In Agent mode with Agent mode auto-ships enabled (on by default in Settings), this returns status 'auto_shipped' immediately so you can proceed with deploying right away without pausing for confirmation. Otherwise it returns status 'presented', displays a dismissible confirmation button above the chat that launches a rocket takeoff animation and sends 'Ship it' as a collapsed rocket chip when confirmed — end your turn (in Agent mode emit AGENT_STOP) and wait for the user to confirm or dismiss it.",
  parameters: ShipItInput,
  success: ShipItResult,
  failure: ShipItError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProjectionSnapshotQuery,
    OrchestrationEngineService,
    ServerSettingsService,
    Crypto.Crypto,
  ],
})
  .annotate(Tool.Title, "Present Ship it button")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const ShipItToolkit = Toolkit.make(PresentShipItTool);
