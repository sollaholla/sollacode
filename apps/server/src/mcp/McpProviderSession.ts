import type { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import type { McpCapability } from "./McpInvocationContext.ts";

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  readonly capabilities?: ReadonlySet<McpCapability>;
  readonly shellBridgeInstructions?: string;
}

const sessionsByThread = new Map<ThreadId, McpProviderSessionConfig>();

export function setMcpProviderSession(config: McpProviderSessionConfig): void {
  sessionsByThread.set(config.threadId, config);
}

export function readMcpProviderSession(threadId: ThreadId): McpProviderSessionConfig | undefined {
  return sessionsByThread.get(threadId);
}

export function clearMcpProviderSession(threadId: ThreadId): void {
  sessionsByThread.delete(threadId);
}

export function clearAllMcpProviderSessions(): void {
  sessionsByThread.clear();
}

export function listMcpProviderSessions(): ReadonlyArray<McpProviderSessionConfig> {
  return [...sessionsByThread.values()];
}

const STANDALONE_SLASH_COMMAND_PATTERN = /^\s*\/[\w-]+(?:[ \t]+[^\r\n]*)?\s*$/;

export function isStandaloneSlashCommandInput(input: string | undefined): boolean {
  return input !== undefined && STANDALONE_SLASH_COMMAND_PATTERN.test(input);
}

/** Keep native one-line slash commands intact; they are parsed by the runtime. */
export function appendMcpShellBridgeInstructions(
  input: string | undefined,
  instructions?: string,
): string | undefined {
  if (!instructions || !input || isStandaloneSlashCommandInput(input)) return input;
  return `${input}\n\n${instructions}`;
}
