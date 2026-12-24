import { useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";

import { AccountsAccessConfirmDialog, grantAccountsPageAccess } from "./accountsAccessGate";
import { SettingsMobileSearch } from "./SettingsMobileSearch";
import { useMessagesHostIsMac } from "./messagesHost";
import { visibleSettingsNavGroups } from "./SettingsSidebarNav";
import { cn } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";

/**
 * Settings on a phone held upright: search, then every section by category.
 * Each row says what lives behind it, so nobody has to open a page to find out.
 */
export function SettingsPhoneHome(): React.JSX.Element {
  const navigate = useNavigate();
  const messagesHost = useMessagesHostIsMac();
  const [confirmAccountsOpen, setConfirmAccountsOpen] = useState(false);

  return (
    <div data-testid="settings-phone-home" className="relative flex min-h-0 flex-1 flex-col">
      <div className="pointer-events-none absolute inset-x-0 top-0 z-20 px-4 pt-3 md:hidden">
        <div className="pointer-events-auto">
          <SettingsMobileSearch />
        </div>
      </div>
      <div className="settings-search-scroll-fade [--settings-search-fade-start:3.625rem] [--settings-search-fade-end:4.875rem] flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-y-contain px-4 pt-[4.875rem] pb-safe scroll-pt-[5rem] md:pt-4">
        {visibleSettingsNavGroups({ messagesHost }).map((group) => (
          <section key={group.label} aria-label={group.label} className="flex flex-col gap-1.5">
            <h2 className={cn(SECTION_LABEL_CLASS, "px-1 text-muted-foreground")}>{group.label}</h2>
            <div className="flex flex-col divide-y divide-[var(--line)] overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--card)]">
              {group.items.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.to}
                    type="button"
                    data-settings-phone-section={item.to}
                    onClick={() => {
                      if (item.to === "/settings/credentials") {
                        setConfirmAccountsOpen(true);
                        return;
                      }
                      void navigate({ to: item.to, replace: true });
                    }}
                    className="flex min-h-13 w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors active:bg-surface-hover"
                  >
                    <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-[var(--gold-tint)] text-gold-600 dark:text-gold-400">
                      <Icon className="size-4" />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-sm font-medium text-foreground">
                        {item.label}
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
                        {item.description}
                      </span>
                    </span>
                    <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground/60" />
                  </button>
                );
              })}
            </div>
          </section>
        ))}
        <div className="h-4 shrink-0" />
      </div>
      <AccountsAccessConfirmDialog
        open={confirmAccountsOpen}
        onConfirm={() => {
          setConfirmAccountsOpen(false);
          grantAccountsPageAccess();
          void navigate({ to: "/settings/credentials", replace: true });
        }}
        onCancel={() => setConfirmAccountsOpen(false)}
      />
    </div>
  );
}
