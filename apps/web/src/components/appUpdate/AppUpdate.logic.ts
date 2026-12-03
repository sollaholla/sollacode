import type { AppUpdateStatus } from "@t3tools/contracts";

import { formatStorageBytes } from "../chat/HostVitalsChip.logic";

export type AppUpdateAction = "check" | "download" | "cancel" | "install" | "open-release";

export interface AppUpdatePillView {
  readonly label: string;
  readonly description: string;
  readonly tone: "primary" | "error";
  readonly action: AppUpdateAction | null;
  /** Hides this version from the sidebar; Settings keeps offering it. */
  readonly closeAction: "dismiss" | null;
}

export interface AppUpdateRowView {
  readonly description: string;
  readonly actions: ReadonlyArray<{
    readonly action: AppUpdateAction;
    readonly label: string;
    readonly disabled?: boolean;
  }>;
}

function downloadPercent(status: AppUpdateStatus): number {
  const size = status.release?.sizeBytes ?? null;
  if (size === null || size <= 0) return 0;
  return Math.min(100, Math.floor((status.downloadedBytes / size) * 100));
}

function withSize(status: AppUpdateStatus): string {
  const size = status.release?.sizeBytes ?? null;
  return size === null ? "" : ` (${formatStorageBytes(size)})`;
}

const RESTART_NOTE =
  "Solla Code restarts to install it, and running chats pick up where they were.";

/**
 * The sidebar notice, or null when there is nothing to act on. Downloads run in
 * the background and stay in Settings, so this appears once one click is left.
 */
export function getAppUpdatePillView(
  status: AppUpdateStatus,
  dismissedVersion: string | null,
): AppUpdatePillView | null {
  const { release, phase } = status;
  if (release === null) return null;
  if (phase === "installing") {
    return {
      label: "Installing update",
      description: "Solla Code will close and reopen on the new version.",
      tone: "primary",
      action: null,
      closeAction: null,
    };
  }
  if (phase === "install-failed") {
    return {
      label: "Update failed, try again",
      description: status.failure ?? "The update could not be installed.",
      tone: "error",
      action: "install",
      closeAction: "dismiss",
    };
  }
  if (dismissedVersion === release.version) return null;
  if (!release.installable) {
    return {
      label: `Version ${release.version} is out`,
      description: "Open the release page to download it.",
      tone: "primary",
      action: "open-release",
      closeAction: "dismiss",
    };
  }
  if (phase !== "ready") return null;
  return {
    label: "Restart to update",
    description: `Version ${release.version} is ready. ${RESTART_NOTE}`,
    tone: "primary",
    action: "install",
    closeAction: "dismiss",
  };
}

/** The Settings row, which always offers the way to check and to undo a dismissal. */
export function getAppUpdateRowView(status: AppUpdateStatus): AppUpdateRowView {
  const { release, phase } = status;
  const notes =
    release === null ? [] : [{ action: "open-release", label: "Release notes" } as const];
  if (release === null) {
    return {
      description: status.checkFailed
        ? "Couldn't reach the releases page. Solla Code will try again later."
        : status.checkedAt === null
          ? "Checks your GitHub releases for a newer version."
          : `You're on the latest version, ${status.currentVersion}.`,
      actions: [
        {
          action: "check",
          label: status.checking ? "Checking" : "Check for updates",
          disabled: status.checking,
        },
      ],
    };
  }
  if (!release.installable) {
    return {
      description: `Version ${release.version} is available. This platform installs it from the release page.`,
      actions: [{ action: "open-release", label: "Open release page" }],
    };
  }
  switch (phase) {
    case "downloading":
      return {
        description: `Getting version ${release.version} ready, ${downloadPercent(status)}%.`,
        actions: [{ action: "cancel", label: "Cancel" }],
      };
    case "ready":
      return {
        description: `Version ${release.version} is ready. ${RESTART_NOTE}`,
        actions: [...notes, { action: "install", label: "Restart to update" }],
      };
    case "installing":
      return {
        description: "Installing. Solla Code will close and reopen on the new version.",
        actions: [],
      };
    case "failed":
      return {
        description: status.failure ?? "The update could not be downloaded.",
        actions: [...notes, { action: "download", label: "Try again" }],
      };
    case "install-failed":
      return {
        description: status.failure ?? "The update could not be installed.",
        actions: [...notes, { action: "install", label: "Try again" }],
      };
    case "idle":
      return {
        description: `Version ${release.version} is available${withSize(status)}.`,
        actions: [...notes, { action: "download", label: "Download" }],
      };
  }
}
