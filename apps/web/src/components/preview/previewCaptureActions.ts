"use client";

import type { ScopedThreadRef } from "@t3tools/contracts";

import { startBrowserRecording, stopBrowserRecording } from "~/browser/browserRecording";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";

import { revealInFileExplorerLabel } from "./fileExplorerLabel";
import type { previewBridge } from "./previewBridge";

type PreviewBridge = NonNullable<typeof previewBridge>;

function showRecordingSavedToast(bridge: PreviewBridge, artifactPath: string): void {
  let pathCopied = false;
  let toastId: ReturnType<typeof toastManager.add>;

  const revealAction = {
    children: revealInFileExplorerLabel(navigator.platform),
    onClick: () => void bridge.revealArtifact(artifactPath),
  };

  const updateRecordingToast = () => {
    toastManager.update(
      toastId,
      stackedThreadToast({
        type: "success",
        title: "Recording saved",
        actionProps: revealAction,
        data: {
          secondaryActionProps: {
            children: pathCopied ? "Copied!" : "Copy path",
            disabled: pathCopied,
            onClick: copyPath,
          },
          secondaryActionVariant: "outline",
        },
      }),
    );
  };

  const copyPath = () => {
    if (!navigator.clipboard?.writeText) {
      toastManager.update(
        toastId,
        stackedThreadToast({
          type: "error",
          title: "Unable to copy recording path",
          description: "Clipboard API unavailable.",
          actionProps: revealAction,
        }),
      );
      return;
    }

    void navigator.clipboard.writeText(artifactPath).then(
      () => {
        pathCopied = true;
        updateRecordingToast();
        window.setTimeout(() => {
          pathCopied = false;
          updateRecordingToast();
        }, 2_000);
      },
      (error) => {
        toastManager.update(
          toastId,
          stackedThreadToast({
            type: "error",
            title: "Unable to copy recording path",
            description: error instanceof Error ? error.message : "An error occurred.",
            actionProps: revealAction,
          }),
        );
      },
    );
  };

  toastId = toastManager.add(
    stackedThreadToast({
      type: "success",
      title: "Recording saved",
      actionProps: revealAction,
      data: {
        secondaryActionProps: {
          children: "Copy path",
          onClick: copyPath,
        },
        secondaryActionVariant: "outline",
      },
    }),
  );
}

function showScreenshotSavedToast(bridge: PreviewBridge, artifactPath: string): void {
  const revealAction = {
    children: revealInFileExplorerLabel(navigator.platform),
    onClick: () => void bridge.revealArtifact(artifactPath),
  };
  let pathCopied = false;
  let imageCopied = false;
  let toastId: ReturnType<typeof toastManager.add>;

  const updateScreenshotToast = (
    type: "success" | "error" = "success",
    title = "Screenshot saved",
    description?: string,
  ) => {
    toastManager.update(
      toastId,
      stackedThreadToast({
        type,
        title,
        description,
        actionProps: {
          children: imageCopied ? "Copied!" : "Copy image",
          disabled: imageCopied,
          onClick: copyImage,
        },
        data: {
          additionalActions: [
            {
              id: "copy-path",
              props: {
                children: pathCopied ? "Copied!" : "Copy path",
                disabled: pathCopied,
                onClick: copyPath,
              },
            },
          ],
          secondaryActionProps: {
            ...revealAction,
          },
          secondaryActionVariant: "outline",
        },
      }),
    );
  };

  const copyPath = () => {
    if (!navigator.clipboard?.writeText) {
      updateScreenshotToast(
        "error",
        "Unable to copy screenshot path",
        "Clipboard API unavailable.",
      );
      return;
    }

    void navigator.clipboard.writeText(artifactPath).then(
      () => {
        pathCopied = true;
        updateScreenshotToast();
        window.setTimeout(() => {
          pathCopied = false;
          updateScreenshotToast();
        }, 2_000);
      },
      (error) => {
        updateScreenshotToast(
          "error",
          "Unable to copy screenshot path",
          error instanceof Error ? error.message : "An error occurred.",
        );
      },
    );
  };

  const copyImage = () => {
    void bridge.copyArtifactToClipboard(artifactPath).then(
      () => {
        imageCopied = true;
        updateScreenshotToast();
        window.setTimeout(() => {
          imageCopied = false;
          updateScreenshotToast();
        }, 2_000);
      },
      (error) => {
        updateScreenshotToast(
          "error",
          "Unable to copy screenshot",
          error instanceof Error ? error.message : "An error occurred.",
        );
      },
    );
  };

  toastId = toastManager.add(
    stackedThreadToast({
      type: "success",
      title: "Screenshot saved",
      actionProps: {
        children: "Copy image",
        onClick: copyImage,
      },
      data: {
        additionalActions: [
          {
            id: "copy-path",
            props: {
              children: "Copy path",
              onClick: copyPath,
            },
          },
        ],
        secondaryActionProps: {
          ...revealAction,
        },
        secondaryActionVariant: "outline",
      },
    }),
  );
}

/**
 * Runs a preview screenshot capture or toggles browser recording, reporting
 * saved artifacts and clipboard/reveal follow-up actions via toasts.
 */
export function capturePreviewArtifact({
  bridge,
  record,
  recordingRuntimeTabId,
  runtimeTabId,
  tabId,
  threadRef,
}: {
  readonly bridge: PreviewBridge;
  readonly record: boolean;
  readonly recordingRuntimeTabId: string | null;
  readonly runtimeTabId: string;
  readonly tabId: string;
  readonly threadRef: ScopedThreadRef;
}): void {
  if (record && recordingRuntimeTabId) {
    void stopBrowserRecording(recordingRuntimeTabId).then(
      (artifact) => {
        if (!artifact) return;
        showRecordingSavedToast(bridge, artifact.path);
      },
      (error) => {
        toastManager.add({
          type: "error",
          title: "Unable to stop recording",
          description: error instanceof Error ? error.message : "An error occurred.",
        });
      },
    );
    return;
  }
  if (record) {
    void startBrowserRecording(runtimeTabId, threadRef, tabId).catch((error) => {
      toastManager.add({
        type: "error",
        title: "Unable to start recording",
        description: error instanceof Error ? error.message : "An error occurred.",
      });
    });
    return;
  }
  void bridge.captureScreenshot(runtimeTabId).then(
    (artifact) => {
      showScreenshotSavedToast(bridge, artifact.path);
    },
    (error) => {
      toastManager.add({
        type: "error",
        title: "Unable to capture screenshot",
        description: error instanceof Error ? error.message : "An error occurred.",
      });
    },
  );
}
