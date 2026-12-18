import type { PreviewSessionSnapshot, PreviewTabId } from "@t3tools/contracts";

import { isPreviewTabId } from "./errorClassification.ts";

/**
 * Stamp each tab in a status result with who in this thread group last drove
 * it, from the broker's own per-caller record.
 *
 * The renderer builds those summaries and has no idea which session asked, so
 * this is the only place the two facts meet. Tabs nobody has driven through
 * automation are left unstamped rather than labelled "free" — the desktop's
 * own `agentActive` flag is a single process-wide boolean that can only ever
 * mark one tab, so an absent stamp genuinely means "not known", not "idle".
 *
 * This is also what covers the case the per-caller pointer cannot: when a
 * caller has no tab of its own, the renderer still resolves the implicit
 * target from shared panel state (the thread's visible guest), so it can
 * still land in a tab a peer is working in. It now arrives knowing that.
 */
export function stampTabHolders(
  result: unknown,
  tabByCaller: ReadonlyMap<string, PreviewTabId> | undefined,
  callerKey: string,
): unknown {
  if (tabByCaller === undefined || tabByCaller.size === 0) return result;
  if (typeof result !== "object" || result === null || !("tabs" in result)) return result;
  const tabs = (result as { tabs: unknown }).tabs;
  if (!Array.isArray(tabs)) return result;
  const ownerByTabId = new Map<string, string>();
  for (const [caller, tabId] of tabByCaller) {
    // First writer wins only for a foreign caller; the reader's own claim
    // always takes precedence, so a tab both have touched reads as "you".
    if (caller === callerKey || !ownerByTabId.has(String(tabId))) {
      ownerByTabId.set(String(tabId), caller);
    }
  }
  return {
    ...result,
    tabs: tabs.map((tab) => {
      if (typeof tab !== "object" || tab === null || !("tabId" in tab)) return tab;
      const owner = ownerByTabId.get(String((tab as { tabId: unknown }).tabId));
      if (owner === undefined) return tab;
      return { ...tab, heldBy: owner === callerKey ? "you" : "peer" };
    }),
  };
}

/**
 * Stamp a status result with who controls each tab, from the server's own
 * record (the renderer that built the summaries only knows its desktop). The
 * selected tab's control is repeated at the top level, next to `available`.
 */
export function stampTabControllers(
  result: unknown,
  sessions: ReadonlyArray<PreviewSessionSnapshot>,
): unknown {
  if (typeof result !== "object" || result === null) return result;
  const byTabId = new Map(sessions.map((session) => [String(session.tabId), session]));
  const controlOf = (tabId: unknown) => {
    const session = typeof tabId === "string" ? byTabId.get(tabId) : undefined;
    if (session?.controller === undefined) return {};
    return {
      controller: session.controller,
      ...(session.controller === "user" && session.userControlUntil !== undefined
        ? { userControlUntil: session.userControlUntil }
        : {}),
    };
  };
  const record = result as { tabId?: unknown; tabs?: unknown };
  return {
    ...result,
    ...controlOf(record.tabId),
    ...(Array.isArray(record.tabs)
      ? {
          tabs: record.tabs.map((tab) =>
            typeof tab === "object" && tab !== null && "tabId" in tab
              ? { ...tab, ...controlOf((tab as { tabId: unknown }).tabId) }
              : tab,
          ),
        }
      : {}),
  };
}

export const readResultTabId = (result: unknown): PreviewTabId | null | undefined => {
  if (typeof result !== "object" || result === null || !("tabId" in result)) return undefined;
  const tabId = result.tabId;
  return tabId === null || isPreviewTabId(tabId) ? tabId : undefined;
};
