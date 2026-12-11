import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import {
  PROVIDER_DISPLAY_NAMES,
  type ProviderAccountSwitchState,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  CheckCircle2Icon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { memo, useEffect, useId, useRef } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { RedactedInlineText, RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

import { isProviderAccountSwitchActive } from "./providerAccountSwitchState";

function statusTitle(state: ProviderAccountSwitchState): string {
  switch (state.status) {
    case "logging_out":
      return "Signing out";
    case "starting_login":
      return "Opening provider login";
    case "waiting_for_authentication":
      return "Waiting for authentication";
    case "waiting_for_code":
      return "Enter authentication code";
    case "refreshing_account":
      return "Refreshing account";
    case "succeeded":
      // A login that had no account before is a first sign-in, not a switch.
      return state.previousAccountLabel ? "Account switched" : "Signed in";
    case "cancelled":
      return "Account switch cancelled";
    case "failed":
      return "Could not switch account";
  }
}

export const ProviderAccountSwitchOverlay = memo(function ProviderAccountSwitchOverlay(props: {
  readonly embedded?: boolean;
  readonly environmentLabel?: string | undefined;
  readonly state: ProviderAccountSwitchState;
  readonly provider: ServerProvider | null;
  readonly cancelling: boolean;
  readonly submittingCode: boolean;
  readonly onCancel: () => void;
  readonly onDismiss: () => void;
  readonly onOpenAuthLink: () => void;
  /**
   * Set when this device is not the host (a phone, another computer): the
   * sign-in page opens here and the code it shows is pasted below, so the
   * login never needs the host's screen.
   */
  readonly onOpenAuthLinkHere?: (() => void) | undefined;
  readonly onRetry: () => void;
  readonly onSubmitAuthCode: (code: string) => Promise<boolean>;
}) {
  const active = isProviderAccountSwitchActive(props.state);
  // Off the host, a login that takes a pasted code finishes on this device:
  // open its page here, paste the code back. Others need the host's browser.
  const opensHere =
    props.onOpenAuthLinkHere !== undefined &&
    props.state.status === "waiting_for_code" &&
    props.state.authUrl !== null;
  const eligibilityFailure =
    props.state.driver === "antigravity" &&
    props.state.status === "failed" &&
    (Boolean(props.state.verificationUrl) ||
      props.state.message?.includes("not eligible for Antigravity"));
  const challenge = props.state.verificationUrl;
  const hasChallenge = challenge?.startsWith("https://accounts.google.com/v3/signin/continue?");
  const succeeded = props.state.status === "succeeded";
  const providerName =
    props.provider?.displayName?.trim() ||
    PROVIDER_DISPLAY_NAMES[props.state.driver] ||
    props.state.driver;

  const codeHintId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (props.embedded) return;
    dialogRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        props.onDismiss();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [props.embedded, props.onDismiss]);

  return (
    <div
      ref={dialogRef}
      tabIndex={props.embedded ? undefined : -1}
      role={props.embedded ? undefined : "dialog"}
      aria-modal={props.embedded ? undefined : true}
      aria-label={props.embedded ? undefined : `${providerName} sign-in`}
      className={
        props.embedded
          ? "relative"
          : "absolute inset-0 z-50 flex items-center justify-center bg-background/92 px-5 pt-safe pb-safe backdrop-blur-sm outline-none"
      }
      data-provider-account-switch-overlay
    >
      <div
        className={
          props.embedded
            ? "w-full"
            : "w-full max-w-xl rounded-2xl border border-border/75 bg-popover p-5 shadow-2xl"
        }
      >
        <div className="flex items-start gap-3">
          <div className="flex shrink-0 items-center gap-2">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted">
              {succeeded ? (
                <CheckCircle2Icon className="size-6 text-success-foreground" aria-hidden />
              ) : props.state.status === "failed" ? (
                <TriangleAlertIcon className="size-6 text-destructive" aria-hidden />
              ) : (
                <ProviderInstanceIcon
                  driverKind={props.state.driver}
                  displayName={providerName}
                  accentColor={props.provider?.accentColor}
                  className="size-5"
                  iconClassName="size-5"
                />
              )}
            </div>
            {active ? (
              <span
                className="flex size-5 shrink-0 items-center justify-center text-muted-foreground"
                data-provider-login-spinner
              >
                <LoaderCircleIcon className="size-4 animate-spin" aria-hidden />
              </span>
            ) : null}
          </div>
          <div
            className="min-w-0 flex-1"
            role={active ? "status" : "alert"}
            aria-live={active ? "polite" : "assertive"}
          >
            {/* Several Claude logins share one overlay; name the one signing in. */}
            <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              {providerName}
              {props.environmentLabel
                ? ` · ${notificationDisplayText(props.environmentLabel)}`
                : ""}
            </p>
            <p className="text-sm font-semibold">{statusTitle(props.state)}</p>
            <p className="mt-1 flex flex-wrap items-center gap-x-1 gap-y-0.5 text-sm leading-relaxed text-muted-foreground">
              {opensHere ? (
                "Open the sign-in page here, sign in, then paste the code it shows."
              ) : props.state.status === "succeeded" && props.state.currentAccountLabel ? (
                <>
                  <span>Signed in as</span>
                  <RedactedSensitiveText
                    value={props.state.currentAccountLabel}
                    ariaLabel={`Toggle ${providerName} account visibility`}
                    revealTooltip="Click to reveal account"
                    hideTooltip="Click to hide account"
                    confirmationMessage={`Reveal the ${providerName} account? Make sure nobody else can see your screen.`}
                  />
                </>
              ) : (
                <RedactedInlineText
                  text={
                    props.state.message ??
                    (active
                      ? `Complete the ${providerName} login in your browser.`
                      : "The account switch has finished.")
                  }
                />
              )}
            </p>
          </div>
        </div>
        {/* Full width under the heading, so a phone keeps the steps readable. */}
        <div>
          {props.state.status === "waiting_for_authentication" ? (
            <p className="mt-2 text-xs text-muted-foreground">
              Solla Code is checking the provider login status automatically.
            </p>
          ) : null}
          {opensHere ? (
            <Button
              type="button"
              variant="outline"
              className="mt-4 h-10 w-full gap-2 border-gold-500/40 text-sm sm:h-9"
              onClick={props.onOpenAuthLinkHere}
            >
              <ExternalLinkIcon className="size-4 shrink-0" aria-hidden />
              Open sign-in page
            </Button>
          ) : null}
          {props.state.status === "waiting_for_code" ? (
            <form
              className="mt-3 space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                const form = event.currentTarget;
                const code = new FormData(form).get("authenticationCode");
                if (typeof code !== "string" || code.trim().length === 0) return;
                void props.onSubmitAuthCode(code).then((submitted) => {
                  if (submitted) form.reset();
                });
              }}
            >
              <Input
                nativeInput
                name="authenticationCode"
                aria-label={`${providerName} authentication code`}
                autoComplete="one-time-code"
                // A phone keyboard would cover the step that comes first.
                autoFocus={!opensHere}
                disabled={props.submittingCode}
                placeholder="Paste authentication code"
                aria-describedby={codeHintId}
                spellCheck={false}
              />
              <p id={codeHintId} className="text-xs text-muted-foreground">
                Paste the code as text. Screenshots cannot be used here.
              </p>
              <Button
                type="submit"
                className="h-10 w-full text-sm sm:h-9"
                disabled={props.submittingCode}
              >
                {props.submittingCode ? "Submitting…" : "Continue sign-in"}
              </Button>
            </form>
          ) : null}
          {opensHere ? (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="mt-2 h-auto w-full justify-center px-0 text-xs text-muted-foreground"
              onClick={props.onOpenAuthLink}
            >
              Open on the host instead
            </Button>
          ) : eligibilityFailure ? (
            <a
              href={hasChallenge ? challenge : "https://antigravity.google/docs/faq"}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-3 inline-flex items-center gap-1.5 text-sm font-medium underline underline-offset-4"
            >
              {hasChallenge
                ? "Verify your Google account"
                : "Check Antigravity account eligibility"}
              <ExternalLinkIcon className="size-3" aria-hidden />
            </a>
          ) : active && props.state.authUrl ? (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="mt-2 h-auto justify-start px-0 text-xs"
              onClick={props.onOpenAuthLink}
            >
              Don’t see the browser? Open sign-in link
              <ExternalLinkIcon className="size-3" aria-hidden />
            </Button>
          ) : null}
        </div>

        <div className="mt-5 flex justify-end gap-2">
          {active ? (
            <>
              <Button
                type="button"
                variant="ghost"
                title="Close this panel while sign-in continues on the host"
                onClick={props.onDismiss}
              >
                Close
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={props.cancelling}
                onClick={props.onCancel}
              >
                {props.cancelling ? "Cancelling…" : "Cancel"}
              </Button>
            </>
          ) : props.state.status === "failed" ? (
            <>
              <Button type="button" variant="ghost" onClick={props.onDismiss}>
                Close
              </Button>
              <Button type="button" onClick={props.onRetry}>
                Try again
              </Button>
            </>
          ) : (
            <Button type="button" variant="outline" onClick={props.onDismiss}>
              Done
            </Button>
          )}
        </div>
      </div>
    </div>
  );
});
