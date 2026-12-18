import type {
  PreviewAutomationConsoleEntry,
  PreviewAutomationNetworkEntry,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SynchronizedRef from "effect/SynchronizedRef";

import type * as BrowserSession from "../BrowserSession.ts";
import { classifyPreviewNetworkResponse } from "../CloudflareChallenge.ts";
import {
  DIAGNOSTIC_BUFFER_LIMIT,
  redactFilledSecrets,
  type PreviewTabState,
} from "../previewManagerHelpers.ts";
import {
  MAX_DIAGNOSTIC_ERROR_CHARS,
  MAX_DIAGNOSTIC_SOURCE_CHARS,
  MAX_DIAGNOSTIC_TEXT_CHARS,
  MAX_DIAGNOSTIC_URL_CHARS,
  boundDiagnosticString,
  emptyBrowserDiagnostics,
  isInteractiveCdpResourceType,
  type BrowserDiagnostics,
} from "./previewHelpers.ts";

export interface PreviewControlDiagnosticsDeps {
  readonly browserSession: {
    readonly onNetworkEvent?: (
      listener: (event: BrowserSession.BrowserSessionNetworkEvent) => void,
    ) => () => void;
  };
  readonly tabsRef: SynchronizedRef.SynchronizedRef<ReadonlyMap<string, PreviewTabState>>;
  readonly diagnosticsRef: Ref.Ref<ReadonlyMap<number, BrowserDiagnostics>>;
  readonly cdpDiagnosticsWebContentsIds: Set<number>;
  readonly diagnosticsPublishFibers: Map<string, Fiber.Fiber<void, never>>;
  readonly lastDiagnosticsPublishMs: Map<string, number>;
  readonly filledSecretsByTab: Map<string, Set<string>>;
  readonly currentIso: Effect.Effect<string>;
  readonly currentMillis: Effect.Effect<number>;
  readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, E>;
  readonly replaceMap: <K, V>(
    source: ReadonlyMap<K, V>,
    update: (copy: Map<K, V>) => void,
  ) => ReadonlyMap<K, V>;
  readonly emit: (tabId: string, state: PreviewTabState) => Effect.Effect<void>;
  readonly mainTabIdForWebContents: (webContentsId: number) => Effect.Effect<string | null>;
}

export function makePreviewControlDiagnostics(deps: PreviewControlDiagnosticsDeps) {
  const {
    browserSession,
    tabsRef,
    diagnosticsRef,
    cdpDiagnosticsWebContentsIds,
    diagnosticsPublishFibers,
    lastDiagnosticsPublishMs,
    filledSecretsByTab,
    currentIso,
    currentMillis,
    runFork,
    replaceMap,
    emit,
    mainTabIdForWebContents,
  } = deps;

  const DIAGNOSTICS_PUBLISH_INTERVAL_MS = 120;

  const cancelTabDiagnosticsPublish = Effect.fnUntraced(function* (tabId: string) {
    lastDiagnosticsPublishMs.delete(tabId);
    const pendingFiber = diagnosticsPublishFibers.get(tabId);
    if (pendingFiber) {
      diagnosticsPublishFibers.delete(tabId);
      yield* Fiber.interrupt(pendingFiber);
    }
  });

  const pushBounded = <A>(buffer: ReadonlyArray<A>, entry: A): ReadonlyArray<A> =>
    [...buffer, entry].slice(-DIAGNOSTIC_BUFFER_LIMIT);

  const publishTabDiagnosticsNow = Effect.fnUntraced(function* (
    tabId: string,
    webContentsId: number,
  ) {
    const now = yield* currentMillis;
    const updatedAt = yield* currentIso;
    const next = yield* SynchronizedRef.modifyEffect(tabsRef, (tabs) =>
      Effect.gen(function* () {
        const current = tabs.get(tabId);
        if (!current || current.webContentsId !== webContentsId) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        const diagnostics = (yield* Ref.get(diagnosticsRef)).get(webContentsId);
        const secrets = filledSecretsByTab.get(tabId);
        const consoleEntries = redactFilledSecrets(
          [...(diagnostics?.consoleEntries ?? [])],
          secrets,
        );
        const networkEntries = redactFilledSecrets(
          [...(diagnostics?.liveNetworkEntries ?? [])],
          secrets,
        );
        lastDiagnosticsPublishMs.set(tabId, now);
        const state: PreviewTabState = {
          ...current,
          consoleEntries,
          networkEntries,
          updatedAt,
        };
        return [
          Option.some(state),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, state);
          }),
        ] as const;
      }),
    );
    if (Option.isSome(next)) yield* emit(tabId, next.value);
  });

  const scheduleTabDiagnosticsPublish = Effect.fnUntraced(function* (
    tabId: string,
    webContentsId: number,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab || tab.webContentsId !== webContentsId) return;
    if (diagnosticsPublishFibers.has(tabId)) return;
    const now = yield* currentMillis;
    const lastPublished = lastDiagnosticsPublishMs.get(tabId) ?? 0;
    const elapsed = now - lastPublished;
    if (elapsed >= DIAGNOSTICS_PUBLISH_INTERVAL_MS) {
      yield* publishTabDiagnosticsNow(tabId, webContentsId);
      return;
    }
    const delayMs = Math.max(0, DIAGNOSTICS_PUBLISH_INTERVAL_MS - elapsed);
    let fiber!: Fiber.Fiber<void, never>;
    fiber = runFork(
      Effect.sleep(delayMs).pipe(
        Effect.andThen(publishTabDiagnosticsNow(tabId, webContentsId)),
        Effect.ensuring(
          Effect.sync(() => {
            if (diagnosticsPublishFibers.get(tabId) === fiber) {
              diagnosticsPublishFibers.delete(tabId);
            }
          }),
        ),
        Effect.ignore,
      ),
    );
    diagnosticsPublishFibers.set(tabId, fiber);
  });

  const appendLiveConsoleEntry = Effect.fnUntraced(function* (
    tabId: string,
    webContentsId: number,
    entry: Omit<PreviewAutomationConsoleEntry, "timestamp">,
  ) {
    if (cdpDiagnosticsWebContentsIds.has(webContentsId)) return;
    const timestamp = yield* currentIso;
    yield* Ref.update(diagnosticsRef, (allDiagnostics) => {
      const current = allDiagnostics.get(webContentsId) ?? emptyBrowserDiagnostics();
      return replaceMap(allDiagnostics, (copy) => {
        copy.set(webContentsId, {
          ...current,
          consoleEntries: pushBounded(current.consoleEntries, { ...entry, timestamp }),
        });
      });
    });
    yield* scheduleTabDiagnosticsPublish(tabId, webContentsId);
  });

  const unsubscribeNetworkEvent = browserSession.onNetworkEvent?.((event) => {
    if (cdpDiagnosticsWebContentsIds.has(event.webContentsId)) return;
    runFork(
      Effect.gen(function* () {
        const tabId = yield* mainTabIdForWebContents(event.webContentsId);
        if (!tabId) return;
        const boundedEntry: PreviewAutomationNetworkEntry = {
          ...event.entry,
          url: boundDiagnosticString(event.entry.url, MAX_DIAGNOSTIC_URL_CHARS),
          method: boundDiagnosticString(event.entry.method, 32),
          ...(event.entry.errorText !== undefined
            ? {
                errorText: boundDiagnosticString(event.entry.errorText, MAX_DIAGNOSTIC_ERROR_CHARS),
              }
            : {}),
        };
        const recordForSnapshot = boundedEntry.failed || boundedEntry.cfMitigated === true;
        yield* Ref.update(diagnosticsRef, (allDiagnostics) => {
          const current = allDiagnostics.get(event.webContentsId) ?? emptyBrowserDiagnostics();
          return replaceMap(allDiagnostics, (copy) => {
            copy.set(event.webContentsId, {
              ...current,
              networkEntries: recordForSnapshot
                ? pushBounded(current.networkEntries, boundedEntry)
                : current.networkEntries,
              liveNetworkEntries: pushBounded(current.liveNetworkEntries, boundedEntry),
            });
          });
        });
        yield* scheduleTabDiagnosticsPublish(tabId, event.webContentsId);
      }).pipe(Effect.ignore),
    );
  });

  const captureDiagnosticMessage = Effect.fnUntraced(function* (
    webContentsId: number,
    method: string,
    params: Record<string, unknown>,
  ) {
    const timestamp = yield* currentIso;
    const updatedVisibleDiagnostics = yield* Ref.modify(diagnosticsRef, (allDiagnostics) => {
      const current = allDiagnostics.get(webContentsId);
      if (!current) return [false, allDiagnostics] as const;
      const requestId = typeof params["requestId"] === "string" ? params["requestId"] : null;
      const next = (() => {
        if (method === "Runtime.consoleAPICalled") {
          const args = Array.isArray(params["args"]) ? params["args"] : [];
          const text = args
            .map((arg) => {
              if (typeof arg !== "object" || arg === null) return String(arg);
              const value = arg as Record<string, unknown>;
              return String(value["value"] ?? value["description"] ?? "");
            })
            .join(" ");
          return {
            ...current,
            consoleEntries: pushBounded(current.consoleEntries, {
              level: boundDiagnosticString(
                typeof params["type"] === "string" ? params["type"] : "log",
                32,
              ),
              text: boundDiagnosticString(text, MAX_DIAGNOSTIC_TEXT_CHARS),
              timestamp,
              source: "console",
            }),
          };
        }
        if (method === "Runtime.exceptionThrown") {
          const details =
            typeof params["exceptionDetails"] === "object" && params["exceptionDetails"] !== null
              ? (params["exceptionDetails"] as Record<string, unknown>)
              : {};
          return {
            ...current,
            consoleEntries: pushBounded(current.consoleEntries, {
              level: "error",
              text: boundDiagnosticString(
                String(details["text"] ?? "Uncaught exception"),
                MAX_DIAGNOSTIC_TEXT_CHARS,
              ),
              timestamp,
              source: "exception",
            }),
          };
        }
        if (method === "Log.entryAdded") {
          const entry =
            typeof params["entry"] === "object" && params["entry"] !== null
              ? (params["entry"] as Record<string, unknown>)
              : {};
          return {
            ...current,
            consoleEntries: pushBounded(current.consoleEntries, {
              level: boundDiagnosticString(
                typeof entry["level"] === "string" ? entry["level"] : "info",
                32,
              ),
              text: boundDiagnosticString(String(entry["text"] ?? ""), MAX_DIAGNOSTIC_TEXT_CHARS),
              timestamp,
              source: boundDiagnosticString(
                typeof entry["source"] === "string" ? entry["source"] : "log",
                MAX_DIAGNOSTIC_SOURCE_CHARS,
              ),
            }),
          };
        }
        if (method === "Network.requestWillBeSent" && requestId) {
          const request =
            typeof params["request"] === "object" && params["request"] !== null
              ? (params["request"] as Record<string, unknown>)
              : {};
          return {
            ...current,
            requests: replaceMap(current.requests, (copy) => {
              copy.set(requestId, {
                url: boundDiagnosticString(String(request["url"] ?? ""), MAX_DIAGNOSTIC_URL_CHARS),
                method: boundDiagnosticString(String(request["method"] ?? "GET"), 32),
              });
            }),
          };
        }
        if (method === "Network.responseReceived" && requestId) {
          const request = current.requests.get(requestId);
          const response =
            typeof params["response"] === "object" && params["response"] !== null
              ? (params["response"] as Record<string, unknown>)
              : {};
          const status = typeof response["status"] === "number" ? response["status"] : null;
          const classification =
            status === null ? null : classifyPreviewNetworkResponse(status, response["headers"]);
          const isInteractive =
            isInteractiveCdpResourceType(params["type"]) &&
            request !== undefined &&
            /^https?:/i.test(request.url);
          if (!request || status === null || (!classification?.record && !isInteractive)) {
            return current;
          }
          const networkEntry: PreviewAutomationNetworkEntry = {
            ...request,
            status,
            failed: classification?.failed ?? false,
            ...(classification?.cfMitigated ? { cfMitigated: true } : {}),
            timestamp,
          };
          return {
            ...current,
            networkEntries: classification?.record
              ? pushBounded(current.networkEntries, networkEntry)
              : current.networkEntries,
            liveNetworkEntries: pushBounded(current.liveNetworkEntries, networkEntry),
          };
        }
        if (method === "Network.loadingFailed" && requestId) {
          const request = current.requests.get(requestId);
          const failedEntry: PreviewAutomationNetworkEntry | null = request
            ? {
                ...request,
                status: null,
                failed: true,
                errorText: boundDiagnosticString(
                  String(params["errorText"] ?? "Network request failed"),
                  MAX_DIAGNOSTIC_ERROR_CHARS,
                ),
                timestamp,
              }
            : null;
          return {
            ...current,
            requests: replaceMap(current.requests, (copy) => {
              copy.delete(requestId);
            }),
            networkEntries: failedEntry
              ? pushBounded(current.networkEntries, failedEntry)
              : current.networkEntries,
            liveNetworkEntries: failedEntry
              ? pushBounded(current.liveNetworkEntries, failedEntry)
              : current.liveNetworkEntries,
          };
        }
        if (method === "Network.loadingFinished" && requestId) {
          return {
            ...current,
            requests: replaceMap(current.requests, (copy) => {
              copy.delete(requestId);
            }),
          };
        }
        return current;
      })();
      const changed =
        next.consoleEntries !== current.consoleEntries ||
        next.liveNetworkEntries !== current.liveNetworkEntries;
      return [
        changed,
        replaceMap(allDiagnostics, (copy) => {
          copy.set(webContentsId, next);
        }),
      ] as const;
    });
    if (updatedVisibleDiagnostics) {
      const tabId = yield* mainTabIdForWebContents(webContentsId);
      if (tabId) yield* scheduleTabDiagnosticsPublish(tabId, webContentsId);
    }
  });

  const clearWebContentsDiagnostics = (webContentsId: number) =>
    Ref.update(diagnosticsRef, (diagnostics) =>
      replaceMap(diagnostics, (copy) => {
        copy.delete(webContentsId);
      }),
    );

  return {
    DIAGNOSTICS_PUBLISH_INTERVAL_MS,
    cancelTabDiagnosticsPublish,
    pushBounded,
    publishTabDiagnosticsNow,
    scheduleTabDiagnosticsPublish,
    appendLiveConsoleEntry,
    captureDiagnosticMessage,
    clearWebContentsDiagnostics,
    dispose: () => {
      unsubscribeNetworkEvent?.();
    },
  };
}

export type PreviewControlDiagnostics = ReturnType<typeof makePreviewControlDiagnostics>;
