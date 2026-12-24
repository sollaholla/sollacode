"use client";
import { useAtom, useAtomSet } from "@effect/atom-react";
import {
  canSubmitHostApproval,
  deferredHostApprovalsAtom,
  formatHostApprovalCountdown,
  hostApprovalKey,
  hostApprovalInputPlaceholder,
  hostApprovalKindLabel,
  hostApprovalRemainingMs,
  reviewDeferredHostApprovalAtom,
  scopeHostApprovalPrompts,
  type ScopedHostApprovalPrompt,
} from "@t3tools/client-runtime/state/host-approval";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  HOST_KEYCHAIN_DURATION_MINUTES,
  type EnvironmentId,
  type HostApprovalPrompt,
  type HostKeychainPreference,
} from "@t3tools/contracts";
import { FingerprintIcon, KeyRoundIcon, ShieldAlertIcon } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { useEnvironments } from "../../state/environments";
import { hostApprovalEnvironment } from "../../state/hostApproval";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

function EnvironmentHostApprovalWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly onUpdate: (
    environmentId: EnvironmentId,
    prompts: ReadonlyArray<ScopedHostApprovalPrompt>,
  ) => void;
}) {
  const { environmentId, environmentLabel, onUpdate } = props;
  const query = useEnvironmentQuery(
    hostApprovalEnvironment.prompts({
      environmentId,
      input: {},
    }),
  );

  const prompts = useMemo(
    () => scopeHostApprovalPrompts(query.data, environmentId, environmentLabel),
    [environmentId, environmentLabel, query.data],
  );

  useEffect(() => {
    onUpdate(environmentId, prompts);
  }, [environmentId, onUpdate, prompts]);
  useEffect(() => () => onUpdate(environmentId, []), [environmentId, onUpdate]);

  return null;
}

/**
 * Surfaces pending host elevation and passkey verification prompts from any
 * connected environment as a user-driven modal card anywhere in Solla Code.
 */
export function HostApprovalDialogHost() {
  const { environments } = useEnvironments();
  const connectedEnvironments = useMemo(
    () => environments.filter((env) => env.connection.phase === "connected"),
    [environments],
  );

  const [promptsByEnvironment, setPromptsByEnvironment] = useState<
    Readonly<Record<string, ReadonlyArray<ScopedHostApprovalPrompt>>>
  >({});

  const handleUpdate = useCallback(
    (environmentId: EnvironmentId, prompts: ReadonlyArray<ScopedHostApprovalPrompt>) => {
      setPromptsByEnvironment((current) => {
        const key = String(environmentId);
        const previous = current[key];
        if (
          previous &&
          previous.length === prompts.length &&
          previous.every((item, index) => {
            const next = prompts[index];
            return (
              next &&
              item.deferred === next.deferred &&
              item.environmentLabel === next.environmentLabel &&
              hostApprovalKey(item) === hostApprovalKey(next)
            );
          })
        ) {
          return current;
        }
        if (prompts.length === 0) {
          if (!(key in current)) return current;
          const next = { ...current };
          delete next[key];
          return next;
        }
        return { ...current, [key]: prompts };
      });
    },
    [],
  );

  const all = useMemo(
    () =>
      Object.values(promptsByEnvironment)
        .flat()
        .toSorted((left, right) => left.prompt.createdAt.localeCompare(right.prompt.createdAt)),
    [promptsByEnvironment],
  );
  const deferred = useMemo(() => all.filter((item) => item.deferred), [all]);
  const setDeferred = useAtomSet(deferredHostApprovalsAtom);
  const [reviewKey, setReviewKey] = useAtom(reviewDeferredHostApprovalAtom);
  const review =
    reviewKey === null ? undefined : deferred.find((item) => hostApprovalKey(item) === reviewKey);
  const activePrompt = review ?? all.find((item) => !item.deferred);

  useEffect(() => {
    setDeferred(deferred);
  }, [deferred, setDeferred]);
  useEffect(() => {
    if (reviewKey !== null && !review) setReviewKey(null);
  }, [review, reviewKey, setReviewKey]);

  return (
    <>
      {connectedEnvironments.map((environment) => (
        <EnvironmentHostApprovalWatcher
          key={environment.environmentId}
          environmentId={environment.environmentId}
          environmentLabel={environment.label}
          onUpdate={handleUpdate}
        />
      ))}
      {activePrompt ? (
        <ActiveHostApprovalDialog
          key={hostApprovalKey(activePrompt)}
          scoped={activePrompt}
          onBack={activePrompt.deferred ? () => setReviewKey(null) : undefined}
        />
      ) : null}
    </>
  );
}

/**
 * A native dialog only a person at the host can answer. Dismissing its card
 * keeps it in Pending approvals until the host reports the dialog closed.
 */
function dismissKeepsNativePrompt(prompt: HostApprovalPrompt): boolean {
  return (
    prompt.inputMode === "local-only" &&
    (prompt.kind === "macos-os-auth" ||
      prompt.kind === "macos-keychain" ||
      prompt.kind === "windows-uac")
  );
}

