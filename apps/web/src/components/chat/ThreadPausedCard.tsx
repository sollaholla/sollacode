import { ChevronDownIcon, LoaderCircleIcon, PauseIcon, PlayIcon, XIcon } from "lucide-react";
import { memo, useState, type ReactNode } from "react";

import { Button } from "../ui/button";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import type {
  ThreadPauseAccountChoice,
  ThreadPauseModelChoice,
  ThreadPauseModelGroup,
} from "./threadPauseChoices";

function leftLabel(percentLeft: number | null): string | null {
  return percentLeft === null ? null : `${percentLeft}% left`;
}

function ChoiceLabel(props: { readonly name: string; readonly percentLeft: number | null }) {
  const left = leftLabel(props.percentLeft);
  return (
    <span className="flex min-w-0 flex-1 items-center justify-between gap-4">
      <span className="truncate">{props.name}</span>
      {left === null ? null : (
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{left}</span>
      )}
    </span>
  );
}

/**
 * What a thread shows when its provider stopped: out of usage, a refusal, an
 * outage. Nothing was lost and nothing moves on its own; the person resumes,
 * picks another model, or picks another account.
 */
export const ThreadPausedCard = memo(function ThreadPausedCard(props: {
  readonly title: string;
  /** A second line of plain fact, such as when usage comes back. */
  readonly note: string | null;
  /** The provider's own words, kept behind Details. */
  readonly detail: string;
  readonly resuming: boolean;
  readonly disabled: boolean;
  readonly modelGroups: ReadonlyArray<ThreadPauseModelGroup>;
  readonly accounts: ReadonlyArray<ThreadPauseAccountChoice>;
  /** Signs the provider that stopped in to a different account. */
  readonly onSignInAnother?: (() => void) | undefined;
  /**
   * Provider's custom account list, the same one the composer's account button opens.
   * Given, Switch account shows it instead of the plain menu.
   */
  readonly renderAccounts?: ((close: () => void) => ReactNode) | undefined;
  readonly onResume: () => void;
  readonly onSwitchModel: (choice: ThreadPauseModelChoice) => void;
  readonly onSwitchAccount: (choice: ThreadPauseAccountChoice) => void;
  readonly onDismiss: () => void;
  readonly onResetSession: () => void;
  /** Offered when the failure is this computer's: out of disk or memory. */
  readonly onFixWithAi?: (() => void) | undefined;
  readonly fixingWithAi: boolean;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const hasAccountChoices =
    props.renderAccounts !== undefined ||
    props.accounts.length > 0 ||
    props.onSignInAnother !== undefined;
  const hasModelChoices = props.modelGroups.length > 0;
  const switchButtonClass = "w-full justify-between sm:w-auto";

  const accountMenu = props.renderAccounts ? (
    <Popover open={accountsOpen} onOpenChange={setAccountsOpen}>
      <PopoverTrigger
        disabled={props.disabled}
        render={<Button type="button" size="sm" variant="outline" className={switchButtonClass} />}
      >
        Switch account
        <ChevronDownIcon className="size-3.5 opacity-70" aria-hidden />
      </PopoverTrigger>
      <PopoverPopup
        align="end"
        side="top"
        className="w-[min(21rem,calc(100vw-1rem))] border border-gold-500/30 shadow-[0_24px_64px_-24px_rgba(0,0,0,0.75),0_0_0_1px_rgba(217,169,58,0.06)]"
        viewportClassName="p-3"
        aria-label="Provider accounts"
      >
        {props.renderAccounts(() => setAccountsOpen(false))}
      </PopoverPopup>
    </Popover>
  ) : (
    <Menu>
      <MenuTrigger
        disabled={props.disabled}
        render={<Button type="button" size="sm" variant="outline" className={switchButtonClass} />}
      >
        Switch account
        <ChevronDownIcon className="size-3.5 opacity-70" aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end" side="top" className="min-w-56">
        {props.accounts.map((choice) => (
          <MenuItem key={choice.instanceId} onClick={() => props.onSwitchAccount(choice)}>
            <ChoiceLabel name={choice.label} percentLeft={choice.percentLeft} />
          </MenuItem>
        ))}
        {props.onSignInAnother ? (
          <MenuItem onClick={props.onSignInAnother}>Sign in to another account</MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );

  return (
    <div
      className="pointer-events-auto mx-auto w-full max-w-3xl px-2 py-2"
      data-testid="thread-paused-card"
    >
      <div
        className="rounded-2xl border border-border/80 bg-card/95 p-3 shadow-[0_12px_32px_-20px_rgba(0,0,0,0.6)] backdrop-blur sm:p-3.5"
        role="status"
      >
        <div className="flex items-start gap-3">
          <span
            aria-hidden
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-amber-500/12 text-amber-800 ring-1 ring-amber-500/25 dark:text-amber-400"
          >
            <PauseIcon className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1 pt-0.5">
            <p className="text-sm font-semibold leading-snug text-foreground">{props.title}</p>
            <p className="mt-0.5 text-xs leading-snug text-muted-foreground">
              {props.note ?? "This chat is paused. Nothing was lost."}
            </p>
          </div>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="-me-1 -mt-1 shrink-0 text-muted-foreground"
            onClick={props.onDismiss}
            aria-label="Dismiss"
          >
            <XIcon aria-hidden />
          </Button>
        </div>

        <div className="mt-3 flex flex-col gap-2 sm:ms-11 sm:flex-row sm:items-center">
          <button
            type="button"
            className="relative order-last inline-flex min-h-6 items-center self-start rounded-md text-xs text-muted-foreground underline-offset-2 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:order-first sm:me-auto sm:self-center"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            {detailsOpen ? "Hide details" : "Details"}
          </button>
          <div
            className={
              hasModelChoices && hasAccountChoices
                ? "grid grid-cols-2 gap-2 sm:flex sm:items-center"
                : "grid grid-cols-1 gap-2 sm:flex sm:items-center"
            }
          >
            {hasModelChoices ? (
              <Menu>
                <MenuTrigger
                  disabled={props.disabled}
                  render={
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={switchButtonClass}
                    />
                  }
                >
                  Switch model
                  <ChevronDownIcon className="size-3.5 opacity-70" aria-hidden />
                </MenuTrigger>
                <MenuPopup align="end" side="top" className="max-h-80 min-w-64">
                  {props.modelGroups.map((group) => (
                    <MenuGroup key={group.instanceId}>
                      <MenuGroupLabel>{group.label}</MenuGroupLabel>
                      {group.models.map((choice) => (
                        <MenuItem key={choice.model} onClick={() => props.onSwitchModel(choice)}>
                          <ChoiceLabel name={choice.name} percentLeft={choice.percentLeft} />
                        </MenuItem>
                      ))}
                    </MenuGroup>
                  ))}
                </MenuPopup>
              </Menu>
            ) : null}
            {hasAccountChoices ? accountMenu : null}
          </div>
          <Button
            type="button"
            size="sm"
            className="w-full sm:w-auto sm:min-w-24"
            disabled={props.disabled || props.resuming}
            onClick={props.onResume}
          >
            {props.resuming ? (
              <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <PlayIcon className="size-3.5" aria-hidden />
            )}
            {props.resuming ? "Resuming…" : "Resume"}
          </Button>
        </div>

        {detailsOpen ? (
          <div className="mt-3 space-y-2 rounded-lg border border-border/60 bg-muted/30 p-2.5 sm:ms-11">
            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
              {props.detail}
            </p>
            <div className="flex flex-wrap items-center gap-1">
              <Button type="button" size="xs" variant="outline" onClick={props.onResetSession}>
                Reset session
              </Button>
              {props.onFixWithAi ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={props.fixingWithAi}
                  onClick={props.onFixWithAi}
                >
                  Fix with AI
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
});
