/**
 * Canonical classification of provider failure messages that mean a pending
 * approval or user-input request is no longer open (restarted session, expired
 * callback table, or historical provider-prefixed detail already persisted in
 * event/projection rows).
 *
 * Centralizing these matchers keeps core orchestration (decider, projector,
 * reactor) and client-runtime free of duplicated provider error literals.
 */

export const UNKNOWN_PENDING_APPROVAL_FAILURE_DETAILS = [
  "unknown pending approval request",
  "unknown pending codex approval request",
  "unknown pending permission request",
] as const;

export const STALE_APPROVAL_FAILURE_DETAILS = [
  "stale pending approval request",
  ...UNKNOWN_PENDING_APPROVAL_FAILURE_DETAILS,
] as const;

export const UNKNOWN_PENDING_USER_INPUT_FAILURE_DETAILS = [
  "unknown pending user-input request",
  "unknown pending user input request",
  "unknown pending codex user input request",
] as const;

export const UNBOUND_PROVIDER_SESSION_FAILURE_DETAIL = "no active provider session is bound";

export const STALE_USER_INPUT_FAILURE_DETAILS = [
  "stale pending user-input request",
  ...UNKNOWN_PENDING_USER_INPUT_FAILURE_DETAILS,
  UNBOUND_PROVIDER_SESSION_FAILURE_DETAIL,
] as const;

function matchesAnyPhrase(detail: unknown, phrases: ReadonlyArray<string>): boolean {
  if (typeof detail !== "string") return false;
  const normalized = detail.toLowerCase();
  return phrases.some((phrase) => normalized.includes(phrase));
}

export function isUnknownPendingApprovalDetail(detail: unknown): boolean {
  return matchesAnyPhrase(detail, UNKNOWN_PENDING_APPROVAL_FAILURE_DETAILS);
}

export function isUnknownPendingUserInputDetail(detail: unknown): boolean {
  return matchesAnyPhrase(detail, UNKNOWN_PENDING_USER_INPUT_FAILURE_DETAILS);
}

export function isStaleApprovalFailureDetail(detail: unknown): boolean {
  return matchesAnyPhrase(detail, STALE_APPROVAL_FAILURE_DETAILS);
}

export function isStaleUserInputFailureDetail(detail: unknown): boolean {
  return matchesAnyPhrase(detail, STALE_USER_INPUT_FAILURE_DETAILS);
}

export function isStalePendingRequestFailureDetail(
  detail: unknown,
  options?: { readonly includeUnboundSession?: boolean },
): boolean {
  if (isStaleApprovalFailureDetail(detail)) return true;
  if (options?.includeUnboundSession === false) {
    return (
      matchesAnyPhrase(detail, ["stale pending user-input request"]) ||
      isUnknownPendingUserInputDetail(detail)
    );
  }
  return isStaleUserInputFailureDetail(detail);
}