function PromptIcon({ kind }: { readonly kind: HostApprovalPrompt["kind"] }) {
  if (kind === "passkey-verification") {
    return <FingerprintIcon className="size-4 text-primary" aria-hidden />;
  }
  if (kind === "macos-keychain" || kind === "macos-sudo") {
    return <KeyRoundIcon className="size-4 text-primary" aria-hidden />;
  }
  return <ShieldAlertIcon className="size-4 text-amber-700 dark:text-amber-400" aria-hidden />;
}

function ActiveHostApprovalDialog(props: {
  readonly scoped: ScopedHostApprovalPrompt;
  readonly onBack?: (() => void) | undefined;
}) {
  const { environmentId, environmentLabel, prompt, deferred } = props.scoped;
  const respond = useAtomCommand(hostApprovalEnvironment.respond, {
    label: "host approval response",
    reportFailure: false,
  });

  const [secret, setSecret] = useState("");
  const isKeychain = prompt.kind === "macos-keychain";
  const [unlockKeychainMode, setUnlockKeychainMode] = useState(isKeychain);
  const [keychainMinutes, setKeychainMinutes] = useState<HostKeychainPreference["minutes"]>(15);
  const [rememberPassword, setRememberPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const inputRef = useRef<HTMLInputElement | null>(null);
  const formId = useId();

  const needsSecretInput =
    prompt.inputMode === "password" ||
    prompt.inputMode === "pin" ||
    (prompt.inputMode === "local-only" && unlockKeychainMode);

  useEffect(() => {
    if (!needsSecretInput) return;
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [needsSecretInput]);

  useEffect(() => {
    if (deferred) return;
    const interval = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, [deferred]);

  const remainingMs = hostApprovalRemainingMs(prompt, now);
  const isExpired = !deferred && remainingMs <= 0;
  const countdownLabel = formatHostApprovalCountdown(remainingMs);
  const canApprove = canSubmitHostApproval({
    inputMode: prompt.inputMode,
    secret,
    unlockKeychainMode,
    isExpired,
    isSubmitting,
  });

  const submitDecision = async (
    decision: "approve" | "deny",
    timedDismiss = false,
    nativeChoice?: string,
  ) => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setError(null);
    const submittedSecret = secret;
    try {
      const outcome = await respond({
        environmentId,
        input: {
          requestId: prompt.requestId,
          createdAt: prompt.createdAt,
          decision,
          ...(nativeChoice !== undefined ? { nativeChoice } : {}),
          ...(decision === "approve" && needsSecretInput && nativeChoice === undefined
            ? { secret: submittedSecret }
            : {}),
          ...(decision === "approve" && prompt.inputMode === "local-only" && unlockKeychainMode
            ? { action: "unlock-keychain" as const }
            : {}),
          ...(timedDismiss
            ? { keychainPreference: { mode: "dismiss" as const, minutes: keychainMinutes } }
            : isKeychain && decision === "approve" && rememberPassword
              ? { keychainPreference: { mode: "remember" as const, minutes: keychainMinutes } }
              : {}),
        },
      });
      if (outcome._tag === "Failure") {
        const cause = squashAtomCommandFailure(outcome);
        setError(cause instanceof Error ? cause.message : "Could not send approval response.");
      } else {
        setSecret("");
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isSubmitting) {
          if (props.onBack) props.onBack();
          else void submitDecision("deny");
        }
      }}
    >
      <DialogPopup className="z-[100] max-w-md" showCloseButton={false}>
        <DialogHeader>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <PromptIcon kind={prompt.kind} />
              <span className="text-xs font-medium text-muted-foreground">
                {hostApprovalKindLabel(prompt.kind, prompt.macosPrivacyPrompt)} · {environmentLabel}
              </span>
            </div>
            <span
              className={
                isExpired
                  ? "text-xs font-medium text-destructive"
                  : "text-xs tabular-nums text-muted-foreground"
              }
            >
              {deferred ? "Pending" : isExpired ? "Expired" : countdownLabel}
            </span>
          </div>
          <DialogTitle>{prompt.title}</DialogTitle>
          <DialogDescription>{prompt.message}</DialogDescription>
        </DialogHeader>

        <DialogPanel className="space-y-3" scrollFade={false}>
          {isKeychain ? (
            <div className="space-y-2 rounded-lg border border-border/70 bg-muted/30 p-3">
              <div className="text-xs font-medium text-muted-foreground">Duration</div>
              <div
                className="flex flex-wrap items-center gap-1.5"
                role="group"
                aria-label="Duration"
              >
                {HOST_KEYCHAIN_DURATION_MINUTES.map((minutes) => (
                  <Button
                    key={minutes}
                    type="button"
                    size="xs"
                    variant={minutes === keychainMinutes ? "secondary" : "outline"}
                    aria-pressed={minutes === keychainMinutes}
                    disabled={isExpired || isSubmitting}
                    onClick={() => setKeychainMinutes(minutes)}
                  >
                    {minutes} min
                  </Button>
                ))}
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={isExpired || isSubmitting}
                onClick={() => void submitDecision("deny", true)}
              >
                Dismiss for {keychainMinutes} min
              </Button>
            </div>
          ) : null}
          {prompt.appName || prompt.publisher ? (
            <div className="rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs">
              {prompt.appName ? (
                <div className="font-medium text-foreground">{prompt.appName}</div>
              ) : null}
              {prompt.publisher ? (
                <div className="text-muted-foreground">{prompt.publisher}</div>
              ) : null}
            </div>
          ) : null}

          {prompt.commandLine ? (
            <pre className="max-h-24 overflow-auto rounded-lg border border-border/70 bg-muted/40 px-3 py-2 font-mono text-xs text-foreground whitespace-pre-wrap break-all">
              {prompt.commandLine}
            </pre>
          ) : null}

          {prompt.promptImageBase64 ? (
            <div className="overflow-hidden rounded-lg border border-border/70 bg-black/5">
              <img
                src={`data:${prompt.promptImageMimeType ?? "image/jpeg"};base64,${prompt.promptImageBase64}`}
                alt="Live capture of the host elevation dialog"
                className="max-h-56 w-full object-contain"
              />
            </div>
          ) : null}

          {prompt.inputMode === "local-only" &&
          prompt.canUnlockKeychainFallback &&
          !unlockKeychainMode ? (
            <div className="rounded-lg border border-border/70 bg-muted/30 p-3 text-xs text-muted-foreground space-y-2">
              <p>
                Building or signing in Xcode? Unlocking this Mac&apos;s login keychain often lets{" "}
                <code>codesign</code> proceed without clicking the macOS Touch ID sheet.
              </p>
              <Button
                size="xs"
                variant="outline"
                type="button"
                disabled={isExpired || isSubmitting}
                onClick={() => setUnlockKeychainMode(true)}
              >
                Unlock login keychain with password
              </Button>
            </div>
          ) : null}

          <form
            id={formId}
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (canApprove) {
                void submitDecision("approve");
              }
            }}
          >
            {needsSecretInput ? (
              <div className="space-y-1.5">
                <Input
                  ref={inputRef}
                  type="password"
                  inputMode={prompt.inputMode === "pin" ? "numeric" : "text"}
                  autoComplete="off"
                  aria-label={unlockKeychainMode ? "macOS login password" : undefined}
                  disabled={isExpired || isSubmitting}
                  placeholder={
                    prompt.inputMode === "local-only"
                      ? "Enter macOS login password"
                      : hostApprovalInputPlaceholder(prompt.inputMode)
                  }
                  value={secret}
                  onChange={(event) => setSecret(event.target.value)}
                />
                {isKeychain ? (
                  <>
                    <label className="flex items-center gap-2 text-sm">
                      <Checkbox
                        checked={rememberPassword}
                        disabled={isExpired || isSubmitting}
                        onCheckedChange={setRememberPassword}
                      />
                      Remember password for {keychainMinutes} min
                    </label>
                    <p className="text-caption text-muted-foreground">
                      When enabled, the password stays in memory on {environmentLabel} until the
                      selected time ends.
                    </p>
                  </>
                ) : (
                  <p className="text-caption text-muted-foreground">
                    Sent directly to {environmentLabel} for this prompt only. Never saved or logged.
                  </p>
                )}
              </div>
            ) : null}

            {!deferred && dismissKeepsNativePrompt(prompt) ? (
              <p className="text-caption text-muted-foreground">
                Dismiss keeps this in Notifications, under Pending approvals, until the dialog on{" "}
                {environmentLabel} closes.
              </p>
            ) : null}
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
          </form>
        </DialogPanel>

        <DialogFooter>
          {props.onBack ? (
            <Button type="button" variant="ghost" disabled={isSubmitting} onClick={props.onBack}>
              Review later
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            disabled={isSubmitting}
            onClick={() => void submitDecision("deny")}
          >
            {prompt.inputMode === "local-only" ? "Dismiss" : "Deny"}
          </Button>
          {prompt.nativeChoices?.map((choice, index, choices) => (
            // The dialog's own buttons, in its order; macOS puts its default last.
            <Button
              key={choice}
              type="button"
              variant={index === choices.length - 1 ? "default" : "outline"}
              disabled={isSubmitting || isExpired}
              onClick={() => void submitDecision("approve", false, choice)}
            >
              {choice}
            </Button>
          ))}
          {!prompt.nativeChoices && (prompt.inputMode !== "local-only" || unlockKeychainMode) ? (
            <Button type="submit" form={formId} disabled={!canApprove}>
              {unlockKeychainMode
                ? "Unlock Keychain"
                : prompt.inputMode === "pin"
                  ? "Submit PIN"
                  : prompt.inputMode === "password"
                    ? "Approve"
                    : "Approve"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
