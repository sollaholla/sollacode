import { type ServerProvider } from "@t3tools/contracts";
import { memo } from "react";
import { InfoIcon, XIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { formatProviderDriverKindLabel } from "../../providerModels";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/**
 * What providers say when their status check has not run yet, is still
 * running, or could not finish. None of it says anything about the provider
 * itself; a provider that really is broken fails the turn that uses it. As a
 * banner it nagged: a busy machine timed out Claude's check, the banner
 * showed, the next good check cleared it along with its dismissal, and the
 * next timeout showed it again.
 */
const UNFINISHED_STATUS_CHECK_MESSAGES = [
  /provider status has not been checked in this session yet\.$/u,
  /^Checking .+ availability\.\.\.$/u,
  /^Could not verify .+ authentication status/u,
  /\btimed out\b/u,
  /\bcould not finish\./u,
];

export function isTransientProviderStatusCheck(status: ServerProvider | null): boolean {
  return (
    (status?.status === "warning" &&
      status.auth.status !== "unauthenticated" &&
      UNFINISHED_STATUS_CHECK_MESSAGES.some((pattern) => pattern.test(status.message ?? ""))) ||
    (status?.status === "warning" &&
      status.auth.status === "authenticated" &&
      status.message?.startsWith("Reconnecting to ") === true)
  );
}

export function getProviderStatusBannerKey(status: ServerProvider | null): string | null {
  return !status ||
    status.status === "ready" ||
    status.status === "disabled" ||
    isTransientProviderStatusCheck(status)
    ? null
    : [status.instanceId, status.status, status.auth.status, status.message ?? ""].join("\u0000");
}

export function shouldShowProviderStatusBanner(
  status: ServerProvider | null,
  dismissedBannerKey: string | null,
): boolean {
  const bannerKey = getProviderStatusBannerKey(status);
  return bannerKey !== null && bannerKey !== dismissedBannerKey;
}

export const ProviderStatusBanner = memo(function ProviderStatusBanner({
  onDismiss,
  status,
}: {
  onDismiss: () => void;
  status: ServerProvider | null;
}) {
  if (getProviderStatusBannerKey(status) === null || !status) {
    return null;
  }

  const providerName = status.displayName?.trim() || formatProviderDriverKindLabel(status.driver);
  const isUnauthenticated = status.status === "error" && status.auth.status === "unauthenticated";
  const title = isUnauthenticated
    ? `${providerName} is unauthenticated`
    : `${providerName} provider status`;
  const message = isUnauthenticated
    ? "Sign in via the CLI to authenticate again."
    : (status.message ??
      (status.status === "error"
        ? `${providerName} provider is unavailable.`
        : `${providerName} provider has limited availability.`));

  return (
    <div className="pointer-events-auto mx-auto w-fit max-w-[calc(100%-2rem)] pt-3">
      <div
        className={cn(
          "alert-glass relative inline-flex items-center gap-3 rounded-xl border py-3 ps-3.5 pe-10 text-card-foreground text-sm",
          status.status === "warning"
            ? "border-warning/32 [&_svg]:text-warning"
            : "border-destructive/32 text-destructive-foreground [&_svg]:text-destructive",
        )}
        data-variant={status.status === "warning" ? "warning" : "error"}
        role="alert"
      >
        <InfoIcon className="size-4 shrink-0" aria-hidden />
        <div className="flex min-w-0 flex-col gap-1">
          <div className="font-medium">{title}</div>
          <Tooltip>
            <TooltipTrigger
              render={
                <div className="line-clamp-3 text-muted-foreground">
                  <RedactedInlineText text={message} />
                </div>
              }
            />
            <TooltipPopup side="top" className="max-w-96 whitespace-pre-wrap">
              <RedactedInlineText text={message} />
            </TooltipPopup>
          </Tooltip>
        </div>
        <button
          type="button"
          aria-label={`Dismiss ${providerName} provider ${status.status}`}
          className="absolute top-2 right-2 inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-foreground/8 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onDismiss}
        >
          <XIcon aria-hidden className="size-3.5" />
        </button>
      </div>
    </div>
  );
});
