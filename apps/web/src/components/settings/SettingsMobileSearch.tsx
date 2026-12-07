import { useMemo, useState } from "react";
import { SearchIcon, XIcon } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";

import { cn } from "../../lib/utils";
import { AccountsAccessConfirmDialog, grantAccountsPageAccess } from "./accountsAccessGate";
import { searchSettings, type SettingsSearchResult } from "./settingsSearchIndex";
import { useSettingsSearchNavigation } from "./useSettingsSearchNavigation";
import { useMessagesHostIsMac } from "./messagesHost";

/**
 * Settings search for the portrait phone layout.
 *
 * It used to live in the navigation drawer, which on this layout no longer has
 * a way in: sections moved to the tab strip and the drawer trigger became Back.
 * Without this the feature would still exist and simply be unreachable, so it
 * moves to the one header that is always on screen.
 */
export function SettingsMobileSearch(): React.JSX.Element {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [pendingAccountsHash, setPendingAccountsHash] = useState<string | null>(null);
  const messagesHost = useMessagesHostIsMac();
  const trimmed = query.trim();
  const results = useMemo(
    () =>
      searchSettings(query, undefined, {
        includeDesktopOnly:
          typeof window !== "undefined" && window.desktopBridge?.permissions !== undefined,
        includeMacHostOnly: messagesHost,
      }),
    [messagesHost, query],
  );
  const selectResult = (result: SettingsSearchResult) => {
    setQuery("");
    if (result.tab === "/settings/credentials") {
      setPendingAccountsHash(result.anchorId);
      return;
    }
    void navigate({ to: result.tab, hash: result.anchorId, replace: true });
  };
  const searchNavigation = useSettingsSearchNavigation({
    query,
    results,
    onClear: () => setQuery(""),
    onSelect: selectResult,
  });

  return (
    <div className="relative min-w-0 flex-1">
      <label className="flex min-h-11 items-center gap-2 rounded-md border border-zinc-500 bg-surface-row/90 px-2.5 text-base text-foreground backdrop-blur-sm focus-within:border-[var(--gold-line)] focus-within:bg-card sm:min-h-8 sm:h-8 sm:px-2 sm:text-[13px] pointer-coarse:min-h-11 pointer-coarse:h-auto pointer-coarse:text-base">
        <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          {...searchNavigation.inputProps}
          placeholder="Search settings"
          aria-label="Search settings"
          data-testid="settings-mobile-search-input"
          className="min-h-11 h-full min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground sm:min-h-0 sm:text-[13px] pointer-coarse:min-h-11 pointer-coarse:text-base [&::-webkit-search-cancel-button]:hidden"
        />
        {query.length > 0 ? (
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => setQuery("")}
            className="relative flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <XIcon className="size-3" />
          </button>
        ) : null}
      </label>
      {trimmed.length > 0 ? (
        // Overlaid rather than in flow: results must not push the tab strip and
        // the panel down the screen while someone is typing.
        <div
          id={searchNavigation.listId}
          role="listbox"
          aria-label="Settings search results"
          data-testid="settings-mobile-search-results"
          className={cn(
            "absolute inset-x-0 top-full z-50 mt-1 max-h-[60vh] overflow-y-auto",
            "rounded-md border border-[var(--line)] bg-[var(--card)] p-1 shadow-lg",
          )}
        >
          {results.length === 0 ? (
            <p className="px-2 py-3 text-[12px] text-muted-foreground">
              No settings match “{trimmed}”.
            </p>
          ) : (
            results.map((result: SettingsSearchResult, index) => (
              <button
                key={`${result.tab}#${result.anchorId}`}
                id={searchNavigation.optionId(index)}
                role="option"
                tabIndex={-1}
                aria-selected={index === searchNavigation.activeIndex}
                type="button"
                onClick={() => selectResult(result)}
                className={cn(
                  "flex min-h-11 w-full flex-col items-start justify-center gap-0 rounded-md px-2 py-2 text-left transition-colors hover:bg-surface-hover active:bg-surface-hover",
                  index === searchNavigation.activeIndex && "bg-[var(--gold-tint)]",
                )}
              >
                <span className="truncate text-[13px] text-foreground">{result.title}</span>
                <span className="truncate text-[11px] text-muted-foreground">
                  {result.tabLabel} · {result.section}
                </span>
              </button>
            ))
          )}
        </div>
      ) : null}
      <AccountsAccessConfirmDialog
        open={pendingAccountsHash !== null}
        onConfirm={() => {
          const hash = pendingAccountsHash;
          setPendingAccountsHash(null);
          grantAccountsPageAccess();
          void navigate({
            to: "/settings/credentials",
            ...(hash ? { hash } : {}),
            replace: true,
          });
        }}
        onCancel={() => setPendingAccountsHash(null)}
      />
    </div>
  );
}
