import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import { restoreInheritedClaudeEnvironment } from "@t3tools/shared/claudeEnvironment";
import { isScrubbedServerEnvKey, scrubServerProcessEnv } from "@t3tools/shared/processEnv";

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
  if (isScrubbedServerEnvKey(upper)) return true;
  return false;
}

export function mergeProviderInstanceEnvironment(
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const inherited: NodeJS.ProcessEnv = { ...baseEnv };
  restoreInheritedClaudeEnvironment(inherited);
  const next: NodeJS.ProcessEnv = scrubServerProcessEnv(inherited);
  for (const variable of environment ?? []) {
    if (isReservedOrUnsafeProviderEnvName(variable.name)) {
      continue;
    }
    next[variable.name] = variable.value;
  }
  return next;
}
