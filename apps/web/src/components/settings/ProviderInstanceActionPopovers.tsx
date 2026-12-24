"use client";

import { ArrowUpCircleIcon, CopyIcon, DownloadIcon, LoaderIcon } from "lucide-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ScrollArea } from "../ui/scroll-area";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type {
  describeProviderUpdateOutcome,
  getProviderInstallPresentation,
  getProviderVersionAdvisoryPresentation,
} from "./providerStatus";

type ProviderInstallOffer = NonNullable<ReturnType<typeof getProviderInstallPresentation>>;
type ProviderVersionAdvisory = NonNullable<
  ReturnType<typeof getProviderVersionAdvisoryPresentation>
>;
type ProviderUpdateOutcome = ReturnType<typeof describeProviderUpdateOutcome>;

export function ProviderInstallPopover({
  displayName,
  installOffer,
  installOutcome,
  isInstalling,
  onRunInstall,
}: {
  readonly displayName: string;
  readonly installOffer: ProviderInstallOffer;
  readonly installOutcome: ProviderUpdateOutcome;
  readonly isInstalling: boolean;
  readonly onRunInstall: () => void;
}) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="h-6 gap-1 rounded-sm px-1.5 pointer-coarse:after:min-h-11"
            aria-label={`Install ${displayName}`}
          >
            {isInstalling ? (
              <LoaderIcon className="animate-spin" aria-hidden />
            ) : (
              <DownloadIcon className="size-3" aria-hidden />
            )}
            {isInstalling ? "Installing" : "Install"}
          </Button>
        }
      />
      <PopoverPopup
        side="bottom"
        align="start"
        className="w-[min(21rem,calc(100vw-1.5rem))] [--popup-width:min(21rem,calc(100vw-1.5rem))]"
      >
        <div className="grid min-w-0 gap-3">
          <div className="grid gap-0.5">
            <p className="text-body font-semibold leading-tight text-foreground">
              Install {displayName}
            </p>
            <p className="text-xs leading-snug text-muted-foreground">
              Solla Code runs this on the environment host and enables the provider once installed.
              The CLI still needs its own sign-in afterwards.
            </p>
          </div>
          {installOutcome ? (
            <p
              role={installOutcome.tone === "error" ? "alert" : "status"}
              className={cn(
                "rounded-md px-2 py-1.5 text-xs leading-snug",
                installOutcome.tone === "error"
                  ? "border border-destructive/30 bg-destructive/5 text-destructive"
                  : "bg-muted/60 text-muted-foreground",
              )}
            >
              {installOutcome.text}
            </p>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="default"
            className="w-full"
            disabled={isInstalling}
            onClick={onRunInstall}
          >
            {isInstalling ? <LoaderIcon className="animate-spin" /> : <DownloadIcon />}
            {isInstalling ? "Installing" : "Install now"}
          </Button>
          {installOffer.installCommand ? (
            <>
              <div
                className={cn(SECTION_LABEL_CLASS, "flex items-center gap-2 text-muted-foreground")}
              >
                <span aria-hidden className="h-px flex-1 bg-border" />
                or, install manually using
                <span aria-hidden className="h-px flex-1 bg-border" />
              </div>
              <div className="flex min-w-0 items-center gap-1 rounded-md border border-border/70 bg-muted/40 py-0.5 pr-0.5 pl-2">
                <ScrollArea scrollFade className="h-8 min-w-0 flex-1 rounded-none">
                  <code className="flex h-full w-max items-center whitespace-nowrap pr-3 font-mono text-caption text-foreground">
                    {installOffer.installCommand}
                  </code>
                </ScrollArea>
              </div>
            </>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function ProviderUpdateAdvisoryPopover({
  displayName,
  versionAdvisory,
  updateOutcome,
  isUpdating,
  onRunUpdate,
}: {
  readonly displayName: string;
  readonly versionAdvisory: ProviderVersionAdvisory;
  readonly updateOutcome: ProviderUpdateOutcome;
  readonly isUpdating: boolean;
  readonly onRunUpdate?: (() => void) | undefined;
}) {
  const updateCommand = versionAdvisory.updateCommand ?? null;
  const { copyToClipboard } = useCopyToClipboard<{ providerName: string }>({
    onCopy: ({ providerName }) => {
      toastManager.add({
        type: "success",
        title: `${providerName} update command copied`,
        description: "Run it in a terminal when you are ready to update.",
      });
    },
    onError: (error, { providerName }) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: `Could not copy ${providerName} update command`,
          description: error.message,
        }),
      );
    },
  });

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            className={cn(
              "size-6 rounded-sm p-0 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11",
              versionAdvisory.emphasis === "strong"
                ? "text-warning hover:text-warning"
                : "text-primary hover:text-primary",
            )}
            aria-label={`${displayName}: update available`}
          >
            <ArrowUpCircleIcon className="size-3.5" />
          </Button>
        }
      />
      <PopoverPopup
        side="bottom"
        align="start"
        className="w-[min(21rem,calc(100vw-1.5rem))] [--popup-width:min(21rem,calc(100vw-1.5rem))]"
      >
        <div className="grid min-w-0 gap-3">
          <div className="grid gap-0.5">
            <p className="text-body font-semibold leading-tight text-foreground">
              Update available
            </p>
            <p
              className={cn(
                "text-xs leading-snug",
                versionAdvisory.emphasis === "strong" ? "text-warning" : "text-muted-foreground",
              )}
            >
              {versionAdvisory.detail}
            </p>
          </div>
          {updateOutcome ? (
            <p
              role={updateOutcome.tone === "error" ? "alert" : "status"}
              className={cn(
                "rounded-md px-2 py-1.5 text-xs leading-snug",
                updateOutcome.tone === "error"
                  ? "border border-destructive/30 bg-destructive/5 text-destructive"
                  : "bg-muted/60 text-muted-foreground",
              )}
            >
              {updateOutcome.text}
            </p>
          ) : null}
          {onRunUpdate ? (
            <Button
              type="button"
              size="xs"
              variant="default"
              className="w-full"
              disabled={isUpdating}
              onClick={onRunUpdate}
            >
              {isUpdating ? <LoaderIcon className="animate-spin" /> : <DownloadIcon />}
              {isUpdating ? "Updating" : "Update now"}
            </Button>
          ) : null}
          {onRunUpdate && updateCommand ? (
            <div
              className={cn(SECTION_LABEL_CLASS, "flex items-center gap-2 text-muted-foreground")}
            >
              <span aria-hidden className="h-px flex-1 bg-border" />
              or, update manually using
              <span aria-hidden className="h-px flex-1 bg-border" />
            </div>
          ) : null}
          {updateCommand ? (
            <div className="flex min-w-0 items-center gap-1 rounded-md border border-border/70 bg-muted/40 py-0.5 pr-0.5 pl-2">
              <ScrollArea scrollFade className="h-8 min-w-0 flex-1 rounded-none">
                <code className="flex h-full w-max items-center whitespace-nowrap pr-3 font-mono text-caption text-foreground">
                  {updateCommand}
                </code>
              </ScrollArea>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      className="size-6 shrink-0 rounded-sm p-0 text-muted-foreground hover:text-foreground"
                      onClick={() =>
                        copyToClipboard(updateCommand, {
                          providerName: displayName,
                        })
                      }
                      aria-label="Copy update command"
                    >
                      <CopyIcon className="size-3" />
                    </Button>
                  }
                />
                <TooltipPopup side="top">Copy command</TooltipPopup>
              </Tooltip>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
