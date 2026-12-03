// @effect-diagnostics globalTimers:off globalDate:off - UI expiry countdowns and live prompt tracking

import {
  WS_METHODS,
  type EnvironmentId,
  type HostApprovalInputMode,
  type HostApprovalKind,
  type HostApprovalPrompt,
} from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";
import * as Stream from "effect/Stream";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { resubscribeVmStreamOnApplicationActive } from "./vmAgents.ts";

export interface HostApprovalView {
  readonly receivedAt: number;
  readonly prompts: ReadonlyArray<HostApprovalPrompt>;
  readonly deferredPrompts: ReadonlyArray<HostApprovalPrompt>;
}

export interface ScopedHostApprovalPrompt {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly prompt: HostApprovalPrompt;
  readonly deferred: boolean;
}

export const deferredHostApprovalsAtom = Atom.make<ReadonlyArray<ScopedHostApprovalPrompt>>([]);
export const reviewDeferredHostApprovalAtom = Atom.make<string | null>(null);

export function hostApprovalKey({ environmentId, prompt }: ScopedHostApprovalPrompt): string {
  return JSON.stringify([environmentId, prompt.requestId, prompt.createdAt]);
}

export function scopeHostApprovalPrompts(
  view: HostApprovalView | null,
  environmentId: EnvironmentId,
  environmentLabel: string,
): ReadonlyArray<ScopedHostApprovalPrompt> {
  return [
    ...(view?.prompts ?? []).map((prompt) => ({
      environmentId,
      environmentLabel,
      prompt,
      deferred: false,
    })),
    ...(view?.deferredPrompts ?? []).map((prompt) => ({
      environmentId,
      environmentLabel,
      prompt,
      deferred: true,
    })),
  ];
}

export function createHostApprovalEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  return {
    /** Active pending host approval prompts for one environment. */
    prompts: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:host-approval:prompts",
      tag: WS_METHODS.hostApprovalSubscribe,
      transform: (stream) =>
        resubscribeVmStreamOnApplicationActive(stream).pipe(
          Stream.map(
            (snapshot): HostApprovalView => ({
              receivedAt: Date.now(),
              prompts: snapshot.prompts,
              deferredPrompts: snapshot.deferredPrompts ?? [],
            }),
          ),
        ),
    }),
    respond: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:host-approval:respond",
      tag: WS_METHODS.hostApprovalRespond,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.requestId]),
      },
    }),
    request: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:host-approval:request",
      tag: WS_METHODS.hostApprovalRequest,
      scheduler,
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:host-approval:cancel",
      tag: WS_METHODS.hostApprovalCancel,
      scheduler,
    }),
  };
}

export function hostApprovalKindLabel(kind: HostApprovalKind, macosPrivacyPrompt = false): string {
  if (kind === "macos-os-auth" && macosPrivacyPrompt) return "macOS Privacy";
  switch (kind) {
    case "windows-uac":
      return "Windows UAC";
    case "macos-sudo":
      return "Administrator";
    case "macos-keychain":
      return "macOS Keychain";
    case "macos-os-auth":
      return "macOS Security";
    case "passkey-verification":
      return "Passkey";
  }
}

export function hostApprovalInputPlaceholder(inputMode: HostApprovalInputMode): string {
  switch (inputMode) {
    case "pin":
      return "Enter Windows Hello PIN";
    case "password":
      return "Enter password";
    case "confirm":
    case "local-only":
      return "";
  }
}

export function hostApprovalRemainingMs(
  prompt: Pick<HostApprovalPrompt, "expiresAt">,
  now: number,
): number {
  const expiresAtMs = Date.parse(prompt.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return 0;
  return Math.max(0, expiresAtMs - now);
}

export function formatHostApprovalCountdown(remainingMs: number): string {
  const seconds = Math.max(0, Math.ceil(remainingMs / 1_000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function canSubmitHostApproval(input: {
  readonly inputMode: HostApprovalInputMode;
  readonly secret: string;
  readonly unlockKeychainMode?: boolean;
  readonly isExpired: boolean;
  readonly isSubmitting: boolean;
}): boolean {
  if (input.isExpired || input.isSubmitting) return false;
  if (input.inputMode === "local-only") {
    return input.unlockKeychainMode === true && input.secret.length > 0;
  }
  if (input.inputMode === "password" || input.inputMode === "pin") {
    return input.secret.length > 0;
  }
  return true;
}
