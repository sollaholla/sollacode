import type {
  EnvironmentId,
  FilesystemBrowseResult,
  SourceControlDiscoveryResult,
  SourceControlProviderKind,
  SourceControlRepositoryInfo,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { LinkIcon } from "lucide-react";
import type { ReactNode } from "react";

import { isMacPlatform, isWindowsPlatform } from "../../lib/utils";
import { AzureDevOpsIcon, BitbucketIcon, GitHubIcon, GitLabIcon } from "../Icons";

export const EMPTY_BROWSE_ENTRIES: FilesystemBrowseResult["entries"] = [];

export function getLocalFileManagerName(platform: string): string {
  if (isMacPlatform(platform)) {
    return "Finder";
  }
  if (isWindowsPlatform(platform)) {
    return "Explorer";
  }
  return "Files";
}

export function getEnvironmentBrowsePlatform(os: string | null | undefined): string {
  if (os === "windows") {
    return "Win32";
  }
  if (os === "darwin") {
    return "MacIntel";
  }
  if (os === "linux") {
    return "Linux";
  }
  return typeof navigator === "undefined" ? "" : navigator.platform;
}

export interface AddProjectEnvironmentOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPrimary: boolean;
  readonly isConnected: boolean;
  readonly status: string;
}

export type AddProjectRemoteProviderKind = Extract<
  SourceControlProviderKind,
  "github" | "gitlab" | "bitbucket" | "azure-devops"
>;
export type AddProjectRemoteSource = AddProjectRemoteProviderKind | "url";

export type AddProjectCloneFlow =
  | {
      readonly step: "repository";
      readonly environmentId: EnvironmentId;
      readonly source: AddProjectRemoteSource;
    }
  | {
      readonly step: "confirm";
      readonly environmentId: EnvironmentId;
      readonly source: AddProjectRemoteSource;
      readonly repositoryInput: string;
      readonly repository: SourceControlRepositoryInfo | null;
      readonly remoteUrl: string;
    };

export const REMOTE_PROJECT_SOURCES: ReadonlyArray<AddProjectRemoteSource> = [
  "url",
  "github",
  "gitlab",
  "bitbucket",
  "azure-devops",
];

export const REMOTE_PROJECT_PROVIDER_SOURCES: ReadonlyArray<AddProjectRemoteProviderKind> = [
  "github",
  "gitlab",
  "bitbucket",
  "azure-devops",
];

export function remoteProjectSourceLabel(source: AddProjectRemoteSource): string {
  switch (source) {
    case "github":
      return "GitHub";
    case "gitlab":
      return "GitLab";
    case "bitbucket":
      return "Bitbucket";
    case "azure-devops":
      return "Azure DevOps";
    case "url":
      return "Git URL";
  }
}

export function remoteProjectSourcePathHint(source: AddProjectRemoteSource): string {
  switch (source) {
    case "github":
      return "owner/repo";
    case "gitlab":
      return "group/project";
    case "bitbucket":
      return "workspace/repository";
    case "azure-devops":
      return "project/repository";
    case "url":
      return "URL";
  }
}

export function remoteProjectSourceProvider(
  source: AddProjectRemoteSource,
): AddProjectRemoteProviderKind | null {
  return source === "url" ? null : source;
}

export function remoteProjectSourceIcon(
  source: AddProjectRemoteSource,
  className: string,
): ReactNode {
  switch (source) {
    case "github":
      return <GitHubIcon className={className} />;
    case "gitlab":
      return <GitLabIcon className={className} />;
    case "bitbucket":
      return <BitbucketIcon className={className} />;
    case "azure-devops":
      return <AzureDevOpsIcon className={className} />;
    case "url":
      return <LinkIcon className={className} />;
  }
}

export function remoteProjectInputPlaceholder(flow: AddProjectCloneFlow | null): string | null {
  if (!flow) return null;
  if (flow.step === "confirm") return null;
  if (flow.source === "url") {
    return "Enter Git clone URL";
  }
  return `Enter ${remoteProjectSourceLabel(flow.source)} repository (${remoteProjectSourcePathHint(flow.source)})`;
}

export function sourceProviderKind(
  source: AddProjectRemoteSource,
): AddProjectRemoteProviderKind | null {
  return source === "url" ? null : source;
}

export type AddProjectRemoteSourceReadiness = Record<
  AddProjectRemoteSource,
  { readonly ready: boolean; readonly hint: string | null }
>;

export function sortAddProjectProviderSources(
  readinessBySource: AddProjectRemoteSourceReadiness,
): ReadonlyArray<AddProjectRemoteProviderKind> {
  return REMOTE_PROJECT_PROVIDER_SOURCES.toSorted((left, right) => {
    const leftReady = readinessBySource[left].ready;
    const rightReady = readinessBySource[right].ready;
    if (leftReady !== rightReady) {
      return leftReady ? -1 : 1;
    }
    return remoteProjectSourceLabel(left).localeCompare(remoteProjectSourceLabel(right));
  });
}

