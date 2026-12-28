"use client";

import { useAtomValue } from "@effect/atom-react";
import type { CodexResetTweetAlert } from "@t3tools/contracts";
import { ExternalLink, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useDismissedCodexResetTweetIds } from "../codexResetTweetDismissal";
import { useLatestRef } from "../hooks/useLatestRef";
import { SECTION_LABEL_CLASS } from "../lib/typeScale";
import { cn } from "../lib/utils";
import { primaryCodexResetTweetAlertsAtom } from "../state/server";
import { Button } from "./ui/button";
import { stackedThreadToast, toastManager } from "./ui/toast";

const MAX_PROCESSED_TWEET_IDS = 128;

type CodexResetToastId = ReturnType<typeof toastManager.add>;

/**
 * Validates that an alert URL is a strict HTTPS X/Twitter status URL before
 * allowing external navigation.
 */
export function isSafeCodexResetTweetUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host !== "x.com" &&
      host !== "www.x.com" &&
      host !== "twitter.com" &&
      host !== "www.twitter.com"
    ) {
      return false;
    }
    return /^\/[A-Za-z0-9_]{1,15}\/status\/\d{1,30}(?:\/.*)?$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

export interface CodexResetTweetLightboxProps {
  readonly alert: CodexResetTweetAlert | null;
  readonly onClose: () => void;
}

export function CodexResetTweetLightbox({ alert, onClose }: CodexResetTweetLightboxProps) {
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!alert) return;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      previouslyFocused?.focus();
    };
  }, [alert, onClose]);

  if (!alert) return null;

  const safeUrl = isSafeCodexResetTweetUrl(alert.url) ? alert.url : null;
  const timestamp = alert.publishedAt ?? alert.detectedAt;
  const formattedTime = (() => {
    const ms = Date.parse(timestamp);
    return Number.isFinite(ms) ? new Date(ms).toLocaleString() : timestamp;
  })();

  return (
    <div
      className="fixed inset-0 z-[110] flex items-center justify-center bg-black/60 p-3 backdrop-blur-xs sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="codex-reset-tweet-lightbox-title"
      aria-describedby="codex-reset-tweet-lightbox-body"
      data-testid="codex-reset-tweet-lightbox"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="relative flex max-h-[min(85dvh,36rem)] w-full max-w-lg flex-col rounded-2xl border border-border/80 bg-card p-4 text-card-foreground shadow-2xl sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>
              Codex Reset Announcement
            </p>
            <h2
              id="codex-reset-tweet-lightbox-title"
              className="mt-1 truncate text-base font-semibold text-foreground"
            >
              {alert.authorName ? `${alert.authorName} (@${alert.handle})` : `@${alert.handle}`}
            </h2>
            <p className="text-xs text-muted-foreground">{formattedTime}</p>
          </div>
          <Button
            ref={closeButtonRef}
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close tweet lightbox"
            onClick={onClose}
          >
            <X className="size-4" />
          </Button>
        </div>

        <div
          id="codex-reset-tweet-lightbox-body"
          className="mt-4 min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-xl border border-border/70 bg-muted/35 p-3.5 text-sm leading-relaxed whitespace-pre-wrap break-words text-foreground sm:p-4"
        >
          {alert.text}
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            Dismiss
          </Button>
          {safeUrl ? (
            <a
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
            >
              Open on X
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Listens for Codex-only reset tweet alerts accumulated from the server config
 * stream, displays persistent clickable toasts (`timeout: 0`) until dismissed or
 * opened, and opens a responsive tweet lightbox on click.
 */
export function CodexResetTweetNotificationHost() {
  const codexResetTweetAlerts = useAtomValue(primaryCodexResetTweetAlertsAtom);
  const { dismissedTweetIds, dismissTweetIds } = useDismissedCodexResetTweetIds();
  const dismissedTweetIdsRef = useLatestRef(dismissedTweetIds);
  const dismissTweetIdsRef = useLatestRef(dismissTweetIds);

  const [activeAlert, setActiveAlert] = useState<CodexResetTweetAlert | null>(null);
  const activeAlertRef = useLatestRef(activeAlert);
  const processedIdsRef = useRef<Set<string>>(new Set());
  const activeToastsRef = useRef<Map<string, CodexResetToastId>>(new Map());

  const dismissAlert = useCallback((tweetId: string) => {
    const toastId = activeToastsRef.current.get(tweetId);
    if (toastId !== undefined) {
      activeToastsRef.current.delete(tweetId);
      toastManager.close(toastId);
    }
    dismissTweetIdsRef.current([tweetId]);
  }, []);

  const openAlert = useCallback((alert: CodexResetTweetAlert) => {
    const toastId = activeToastsRef.current.get(alert.tweetId);
    if (toastId !== undefined) {
      activeToastsRef.current.delete(alert.tweetId);
      toastManager.close(toastId);
    }
    dismissTweetIdsRef.current([alert.tweetId]);
    setActiveAlert(alert);
  }, []);

  const closeLightbox = useCallback(() => {
    const current = activeAlertRef.current;
    if (current) {
      dismissTweetIdsRef.current([current.tweetId]);
    }
    setActiveAlert(null);
  }, []);

  useEffect(() => {
    for (const alert of codexResetTweetAlerts) {
      if (dismissedTweetIdsRef.current.has(alert.tweetId)) continue;
      if (processedIdsRef.current.has(alert.tweetId)) continue;

      processedIdsRef.current.add(alert.tweetId);
      while (processedIdsRef.current.size > MAX_PROCESSED_TWEET_IDS) {
        const oldest = processedIdsRef.current.values().next().value;
        if (oldest === undefined) break;
        processedIdsRef.current.delete(oldest);
      }

      const preview =
        alert.text.length > 140 ? `${alert.text.slice(0, 139).trimEnd()}…` : alert.text;
      const toastId = toastManager.add(
        stackedThreadToast({
          type: "info",
          title: `Codex reset update from @${alert.handle}`,
          description: preview,
          timeout: 0,
          actionProps: {
            children: "View post",
            onClick: () => openAlert(alert),
          },
          data: {
            hideCopyButton: true,
            secondaryActionProps: {
              children: "Dismiss",
              onClick: () => dismissAlert(alert.tweetId),
            },
            onClose: () => dismissAlert(alert.tweetId),
          },
        }),
      );
      activeToastsRef.current.set(alert.tweetId, toastId);
    }
  }, [codexResetTweetAlerts, dismissAlert, openAlert]);

  useEffect(() => {
    // Sync dismissals triggered in another tab or from the lightbox immediately.
    for (const [tweetId, toastId] of activeToastsRef.current.entries()) {
      if (dismissedTweetIds.has(tweetId)) {
        activeToastsRef.current.delete(tweetId);
        toastManager.close(toastId);
      }
    }
  }, [dismissedTweetIds]);

  useEffect(() => {
    const activeMap = activeToastsRef.current;
    return () => {
      for (const toastId of activeMap.values()) {
        toastManager.close(toastId);
      }
      activeMap.clear();
    };
  }, []);

  return <CodexResetTweetLightbox alert={activeAlert} onClose={closeLightbox} />;
}
