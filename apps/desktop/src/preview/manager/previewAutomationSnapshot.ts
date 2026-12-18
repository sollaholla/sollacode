import type { PreviewAutomationSnapshot } from "@t3tools/contracts";
import { isPersonOnlySignInOrigin } from "@t3tools/shared/credentialRequest";
import {
  boundAccessibilityTree,
  collectFrameIdsFromTree,
  isPdfPreviewDocument,
  mergeAccessibilityTrees,
  visibleTextFromAccessibilityTree,
} from "../previewSnapshotText.ts";
import { nativeImage } from "electron";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { PreviewActivityConsumer } from "../ActivityLeases.ts";
import { sessionHasGoogleAuthCookie } from "../browserAccounts.ts";

import {
  PreviewTabNotFoundError,
  PreviewWebContentsNotFoundError,
  PreviewOperationError,
} from "../PreviewErrors.ts";
import {
  AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS,
  AUTOMATION_SNAPSHOT_JPEG_QUALITY,
  AUTOMATION_SNAPSHOT_PRESENTATION_TIMEOUT,
  AUTOMATION_SNAPSHOT_RETRIES,
  AUTOMATION_SNAPSHOT_RETRY_MS,
  AUTOMATION_SNAPSHOT_SCREENCAST_TIMEOUT,
  AUTOMATION_SNAPSHOT_STAGE_TIMEOUT,
  FILLED_SECRET_MASK,
  MAX_AUTOMATION_SCREENSHOT_WIDTH,
  MAX_INTERACTIVE_ELEMENTS,
  MAX_SELECT_OPTIONS,
  MAX_VISIBLE_TEXT_LENGTH,
  describeScreenshotFailure,
  isSameAutomationSnapshotPage,
  redactFilledSecrets,
  type AutomationSnapshotPage,
  type PreviewNavStatus,
  type PreviewTabState,
  type StageSnapshotSurface,
} from "../previewManagerHelpers.ts";

import {
  isRetryableAutomationSnapshotFailure,
  isReplacedGuestSnapshotFailure,
  REMOTE_VIEW_STAGE_ID,
  type SendCommand,
} from "./previewHelpers.ts";
import type { PreviewControlContext } from "./previewControlContext.ts";
import type { PreviewMediaOperations } from "./previewMediaAndPip.ts";

