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
  type HostKeychainPreference,
} from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Image, Modal, Pressable, ScrollView, Switch, View } from "react-native";

import { cn } from "../lib/cn";
import { hostApprovalEnvironment } from "../state/hostApproval";
import { useEnvironmentQuery } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import { useRemoteConnectionStatus } from "../state/use-remote-environment-registry";
import { AppText as Text, AppTextInput as TextInput } from "./AppText";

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
 * Surfaces pending host elevation (Windows UAC, macOS sudo / Xcode keychain)
 * and passkey verification prompts from any connected computer right on mobile.
 */
export function HostApprovalModalHost() {
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const [promptsByEnv, setPromptsByEnv] = useState<
    Readonly<Record<string, ReadonlyArray<ScopedHostApprovalPrompt>>>
  >({});

  const handleUpdate = useCallback(
    (environmentId: EnvironmentId, prompts: ReadonlyArray<ScopedHostApprovalPrompt>) => {
      setPromptsByEnv((current) => {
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
      Object.values(promptsByEnv)
        .flat()
        .toSorted((left, right) => left.prompt.createdAt.localeCompare(right.prompt.createdAt)),
    [promptsByEnv],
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
          environmentLabel={environment.environmentLabel}
          onUpdate={handleUpdate}
        />
      ))}
      {activePrompt ? (
        <ActiveMobileHostApprovalModal
          key={hostApprovalKey(activePrompt)}
          scoped={activePrompt}
          onBack={activePrompt.deferred ? () => setReviewKey(null) : undefined}
        />
      ) : null}
    </>
  );
}

