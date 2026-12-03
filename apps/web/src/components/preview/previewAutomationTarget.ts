import { isPreviewTabHeldByUser } from "@t3tools/client-runtime/preview/tab-control";
import {
  PREVIEW_AGENT_CONTROL_OPERATIONS,
  type PreviewAutomationOperation,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";

interface PreviewAutomationSessionIndex {
  readonly snapshot: PreviewSessionSnapshot | null;
  readonly sessions: Readonly<Record<string, PreviewSessionSnapshot>>;
  readonly hostedSessions?: Readonly<Record<string, PreviewSessionSnapshot>>;
}

export interface PreviewAutomationDomainTab {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
}

export type PreviewAutomationClosePlan =
  | {
      readonly outcome: "already-closed";
      readonly activeTabId: string | null;
    }
  | {
      readonly outcome: "close";
      readonly snapshot: PreviewSessionSnapshot;
      readonly previousSessionCount: number;
    };

const isLoopbackHostname = (hostname: string): boolean =>
  hostname === "localhost" ||
  hostname.endsWith(".localhost") ||
  hostname.startsWith("127.") ||
  hostname === "[::1]";

export function previewAutomationDomainKey(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const normalizedHostname = parsed.hostname
      .toLowerCase()
      .replace(/\.$/, "")
      .replace(/^www\./, "");
    return isLoopbackHostname(normalizedHostname) && parsed.port
      ? `${normalizedHostname}:${parsed.port}`
      : normalizedHostname;
  } catch {
    return null;
  }
}

const isSimulatorSession = (snapshot: PreviewSessionSnapshot | null | undefined): boolean =>
  snapshot?.simulator !== undefined;

export function findPreviewAutomationDomainTabs(
  state: PreviewAutomationSessionIndex,
  requestedUrl: string,
): readonly PreviewAutomationDomainTab[] {
  const requestedDomain = previewAutomationDomainKey(requestedUrl);
  if (!requestedDomain) return [];
  const knownSessions = { ...state.hostedSessions, ...state.sessions };
  return Object.values(knownSessions)
    .flatMap((session): PreviewAutomationDomainTab[] => {
      if (isSimulatorSession(session)) return [];
      if (session.navStatus._tag === "Idle") return [];
      if (previewAutomationDomainKey(session.navStatus.url) !== requestedDomain) return [];
      return [
        {
          tabId: session.tabId,
          url: session.navStatus.url,
          title: session.navStatus.title,
          loading: session.navStatus._tag === "Loading",
        },
      ];
    })
    .toSorted((left, right) => left.tabId.localeCompare(right.tabId));
}

export function needsPreviewAutomationSessionSync(
  state: PreviewAutomationSessionIndex,
  requestedTabId: string | undefined,
): boolean {
  return (
    Object.keys(state.sessions).length === 0 ||
    requestedTabId === undefined ||
    state.sessions[requestedTabId] === undefined
  );
}

export function resolvePreviewAutomationTarget(
  state: PreviewAutomationSessionIndex,
  requestedTabId: string | null,
): { readonly tabId: string | null; readonly snapshot: PreviewSessionSnapshot | null } {
  const snapshot = requestedTabId
    ? (state.sessions[requestedTabId] ?? state.hostedSessions?.[requestedTabId] ?? null)
    : isSimulatorSession(state.snapshot)
      ? null
      : state.snapshot;
  return { tabId: snapshot?.tabId ?? null, snapshot };
}

/** Resolve a close only after the caller has reconciled an authoritative list. */
export function resolvePreviewAutomationClosePlan(
  state: PreviewAutomationSessionIndex,
  tabId: string,
): PreviewAutomationClosePlan {
  const snapshot = state.sessions[tabId];
  return snapshot
    ? {
        outcome: "close",
        snapshot,
        previousSessionCount: Object.keys(state.sessions).length,
      }
    : { outcome: "already-closed", activeTabId: state.snapshot?.tabId ?? null };
}

export function resolvePreviewAutomationOpenTab(
  state: PreviewAutomationSessionIndex,
  requestedTabId: string | undefined,
  reuseExistingTab: boolean,
  retainedTabId?: string | undefined,
  visibleTabId?: string | undefined,
): string | null {
  if (!reuseExistingTab) return null;
  if (requestedTabId !== undefined) {
    return (
      state.sessions[requestedTabId]?.tabId ?? state.hostedSessions?.[requestedTabId]?.tabId ?? null
    );
  }
  if (visibleTabId !== undefined) {
    const visibleSession = state.sessions[visibleTabId] ?? state.hostedSessions?.[visibleTabId];
    if (visibleSession !== undefined && !isSimulatorSession(visibleSession)) {
      return visibleTabId;
    }
  }
  const activeBrowserTabId = !isSimulatorSession(state.snapshot)
    ? (state.snapshot?.tabId ?? null)
    : null;
  if (activeBrowserTabId !== null) return activeBrowserTabId;
  if (retainedTabId) {
    const retainedSession = state.sessions[retainedTabId] ?? state.hostedSessions?.[retainedTabId];
    if (retainedSession !== undefined && !isSimulatorSession(retainedSession)) {
      return retainedSession.tabId;
    }
  }
  return null;
}

/**
 * Whether this host must refuse a request because it resolved, implicitly, to
 * a tab the person has taken over. The server already refuses named tabs; a
 * request that named none (only agents send those; a remote viewer always
 * names its tab) is only resolved here. `open` is never refused: it skips a
 * held tab and opens a new one instead (see `skipHeldPreviewOpenTab`).
 */
export function refusesImplicitActionOnHeldTab(input: {
  readonly requestedTabId: string | undefined;
  readonly operation: PreviewAutomationOperation;
  readonly target: PreviewSessionSnapshot | undefined;
  readonly nowMs: number;
}): boolean {
  return (
    input.requestedTabId === undefined &&
    input.operation !== "open" &&
    PREVIEW_AGENT_CONTROL_OPERATIONS.has(input.operation) &&
    isPreviewTabHeldByUser(input.target, input.nowMs)
  );
}

/**
 * An `open` that did not name its tab must not reuse (and navigate) a tab the
 * person holds; it opens a new one. A tabId the broker filled in from the
 * caller's last tab is a reuse hint, not a name: only `tabIdExplicit` is.
 */
export function skipHeldPreviewOpenTab(input: {
  readonly tabNamedByCaller: boolean;
  readonly reuseTabId: string | null;
  readonly sessions: Readonly<Record<string, PreviewSessionSnapshot>>;
  readonly nowMs: number;
}): string | null {
  if (input.tabNamedByCaller || input.reuseTabId === null) return input.reuseTabId;
  return isPreviewTabHeldByUser(input.sessions[input.reuseTabId], input.nowMs)
    ? null
    : input.reuseTabId;
}
