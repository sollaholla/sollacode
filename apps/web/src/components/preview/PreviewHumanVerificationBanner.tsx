"use client";

import type { PreviewHumanVerification } from "@t3tools/contracts";
import { ExternalLinkIcon, LoaderCircleIcon, ShieldAlertIcon } from "lucide-react";
import { useCallback, useState } from "react";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";

import type { previewBridge } from "./previewBridge";
import { inspectPreviewHumanVerification } from "./previewHumanVerification";

type PreviewBridge = typeof previewBridge;

interface PreviewHumanVerificationBannerProps {
  readonly humanVerification: PreviewHumanVerification;
  readonly localPreviewBridge: PreviewBridge | undefined;
  readonly runtimeTabId: string | null;
  readonly onOpenResource: (resourceUrl: string) => void;
}

/**
 * Overlay banner shown when embedded browser automation pauses on a human
 * verification challenge, allowing the user to re-check or open support links.
 */
export function PreviewHumanVerificationBanner({
  humanVerification,
  localPreviewBridge,
  runtimeTabId,
  onOpenResource,
}: PreviewHumanVerificationBannerProps) {
  const [checkingVerification, setCheckingVerification] = useState(false);

  const handleCheckHumanVerification = useCallback(async () => {
    const bridge = localPreviewBridge;
    if (!bridge || !runtimeTabId) return;
    setCheckingVerification(true);
    try {
      const result = await inspectPreviewHumanVerification({
        runtimeTabId,
        force: true,
        evaluate: (expression) =>
          bridge.automation.evaluate(runtimeTabId, {
            expression,
            awaitPromise: true,
            returnByValue: true,
          }),
      });
      toastManager.add(
        result
          ? {
              type: "warning",
              title: "Verification is still active",
              description: "Finish the challenge manually in this tab, then check again.",
            }
          : {
              type: "success",
              title: "Browser automation resumed",
              description: "The verification gate is no longer visible in this tab.",
            },
      );
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "Could not check the verification page",
        description: error instanceof Error ? error.message : "The browser tab is unavailable.",
      });
    } finally {
      setCheckingVerification(false);
    }
  }, [localPreviewBridge, runtimeTabId]);

  return (
    <div className="absolute inset-x-3 top-3 z-50 mx-auto max-w-2xl rounded-xl border border-amber-500/40 bg-background/95 p-3 shadow-xl backdrop-blur">
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-amber-500/12 text-amber-800 dark:text-amber-400">
          <ShieldAlertIcon className="size-4" aria-hidden />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="text-sm font-semibold">Human verification needed</p>
            {humanVerification.code ? (
              <span className="rounded bg-amber-500/12 px-1.5 py-0.5 font-mono text-[10px] text-amber-800 dark:text-amber-400">
                {humanVerification.code}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            Automation is paused for this tab. Complete the challenge manually here, keeping this
            page and network connection in place. Because this is an embedded browser with
            automation attached, manual completion is best-effort.
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Button
              size="xs"
              type="button"
              disabled={checkingVerification}
              onClick={() => void handleCheckHumanVerification()}
            >
              {checkingVerification ? (
                <LoaderCircleIcon className="animate-spin motion-reduce:animate-none" />
              ) : null}
              Check again
            </Button>
            <Button
              size="xs"
              type="button"
              variant="outline"
              onClick={() => onOpenResource(humanVerification.compatibilityCheckUrl)}
            >
              Compatibility check <ExternalLinkIcon />
            </Button>
            <Button
              size="xs"
              type="button"
              variant="ghost"
              onClick={() => onOpenResource(humanVerification.feedbackUrl)}
            >
              Report issue <ExternalLinkIcon />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
