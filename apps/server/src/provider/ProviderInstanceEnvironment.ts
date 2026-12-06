import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import { restoreInheritedClaudeEnvironment } from "@t3tools/shared/claudeEnvironment";

const BLOCKED_PROVIDER_ENV_NAMES = new Set<string>([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "DYLD_FALLBACK_LIBRARY_PATH",
  "NODE_OPTIONS",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "PYTHONSTARTUP",
  "PERL5OPT",
  "RUBYOPT",
  "GCONV_PATH",
  "IFS",
  "PROMPT_COMMAND",
]);

function isReservedOrUnsafeProviderEnvName(name: string): boolean {
  const upper = name.trim().toUpperCase();
  if (BLOCKED_PROVIDER_ENV_NAMES.has(upper)) return true;
  if (upper.startsWith("DYLD_")) return true;
  if (upper.startsWith("T3_MCP_") || upper.startsWith("SOLLA_TERMINAL_MCP_")) return true;
  return false;
}

export function mergeProviderInstanceEnvironment(
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  restoreInheritedClaudeEnvironment(next);
  for (const variable of environment ?? []) {
    if (isReservedOrUnsafeProviderEnvName(variable.name)) {
      continue;
    }
    next[variable.name] = variable.value;
  }
  // Provider credentials are minted for each session. Strip inherited or
  // user-supplied internal MCP tokens after merging so neither an earlier
  // runtime nor a provider instance config can spoof host MCP credentials.
  delete next.T3_MCP_BEARER_TOKEN;
  delete next.SOLLA_TERMINAL_MCP_BEARER_TOKEN;
  delete next.SOLLA_TERMINAL_MCP_ENDPOINT;
  return next;
}