export function makePreviewAutomationSnapshotOperations(
  ctx: PreviewControlContext,
  media: PreviewMediaOperations,
) {
  const {
    browserSession,
    runFork,
    tabsRef,
    remoteFrameSessions,
    diagnosticsRef,
    actionTimelineRef,
    navigationAttemptsByTab,
    filledSecretsByTab,
    snapshotStageRequestsRef,
    snapshotStageSequenceRef,
    activityLeases,
    recordActivityLeaseMetrics,
    automationForegroundWebContentsIds,
    playwrightExecutionContextGenerations,
    attempt,
    attemptPromise,
    attemptPromiseWithin,
    currentIso,
    nextCounter,
    replaceMap,
    emit,
    currentPopupForTab,
    uncoverPopupWindow,
    currentWebContentsForTab,
    requireWebContents,
    ensureCurrentWebContents,
    withControlSession,
    evaluateWithDebugger,
    mutable,
  } = ctx;
  const { startRemoteScreencast } = media;

  const readGoogleSessionPresent = Effect.fn("PreviewManager.readGoogleSessionPresent")(function* (
    wc: Electron.WebContents | null,
  ) {
    if (!wc || wc.isDestroyed()) return false;
    const directory = (wc.session?.storagePath ?? "").split(/[\\/]/).pop() ?? "";
    const trackedState =
      directory.length > 0
        ? (browserSession.accounts.googleSessionState?.(directory) ??
          (browserSession.accounts.hasLiveAccount(directory, "google") ? "live" : "unknown"))
        : "unknown";
    if (trackedState === "live") return true;
    if (trackedState === "signed-out") return false;
    if (typeof wc.session?.cookies?.get !== "function") return false;
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* Effect.tryPromise(() => sessionHasGoogleAuthCookie(wc.session, nowMs)).pipe(
      Effect.timeout("500 millis"),
      Effect.orElseSucceed(() => false),
    );
  });

  const readAutomationStatus = Effect.fn("PreviewManager.automationStatus")(function* (
    tabId: string,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    const downloadApprovalRequired = (tab?.pendingDownloadApprovals.length ?? 0) > 0;
    if (!tab || tab.webContentsId == null) {
      const navStatus = tab?.navStatus;
      return {
        available: false,
        visible: true,
        tabId,
        url: !navStatus || navStatus.kind === "Idle" ? null : navStatus.url,
        title: !navStatus || navStatus.kind === "Idle" ? null : navStatus.title,
        loading: navStatus?.kind === "Loading",
        ...(navStatus?.kind === "LoadFailed"
          ? { loadFailure: { code: navStatus.code, description: navStatus.description } }
          : {}),
        ...(downloadApprovalRequired ? { downloadApprovalRequired: true } : {}),
      };
    }
    const popupActive = currentPopupForTab(tabId) !== null;
    const wc = currentWebContentsForTab(tab);
    const foregroundReady =
      !mutable.automationForegroundActive ||
      Boolean(
        wc &&
        (automationForegroundWebContentsIds.has(wc.id) || isPersonOnlySignInOrigin(wc.getURL())),
      );
    const viewport = wc
      ? yield* attemptPromise(
          { operation: "automationStatus.viewport", tabId, webContentsId: wc.id },
          () =>
            wc.executeJavaScript(
              "({ width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) })",
            ),
        ).pipe(
          Effect.map((value) => {
            if (typeof value !== "object" || value === null) return null;
            const measured = value as { readonly width?: unknown; readonly height?: unknown };
            return typeof measured.width === "number" &&
              Number.isInteger(measured.width) &&
              measured.width > 0 &&
              typeof measured.height === "number" &&
              Number.isInteger(measured.height) &&
              measured.height > 0
              ? { width: measured.width, height: measured.height }
              : null;
          }),
          Effect.timeout("750 millis"),
          Effect.orElseSucceed(() => null),
        )
      : null;
    const viewportStatus = viewport ? { viewport } : {};
    const googleSessionPresent = yield* readGoogleSessionPresent(wc);
    const googleSessionStatus = googleSessionPresent ? { googleSessionPresent: true as const } : {};
    if (!popupActive && tab.navStatus.kind === "LoadFailed") {
      return {
        available: Boolean(wc && !wc.isDestroyed() && foregroundReady),
        visible: true,
        tabId,
        url: tab.navStatus.url,
        title: tab.navStatus.title || null,
        loading: false,
        loadFailure: {
          code: tab.navStatus.code,
          description: tab.navStatus.description,
        },
        ...viewportStatus,
        ...googleSessionStatus,
        ...(downloadApprovalRequired ? { downloadApprovalRequired: true } : {}),
      };
    }
    if (!popupActive && wc && !wc.isDestroyed() && tab.navStatus.kind === "Loading") {
      // loadURL can remain pending before a background renderer emits its
      // first navigation event. During that gap Electron still exposes the
      // previous page as idle; reporting it as ready lets automation capture
      // stale pixels while the tab model already advertises the target URL.
      return {
        available: foregroundReady,
        visible: true,
        tabId,
        url: tab.navStatus.url,
        title: tab.navStatus.title || null,
        loading: true,
        ...viewportStatus,
        ...googleSessionStatus,
        ...(downloadApprovalRequired ? { downloadApprovalRequired: true } : {}),
      };
    }
    return !wc || wc.isDestroyed()
      ? {
          available: false,
          visible: true,
          tabId,
          url: null,
          title: null,
          loading: false,
          ...(downloadApprovalRequired ? { downloadApprovalRequired: true } : {}),
        }
      : {
          available: foregroundReady,
          visible: true,
          tabId,
          url: wc.getURL() || null,
          title: wc.getTitle() || null,
          loading: wc.isLoading(),
          ...viewportStatus,
          ...googleSessionStatus,
          ...(downloadApprovalRequired ? { downloadApprovalRequired: true } : {}),
        };
  });

  const captureAutomationSnapshot = Effect.fn("PreviewManager.captureAutomationSnapshot")(
    function* (
      tabId: string,
      wc: Electron.WebContents,
      stageSnapshotSurface: StageSnapshotSurface | null,
    ) {
      const send: SendCommand = (method, commandParams) =>
        attemptPromiseWithin(
          {
            operation: `automationSnapshot.${method}`,
            tabId,
            webContentsId: wc.id,
          },
          () => wc.debugger.sendCommand(method, commandParams),
          AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS,
        );
      yield* Effect.all(
        [send("Page.enable"), send("Runtime.enable"), send("Accessibility.enable")],
        {
          concurrency: 3,
          discard: true,
        },
      );
      const readPage = Effect.fn("PreviewManager.readAutomationSnapshotPage")(function* () {
        const navigationGeneration = playwrightExecutionContextGenerations.get(tabId) ?? 0;
        const snapshotPage = yield* evaluateWithDebugger<
          Omit<AutomationSnapshotPage, "navigationGeneration" | "navigationGenerationAfterRead">
        >(
          tabId,
          send,
          `(() => {
          const selectorFor = (element) => {
            if (element.id) return "#" + CSS.escape(element.id);
            for (const attribute of ["data-testid", "name"]) {
              const value = element.getAttribute(attribute);
              if (value) return element.tagName.toLowerCase() + "[" + attribute + "=" + JSON.stringify(value) + "]";
            }
            const buildParts = (current, parts = []) => {
              if (!current || current.nodeType !== Node.ELEMENT_NODE || parts.length >= 8) {
                return parts;
              }
              const parent = current.parentElement;
              const siblings = parent
                ? Array.from(parent.children).filter((child) => child.tagName === current.tagName)
                : [];
              const base = current.tagName.toLowerCase();
              const part = siblings.length > 1
                ? base + ":nth-of-type(" + (siblings.indexOf(current) + 1) + ")"
                : base;
              return buildParts(parent, [part, ...parts]);
            };
            return buildParts(element).join(" > ");
          };
          const visible = (element) => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
          };
          const elements = Array.from(document.querySelectorAll(
            "a[href],button,input,textarea,select,[role],[tabindex]"
          )).filter(visible).slice(0, ${MAX_INTERACTIVE_ELEMENTS}).map((element) => {
            const rect = element.getBoundingClientRect();
            const select = element instanceof HTMLSelectElement ? element : null;
            return {
              tag: element.tagName.toLowerCase(),
              role: element.getAttribute("role"),
              // A select's innerText is every option run together, which reads
              // as a name and is not one. Its label belongs to the control.
              name: element.getAttribute("aria-label") ||
                (select ? (element.getAttribute("name") || "") : (element.innerText || element.getAttribute("name") || "")),
              selector: selectorFor(element),
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
              // A password is never read back, only whether the field holds one.
              ...(typeof element.value === "string"
                ? {
                    value: element instanceof HTMLInputElement && element.type === "password"
                      ? (element.value ? "${FILLED_SECRET_MASK}" : "")
                      : element.value
                  }
                : {}),
              ...(element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")
                ? { checked: element.checked }
                : {}),
              // The only way these ever reach a caller: the menu that shows
              // them is drawn outside the page.
              ...(select
                ? {
                    options: Array.from(select.options).slice(0, ${MAX_SELECT_OPTIONS}).map((option) => ({
                      label: (option.label || option.text || "").trim(),
                      value: option.value,
                      selected: option.selected
                    }))
                  }
                : {})
            };
          });
          const structuralElements = Array.from(document.querySelectorAll(
            "main,nav,form,dialog,[role=dialog],[role=main],[role=navigation],input[type=password]"
          )).filter(visible).slice(0, ${MAX_INTERACTIVE_ELEMENTS}).map((element) => ({
            tag: element.tagName.toLowerCase(),
            role: element.getAttribute("role"),
            selector: selectorFor(element)
          }));
          return {
            url: location.href,
            title: document.title,
            loading: document.readyState !== "complete",
            visibleText: (document.body?.innerText || "").slice(0, ${MAX_VISIBLE_TEXT_LENGTH}),
            documentKind: (document.contentType || "").toLowerCase().includes("pdf") ||
              /\\.pdf(?:$|[?#])/i.test(location.pathname) ||
              /\\.pdf\\b/i.test(document.title)
              ? "pdf"
              : "page",
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            interactiveElements: elements,
            structuralElements
          };
          })()`,
          { returnByValue: true },
        );
        return {
          ...redactFilledSecrets(snapshotPage, filledSecretsByTab.get(tabId)),
          navigationGeneration,
          navigationGenerationAfterRead: playwrightExecutionContextGenerations.get(tabId) ?? 0,
        };
      });
      let page = yield* readPage();
      const encodeNativeScreenshot = (operation: string, sourceImage: Electron.NativeImage) =>
        attempt({ operation, tabId, webContentsId: wc.id }, () => {
          const sourceSize = sourceImage.getSize();
          if (sourceSize.width <= 0 || sourceSize.height <= 0) {
            throw new Error("Chromium returned an empty preview frame.");
          }
          const image =
            sourceSize.width > MAX_AUTOMATION_SCREENSHOT_WIDTH
              ? sourceImage.resize({ width: MAX_AUTOMATION_SCREENSHOT_WIDTH })
              : sourceImage;
          const size = image.getSize();
          return {
            mimeType: "image/jpeg" as const,
            data: image.toJPEG(AUTOMATION_SNAPSHOT_JPEG_QUALITY).toString("base64"),
            width: size.width,
            height: size.height,
          };
        });
      const capturePresentedFrame = Effect.fn("PreviewManager.capturePresentedFrame")(function* () {
        const frameReady = yield* Deferred.make<Electron.NativeImage>();
        let acceptFrame = false;
        let presentationBoundarySeen = false;
        const onFrame = (image: Electron.NativeImage): void => {
          // beginFrameSubscription may immediately replay Chromium's cached
          // frame. That is exactly the stale pre-navigation/login image this
          // path exists to reject; only accept callbacks after we are ready to
          // invalidate the live guest below.
          if (!acceptFrame) return;
          const size = image.getSize();
          if (size.width <= 0 || size.height <= 0) return;
          if (!presentationBoundarySeen) {
            // A cached callback can already be queued when subscription
            // returns. Discard the first full frame, then schedule a second
            // repaint from inside that presentation boundary. The next frame
            // therefore cannot be the pre-subscription replay.
            presentationBoundarySeen = true;
            try {
              if (!wc.isDestroyed()) wc.invalidate();
            } catch {
              // Destruction wakes the surrounding availability race/timeout.
            }
            return;
          }
          runFork(Deferred.succeed(frameReady, image));
        };
        yield* attempt(
          {
            operation: "automationSnapshot.beginFrameSubscription",
            tabId,
            webContentsId: wc.id,
          },
          () => wc.beginFrameSubscription(false, onFrame),
        );
        const cleanup = attempt(
          {
            operation: "automationSnapshot.endFrameSubscription",
            tabId,
            webContentsId: wc.id,
          },
          () => {
            if (!wc.isDestroyed()) wc.endFrameSubscription();
          },
        ).pipe(Effect.ignore);
        return yield* Effect.gen(function* () {
          // Subscription establishes a hidden capturer before invalidation,
          // so the callback is proof that the staged guest actually painted.
          acceptFrame = true;
          yield* attempt(
            {
              operation: "automationSnapshot.invalidatePresentedFrame",
              tabId,
              webContentsId: wc.id,
            },
            () => wc.invalidate(),
          );
          const image = yield* Deferred.await(frameReady).pipe(
            Effect.timeout(AUTOMATION_SNAPSHOT_PRESENTATION_TIMEOUT),
            Effect.mapError(
              (cause) =>
                new PreviewOperationError({
                  operation: "automationSnapshot.presentationFrame",
                  tabId,
                  webContentsId: wc.id,
                  cause,
                }),
            ),
          );
          return yield* encodeNativeScreenshot(
            "automationSnapshot.presentationFrame.encode",
            image,
          );
        }).pipe(Effect.ensuring(cleanup));
      });
      const nativeScreenshot = () =>
        Effect.suspend(() =>
          activityLeases.has(tabId, PreviewActivityConsumer.Ui)
            ? capturePresentedFrame()
            : Effect.fail(
                new PreviewOperationError({
                  operation: "automationSnapshot.presentationFrame",
                  tabId,
                  webContentsId: wc.id,
                  cause: new Error("The preview has no visible compositor surface."),
                }),
              ),
        );
      const captureDebuggerScreenshot = () => {
        return send("Page.captureScreenshot", {
          format: "jpeg",
          quality: AUTOMATION_SNAPSHOT_JPEG_QUALITY,
          // View capture can include the enclosing Solla window when the guest
          // has no surface. Every screenshot must stay scoped to the page.
          fromSurface: true,
          captureBeyondViewport: false,
        }).pipe(
          Effect.flatMap((result) => {
            const data =
              typeof result === "object" &&
              result !== null &&
              "data" in result &&
              typeof result.data === "string"
                ? result.data
                : null;
            if (!data) {
              return Effect.fail(
                new PreviewOperationError({
                  operation: "automationSnapshot.Page.captureScreenshot",
                  tabId,
                  webContentsId: wc.id,
                  cause: new Error("Chromium returned an invalid debugger screenshot."),
                }),
              );
            }
            return attempt(
              {
                operation: "automationSnapshot.Page.captureScreenshot.decode",
                tabId,
                webContentsId: wc.id,
              },
              () => {
                const image = nativeImage.createFromBuffer(Buffer.from(data, "base64"));
                const sourceSize = image.getSize();
                if (sourceSize.width <= 0 || sourceSize.height <= 0) {
                  throw new Error("Chromium returned an empty debugger screenshot.");
                }
                if (sourceSize.width <= MAX_AUTOMATION_SCREENSHOT_WIDTH) {
                  // Page.captureScreenshot already produced the requested JPEG.
                  // Preserve those exact bytes instead of applying a second
                  // lossy encode that blurs small text and wastes CPU.
                  return {
                    mimeType: "image/jpeg" as const,
                    data,
                    width: sourceSize.width,
                    height: sourceSize.height,
                  };
                }
                const resized = image.resize({ width: MAX_AUTOMATION_SCREENSHOT_WIDTH });
                const size = resized.getSize();
                return {
                  mimeType: "image/jpeg" as const,
                  data: resized.toJPEG(AUTOMATION_SNAPSHOT_JPEG_QUALITY).toString("base64"),
                  width: size.width,
                  height: size.height,
                };
              },
            );
          }),
        );
      };
      const captureDebuggerScreencast = Effect.fn("PreviewManager.captureDebuggerScreencast")(
        function* () {
          const scale =
            page.viewportWidth > MAX_AUTOMATION_SCREENSHOT_WIDTH
              ? MAX_AUTOMATION_SCREENSHOT_WIDTH / page.viewportWidth
              : 1;
          const frameReady = yield* Deferred.make<string>();
          const onMessage = (
            _event: Electron.Event,
            method: string,
            params: Record<string, unknown>,
          ): void => {
            if (method !== "Page.screencastFrame" || typeof params["data"] !== "string") return;
            runFork(Deferred.succeed(frameReady, params["data"]));
          };
          yield* attempt(
            {
              operation: "automationSnapshot.Page.listenForScreencastFrame",
              tabId,
              webContentsId: wc.id,
            },
            () => wc.debugger.on("message", onMessage),
          );
          const cleanup = Effect.all(
            [
              attempt(
                {
                  operation: "automationSnapshot.Page.removeScreencastListener",
                  tabId,
                  webContentsId: wc.id,
                },
                () => wc.debugger.off("message", onMessage),
              ).pipe(Effect.ignore),
              attemptPromiseWithin(
                {
                  operation: "automationSnapshot.Page.stopScreencast",
                  tabId,
                  webContentsId: wc.id,
                },
                () => wc.debugger.sendCommand("Page.stopScreencast"),
                AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS,
              ).pipe(
                Effect.ignore,
                // A tab has one screencast; a remote viewer's takes it back.
                Effect.andThen(
                  Effect.suspend(() =>
                    remoteFrameSessions.has(tabId)
                      ? startRemoteScreencast(tabId, wc).pipe(Effect.ignore)
                      : Effect.void,
                  ),
                ),
              ),
            ],
            { concurrency: 2, discard: true },
          );
          return yield* Effect.gen(function* () {
            yield* send("Page.startScreencast", {
              format: "jpeg",
              quality: AUTOMATION_SNAPSHOT_JPEG_QUALITY,
              maxWidth: Math.max(1, Math.round(page.viewportWidth * scale)),
              maxHeight: Math.max(1, Math.round(page.viewportHeight * scale)),
              everyNthFrame: 1,
            });
            const data = yield* Deferred.await(frameReady).pipe(
              Effect.timeout(AUTOMATION_SNAPSHOT_SCREENCAST_TIMEOUT),
              Effect.mapError(
                (cause) =>
                  new PreviewOperationError({
                    operation: "automationSnapshot.Page.screencastFrame",
                    tabId,
                    webContentsId: wc.id,
                    cause,
                  }),
              ),
            );
            return {
              mimeType: "image/jpeg" as const,
              data,
              width: Math.max(1, Math.round(page.viewportWidth * scale)),
              height: Math.max(1, Math.round(page.viewportHeight * scale)),
            };
          }).pipe(Effect.ensuring(cleanup));
        },
      );
      const debuggerScreenshotWithScreencast = () =>
        captureDebuggerScreenshot().pipe(Effect.catch(() => captureDebuggerScreencast()));
      const captureHiddenFallback = (debuggerCause: unknown) =>
        stageSnapshotSurface!(
          nativeScreenshot().pipe(
            Effect.tap(() =>
              Effect.logWarning(
                "Live renderer capture was unavailable; a staged native frame succeeded.",
                { tabId, debuggerCause },
              ),
            ),
            Effect.catch((nativeCause) =>
              captureDebuggerScreencast().pipe(
                Effect.tap(() =>
                  Effect.logWarning(
                    "Direct and native capture were unavailable; a live screencast frame succeeded.",
                    { tabId, debuggerCause, nativeCause },
                  ),
                ),
                Effect.tapError((screencastCause) =>
                  Effect.logWarning(
                    "Preview screenshot capture was unavailable from the hidden live guest.",
                    { tabId, debuggerCause, nativeCause, screencastCause },
                  ),
                ),
              ),
            ),
          ),
        );
      const captureVisibleScreenshot = () =>
        nativeScreenshot().pipe(
          Effect.catch((nativeCause) =>
            debuggerScreenshotWithScreencast().pipe(
              Effect.tap(() =>
                Effect.logWarning(
                  "Native preview capture was unavailable; a live background frame succeeded.",
                  { tabId, nativeCause },
                ),
              ),
              Effect.tapError((debuggerCause) =>
                Effect.logWarning(
                  "Preview screenshot capture was unavailable from the live guest.",
                  { tabId, nativeCause, debuggerCause },
                ),
              ),
            ),
          ),
        );
      const captureSameRendererScreenshot = () =>
        (stageSnapshotSurface === null
          ? captureVisibleScreenshot()
          : captureDebuggerScreenshot().pipe(Effect.catch(captureHiddenFallback))
        ).pipe(
          // A picture is one field of a snapshot. Failing the whole call for
          // it throws away the live URL, text, accessibility tree and
          // diagnostics. Never re-load the URL in a second renderer as a
          // fallback: cookies alone do not reproduce in-memory auth or
          // sessionStorage, so those pixels can lie about the live tab.
          // A replaced guest is different: the rest of the snapshot is also
          // from the predecessor, so retry the whole operation against the
          // successor instead of mixing its pixels with the old DOM.
          Effect.catch((cause) =>
            isReplacedGuestSnapshotFailure(cause)
              ? Effect.fail(cause)
              : Effect.succeed({
                  screenshotError: describeScreenshotFailure(cause),
                } as const),
          ),
        );
      const captureFrameAccessibility = (frameId?: string) =>
        send("Accessibility.getFullAXTree", frameId === undefined ? undefined : { frameId }).pipe(
          Effect.catch(() => Effect.succeed({ nodes: [] })),
        );
      const captureAccessibility = () =>
        Effect.gen(function* () {
          // Chromium's PDF viewer (and other plugins) keep the page text in a
          // child frame. Main-frame getFullAXTree is then just an empty iframe.
          const frameTreeResult = yield* send("Page.getFrameTree").pipe(
            Effect.catch(() => Effect.succeed({})),
          );
          const frameIds = collectFrameIdsFromTree(frameTreeResult).slice(0, 16);
          const trees =
            frameIds.length === 0
              ? [yield* captureFrameAccessibility()]
              : yield* Effect.forEach(frameIds, (frameId) => captureFrameAccessibility(frameId));
          return mergeAccessibilityTrees(trees);
        });
      const captureBracket = Effect.fn("PreviewManager.captureAutomationSnapshotBracket")(
        function* (openingPage: AutomationSnapshotPage) {
          page = openingPage;
          const screenshot = yield* captureSameRendererScreenshot();
          const accessibility = yield* captureAccessibility();
          const closingPage = yield* readPage();
          return { accessibility, closingPage, openingPage, screenshot };
        },
      );

      let bracket = yield* captureBracket(page);
      if (!isSameAutomationSnapshotPage(bracket.openingPage, bracket.closingPage)) {
        // Auth hydration and SPA navigation can legitimately win during a
        // capture. Retry the whole semantic interval once against the same
        // live guest; never mix the first image or AX tree with the new DOM.
        const retryOpeningPage = yield* readPage();
        bracket = yield* captureBracket(retryOpeningPage);
      }

      const remainedUnstable = !isSameAutomationSnapshotPage(
        bracket.openingPage,
        bracket.closingPage,
      );
      if (remainedUnstable) {
        yield* Effect.logWarning(
          "The live preview changed throughout both snapshot capture intervals.",
          { tabId },
        );
      }
      page = bracket.closingPage;
      const accessibilityTree = remainedUnstable ? { nodes: [] } : bracket.accessibility;
      const axText = visibleTextFromAccessibilityTree(accessibilityTree, MAX_VISIBLE_TEXT_LENGTH);
      const pdfDocument =
        page.documentKind === "pdf" || isPdfPreviewDocument({ url: page.url, title: page.title });
      if (axText.length > 0 && (pdfDocument || page.visibleText.trim().length === 0)) {
        page = {
          ...page,
          visibleText: axText,
          ...(pdfDocument ? { documentKind: "pdf" as const } : {}),
        };
      } else if (pdfDocument && page.documentKind !== "pdf") {
        page = { ...page, documentKind: "pdf" };
      }
      if (!remainedUnstable) {
        const updatedAt = yield* currentIso;
        const reconciledNavigation = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
          const current = tabs.get(tabId);
          if (current?.webContentsId !== wc.id) {
            return [Option.none<PreviewTabState>(), tabs] as const;
          }
          const pendingNavigation = navigationAttemptsByTab.get(tabId);
          if (
            current.navStatus.kind === "Loading" &&
            pendingNavigation?.webContentsId === wc.id &&
            pendingNavigation.url === current.navStatus.url &&
            page.url !== pendingNavigation.url
          ) {
            // A snapshot of the previous page is not a lifecycle receipt for
            // a just-dispatched navigation. Keep the optimistic target until
            // that guest starts or settles its own main-frame load.
            return [Option.none<PreviewTabState>(), tabs] as const;
          }
          const navStatus: PreviewNavStatus = page.loading
            ? { kind: "Loading", url: page.url, title: page.title }
            : { kind: "Success", url: page.url, title: page.title };
          if (
            current.navStatus.kind === navStatus.kind &&
            current.navStatus.url === navStatus.url &&
            current.navStatus.title === navStatus.title
          ) {
            return [Option.none<PreviewTabState>(), tabs] as const;
          }
          const state: PreviewTabState = { ...current, navStatus, updatedAt };
          return [
            Option.some(state),
            replaceMap(tabs, (copy) => {
              copy.set(tabId, state);
            }),
          ] as const;
        });
        if (Option.isSome(reconciledNavigation)) {
          yield* emit(tabId, reconciledNavigation.value);
        }
      }
      const screenshot = remainedUnstable
        ? ({
            screenshotError:
              "The live page changed while its frame was being captured, so no screenshot was returned. The URL, text, and controls below are from the latest page state; wait for the page to settle before relying on its visual state.",
          } as const)
        : bracket.screenshot;
      const accessibility = remainedUnstable ? { nodes: [] } : bracket.accessibility;
      const [diagnostics, timelines] = yield* Effect.all([
        Ref.get(diagnosticsRef),
        Ref.get(actionTimelineRef),
      ]);
      const snapshotTabs = yield* SynchronizedRef.get(tabsRef);
      const browserDiagnostics = diagnostics.get(wc.id);
      const {
        navigationGeneration: _navigationGeneration,
        navigationGenerationAfterRead: _navigationGenerationAfterRead,
        structuralElements: _structuralElements,
        viewportWidth: _viewportWidth,
        viewportHeight: _viewportHeight,
        ...snapshotPage
      } = page;
      // The screenshot stays out of the redaction: rewriting base64 would
      // corrupt it, and a password field paints as dots anyway.
      const readBack = redactFilledSecrets(
        {
          ...snapshotPage,
          accessibilityTree: boundAccessibilityTree(accessibility),
          consoleEntries: [...(browserDiagnostics?.consoleEntries ?? [])],
          networkEntries: [...(browserDiagnostics?.networkEntries ?? [])],
          actionTimeline: [...(timelines.get(tabId) ?? [])],
          // Downloads finish with no save panel and no on-screen trace, so an
          // agent that asked for one has no other way to learn it arrived — or
          // where. Without this, a silent success is indistinguishable from a
          // failure, and the agent simply asks again.
          downloads: browserSession.recentDownloads(),
          // A held download looks exactly like a failed one from inside the
          // page, so say it is waiting on a person rather than letting the
          // agent conclude nothing happened and fetch it again.
          pendingDownloadApprovals: [...(snapshotTabs.get(tabId)?.pendingDownloadApprovals ?? [])],
        },
        filledSecretsByTab.get(tabId),
      );
      return {
        ...readBack,
        ...("screenshotError" in screenshot
          ? { screenshotError: screenshot.screenshotError }
          : { screenshot }),
      };
    },
  );

  const withStagedSnapshotSurface = <A, E, R>(
    tabId: string,
    wc: Electron.WebContents,
    capture: Effect.Effect<A, E, R>,
  ): Effect.Effect<
    A,
    E | PreviewOperationError | PreviewTabNotFoundError | PreviewWebContentsNotFoundError,
    R
  > =>
    Effect.gen(function* () {
      const sequence = yield* nextCounter(snapshotStageSequenceRef);
      const stageId = `${wc.id}:${sequence}`;
      const ready = yield* Deferred.make<void>();
      yield* Ref.update(snapshotStageRequestsRef, (requests) =>
        replaceMap(requests, (copy) => {
          copy.set(stageId, { tabId, ready });
        }),
      );

      const cleanup = Effect.gen(function* () {
        activityLeases.release(tabId, `ui:snapshot-stage:${stageId}`);
        yield* recordActivityLeaseMetrics();
        yield* Ref.update(snapshotStageRequestsRef, (requests) =>
          replaceMap(requests, (copy) => {
            copy.delete(stageId);
          }),
        );
        const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
        if (current?.webContentsId === wc.id && current.snapshotStageId === stageId) {
          const updatedAt = yield* currentIso;
          const cleared = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
            const latest = tabs.get(tabId);
            if (latest?.webContentsId !== wc.id || latest.snapshotStageId !== stageId) {
              return [Option.none<PreviewTabState>(), tabs] as const;
            }
            // A tab a remote viewer watches goes back to its resting stage.
            const state: PreviewTabState = {
              ...latest,
              snapshotStageId: remoteFrameSessions.has(tabId) ? REMOTE_VIEW_STAGE_ID : null,
              updatedAt,
            };
            return [
              Option.some(state),
              replaceMap(tabs, (copy) => {
                copy.set(tabId, state);
              }),
            ] as const;
          });
          if (Option.isSome(cleared)) yield* emit(tabId, cleared.value);
        }
      });

      return yield* Effect.gen(function* () {
        const updatedAt = yield* currentIso;
        const staged = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
          const current = tabs.get(tabId);
          if (current?.webContentsId !== wc.id) {
            return [Option.none<PreviewTabState>(), tabs] as const;
          }
          const state: PreviewTabState = { ...current, snapshotStageId: stageId, updatedAt };
          return [
            Option.some(state),
            replaceMap(tabs, (copy) => {
              copy.set(tabId, state);
            }),
          ] as const;
        });
        if (Option.isNone(staged)) {
          return yield* new PreviewWebContentsNotFoundError({
            tabId,
            webContentsId: wc.id,
          });
        }
        yield* emit(tabId, staged.value);
        yield* Deferred.await(ready).pipe(
          Effect.timeout(AUTOMATION_SNAPSHOT_STAGE_TIMEOUT),
          Effect.mapError(
            (cause) =>
              new PreviewOperationError({
                operation: "automationSnapshot.stageBackgroundTab",
                tabId,
                webContentsId: wc.id,
                cause,
              }),
          ),
        );
        yield* ensureCurrentWebContents(tabId, wc);
        // The renderer receipt proves the guest is attached at compositor-
        // eligible geometry. The staged capture then subscribes before its
        // invalidate call and waits for an actual presentation callback.
        return yield* capture;
      }).pipe(Effect.ensuring(cleanup));
    });

  const captureTabThumbnail = Effect.fn("PreviewManager.captureTabThumbnail")(function* (
    tabId: string,
  ) {
    const wc = yield* requireWebContents(tabId);
    const url = wc.getURL();
    const generation = playwrightExecutionContextGenerations.get(tabId);
    const screenshot = yield* attemptPromiseWithin(
      { operation: "captureTabThumbnail.capturePage", tabId, webContentsId: wc.id },
      () => wc.capturePage(undefined, { stayHidden: true }),
      AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS,
    ).pipe(
      Effect.flatMap((image) =>
        attempt({ operation: "captureTabThumbnail.encode", tabId, webContentsId: wc.id }, () => {
          const size = image.getSize();
          if (size.width <= 0 || size.height <= 0) throw new Error("The preview frame is empty.");
          const thumbnail = size.width > 640 ? image.resize({ width: 640 }) : image;
          return {
            mimeType: "image/jpeg" as const,
            data: thumbnail.toJPEG(AUTOMATION_SNAPSHOT_JPEG_QUALITY).toString("base64"),
            ...thumbnail.getSize(),
          };
        }),
      ),
    );
    yield* ensureCurrentWebContents(tabId, wc);
    if (url !== wc.getURL() || generation !== playwrightExecutionContextGenerations.get(tabId)) {
      return yield* new PreviewOperationError({
        operation: "captureTabThumbnail",
        tabId,
        webContentsId: wc.id,
        cause: new Error("The tab navigated while its thumbnail was being captured."),
      });
    }
    return {
      url,
      title: wc.getTitle(),
      loading: wc.isLoading(),
      visibleText: "",
      interactiveElements: [],
      accessibilityTree: null,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
      screenshot,
    } satisfies PreviewAutomationSnapshot;
  });

  const automationSnapshot = Effect.fn("PreviewManager.automationSnapshot")(function* (
    tabId: string,
    thumbnail?: true,
  ) {
    // Hovering a mention must never stage a tab or claim browser control.
    if (thumbnail) return yield* captureTabThumbnail(tabId);
    return yield* Effect.gen(function* () {
      // Navigation can replace a guest or its JavaScript context between the
      // host readiness check and the first CDP command. Snapshot is read-only,
      // so retry the whole operation and resolve WebContents again instead of
      // retrying capturePage alone against a stale guest.
      const wc = yield* requireWebContents(tabId);
      return yield* withControlSession(tabId, wc, "snapshot", () => {
        const popup = currentPopupForTab(tabId);
        const popupVisible = popup?.webContents.id === wc.id;
        const stageSnapshotSurface: StageSnapshotSurface | null =
          popupVisible ||
          (mutable.mainWindowFocused && activityLeases.has(tabId, PreviewActivityConsumer.Ui))
            ? null
            : (capture) => withStagedSnapshotSurface(tabId, wc, capture);
        const capture = captureAutomationSnapshot(tabId, wc, stageSnapshotSurface);
        if (!popupVisible || popup === null) return capture;
        return attempt({ operation: "uncoverPopupWindow", tabId, webContentsId: wc.id }, () =>
          uncoverPopupWindow(popup),
        ).pipe(Effect.ignore, Effect.andThen(capture));
      });
    }).pipe(
      Effect.retry({
        times: AUTOMATION_SNAPSHOT_RETRIES,
        schedule: Schedule.spaced(AUTOMATION_SNAPSHOT_RETRY_MS),
        while: isRetryableAutomationSnapshotFailure,
      }),
    );
  });

  return {
    readAutomationStatus,
    captureAutomationSnapshot,
    withStagedSnapshotSurface,
    captureTabThumbnail,
    automationSnapshot,
  };
}

export type PreviewAutomationSnapshotOperations = ReturnType<
  typeof makePreviewAutomationSnapshotOperations
>;
