import type {
  ServerProvider,
  ServerProviderUpdateState,
  ServerProviderVersionAdvisory,
} from "@t3tools/contracts";
import { providerNeedsAccountRepair } from "../chat/providerAccountActions";

/**
 * Visual treatment for each server-reported provider status. Centralized so
 * the default-driver card and per-instance cards share the same language.
 */
export const PROVIDER_STATUS_STYLES = {
  disabled: {
    dot: "bg-muted-foreground/40",
  },
  error: {
    dot: "bg-destructive",
  },
  ready: {
    dot: "bg-success",
  },
  warning: {
    dot: "bg-warning",
  },
} as const;

export type ProviderStatusKey = keyof typeof PROVIDER_STATUS_STYLES;

/** Spoken and (when needed) visible name for the status dot on a provider card. */
export function describeProviderStatus(status: ProviderStatusKey): string {
  switch (status) {
    case "ready":
      return "Ready";
    case "warning":
      return "Needs attention";
    case "error":
      return "Unavailable";
    case "disabled":
      return "Off";
  }
}

/**
 * Derive the headline + detail copy shown under a provider's name in the
 * settings page. Prefers `provider.message` for server-supplied detail and
 * falls back to generic phrasing when the server has not yet reported any
 * state — which happens before the first probe or when an instance names a
 * driver this build does not ship.
 */
export function getProviderSummary(provider: ServerProvider | undefined) {
  if (!provider) {
    return {
      headline: "Checking provider status",
      detail: "Waiting for the server to report installation and authentication details.",
    };
  }
  if (!provider.enabled) {
    return {
      headline: "Disabled",
      detail:
        provider.message ??
        "This provider is installed but disabled for new sessions in Solla Code.",
    };
  }
  if (!provider.installed) {
    return {
      headline: "Not found",
      detail: provider.message ?? "CLI not detected on PATH.",
    };
  }
  if (providerNeedsAccountRepair(provider)) {
    return {
      headline: "Sign-in needs repair",
      detail: provider.message ?? "Replace the saved credential to repair sign-in.",
    };
  }
  if (provider.auth.status === "authenticated") {
    const authLabel = provider.auth.label ?? provider.auth.type;
    return {
      headline: authLabel ? `Authenticated · ${authLabel}` : "Authenticated",
      detail: provider.message ?? null,
    };
  }
  if (provider.auth.status === "unauthenticated") {
    return {
      headline: "Not authenticated",
      detail: provider.message ?? null,
    };
  }
  if (provider.status === "warning") {
    return {
      headline: "Needs attention",
      detail:
        provider.message ?? "The provider is installed, but the server could not fully verify it.",
    };
  }
  if (provider.status === "error") {
    return {
      headline: "Unavailable",
      detail: provider.message ?? "The provider failed its startup checks.",
    };
  }
  return {
    headline: "Available",
    detail: provider.message ?? "Installed and ready, but authentication could not be verified.",
  };
}

/**
 * Normalize a version string for display. Adds the `v` prefix when the
 * driver reported a bare version (e.g. `1.2.3`) so cards render
 * consistently regardless of driver.
 */
export function getProviderVersionLabel(version: string | null | undefined) {
  if (!version) return null;
  return version.startsWith("v") ? version : `v${version}`;
}

export function getProviderVersionAdvisoryPresentation(
  advisory: ServerProviderVersionAdvisory | undefined,
): {
  readonly detail: string;
  readonly updateCommand: string | null;
  readonly emphasis: "normal" | "strong";
} | null {
  if (!advisory || advisory.status === "current" || advisory.status === "unknown") {
    return null;
  }

  const label = "Update available";
  const version = advisory.latestVersion;
  const versionLabel = getProviderVersionLabel(version);

  return {
    detail:
      advisory.message ??
      (versionLabel
        ? `${label}: install ${versionLabel}.`
        : `${label}: install the latest provider version.`),
    updateCommand: advisory.updateCommand,
    emphasis: "normal" as const,
  };
}

/**
 * The from-scratch install offer for a CLI this host does not have yet.
 *
 * Distinct from the update advisory above, which needs a current version to
 * compare and so is silent exactly when the CLI is missing -- the case where
 * the person most needs a button. `canInstall` comes from the server, which
 * resolves the right channel per host (npm/bun/pnpm global, Homebrew, or the
 * vendor's own installer).
 */
export function getProviderInstallPresentation(
  provider: ServerProvider | undefined,
  options?: { readonly driverInstalled?: boolean | undefined },
): {
  readonly installCommand: string | null;
} | null {
  if (
    !provider ||
    provider.installed ||
    options?.driverInstalled === true ||
    provider.availability === "unavailable"
  ) {
    return null;
  }
  const advisory = provider.versionAdvisory;
  // A non-null uninstall plan means the server already found the CLI on disk
  // (e.g. a disabled provider whose probe was skipped), so don't offer Install.
  if (!advisory?.canInstall || advisory.uninstall !== null) return null;
  return { installCommand: advisory.installCommand ?? null };
}

/**
 * What uninstalling an installed provider would do, as the server worked it
 * out from where the CLI is. Null when the CLI is not installed, or the host
 * does not say (an older server, a driver this build does not ship).
 *
 * `manual` means the server found the CLI but will not remove it, because it
 * cannot tell how it was installed: the card says where it is instead of
 * offering a button.
 */
export function getProviderUninstallPresentation(provider: ServerProvider | undefined): {
  readonly kind: "command" | "files" | "manual";
  /** The command that will run, for `command`. */
  readonly command: string | null;
  /** What will be removed, for `files`; where the CLI is, for `manual`. */
  readonly paths: ReadonlyArray<string>;
} | null {
  if (!provider || !provider.installed || provider.availability === "unavailable") return null;
  const plan = provider.versionAdvisory?.uninstall;
  if (!plan) return null;
  if (plan.kind === "command" && !plan.command) return null;
  if (plan.kind !== "command" && plan.paths.length === 0) return null;
  return { kind: plan.kind, command: plan.command, paths: plan.paths };
}

/**
 * The outcome of the last in-app provider update, for the card that offered
 * it. The update runs on the server and reports back through
 * `updateState`; until now only the global launch notification read it, so
 * clicking "Update now" flipped the button to "Updating" and then the card
 * never said whether it worked.
 */
export function describeProviderUpdateOutcome(
  state: ServerProviderUpdateState | undefined,
): { readonly tone: "error" | "neutral"; readonly text: string } | null {
  if (!state) return null;
  switch (state.status) {
    case "failed":
      return { tone: "error", text: state.message ?? "The last update attempt failed." };
    case "succeeded":
      return {
        tone: "neutral",
        text: state.message ?? "Updated. Refresh provider status to confirm the new version.",
      };
    case "unchanged":
      return { tone: "neutral", text: state.message ?? "Already up to date." };
    default:
      return null;
  }
}
