import {
  createAgentMessagesController,
  sortMessagesMacEnvironmentIds,
  type MessagesMacCandidate,
} from "@t3tools/client-runtime/state/agent-messages";
import type { EnvironmentId } from "@t3tools/contracts";

/**
 * Shared mobile overview cache so revisiting an agent screen renders the
 * Messages row immediately without layout pop-in.
 */
export const mobileAgentMessagesController = createAgentMessagesController();

/**
 * Resolves connected Mac environment IDs for mobile environments, prioritizing
 * direct (non-relayed) Mac connections ahead of relayed Macs.
 */
export function resolveMobileMessagesMacIds(
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly sharedThrough: string | null;
    readonly connection: { readonly phase: string };
    readonly serverConfig: {
      readonly environment: { readonly platform: { readonly os: string } };
    } | null;
  }>,
): ReadonlyArray<EnvironmentId> {
  const candidates: Array<MessagesMacCandidate> = environments.map((env, index) => ({
    environmentId: env.environmentId,
    isMac: env.serverConfig?.environment.platform.os === "darwin",
    connected: env.connection.phase === "connected",
    primary: env.sharedThrough === null && index === 0,
  }));
  return sortMessagesMacEnvironmentIds(candidates);
}
