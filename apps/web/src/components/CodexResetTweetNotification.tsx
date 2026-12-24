"use client";

import { useAtomValue } from "@effect/atom-react";
import type { CodexResetTweetAlert } from "@t3tools/contracts";
import { ExternalLink, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { primaryServerConfigEventAtom } from "../state/server";
import { Button } from "./ui/button";
import { toastManager } from "./ui/toast";
import { cn } from "../lib/utils";
import { SECTION_LABEL_CLASS } from "../lib/typeScale";

const MAX_SEEN_TWEET_IDS = 128;

/**
 * Validates that an alert URL is a strict HTTPS X/Twitter status URL before
 * allowing external navigation.
 */
export function isSafeCodexResetTweetUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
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
  useEffect(() => {
    if (!alert) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="codex-reset-tweet-lightbox-title"
      data-testid="codex-reset-tweet-lightbox"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="relative w-full max-w-lg rounded-2xl border border-border/80 bg-card p-5 text-card-foreground shadow-2xl">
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
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close tweet lightbox"
            onClick={onClose}
          >
            <X className="size-4" />
          </Button>
        </div>

        <div className="mt-4 rounded-xl border border-border/70 bg-muted/35 p-4 text-sm leading-relaxed whitespace-pre-wrap break-words text-foreground">
          {alert.text}
        </div>

        <div className="mt-4 flex items-center justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            Dismiss
          </Button>
          {safeUrl ? (
            <a
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
            >
              Open on X
              <ExternalLink className="size-3.5" />
            </a>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Listens for Codex-only reset tweet alerts pushed over the server config stream,
 * surfaces a clickable toast notification, and opens a clean tweet lightbox on click.
 */
export function CodexResetTweetNotificationHost() {
  const serverConfigEvent = useAtomValue(primaryServerConfigEventAtom);
  const [activeAlert, setActiveAlert] = useState<CodexResetTweetAlert | null>(null);
  const seenIdsRef = useRef<Set<string>>(new Set());

  const closeLightbox = useCallback(() => {
    setActiveAlert(null);
  }, []);

  useEffect(() => {
    if (serverConfigEvent?.type !== "codexResetTweet") return;
    const alert = serverConfigEvent.payload.alert;
    if (seenIdsRef.current.has(alert.tweetId)) return;

    seenIdsRef.current.add(alert.tweetId);
    while (seenIdsRef.current.size > MAX_SEEN_TWEET_IDS) {
      const oldest = seenIdsRef.current.values().next().value;
      if (oldest === undefined) break;
      seenIdsRef.current.delete(oldest);
    }

    const preview = alert.text.length > 140 ? `${alert.text.slice(0, 139).trimEnd()}…` : alert.text;
    const toastId = toastManager.add({
      type: "info",
      title: `Codex reset update from @${alert.handle}`,
      description: preview,
      actionProps: {
        children: "View post",
        onClick: () => {
          toastManager.close(toastId);
          setActiveAlert(alert);
        },
      },
    });
  }, [serverConfigEvent]);

  return <CodexResetTweetLightbox alert={activeAlert} onClose={closeLightbox} />;
}
