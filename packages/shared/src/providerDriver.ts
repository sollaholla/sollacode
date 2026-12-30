import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isProviderDriverKindValue = Schema.is(ProviderDriverKind);

export const isProviderDriverKind = (value: unknown): value is ProviderDriverKind =>
  isProviderDriverKindValue(value);

/**
 * Construct the canonical `ProviderInstanceId` used as a back-compat default
 * for a built-in driver. The legacy single-instance-per-driver world used
 * the driver kind itself as the instance id; preserving that mapping keeps
 * existing persisted threads, bindings, and cache files routable across the
 * migration without rewriting their stored selection payloads.
 */
export const defaultInstanceIdForDriver = (driver: ProviderDriverKind): ProviderInstanceId =>
  ProviderInstanceId.make(driver);

/**
 * Whether this provider holds one login at a time, so signing in to another
 * account replaces the current one. Claude has several logins and Deep Code
 * several saved keys, each with an account list of its own.
 */
export const isSingleLoginDriver = (driver: string): boolean =>
  driver !== "claudeAgent" && driver !== "deepcode";

/**
 * Treat the optional `availability` as "available" when absent. This is
 * the rule legacy producers (which omit the field) and new producers
 * (which set it explicitly) agree on so consumers never have to thread
 * `?? "available"` defaults through their code paths.
 */
export const isProviderAvailable = (snapshot: ServerProvider): boolean =>
  snapshot.availability !== "unavailable";

export function assignableProvider(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    isProviderAvailable(provider) &&
    provider.auth.status !== "unauthenticated" &&
    provider.models.length > 0
  );
}

const KNOWN_PROVIDER_DRIVERS: ReadonlyArray<ProviderDriverKind> = [
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("opencode"),
  ProviderDriverKind.make("antigravity"),
  ProviderDriverKind.make("deepcode"),
  ProviderDriverKind.make("muse"),
  ProviderDriverKind.make("kimi"),
  ProviderDriverKind.make("cursor"),
  ProviderDriverKind.make("grok"),
  ProviderDriverKind.make("mcpBridge"),
];

const KNOWN_DRIVER_BY_LOWERCASE = new Map<string, ProviderDriverKind>(
  KNOWN_PROVIDER_DRIVERS.map((driver) => [driver.toLowerCase(), driver] as const),
);

const INSTANCE_PREFIX_RULES: ReadonlyArray<readonly [RegExp, ProviderDriverKind]> = [
  [/^claude(?:agent)?(?:[_-]|$)/iu, ProviderDriverKind.make("claudeAgent")],
  [/^codex(?:[_-]|$)/iu, ProviderDriverKind.make("codex")],
  [/^antigravity(?:[_-]|$)/iu, ProviderDriverKind.make("antigravity")],
  [/^opencode(?:[_-]|$)/iu, ProviderDriverKind.make("opencode")],
  [/^cursor(?:[_-]|$)/iu, ProviderDriverKind.make("cursor")],
  [/^grok(?:[_-]|$)/iu, ProviderDriverKind.make("grok")],
  [/^kimi(?:[_-]|$)/iu, ProviderDriverKind.make("kimi")],
  [/^deepcode(?:[_-]|$)/iu, ProviderDriverKind.make("deepcode")],
  [/^muse(?:[_-]|$)/iu, ProviderDriverKind.make("muse")],
  [/^mcp(?:bridge)?(?:[_-]|$)/iu, ProviderDriverKind.make("mcpBridge")],
];

const MODEL_PREFIX_RULES: ReadonlyArray<readonly [RegExp, ProviderDriverKind]> = [
  [/^claude[-_]/iu, ProviderDriverKind.make("claudeAgent")],
  [/^(?:gpt|o[134])[-_]/iu, ProviderDriverKind.make("codex")],
  [/^gemini[-_]/iu, ProviderDriverKind.make("antigravity")],
  [/^grok[-_]/iu, ProviderDriverKind.make("grok")],
  [/^kimi[-_]/iu, ProviderDriverKind.make("kimi")],
];

export interface ProviderDescriptorLike {
  readonly instanceId: ProviderInstanceId | string;
  readonly driver: ProviderDriverKind;
}

/**
 * Infers a built-in `ProviderDriverKind` from a persisted session provider name,
 * routing `instanceId` (such as `claude_account_2`), or model slug when the
 * owning environment's live provider catalog is offline or no longer carries
 * that instance.
 */
export function inferProviderDriverKind(input: {
  readonly sessionProviderName?: string | null | undefined;
  readonly instanceId?: string | null | undefined;
  readonly model?: string | null | undefined;
}): ProviderDriverKind | null {
  const sessionName = input.sessionProviderName?.trim();
  if (sessionName) {
    const knownSession = KNOWN_DRIVER_BY_LOWERCASE.get(sessionName.toLowerCase());
    if (knownSession) return knownSession;
    if (isProviderDriverKind(sessionName)) return sessionName;
  }

  const instanceId = input.instanceId?.trim();
  if (instanceId) {
    const exactKnown = KNOWN_DRIVER_BY_LOWERCASE.get(instanceId.toLowerCase());
    if (exactKnown) return exactKnown;
    for (const [pattern, driver] of INSTANCE_PREFIX_RULES) {
      if (pattern.test(instanceId)) return driver;
    }
  }

  const model = input.model?.trim();
  if (model) {
    for (const [pattern, driver] of MODEL_PREFIX_RULES) {
      if (pattern.test(model)) return driver;
    }
  }

  return null;
}

/**
 * Resolves the display `ProviderDriverKind` for a thread row across local,
 * multi-account, remote, and offline environments.
 *
 * Lookup order:
 * 1. Exact instance match in the thread's owning environment catalog
 * 2. Exact instance match across other connected environment catalogs
 * 3. Persisted `session.providerName`, routing `instanceId` prefix, or model slug
 */
export function resolveThreadProviderDriverKind(input: {
  readonly instanceId: string;
  readonly environmentProviders?: ReadonlyArray<ProviderDescriptorLike> | null | undefined;
  readonly fallbackProviders?: ReadonlyArray<ProviderDescriptorLike> | null | undefined;
  readonly sessionProviderName?: string | null | undefined;
  readonly model?: string | null | undefined;
}): ProviderDriverKind | null {
  const owned = input.environmentProviders?.find(
    (provider) => provider.instanceId === input.instanceId,
  );
  if (owned) return owned.driver;

  const fallback = input.fallbackProviders?.find(
    (provider) => provider.instanceId === input.instanceId,
  );
  if (fallback) return fallback.driver;

  return inferProviderDriverKind({
    sessionProviderName: input.sessionProviderName,
    instanceId: input.instanceId,
    model: input.model,
  });
}
