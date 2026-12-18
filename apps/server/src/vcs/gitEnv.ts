/**
 * Builds a hardened Git subprocess environment that disables repository-local
 * `.git/config` execution hooks (`core.fsmonitor`, `protocol.ext.allow`) and
 * avoids optional index locking (`GIT_OPTIONAL_LOCKS=0`), preserving any
 * `GIT_CONFIG_COUNT` entries already present in `env`.
 */
export function withHardenedGitEnv(
  env: NodeJS.ProcessEnv | undefined = undefined,
): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    GIT_OPTIONAL_LOCKS: "0",
    ...env,
  };
  const existingConfigCount = Number.parseInt(base.GIT_CONFIG_COUNT ?? "0", 10);
  const configStart =
    Number.isFinite(existingConfigCount) && existingConfigCount > 0 ? existingConfigCount : 0;
  return {
    ...base,
    GIT_CONFIG_COUNT: String(configStart + 2),
    [`GIT_CONFIG_KEY_${configStart}`]: "core.fsmonitor",
    [`GIT_CONFIG_VALUE_${configStart}`]: "false",
    [`GIT_CONFIG_KEY_${configStart + 1}`]: "protocol.ext.allow",
    [`GIT_CONFIG_VALUE_${configStart + 1}`]: "never",
  };
}
