import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import type { ServerProvider } from "@t3tools/contracts";
import {
  providerCanSwitchAccount,
  providerNeedsAccountRepair,
  type ProviderAccountActionIntent,
} from "./providerAccountActions";

/**
 * What to tell someone whose provider pane has no models in it.
 *
 * An empty list is the same shape whether the provider is still probing, needs
 * a sign-in, or is signed in on an account with nothing to sell you — so the
 * picker used to draw an empty pane and leave the person to work out which.
 * Each case here carries the one thing that resolves it.
 */
export type ProviderModelAccessNotice = {
  readonly title: string;
  readonly detail: string;
  readonly action:
    | {
        readonly kind: "switch-account";
        readonly label: string;
        readonly intent: ProviderAccountActionIntent;
      }
    | { readonly kind: "link"; readonly label: string; readonly href: string }
    | null;
};

/**
 * Whether this provider signs in through something the app can start.
 *
 * API-key providers have an in-app account screen. A CLI that owns its own
 * browser login has no such screen, but the app can still *run* its login
 * command in a terminal pane instead of printing it and asking the person to
 * type it somewhere else - so those count too, and the notice offers the same
 * Switch account action for both.
 */
export function safeHttpsExternalUrl(
  raw: string | null | undefined,
  options?: { readonly rejectLoopback?: boolean },
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return null;
    }
    if (options?.rejectLoopback) {
      const host = parsed.hostname.toLowerCase();
      if (
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host === "127.0.0.1" ||
        host === "::1" ||
        host === "[::1]" ||
        host === "0.0.0.0"
      ) {
        return null;
      }
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function describeProviderModelAccess(
  provider: ServerProvider | undefined,
  options: { readonly canSwitchAccount: boolean; readonly environmentLabel?: string },
): ProviderModelAccessNotice | null {
  if (!provider) return null;
  if (!provider.enabled) {
    return {
      title: "Provider disabled",
      detail: "Enable it in Settings to use its models.",
      action: null,
    };
  }
  if (provider.availability === "unavailable") {
    return {
      title: `${provider.displayName} unavailable`,
      detail: `${provider.displayName} is unavailable on this environment. Choose another provider to continue.`,
      action: null,
    };
  }
  if (!provider.installed) {
    return {
      title: "Not installed",
      detail: `Install ${provider.displayName} from Settings, then sign in.`,
      action: null,
    };
  }

  if (providerNeedsAccountRepair(provider)) {
    const host = options.environmentLabel
      ? notificationDisplayText(options.environmentLabel)
      : "this host";
    const canRepairHere = options.canSwitchAccount && providerCanSwitchAccount(provider);
    return {
      title: "Sign-in needs repair",
      detail: canRepairHere
        ? `Replace the saved credential to repair ${provider.displayName} sign-in on ${host}.`
        : `${provider.displayName} sign-in on ${host} needs repair.`,
      action: canRepairHere
        ? { kind: "switch-account", label: "Repair sign-in", intent: "reauthenticate" }
        : null,
    };
  }
  const access = provider.modelAccess;
  if (access?.state === "no-plan") {
    const safeUrl = safeHttpsExternalUrl(access.url);
    return {
      title: "No plan on this account",
      detail: access.detail,
      action: safeUrl ? { kind: "link", label: "View plans", href: safeUrl } : null,
    };
  }
  if (access?.state === "signed-out" || provider.auth.status === "unauthenticated") {
    const detail = access?.detail ?? `Sign in to ${provider.displayName} to load its models.`;
    if (options.canSwitchAccount && providerCanSwitchAccount(provider)) {
      return {
        title: "Not signed in",
        detail,
        action: { kind: "switch-account", label: "Sign in", intent: "sign-in" },
      };
    }
    // No command to run and no account screen: say what is true and stop.
    // This used to append "Run `<command>` on the host", which made the app's
    // own sign-in the person's errand.
    return { title: "Not signed in", detail, action: null };
  }
  return null;
}
