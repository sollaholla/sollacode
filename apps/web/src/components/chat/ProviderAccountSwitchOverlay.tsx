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
import { memo, useEffect, useId, useState } from "react";

import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

import { isProviderAccountSwitchActive } from "./providerAccountSwitchState";
import { safeHttpsExternalUrl } from "./providerModelAccess";
import { cn } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";

export function providerAccountSwitchOpensHere(
  state: ProviderAccountSwitchState | null | undefined,
  canOpenHere: boolean,
): boolean {
  if (!canOpenHere || !state || !safeHttpsExternalUrl(state.authUrl, { rejectLoopback: true })) {
    return false;
  }
  return (
    state.status === "waiting_for_code" ||
    (state.driver === "muse" && state.status === "waiting_for_authentication")
  );
}

export function providerAccountSwitchDialogSubtitle(input: {
  readonly environmentLabel?: string | null | undefined;
  readonly state: ProviderAccountSwitchState | null | undefined;
  readonly canOpenHere: boolean;
}): string {
  const host = input.environmentLabel
    ? notificationDisplayText(input.environmentLabel)
    : "the host machine";
  if (providerAccountSwitchOpensHere(input.state, input.canOpenHere)) {
    return `Sign in here; credentials are saved on ${host}.`;
  }
  return `Authentication runs on ${host}.`;
}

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
  // Off the host, logins that take a pasted code or a device-code approval URL
  // can open on this device instead of needing the host's screen.
  const opensHere = providerAccountSwitchOpensHere(
    props.state,
    props.onOpenAuthLinkHere !== undefined,
  );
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
  const [authCodeInput, setAuthCodeInput] = useState("");
  useEffect(() => {
    setAuthCodeInput("");
  }, [props.state.id]);
  const statusText = opensHere
    ? props.state.status === "waiting_for_code"
      ? "Open the sign-in page here, sign in, then paste the code it shows."
      : "Open the sign-in page here and approve the code to finish signing in."
    : props.state.status === "succeeded"
      ? "Signed in successfully."
      : (props.state.message ??
        (active
          ? `Complete the ${providerName} login in your browser.`
          : "The account switch has finished."));

  const body = (
    <div className="w-full" data-provider-account-switch-overlay>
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
        <div className="min-w-0 flex-1">
          {props.embedded ? (
            <p className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>
              {providerName}
              {props.environmentLabel
                ? ` · ${notificationDisplayText(props.environmentLabel)}`
                : ""}
            </p>
          ) : null}
          <div role="status" aria-live="polite">
            {props.state.status !== "failed" ? (
              <>
                <p className="text-sm font-semibold">{statusTitle(props.state)}</p>
                <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                  <RedactedInlineText text={statusText} />
                </p>
              </>
            ) : null}
          </div>
          <div role="alert" aria-live="assertive">
            {props.state.status === "failed" ? (
              <>
                <p className="text-sm font-semibold">{statusTitle(props.state)}</p>
                <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                  <RedactedInlineText text={statusText} />
                </p>
              </>
            ) : null}
          </div>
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
              const trimmed = authCodeInput.trim();
              if (trimmed.length === 0) return;
              void props.onSubmitAuthCode(trimmed).then((submitted) => {
                if (submitted) setAuthCodeInput("");
              });
            }}
          >
            <Input
              nativeInput
              name="authenticationCode"
              value={authCodeInput}
              onChange={(event) => setAuthCodeInput(event.target.value)}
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
              disabled={props.submittingCode || authCodeInput.trim().length === 0}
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
            className="mt-2 h-auto w-full justify-center px-0 text-xs sm:text-xs text-muted-foreground"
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
            {hasChallenge ? "Verify your Google account" : "Check Antigravity account eligibility"}
            <ExternalLinkIcon className="size-3" aria-hidden />
          </a>
        ) : active && props.state.authUrl ? (
          <Button
            type="button"
            variant="link"
            size="sm"
            className="mt-2 h-auto justify-start px-0 text-xs sm:text-xs"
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
              title="Hide this panel while sign-in continues on the host"
              onClick={props.onDismiss}
            >
              Hide
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={props.cancelling}
              onClick={props.onCancel}
            >
              {props.cancelling ? "Cancelling…" : "Cancel sign-in"}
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
  );

  if (props.embedded) {
    return body;
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onDismiss();
      }}
    >
      <DialogPopup showCloseButton={false} className="max-h-[90dvh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {active
              ? `Sign in to ${providerName}`
              : `${providerName} — ${statusTitle(props.state)}`}
          </DialogTitle>
          <DialogDescription>
            {providerAccountSwitchDialogSubtitle({
              environmentLabel: props.environmentLabel,
              state: props.state,
              canOpenHere: props.onOpenAuthLinkHere !== undefined,
            })}
          </DialogDescription>
        </DialogHeader>
        <div className="px-6 pb-6">{body}</div>
      </DialogPopup>
    </Dialog>
  );
});
