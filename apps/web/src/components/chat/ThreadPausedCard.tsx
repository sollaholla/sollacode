import { ProviderDriverKind } from "@t3tools/contracts";
import {
  CheckIcon,
  ChevronDownIcon,
  LoaderCircleIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { memo, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { ExternalProviderIcon } from "../Icons";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { PROVIDER_ICON_BY_PROVIDER } from "./providerIconUtils";
import type { ThreadPauseDraftView } from "./threadPauseChoices";

function ProviderMark(props: { readonly driver: string; readonly className?: string }) {
  const Icon =
    PROVIDER_ICON_BY_PROVIDER[ProviderDriverKind.make(props.driver)] ?? ExternalProviderIcon;
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", props.className)} />;
}

function UsageLeft(props: { readonly percentLeft: number | null }) {
  if (props.percentLeft === null) return null;
  return (
    <span
      className={cn(
        "shrink-0 text-xs tabular-nums",
        props.percentLeft === 0 ? "text-destructive-foreground" : "text-muted-foreground",
      )}
    >
      {props.percentLeft === 0 ? "Out of usage" : `${props.percentLeft}% left`}
    </span>
  );
}

/**
 * One staged choice: a small caption over the current value. A changed field is
 * marked so the person can see what Resume will change before pressing it.
 */
function ChoiceField(props: {
  readonly caption: string;
  readonly changed: boolean;
  readonly disabled: boolean;
  readonly className?: string;
  readonly children: ReactNode;
  readonly menu: ReactNode;
}) {
  return (
    <Menu>
      <MenuTrigger
        disabled={props.disabled}
        className={cn(
          "group/field flex min-h-11 w-full min-w-0 flex-col items-start justify-center gap-0.5 rounded-xl border bg-background/60 px-3 py-1.5 text-start transition-colors",
          "hover:border-border hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          "disabled:pointer-events-none disabled:opacity-60 data-[popup-open]:border-border data-[popup-open]:bg-accent/40",
          props.changed ? "border-gold-500/55" : "border-border/70",
          props.className,
        )}
      >
        <span className="flex w-full items-center gap-1.5 text-caption leading-none text-muted-foreground">
          {props.caption}
          {props.changed ? (
            <span className="text-gold-700 dark:text-gold-400">· changed</span>
          ) : null}
        </span>
        <span className="flex w-full min-w-0 items-center gap-1.5 text-sm leading-tight text-foreground">
          {props.children}
          <ChevronDownIcon
            aria-hidden
            className="ms-auto size-3.5 shrink-0 opacity-60 transition-transform group-data-[popup-open]/field:rotate-180"
          />
        </span>
      </MenuTrigger>
      {props.menu}
    </Menu>
  );
}

/**
 * What a thread shows when its provider stopped: out of usage, a refusal, an
 * outage. Nothing was lost and nothing moves on its own. The pickers only stage
 * a provider, model and effort; Resume is the one action that applies them.
 */
export const ThreadPausedCard = memo(function ThreadPausedCard(props: {
  readonly title: string;
  /** A second line of plain fact, such as when usage comes back. */
  readonly note: string | null;
  /** The provider's own words, kept behind Details. */
  readonly detail: string;
  readonly resuming: boolean;
  readonly disabled: boolean;
  readonly draft: ThreadPauseDraftView;
  readonly onStageProvider: (instanceId: string) => void;
  readonly onStageModel: (model: string) => void;
  readonly onStageEffort: (effort: string) => void;
  /** Puts the staged choice back to what the chat stopped on. */
  readonly onUndoStaged: () => void;
  /** Signs the provider that stopped in to a different account. */
  readonly onSignInAnother?: (() => void) | undefined;
  readonly onResume: () => void;
  readonly onDismiss: () => void;
  readonly onResetSession: () => void;
  /** Offered when the failure is this computer's: out of disk or memory. */
  readonly onFixWithAi?: (() => void) | undefined;
  readonly fixingWithAi: boolean;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { draft } = props;
  const blocked = props.disabled || props.resuming;
  const resumeLabel = props.resuming
    ? "Resuming…"
    : draft.changed.any
      ? "Switch & resume"
      : "Resume";

  return (
    <div
      className="pointer-events-auto mx-auto w-full max-w-3xl px-2 py-2"
      data-testid="thread-paused-card"
    >
      <section
        className="rounded-2xl border border-border/80 bg-card/95 p-3 shadow-[0_16px_40px_-24px_rgba(0,0,0,0.7)] backdrop-blur sm:p-4"
        role="status"
        aria-label="Chat paused"
      >
        <header className="flex items-start gap-3">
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
        </header>

        <div
          className="mt-3 grid grid-cols-2 gap-2 sm:ms-11 sm:grid-cols-[minmax(0,1.25fr)_minmax(0,1.25fr)_minmax(0,0.9fr)]"
          role="group"
          aria-label="Resume with"
        >
          <ChoiceField
            caption="Provider"
            changed={draft.changed.provider}
            disabled={blocked || draft.providers.length === 0}
            className="col-span-2 sm:col-span-1"
            menu={
              <MenuPopup align="start" side="top" className="max-h-80 min-w-64">
                <MenuGroup>
                  <MenuGroupLabel>Provider and account</MenuGroupLabel>
                  {draft.providers.map((provider) => (
                    <MenuItem
                      key={provider.instanceId}
                      onClick={() => props.onStageProvider(provider.instanceId)}
                    >
                      <ProviderMark driver={provider.driver} />
                      <span className="min-w-0 flex-1 truncate">{provider.label}</span>
                      {provider.paused ? (
                        <span className="shrink-0 text-xs text-muted-foreground">Paused</span>
                      ) : (
                        <UsageLeft percentLeft={provider.percentLeft} />
                      )}
                      <CheckIcon
                        aria-hidden
                        className={cn(
                          "size-3.5 shrink-0",
                          provider.instanceId === draft.provider?.instanceId
                            ? "opacity-100"
                            : "opacity-0",
                        )}
                      />
                    </MenuItem>
                  ))}
                </MenuGroup>
                {props.onSignInAnother ? (
                  <>
                    <MenuSeparator />
                    <MenuItem onClick={props.onSignInAnother}>Sign in to another account…</MenuItem>
                  </>
                ) : null}
              </MenuPopup>
            }
          >
            {draft.provider ? (
              <>
                <ProviderMark driver={draft.provider.driver} />
                <span className="min-w-0 truncate">{draft.provider.label}</span>
              </>
            ) : (
              <span className="text-muted-foreground">Choose a provider</span>
            )}
          </ChoiceField>

          <ChoiceField
            caption="Model"
            changed={draft.changed.model}
            disabled={blocked || draft.models.length === 0}
            menu={
              <MenuPopup align="start" side="top" className="max-h-80 min-w-60">
                {draft.models.map((model) => (
                  <MenuItem
                    key={model.model}
                    disabled={model.spent && model.model !== draft.model?.model}
                    onClick={() => props.onStageModel(model.model)}
                  >
                    <span className="min-w-0 flex-1 truncate">{model.name}</span>
                    <UsageLeft percentLeft={model.percentLeft} />
                    <CheckIcon
                      aria-hidden
                      className={cn(
                        "size-3.5 shrink-0",
                        model.model === draft.model?.model ? "opacity-100" : "opacity-0",
                      )}
                    />
                  </MenuItem>
                ))}
              </MenuPopup>
            }
          >
            <span className="min-w-0 truncate">{draft.model?.name ?? "Choose a model"}</span>
            {draft.model && draft.model.percentLeft !== null ? (
              <span
                className={cn(
                  "shrink-0 text-xs tabular-nums",
                  draft.model.percentLeft === 0
                    ? "text-destructive-foreground"
                    : "text-muted-foreground",
                )}
              >
                {draft.model.percentLeft}%
              </span>
            ) : null}
          </ChoiceField>

          <ChoiceField
            caption="Effort"
            changed={draft.changed.effort}
            disabled={blocked || draft.efforts.length === 0}
            menu={
              <MenuPopup align="end" side="top" className="min-w-40">
                {draft.efforts.map((effort) => (
                  <MenuItem key={effort.id} onClick={() => props.onStageEffort(effort.id)}>
                    <span className="flex-1">{effort.label}</span>
                    <CheckIcon
                      aria-hidden
                      className={cn(
                        "size-3.5 shrink-0",
                        effort.id === draft.effort?.id ? "opacity-100" : "opacity-0",
                      )}
                    />
                  </MenuItem>
                ))}
              </MenuPopup>
            }
          >
            <span className="min-w-0 truncate">
              {draft.efforts.length === 0 ? "Default" : (draft.effort?.label ?? "Default")}
            </span>
          </ChoiceField>
        </div>

        <footer className="mt-3 flex flex-wrap items-center gap-2 sm:ms-11">
          <button
            type="button"
            className="relative inline-flex min-h-6 items-center rounded-md text-xs text-muted-foreground underline-offset-2 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            {detailsOpen ? "Hide details" : "Details"}
          </button>
          <div className="ms-auto flex items-center gap-2">
            {draft.changed.any ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="text-muted-foreground"
                disabled={blocked}
                onClick={props.onUndoStaged}
              >
                <RotateCcwIcon className="size-3.5" aria-hidden />
                Undo
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              className="min-w-28"
              disabled={blocked}
              onClick={props.onResume}
            >
              {props.resuming ? (
                <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden />
              ) : (
                <PlayIcon className="size-3.5" aria-hidden />
              )}
              {resumeLabel}
            </Button>
          </div>
        </footer>

        {detailsOpen ? (
          <div className="mt-3 space-y-2 rounded-lg border border-border/60 bg-muted/30 p-2.5 sm:ms-11">
            <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
              <RedactedInlineText text={props.detail} />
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
      </section>
    </div>
  );
});