export function buildAddProjectRemoteSourceReadiness(
  discovery: SourceControlDiscoveryResult | null,
): AddProjectRemoteSourceReadiness {
  const unavailable = {
    ready: false,
    hint: "Provider status unavailable. Open Settings -> Source Control and rescan.",
  } as const;
  const defaultReadiness: AddProjectRemoteSourceReadiness = {
    url: { ready: true, hint: null },
    github: unavailable,
    gitlab: unavailable,
    bitbucket: unavailable,
    "azure-devops": unavailable,
  };

  if (!discovery) {
    return defaultReadiness;
  }

  const providerByKind = new Map(
    discovery.sourceControlProviders.map((provider) => [provider.kind, provider]),
  );
  const readiness = { ...defaultReadiness };

  for (const source of REMOTE_PROJECT_SOURCES) {
    const kind = sourceProviderKind(source);
    if (!kind) continue;
    const provider = providerByKind.get(kind);
    if (!provider) {
      readiness[source] = unavailable;
      continue;
    }
    if (provider.status !== "available") {
      readiness[source] = { ready: false, hint: provider.installHint };
      continue;
    }
    if (provider.auth.status === "unauthenticated") {
      readiness[source] = {
        ready: false,
        hint:
          Option.getOrNull(provider.auth.detail) ??
          `${provider.label} is not authenticated. Open Settings -> Source Control for setup guidance.`,
      };
      continue;
    }
    readiness[source] = { ready: true, hint: null };
  }

  return readiness;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return "An error occurred.";
}

export function isActiveFocusInDocumentContent(): boolean {
  const active = document.activeElement;
  return (
    active instanceof HTMLElement &&
    active.isConnected &&
    active !== document.body &&
    active !== document.documentElement &&
    !active.inert &&
    active.closest(
      '[inert], [aria-hidden="true"], [data-command-palette="true"], [data-closed], [data-ending-style]',
    ) === null
  );
}

export function focusElementIfAvailable(element: HTMLElement | null): boolean {
  if (
    element === null ||
    !element.isConnected ||
    element === document.body ||
    element === document.documentElement ||
    element.hasAttribute("disabled") ||
    element.closest("[inert], [aria-hidden='true']") !== null
  ) {
    return false;
  }
  element.focus({ preventScroll: true });
  return isActiveFocusInDocumentContent();
}

/**
 * Runs `restore` immediately and keeps a short, self-cleaning post-close
 * recovery guard active while a controlled modal (such as Base UI `Dialog.Root`)
 * finishes releasing `inert` / `aria-hidden` and tearing down its portal.
 *
 * This covers both:
 * 1. `#root` still being `inert` during the initial close render, and
 * 2. deferred Chromium inert-blur or Base UI `FloatingFocusManager` teardown
 *    dropping focus back onto `document.body` after the first synchronous restore.
 */
export function restoreFocusWhenBackgroundInteractive(restore: () => boolean): () => void {
  let disposed = false;
  let observer: MutationObserver | null = null;
  let rafId1: number | null = null;
  let rafId2: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    observer?.disconnect();
    observer = null;
    if (rafId1 !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId1);
      rafId1 = null;
    }
    if (rafId2 !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId2);
      rafId2 = null;
    }
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    document.removeEventListener("focusout", onFocusOut, true);
    document.removeEventListener("pointerdown", onUserPointerDown, true);
  };

  const attempt = () => {
    if (disposed || isActiveFocusInDocumentContent()) return;
    restore();
  };

  const onUserPointerDown = () => {
    // Disarm as soon as the user initiates a pointer interaction so clicking
    // non-focusable background space is never overridden.
    cleanup();
  };

  const onFocusOut = (event: FocusEvent) => {
    if (disposed) return;
    const nextTarget = event.relatedTarget;
    if (
      nextTarget instanceof HTMLElement &&
      nextTarget !== document.body &&
      nextTarget !== document.documentElement &&
      nextTarget.closest(
        '[inert], [aria-hidden="true"], [data-command-palette="true"], [data-closed], [data-ending-style]',
      ) === null
    ) {
      return;
    }
    queueMicrotask(attempt);
  };

  restore();

  const appRoot = document.getElementById("root");
  if (appRoot && typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(() => {
      if (!appRoot.inert && appRoot.getAttribute("aria-hidden") !== "true") {
        attempt();
      }
    });
    observer.observe(appRoot, {
      attributes: true,
      attributeFilter: ["inert", "aria-hidden"],
    });
  }

  document.addEventListener("focusout", onFocusOut, true);
  document.addEventListener("pointerdown", onUserPointerDown, true);

  queueMicrotask(attempt);
  if (typeof requestAnimationFrame === "function") {
    rafId1 = requestAnimationFrame(() => {
      rafId1 = null;
      attempt();
      if (!disposed) {
        rafId2 = requestAnimationFrame(() => {
          rafId2 = null;
          attempt();
        });
      }
    });
  }

  // Bound the guard to the dialog exit transition window so listeners always
  // self-clean even if the caller stays mounted indefinitely.
  timeoutId = setTimeout(cleanup, 400);

  return cleanup;
}
