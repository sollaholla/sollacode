/**
 * Marks the processes an agent starts with the chat that started them.
 *
 * Agents start dev servers with their shell tools and often leave them
 * running. Those servers detach from the shell, so by the time they show up
 * in the browser's "Local servers" list nothing links them to a chat. An
 * environment variable survives that: Solla sets it on each provider process
 * it launches for a chat, every shell and server the agent starts inherits
 * it, and the port scanner reads it back to say "Started by <chat>".
 *
 * Only providers with one process per chat are tagged. A process shared by
 * several chats (Muse's server) would name the wrong one.
 */
import { SOLLA_SCRATCH_DIR_ENV } from "../vibe/vibeScratch.ts";

export const SOLLA_THREAD_ENV = "SOLLA_THREAD_ID";
export { SOLLA_SCRATCH_DIR_ENV };

/**
 * `environment` plus the thread tag (and `SOLLA_SCRATCH_DIR` when a managed
 * scratch root is assigned to the session). Pass what the provider would have
 * spawned with.
 */
export function withSollaThreadTag<E extends NodeJS.ProcessEnv | undefined>(
  environment: E,
  threadId: string,
  scratchDir?: string | null,
): NodeJS.ProcessEnv {
  return {
    ...environment,
    [SOLLA_THREAD_ENV]: threadId,
    ...(scratchDir && scratchDir.trim().length > 0 ? { [SOLLA_SCRATCH_DIR_ENV]: scratchDir } : {}),
  };
}

/** The guidance every agent gets about servers it starts. */
export const LOCAL_SERVER_POLICY =
  "Servers and watchers you start (dev servers, file servers, `--watch` builds) keep running after your turn, and Solla lists each one with the chat that started it. Before you finish, stop the ones you started that nobody needs any more, by the process id you started. Leave one running only when the person will use it, and say which ones are still up and on which port.";
