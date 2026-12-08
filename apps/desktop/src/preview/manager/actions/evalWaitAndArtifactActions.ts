import type {
  PreviewAutomationEvaluateInput,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts";
import { PREVIEW_EVALUATE_SAVE_MAX_BYTES } from "@t3tools/contracts";
import { clipboard, nativeImage, shell } from "electron";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SynchronizedRef from "effect/SynchronizedRef";

import {
  PreviewArtifactImageLoadError,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationResultTooLargeError,
  PreviewAutomationTimeoutError,
  PreviewOperationError,
  PreviewTabNotFoundError,
} from "../../PreviewErrors.ts";
import { MAX_EVALUATION_BYTES, redactFilledSecrets } from "../../previewManagerHelpers.ts";

import type { SendCommand } from "../previewHelpers.ts";
import type { PreviewControlContext } from "../previewControlContext.ts";

export function makeEvalWaitAndArtifactActions(ctx: PreviewControlContext) {
  const {
    browserSession,
    tabsRef,
    filledSecretsByTab,
    attempt,
    currentMillis,
    encodeJson,
    WAIT_FOR_DOWNLOAD_POLL_MS,
    requireWebContents,
    resolveArtifactPath,
    withControlSession,
    evaluateWithDebugger,
    automationLocator,
    automationSelectorDiagnostics,
    ensurePlaywrightInjected,
  } = ctx;

  const performAutomationEvaluate = Effect.fn("PreviewManager.performAutomationEvaluate")(
    function* (tabId: string, input: PreviewAutomationEvaluateInput, send: SendCommand) {
      yield* send("Runtime.enable");
      const value = redactFilledSecrets(
        yield* evaluateWithDebugger(tabId, send, input.expression, {
          returnByValue: input.returnByValue ?? true,
          awaitPromise: input.awaitPromise ?? true,
        }),
        filledSecretsByTab.get(tabId),
      );
      const serialized = yield* encodeJson(
        { operation: "automationEvaluate.encodeResult", tabId },
        value,
      );
      const actualBytes = Buffer.byteLength(serialized, "utf8");
      // A result the server writes to a file never reaches the model, so it
      // may be a whole render; `saveTo` itself is the server's to act on.
      const maximumBytes =
        input.saveTo === undefined
          ? MAX_EVALUATION_BYTES
          : // A data: URL's base64 is 4/3 of the bytes the server writes.
            Math.ceil((PREVIEW_EVALUATE_SAVE_MAX_BYTES * 4) / 3) + 1_024;
      if (actualBytes > maximumBytes) {
        return yield* new PreviewAutomationResultTooLargeError({
          tabId,
          actualBytes,
          maximumBytes,
        });
      }
      return value;
    },
  );

  const automationEvaluate = Effect.fn("PreviewManager.automationEvaluate")(function* (
    tabId: string,
    input: PreviewAutomationEvaluateInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    return yield* withControlSession(tabId, wc, "evaluate", (send) =>
      performAutomationEvaluate(tabId, input, send),
    );
  });

  const performAutomationWaitFor = Effect.fn("PreviewManager.performAutomationWaitFor")(function* (
    tabId: string,
    input: PreviewAutomationWaitForInput,
    send: SendCommand,
  ) {
    const timeoutMs = input.timeoutMs ?? 15_000;
    yield* send("Runtime.enable");
    const locator = automationLocator(input);
    const [locatorJson, textJson, urlIncludesJson] = yield* Effect.all([
      locator
        ? encodeJson({ operation: "automationWaitFor.encodeLocator", tabId }, locator)
        : Effect.succeed(null),
      input.text
        ? encodeJson({ operation: "automationWaitFor.encodeText", tabId }, input.text)
        : Effect.succeed(null),
      input.urlIncludes
        ? encodeJson({ operation: "automationWaitFor.encodeUrl", tabId }, input.urlIncludes)
        : Effect.succeed(null),
    ]);
    const deadline = (yield* currentMillis) + timeoutMs;
    while ((yield* currentMillis) <= deadline) {
      const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
      const result = yield* evaluateWithDebugger<
        { matched: boolean } | { invalidSelector: true; message: string }
      >(
        tabId,
        send,
        `(() => {
              try {
                const selectorMatched = ${locatorJson ? `(() => { const injected = globalThis.__t3PlaywrightInjected; return injected.querySelector(injected.parseSelector(${locatorJson}), document, false) !== null; })()` : "true"};
                const textMatched = ${
                  textJson ? `(document.body?.innerText || "").includes(${textJson})` : "true"
                };
                const urlMatched = ${
                  urlIncludesJson ? `location.href.includes(${urlIncludesJson})` : "true"
                };
                return { matched: selectorMatched && textMatched && urlMatched };
              } catch (error) {
                return { invalidSelector: true, message: String(error) };
              }
            })()`,
        { returnByValue: true, contextId: executionContextId },
      );
      if ("invalidSelector" in result) {
        return yield* new PreviewAutomationInvalidSelectorError({
          operation: "waitFor",
          tabId,
          ...automationSelectorDiagnostics(input),
          reasonLength: result.message.length,
          cause: result,
        });
      }
      if (result.matched) return;
      yield* Effect.sleep(100);
    }
    return yield* new PreviewAutomationTimeoutError({
      tabId,
      timeoutMs,
    });
  });

  const automationWaitFor = Effect.fn("PreviewManager.automationWaitFor")(function* (
    tabId: string,
    input: PreviewAutomationWaitForInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    yield* withControlSession(tabId, wc, "waitFor", (send) =>
      performAutomationWaitFor(tabId, input, send),
    );
  });

  /**
   * Waits for a download this tab started to finish, including the time a
   * held one spends waiting for the user to allow it.
   *
   * Without this an agent has to poll snapshots, and a hold looks the same as
   * a slow server on every poll. Waiting on a person is why the bound is
   * minutes rather than the seconds the page-condition waits use.
   */
  const automationWaitForDownload = Effect.fn("PreviewManager.automationWaitForDownload")(
    function* (tabId: string, input: { readonly timeoutMs?: number | undefined }) {
      const deadlineMs = Math.min(Math.max(input.timeoutMs ?? 120_000, 1), 600_000);
      const readTab = Effect.map(SynchronizedRef.get(tabsRef), (tabs) => tabs.get(tabId));
      const initial = yield* readTab;
      if (!initial) return yield* new PreviewTabNotFoundError({ tabId });
      const known = new Set(initial.downloads.map((download) => download.path));
      const startedAtMs = yield* Clock.currentTimeMillis;
      // Empty pending at t=0 is the gap between click and the hold appearing,
      // not a denial. Wait until a hold shows, a file lands, or the bound runs
      // out — otherwise click-then-wait looks like "settled, nothing happened"
      // and the agent fetches again.
      let seenHold = initial.pendingDownloadApprovals.length > 0;

      while (true) {
        const tab = yield* readTab;
        if (!tab) return yield* new PreviewTabNotFoundError({ tabId });
        if (tab.pendingDownloadApprovals.length > 0) seenHold = true;
        const arrived = tab.downloads.filter((download) => !known.has(download.path));
        if (arrived.length > 0) {
          return {
            tabId,
            settled: true,
            outcome: "downloaded" as const,
            downloads: arrived,
            pendingDownloadApprovals: [...tab.pendingDownloadApprovals],
          };
        }
        if (seenHold && tab.pendingDownloadApprovals.length === 0) {
          return {
            tabId,
            settled: true,
            outcome: "denied" as const,
            downloads: [],
            pendingDownloadApprovals: [],
            accountPrompts: [],
          };
        }
        if ((yield* Clock.currentTimeMillis) - startedAtMs >= deadlineMs) {
          const waiting = tab.pendingDownloadApprovals.length > 0 || seenHold;
          return {
            tabId,
            settled: false,
            outcome: waiting ? ("waiting" as const) : ("none" as const),
            ...(waiting
              ? {
                  message:
                    "The user still has to Allow or Deny this download. Do not retry the fetch. End the turn now; in Agent mode emit AGENT_STOP.",
                }
              : {}),
            downloads: [],
            pendingDownloadApprovals: [...tab.pendingDownloadApprovals],
          };
        }
        yield* Effect.sleep(WAIT_FOR_DOWNLOAD_POLL_MS);
      }
    },
  );

  const revealArtifact = Effect.fn("PreviewManager.revealArtifact")(function* (
    artifactPath: string,
  ) {
    const resolvedPath = yield* resolveArtifactPath(artifactPath);
    yield* attempt({ operation: "revealArtifact", artifactPath: resolvedPath }, () =>
      shell.showItemInFolder(resolvedPath),
    );
  });

  /**
   * Reveals a finished download in the OS file manager.
   *
   * Separate from `revealArtifact`, which sandboxes to the artifacts folder:
   * downloads now land in the thread's own workspace, so that check would
   * refuse them. Rather than widen it to a directory prefix, only paths this
   * manager actually recorded as completed downloads are accepted — an
   * allow-list of known files rather than a writable region.
   */
  const revealDownload = Effect.fn("PreviewManager.revealDownload")(function* (
    downloadPath: string,
  ) {
    const known = browserSession.recentDownloads().some((entry) => entry.path === downloadPath);
    if (!known) {
      return yield* new PreviewOperationError({
        operation: "revealDownload.unknownPath",
        cause: downloadPath,
      });
    }
    yield* attempt({ operation: "revealDownload", artifactPath: downloadPath }, () =>
      shell.showItemInFolder(downloadPath),
    );
  });

  const copyArtifactToClipboard = Effect.fn("PreviewManager.copyArtifactToClipboard")(function* (
    artifactPath: string,
  ) {
    const resolvedPath = yield* resolveArtifactPath(artifactPath, { requireRegularFile: true });
    const image = yield* attempt(
      { operation: "copyArtifactToClipboard.load", artifactPath: resolvedPath },
      () => nativeImage.createFromPath(resolvedPath),
    );
    if (image.isEmpty()) {
      return yield* new PreviewArtifactImageLoadError({ artifactPath: resolvedPath });
    }
    yield* attempt({ operation: "copyArtifactToClipboard.write", artifactPath: resolvedPath }, () =>
      clipboard.writeImage(image),
    );
  });

  return {
    automationEvaluate,
    automationWaitFor,
    automationWaitForDownload,
    revealArtifact,
    revealDownload,
    copyArtifactToClipboard,
  };
}