function ActiveMobileHostApprovalModal(props: {
  readonly scoped: ScopedHostApprovalPrompt;
  readonly onBack?: (() => void) | undefined;
}) {
  const { environmentId, environmentLabel, prompt, deferred } = props.scoped;
  const respond = useAtomCommand(hostApprovalEnvironment.respond, {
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

  useEffect(() => {
    if (deferred) return;
    const interval = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(interval);
  }, [deferred]);

  const needsSecretInput =
    prompt.inputMode === "password" ||
    prompt.inputMode === "pin" ||
    (prompt.inputMode === "local-only" && unlockKeychainMode);

  const remainingMs = hostApprovalRemainingMs(prompt, now);
  const isExpired = !deferred && remainingMs <= 0;
  const countdown = formatHostApprovalCountdown(remainingMs);
  const canApprove = canSubmitHostApproval({
    inputMode: prompt.inputMode,
    secret,
    unlockKeychainMode,
    isExpired,
    isSubmitting,
  });

  const submitDecision = async (decision: "approve" | "deny", timedDismiss = false) => {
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
          ...(decision === "approve" && needsSecretInput ? { secret: submittedSecret } : {}),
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
    <Modal
      visible
      transparent
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={() => {
        if (isSubmitting) return;
        if (props.onBack) props.onBack();
        else void submitDecision("deny");
      }}
    >
      <View className="flex-1 items-center justify-center bg-backdrop px-5">
        <View className="max-h-[85%] w-full max-w-md rounded-[24px] border border-border bg-card p-5">
          <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
            <View className="gap-3">
              <View className="flex-row items-center justify-between gap-2">
                <Text className="min-w-0 flex-1 text-xs font-t3-medium text-foreground-muted">
                  {hostApprovalKindLabel(prompt.kind, prompt.macosPrivacyPrompt)} ·{" "}
                  {environmentLabel}
                </Text>
                <Text
                  className={cn(
                    "text-xs font-t3-medium",
                    isExpired ? "text-danger-foreground" : "text-foreground-muted",
                  )}
                >
                  {deferred ? "Pending" : isExpired ? "Expired" : countdown}
                </Text>
              </View>

              <Text className="text-lg font-t3-bold text-foreground">{prompt.title}</Text>
              <Text className="text-sm leading-normal text-foreground-secondary">
                {prompt.message}
              </Text>

              {prompt.appName || prompt.publisher ? (
                <View className="rounded-xl border border-border bg-card-alt px-3 py-2">
                  {prompt.appName ? (
                    <Text className="text-sm font-t3-medium text-foreground">{prompt.appName}</Text>
                  ) : null}
                  {prompt.publisher ? (
                    <Text className="text-xs text-foreground-muted">{prompt.publisher}</Text>
                  ) : null}
                </View>
              ) : null}

              {prompt.commandLine ? (
                <View className="rounded-xl border border-border bg-card-alt px-3 py-2">
                  <Text className="font-mono text-xs text-foreground">{prompt.commandLine}</Text>
                </View>
              ) : null}

              {prompt.promptImageBase64 ? (
                <Image
                  source={{
                    uri: `data:${prompt.promptImageMimeType ?? "image/jpeg"};base64,${prompt.promptImageBase64}`,
                  }}
                  resizeMode="contain"
                  className="h-44 w-full rounded-xl border border-border"
                />
              ) : null}

              {isKeychain ? (
                <View className="gap-2 rounded-xl border border-border bg-card-alt p-3">
                  <Text className="text-xs font-t3-medium text-foreground-muted">Duration</Text>
                  <View className="flex-row flex-wrap gap-2">
                    {HOST_KEYCHAIN_DURATION_MINUTES.map((minutes) => (
                      <Pressable
                        key={minutes}
                        accessibilityRole="button"
                        accessibilityState={{ selected: minutes === keychainMinutes }}
                        disabled={isExpired || isSubmitting}
                        className={cn(
                          "min-h-11 items-center justify-center rounded-lg border border-border px-3",
                          minutes === keychainMinutes && "border-primary bg-primary/10",
                        )}
                        onPress={() => setKeychainMinutes(minutes)}
                      >
                        <Text className="text-sm text-foreground">{minutes} min</Text>
                      </Pressable>
                    ))}
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    disabled={isExpired || isSubmitting}
                    className="min-h-11 justify-center self-start px-1"
                    onPress={() => void submitDecision("deny", true)}
                  >
                    <Text className="text-sm font-t3-medium text-foreground">
                      Dismiss for {keychainMinutes} min
                    </Text>
                  </Pressable>
                </View>
              ) : null}

              {prompt.inputMode === "local-only" &&
              prompt.canUnlockKeychainFallback &&
              !unlockKeychainMode ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={isExpired || isSubmitting}
                  className="min-h-11 items-center justify-center rounded-xl border border-border px-4"
                  onPress={() => setUnlockKeychainMode(true)}
                >
                  <Text className="text-sm font-t3-medium text-foreground">
                    Unlock login keychain with password
                  </Text>
                </Pressable>
              ) : null}

              {needsSecretInput ? (
                <View className="gap-1.5">
                  <TextInput
                    secureTextEntry
                    accessibilityLabel={
                      unlockKeychainMode
                        ? "macOS login password"
                        : hostApprovalInputPlaceholder(prompt.inputMode)
                    }
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType={prompt.inputMode === "pin" ? "number-pad" : "default"}
                    editable={!isExpired && !isSubmitting}
                    placeholder={
                      prompt.inputMode === "local-only"
                        ? "Enter macOS login password"
                        : hostApprovalInputPlaceholder(prompt.inputMode)
                    }
                    value={secret}
                    onChangeText={setSecret}
                    className="min-h-11 rounded-xl border border-border bg-input px-3 text-base text-foreground"
                  />
                  {isKeychain ? (
                    <>
                      <View className="flex-row items-center justify-between gap-2">
                        <Text className="flex-1 text-sm text-foreground">
                          Remember password for {keychainMinutes} min
                        </Text>
                        <Switch
                          accessibilityLabel={`Remember password for ${keychainMinutes} minutes`}
                          disabled={isExpired || isSubmitting}
                          value={rememberPassword}
                          onValueChange={setRememberPassword}
                        />
                      </View>
                      <Text className="text-xs text-foreground-muted">
                        When enabled, the password stays in memory on {environmentLabel} until the
                        selected time ends.
                      </Text>
                    </>
                  ) : (
                    <Text className="text-xs text-foreground-muted">
                      Sent directly to {environmentLabel} for this prompt only. Never saved or
                      logged.
                    </Text>
                  )}
                </View>
              ) : null}

              {error ? <Text className="text-xs text-danger-foreground">{error}</Text> : null}

              <View className="mt-2 flex-row flex-wrap justify-end gap-2">
                {props.onBack ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={isSubmitting}
                    className="min-h-11 items-center justify-center rounded-xl px-4"
                    onPress={props.onBack}
                  >
                    <Text className="text-sm font-t3-medium text-foreground">Review later</Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  disabled={isSubmitting}
                  className="min-h-11 items-center justify-center rounded-xl border border-border px-4"
                  onPress={() => void submitDecision("deny")}
                >
                  <Text className="text-sm font-t3-medium text-foreground">
                    {prompt.inputMode === "local-only" ? "Dismiss" : "Deny"}
                  </Text>
                </Pressable>

                {prompt.inputMode !== "local-only" || unlockKeychainMode ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={!canApprove}
                    className={cn(
                      "min-h-11 items-center justify-center rounded-xl bg-primary px-4",
                      !canApprove && "opacity-50",
                    )}
                    onPress={() => void submitDecision("approve")}
                  >
                    <Text className="text-sm font-t3-bold text-primary-foreground">
                      {unlockKeychainMode
                        ? "Unlock Keychain"
                        : prompt.inputMode === "pin"
                          ? "Submit PIN"
                          : "Approve"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}
