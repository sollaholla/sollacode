import { AuthEnvironmentScope, AuthStandardClientScopes } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const RELAY_HOP_HEADER = "x-solla-relay-hop";
export const RELAY_SCOPES_HEADER = "x-solla-relay-scopes";

const isAuthEnvironmentScope = Schema.is(AuthEnvironmentScope);

/**
 * Attenuates an authenticated session's scopes when a request arrives through a
 * Solla relay hop. Narrowing is strictly monotonic: a relayed request can never
 * widen scopes beyond the session's granted scopes, and a relay hop missing a
 * valid scope list fails closed to `AuthStandardClientScopes`.
 */
export function attenuateRelayedSessionScopes(
  headers: Readonly<Record<string, string | undefined>>,
  sessionScopes: ReadonlyArray<AuthEnvironmentScope>,
): ReadonlyArray<AuthEnvironmentScope> {
  const relayHop = headers[RELAY_HOP_HEADER];
  const rawScopes = headers[RELAY_SCOPES_HEADER];
  if (relayHop === undefined && rawScopes === undefined) {
    return sessionScopes;
  }

  const parsed = new Set<AuthEnvironmentScope>();
  if (typeof rawScopes === "string") {
    for (const part of rawScopes.split(",")) {
      const trimmed = part.trim();
      if (isAuthEnvironmentScope(trimmed)) {
        parsed.add(trimmed);
      }
    }
  }

  const ceiling =
    parsed.size > 0 ? parsed : new Set<AuthEnvironmentScope>(AuthStandardClientScopes);
  return sessionScopes.filter((scope) => ceiling.has(scope));
}
