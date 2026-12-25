import { PreviewManager } from "../preview/Manager.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  PREVIEW_AUTOMATION_OPERATIONS,
  PreviewAutomationClientDisconnectedError,
  PreviewAutomationForeignAgentTabError,
  PreviewAutomationHumanVerificationRequiredError,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationMalformedResponseError,
  PreviewAutomationNoAvailableHostError,
  PreviewAutomationTargetNotEditableError,
  PreviewAutomationUserInControlError,
  PREVIEW_USER_CONTROL_WAIT_MS,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type DesktopHostTelemetrySnapshot,
  type DesktopMainWindowStatus,
  type PreviewAutomationHost,
  type PreviewAutomationRequest,
  type PreviewAutomationStreamEvent,
  type PreviewCredentialVaultError,
  type PreviewCredentialVaultRequest,
  type PreviewEvent,
} from "@t3tools/contracts";
import { previewForeignAgentTabErrorMessage } from "@t3tools/shared/previewAutomation";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";

/**
 * Thread shells the broker sees when resolving a side chat to its parent.
 * Empty by default, so every existing case resolves to its own thread.
 */
const threadShells = new Map<
  string,
  { readonly isSideChat?: boolean; readonly sideChatParentThreadId?: string }
>();

const projectionsStub = ProjectionSnapshotQuery.of({
  getThreadShellById: (threadId: string) => {
    const shell = threadShells.get(threadId);
    return Effect.succeed(
      shell === undefined ? Option.none() : Option.some({ id: threadId, ...shell }),
    );
  },
} as never);

const activityReports: Array<{ threadId: string; tabId: string; interacted: boolean }> = [];
/** Every report the broker made as the person (remote viewers), with its control fields. */
const personReports: Array<Record<string, unknown>> = [];
/** Agent calls the broker recorded: `take` is a page action claiming the tab. */
const agentClaims: Array<{ threadId: string; tabId: string; take: boolean }> = [];
/** Tabs the person holds in the stub, with the hold's end. */
const heldByUser = new Map<string, string | undefined>();
/** What the stub's `list` returns, for status stamping and the wait for a held tab. */
let listedSessions: ReadonlyArray<Record<string, unknown>> = [];
/** Completed when the stub's `list` is next read, so a test knows a wait has begun. */
let listRead: Deferred.Deferred<void> | undefined;
/** What the desktop app last told the server about its window. */
let desktopTelemetry = Option.none<DesktopHostTelemetrySnapshot>();
const makeBrokerWithEvents = (previewEvents: PubSub.PubSub<PreviewEvent>) =>
  PreviewAutomationBroker.make.pipe(
    Effect.provide(
      DesktopTelemetryReceiver.layerTest({ latest: Effect.sync(() => desktopTelemetry) }),
    ),
    Effect.provideService(
      PreviewManager,
      PreviewManager.of({
        reportActivity: (input: {
          threadId: string;
          tabId: string;
          interacted: boolean;
          pageInput?: boolean;
          requestControl?: string;
        }) =>
          Effect.sync(() => {
            const { pageInput: _pageInput, requestControl, ...activity } = input;
            activityReports.push(activity);
            personReports.push(input);
            if (requestControl === "user") heldByUser.set(input.tabId, "2026-11-18T00:00:30.000Z");
          }),
        noteAgentActivity: (input: { threadId: string; tabId: string; take: boolean }) =>
          Effect.sync(() => {
            agentClaims.push(input);
            activityReports.push({
              threadId: input.threadId,
              tabId: input.tabId,
              interacted: true,
            });
            return input.take && heldByUser.has(input.tabId)
              ? { refused: true, userControlUntil: heldByUser.get(input.tabId) }
              : { refused: false };
          }),
        list: () =>
          Effect.gen(function* () {
            if (listRead !== undefined) yield* Deferred.succeed(listRead, undefined);
            return { sessions: listedSessions, serverEpoch: "epoch", revision: 0 };
          }),
        subscribeEvents: PubSub.subscribe(previewEvents),
      } as never),
    ),
    Effect.provide(NodeServices.layer),
    Effect.provideService(ProjectionSnapshotQuery, projectionsStub),
  );

const makeBroker = PubSub.unbounded<PreviewEvent>().pipe(Effect.flatMap(makeBrokerWithEvents));

const scope = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
  providerSessionId: "provider-session-1",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};

const makeHost = (overrides: Partial<PreviewAutomationHost> = {}): PreviewAutomationHost => ({
  clientId: "client-1",
  environmentId: scope.environmentId,
  ...overrides,
});

type RoutedRequest = PreviewAutomationRequest & {
  readonly connectionId: PreviewAutomationStreamEvent["connectionId"];
};

const requestsFrom = (
  events: Stream.Stream<PreviewAutomationStreamEvent>,
  onConnected: (connectionId: PreviewAutomationStreamEvent["connectionId"]) => void = () => {},
): Stream.Stream<RoutedRequest> =>
  events.pipe(
    Stream.filterMap((event) => {
      if (event.type === "connected") {
        onConnected(event.connectionId);
        return Result.failVoid;
      }
      if (event.type !== "request") return Result.failVoid;
      return Result.succeed({ ...event.request, connectionId: event.connectionId });
    }),
  );

type RoutedVaultRequest = PreviewCredentialVaultRequest & {
  readonly connectionId: PreviewAutomationStreamEvent["connectionId"];
};

const vaultRequestsFrom = (
  events: Stream.Stream<PreviewAutomationStreamEvent>,
): Stream.Stream<RoutedVaultRequest> =>
  events.pipe(
    Stream.filterMap((event) =>
      event.type === "credentialVault"
        ? Result.succeed({ ...event.request, connectionId: event.connectionId })
        : Result.failVoid,
    ),
  );

it.effect("gives focus-taking input time for the user on top of its own timeout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const seen: RoutedRequest[] = [];
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) => {
        seen.push(request);
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: {},
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const before = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      yield* broker.invoke<void>({ scope, operation: "click", input: {}, timeoutMs: 15_000 });
      yield* broker.invoke<void>({ scope, operation: "waitFor", input: {}, timeoutMs: 15_000 });
      yield* broker.invoke<void>({ scope, operation: "type", input: {}, timeoutMs: 45_000 });

      const [click, waitFor, type] = seen;
      // The caller's number is what errors report; the deadline is what the
      // desktop enforces, and only the click got the grace.
      expect(click?.timeoutMs).toBe(15_000);
      // The grace is now large enough that a user-input operation gets the
      // whole budget: a person's typing pause must never be what ends the
      // call, and the leftover seconds bought nothing.
      expect((click?.expiresAt ?? 0) - before).toBeGreaterThanOrEqual(
        PreviewAutomationBroker.PREVIEW_REQUEST_BUDGET_MS - 50,
      );
      expect(waitFor?.timeoutMs).toBe(15_000);
      expect((waitFor?.expiresAt ?? 0) - before).toBeLessThan(15_000 + 1_000);
      // The grace never pushes a request past the MCP client's own limit.
      expect((type?.expiresAt ?? 0) - before).toBeLessThanOrEqual(
        PreviewAutomationBroker.PREVIEW_REQUEST_BUDGET_MS + 50,
      );
      expect(PreviewAutomationBroker.previewRequestDeadlineMs("press", 15_000)).toBe(50_000);
      expect(PreviewAutomationBroker.previewRequestDeadlineMs("drag", 40_000)).toBe(50_000);
      expect(PreviewAutomationBroker.previewRequestDeadlineMs("evaluate", 15_000)).toBe(15_000);
      // A caller who asked for more than the budget still gets what they asked for.
      expect(PreviewAutomationBroker.previewRequestDeadlineMs("waitFor", 55_000)).toBe(55_000);
    }),
  ),
);

it.effect("atomically registers a connected host and correlates its response", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) =>
        broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: { available: true },
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const result = yield* broker.invoke<{ available: boolean }>({
        scope,
        operation: "open",
        input: {},
      });

      expect(result).toEqual({ available: true });
    }),
  ),
);

it.effect("targets multiple tabs explicitly while retaining a default tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const appTabId = PreviewTabId.make("tab-web-app");
      const simulatorTabId = PreviewTabId.make("tab-ios-simulator");
      const openedTabIds = [appTabId, simulatorTabId];
      let openIndex = 0;
      const routedRequests: RoutedRequest[] = [];
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) => {
        routedRequests.push(request);
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result:
            request.operation === "open"
              ? { available: true, tabId: openedTabIds[openIndex++] }
              : { url: "http://localhost:3200" },
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* broker.invoke({ scope, operation: "open", input: { reuseExistingTab: false } });
      yield* broker.invoke({ scope, operation: "open", input: { reuseExistingTab: false } });
      yield* broker.invoke({ scope, operation: "snapshot", input: {} });
      yield* broker.invoke({ scope, operation: "snapshot", input: {}, tabId: appTabId });
      yield* broker.invoke({ scope, operation: "snapshot", input: {} });

      expect(routedRequests).toHaveLength(5);
      expect(routedRequests[0]?.tabId).toBeUndefined();
      expect(routedRequests[1]?.tabId).toBe(appTabId);
      expect(routedRequests[2]?.tabId).toBe(simulatorTabId);
      expect(routedRequests[2]?.tabIdExplicit).toBe(false);
      expect(routedRequests[3]?.tabId).toBe(appTabId);
      expect(routedRequests[3]?.tabIdExplicit).toBe(true);
      expect(routedRequests[4]?.tabId).toBe(appTabId);
    }),
  ),
);

it.effect("moves the provider session onto the surviving tab after an exact close", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const createdTabId = PreviewTabId.make("tab-created");
      const blankTabId = PreviewTabId.make("tab-blank");
      const routedRequests: RoutedRequest[] = [];
      const requests = requestsFrom(
        yield* broker.connect(makeHost({ supportedOperations: PREVIEW_AUTOMATION_OPERATIONS })),
      );
      yield* Stream.runForEach(requests, (request) => {
        routedRequests.push(request);
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result:
            request.operation === "open"
              ? { outcome: "created", tabId: createdTabId }
              : request.operation === "close"
                ? {
                    closedTabId: createdTabId,
                    tabId: blankTabId,
                    replacementCreated: true,
                    message: "Closed the created tab and retained a blank replacement.",
                  }
                : { url: null },
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* broker.invoke({ scope, operation: "open", input: {} });
      yield* broker.invoke({
        scope,
        operation: "close",
        input: {},
        tabId: createdTabId,
      });
      yield* broker.invoke({ scope, operation: "status", input: {} });

      expect(routedRequests.map((request) => request.operation)).toEqual([
        "open",
        "close",
        "status",
      ]);
      expect(routedRequests[1]?.tabId).toBe(createdTabId);
      expect(routedRequests[1]?.tabIdExplicit).toBe(true);
      expect(routedRequests[2]?.tabId).toBe(blankTabId);
      expect(routedRequests[2]?.tabIdExplicit).toBe(false);
    }),
  ),
);

it.effect("keeps the assigned tab when an explicit non-current tab closes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const assignedTabId = PreviewTabId.make("tab-assigned");
      const closingTabId = PreviewTabId.make("tab-old-cleanup");
      const userActiveTabId = PreviewTabId.make("tab-user-active");
      const routedRequests: RoutedRequest[] = [];
      const requests = requestsFrom(
        yield* broker.connect(makeHost({ supportedOperations: PREVIEW_AUTOMATION_OPERATIONS })),
      );
      yield* Stream.runForEach(requests, (request) => {
        routedRequests.push(request);
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result:
            request.operation === "open"
              ? { outcome: "created", tabId: assignedTabId }
              : request.operation === "close"
                ? {
                    closedTabId: closingTabId,
                    tabId: userActiveTabId,
                    replacementCreated: false,
                    message: "Closed an older non-current tab.",
                  }
                : { url: "https://example.com" },
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* broker.invoke({ scope, operation: "open", input: {} });
      yield* broker.invoke({ scope, operation: "close", input: {}, tabId: closingTabId });
      yield* broker.invoke({ scope, operation: "status", input: {} });

      expect(routedRequests.at(-1)?.tabId).toBe(assignedTabId);
      expect(routedRequests.at(-1)?.tabIdExplicit).toBe(false);
    }),
  ),
);

it.effect("does not let an older response replace a newer explicit tab target", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const olderTabId = PreviewTabId.make("tab-older-request");
      const newerTabId = PreviewTabId.make("tab-newer-request");
      const releaseOlderResponse = yield* Deferred.make<void>();
      const routedRequests: RoutedRequest[] = [];
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) => {
        routedRequests.push(request);
        const response = Effect.gen(function* () {
          if (request.tabId === olderTabId) {
            yield* Deferred.await(releaseOlderResponse);
          }
          yield* broker.respond({
            clientId: "client-1",
            connectionId: request.connectionId,
            requestId: request.requestId,
            ok: true,
            result: { url: "http://localhost:3200" },
          });
          if (request.tabId === newerTabId) {
            yield* Deferred.succeed(releaseOlderResponse, undefined);
          }
        });
        return response.pipe(Effect.forkScoped, Effect.asVoid);
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const older = yield* broker
        .invoke({ scope, operation: "snapshot", input: {}, tabId: olderTabId })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      const newer = yield* broker
        .invoke({ scope, operation: "snapshot", input: {}, tabId: newerTabId })
        .pipe(Effect.forkScoped);
      yield* Fiber.join(newer);
      yield* Fiber.join(older);
      yield* broker.invoke({ scope, operation: "snapshot", input: {} });

      expect(routedRequests.at(-1)?.tabId).toBe(newerTabId);
    }),
  ),
);

it.effect("tracks the tab returned by a targeted recording stop", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const browsingTabId = PreviewTabId.make("tab-session-b");
      const recordingTabId = PreviewTabId.make("tab-session-a-recording");
      const routedRequests: RoutedRequest[] = [];
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) => {
        routedRequests.push(request);
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result:
            request.operation === "open"
              ? { available: true, tabId: browsingTabId }
              : request.operation === "recordingStop"
                ? { id: "recording-1", tabId: recordingTabId }
                : { url: "http://localhost:3200" },
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* broker.invoke({ scope, operation: "open", input: {} });
      yield* broker.invoke({ scope, operation: "recordingStop", input: {} });
      yield* broker.invoke({ scope, operation: "snapshot", input: {} });

      expect(routedRequests.at(-1)?.tabId).toBe(recordingTabId);
    }),
  ),
);

it.effect("does not let a no-tab response suppress an earlier tab decision", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const initialTabId = PreviewTabId.make("tab-initial");
      const openedTabId = PreviewTabId.make("tab-opened-late");
      const releaseOpenResponse = yield* Deferred.make<void>();
      const routedRequests: RoutedRequest[] = [];
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) => {
        routedRequests.push(request);
        const marker =
          typeof request.input === "object" && request.input !== null && "marker" in request.input
            ? request.input.marker
            : undefined;
        const response = Effect.gen(function* () {
          if (marker === "older") {
            yield* Deferred.await(releaseOpenResponse);
          }
          yield* broker.respond({
            clientId: "client-1",
            connectionId: request.connectionId,
            requestId: request.requestId,
            ok: true,
            result:
              request.operation === "open"
                ? { available: true, tabId: marker === "older" ? openedTabId : initialTabId }
                : { url: "http://localhost:3200" },
          });
          if (marker === "newer") {
            yield* Deferred.succeed(releaseOpenResponse, undefined);
          }
        });
        return response.pipe(Effect.forkScoped, Effect.asVoid);
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* broker.invoke({ scope, operation: "open", input: {} });
      const older = yield* broker
        .invoke({
          scope,
          operation: "open",
          input: { marker: "older", reuseExistingTab: false },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      const newer = yield* broker
        .invoke({ scope, operation: "snapshot", input: { marker: "newer" } })
        .pipe(Effect.forkScoped);
      yield* Fiber.join(newer);
      yield* Fiber.join(older);
      yield* broker.invoke({ scope, operation: "snapshot", input: {} });

      expect(routedRequests.at(-1)?.tabId).toBe(openedTabId);
    }),
  ),
);

it.effect("announces a live replacement stream before delivering requests", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const events = yield* broker.connect(makeHost());
      const receivedTypes: PreviewAutomationStreamEvent["type"][] = [];
      const consumer = yield* events.pipe(
        Stream.take(2),
        Stream.runForEach((event) => {
          receivedTypes.push(event.type);
          return event.type !== "request"
            ? Effect.void
            : broker.respond({
                clientId: "client-1",
                connectionId: event.connectionId,
                requestId: event.request.requestId,
                ok: true,
                result: "ready",
              });
        }),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;

      const result = yield* broker.invoke<string>({ scope, operation: "status", input: {} });
      yield* Fiber.join(consumer);

      expect(receivedTypes).toEqual(["connected", "request"]);
      expect(result).toBe("ready");
    }),
  ),
);

it.effect("preserves bounded request and remote selector diagnostics", () => {
  const locator = "role=button[name='request-secret']";
  const remoteMessage = "Unexpected token near remote-secret.";
  const remoteError = {
    _tag: "PreviewAutomationInvalidSelectorError",
    message: remoteMessage,
    detail: { selector: "role=button[name='remote-secret']" },
  } as const;

  return Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) =>
        broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: false,
          error: remoteError,
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const error = yield* broker
        .invoke<void>({
          scope,
          operation: "click",
          input: { locator },
          tabId: PreviewTabId.make("tab-1"),
          timeoutMs: 1_234,
        })
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(PreviewAutomationInvalidSelectorError);
      expect(error).toMatchObject({
        operation: "click",
        environmentId: scope.environmentId,
        threadId: scope.threadId,
        providerSessionId: scope.providerSessionId,
        providerInstanceId: scope.providerInstanceId,
        clientId: "client-1",
        requestId: "preview-0",
        tabId: "tab-1",
        timeoutMs: 1_234,
        selectorKind: "locator",
        selectorLength: locator.length,
        remoteTag: "PreviewAutomationInvalidSelectorError",
        remoteMessageLength: remoteMessage.length,
        remoteDetailKind: "object",
      });
      expect(error.message).toBe(
        `Preview automation click received an invalid locator (${locator.length} characters).`,
      );
      expect(error.message).not.toContain("secret");
      expect(error.cause).toBe(remoteError);
      expect("selector" in error).toBe(false);
      expect("remoteMessage" in error).toBe(false);
      expect("remoteDetail" in error).toBe(false);
    }),
  );
});

it.effect("classifies a remote non-editable target without collapsing it to execution", () => {
  const remoteError = {
    _tag: "PreviewAutomationTargetNotEditableError",
    message: "remote target details",
    detail: { selectorKind: "focused-element" },
  } as const;

  return Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) =>
        broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: false,
          error: remoteError,
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const error = yield* broker
        .invoke<void>({
          scope,
          operation: "type",
          input: { text: "hello" },
          tabId: PreviewTabId.make("tab-1"),
        })
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(PreviewAutomationTargetNotEditableError);
      expect(error).toMatchObject({
        operation: "type",
        tabId: "tab-1",
        selectorKind: "focused-element",
        remoteTag: "PreviewAutomationTargetNotEditableError",
      });
      expect(error.message).toBe("Preview automation type requires an editable focused element.");
    }),
  );
});

it.effect("rejects another thread's tab with an instruction to use this thread's tabs", () => {
  const foreignTabId = PreviewTabId.make("tab_70d23993-1e1d-4caf-b190-0265822665c4");
  const remoteMessage = previewForeignAgentTabErrorMessage(foreignTabId, "snapshot");
  const remoteError = {
    _tag: "PreviewAutomationForeignAgentTabError",
    message: remoteMessage,
    detail: { tabId: foreignTabId },
  } as const;

  return Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) =>
        broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: false,
          error: remoteError,
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const error = yield* broker
        .invoke<void>({
          scope,
          operation: "snapshot",
          input: {},
          tabId: foreignTabId,
        })
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(PreviewAutomationForeignAgentTabError);
      expect(error.message).toBe(remoteMessage);
      expect(error.message).toContain("belongs to another thread");
      expect(error.message).toContain(
        "Use only tabs listed by preview_status for the current thread",
      );
      expect(error).toMatchObject({
        operation: "snapshot",
        tabId: foreignTabId,
        remoteTag: "PreviewAutomationForeignAgentTabError",
      });
    }),
  );
});

it.effect("preserves a remote human-verification gate", () => {
  const verification = {
    state: "human_verification_required" as const,
    kind: "bot-detection" as const,
    code: "600010",
    detectedAt: "2026-08-26T12:00:00.000Z",
    url: "https://suno.com/create",
    retryCount: 0,
    retryAvailable: false,
    message: "Automation is paused for this tab.",
    compatibilityCheckUrl: "https://debug.challenges.cloudflare.com/" as const,
    feedbackUrl:
      "https://developers.cloudflare.com/turnstile/troubleshooting/feedback-reports/" as const,
    diagnostic: {
      browserProduct: "Chrome",
      browserVersion: "140.0.0.0",
      browserUserAgent: "Mozilla/5.0 Chrome/140.0.0.0",
      embeddedBrowser: true,
      headedBrowser: true,
      automationAvailable: true,
      cdpAttached: true,
      viewportMode: null,
      colorSchemeOverride: null,
      userAgentOverride: null,
      canvasOverride: null,
      webglOverride: null,
      extensionsEnabled: null,
      proxyOrVpn: null,
      cfMitigated: null,
      responseStatusCode: null,
      challengesCloudflareReachable: null,
      rayId: null,
      qrIdentifier: null,
      systemClockIso: "2026-08-26T12:00:00.000Z",
      systemClockCorrect: null,
    },
  };
  const remoteError = {
    _tag: "PreviewAutomationHumanVerificationRequiredError",
    message: "remote challenge detail",
    detail: { verification },
  } as const;

  return Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) =>
        broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: false,
          error: remoteError,
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const error = yield* broker
        .invoke<void>({
          scope,
          operation: "click",
          input: { locator: "role=button[name='Continue']" },
          tabId: PreviewTabId.make("tab-1"),
        })
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(PreviewAutomationHumanVerificationRequiredError);
      expect(error).toMatchObject({
        operation: "click",
        tabId: "tab-1",
        verification,
      });
    }),
  );
});

it.effect("distinguishes malformed remote failures", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) =>
        broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: false,
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const error = yield* broker
        .invoke<void>({ scope, operation: "status", input: {}, timeoutMs: 2_000 })
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(PreviewAutomationMalformedResponseError);
      expect(error).toMatchObject({
        operation: "status",
        environmentId: scope.environmentId,
        threadId: scope.threadId,
        providerSessionId: scope.providerSessionId,
        providerInstanceId: scope.providerInstanceId,
        clientId: "client-1",
        requestId: "preview-0",
        timeoutMs: 2_000,
      });
    }),
  ),
);

it.effect("rejects calls when no connected host exists", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const error = yield* broker
      .invoke<void>({ scope, operation: "status", input: {} })
      .pipe(Effect.flip);

    expect(error).toBeInstanceOf(PreviewAutomationNoAvailableHostError);
    expect(error).toMatchObject({
      operation: "status",
      environmentId: scope.environmentId,
      threadId: scope.threadId,
      providerSessionId: scope.providerSessionId,
      providerInstanceId: scope.providerInstanceId,
    });
  }),
);

it.effect("does not create host state from focus updates without a live stream", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    yield* broker.focusHost({
      clientId: "client-1",
      environmentId: scope.environmentId,
      connectionId: "connection-missing",
      focused: true,
    });

    const error = yield* broker
      .invoke<void>({ scope, operation: "status", input: {} })
      .pipe(Effect.flip);
    expect(error).toBeInstanceOf(PreviewAutomationNoAvailableHostError);
  }),
);

it.effect("removes host availability when the authoritative request stream disconnects", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      const beforeAcquisition = yield* broker
        .invoke<void>({ scope, operation: "status", input: {} })
        .pipe(Effect.flip);
      expect(beforeAcquisition).toBeInstanceOf(PreviewAutomationNoAvailableHostError);

      const consumer = yield* Stream.runDrain(requests).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(consumer);

      const error = yield* broker
        .invoke<void>({ scope, operation: "status", input: {} })
        .pipe(Effect.flip);
      expect(error).toBeInstanceOf(PreviewAutomationNoAvailableHostError);
    }),
  ),
);

it.effect("routes requests for background threads through an environment-level host", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const backgroundThreadId = ThreadId.make("thread-background");
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      let routedThreadId: string | undefined;
      yield* Stream.runForEach(requests, (request) => {
        routedThreadId = request.threadId;
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "background",
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const result = yield* broker.invoke<string>({
        scope: {
          ...scope,
          threadId: backgroundThreadId,
          providerSessionId: "provider-session-background",
        },
        operation: "status",
        input: {},
      });

      expect(result).toBe("background");
      expect(routedThreadId).toBe(backgroundThreadId);
    }),
  ),
);

it.effect("routes a side chat's preview request to its parent thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread-parent");
      const sideChatThreadId = ThreadId.make("thread-side-chat");
      threadShells.set(sideChatThreadId, {
        isSideChat: true,
        sideChatParentThreadId: parentThreadId,
      });
      threadShells.set(parentThreadId, {});
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      let routedThreadId: string | undefined;
      yield* Stream.runForEach(requests, (request) => {
        routedThreadId = request.threadId;
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "side-chat",
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const result = yield* broker.invoke<string>({
        scope: { ...scope, threadId: sideChatThreadId },
        operation: "status",
        input: {},
      });

      expect(result).toBe("side-chat");
      // The tab opens in the parent's strip, where the user can see it.
      expect(routedThreadId).toBe(parentThreadId);
      threadShells.clear();
    }),
  ),
);

// Promotion clears the isSideChat edge, which is what disconnects a promoted
// chat from the family. It must get its own browser back.
it.effect("keeps a promoted side chat on its own thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const promotedThreadId = ThreadId.make("thread-promoted");
      threadShells.set(promotedThreadId, {
        isSideChat: false,
        sideChatParentThreadId: ThreadId.make("thread-former-parent"),
      });
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      let routedThreadId: string | undefined;
      yield* Stream.runForEach(requests, (request) => {
        routedThreadId = request.threadId;
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "promoted",
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* broker.invoke<string>({
        scope: { ...scope, threadId: promotedThreadId },
        operation: "status",
        input: {},
      });

      expect(routedThreadId).toBe(promotedThreadId);
      threadShells.clear();
    }),
  ),
);

// An orphaned side chat has nowhere to borrow from.
it.effect("falls back to itself when the parent no longer exists", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const orphanThreadId = ThreadId.make("thread-orphan");
      threadShells.set(orphanThreadId, {
        isSideChat: true,
        sideChatParentThreadId: ThreadId.make("thread-deleted-parent"),
      });
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      let routedThreadId: string | undefined;
      yield* Stream.runForEach(requests, (request) => {
        routedThreadId = request.threadId;
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "orphan",
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* broker.invoke<string>({
        scope: { ...scope, threadId: orphanThreadId },
        operation: "status",
        input: {},
      });

      expect(routedThreadId).toBe(orphanThreadId);
      threadShells.clear();
    }),
  ),
);

it.effect("never routes a provider session to a host from another environment", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const matchingRequests = requestsFrom(
        yield* broker.connect(makeHost({ clientId: "client-matching" })),
      );
      const foreignRequests = requestsFrom(
        yield* broker.connect(
          makeHost({
            clientId: "client-foreign",
            environmentId: EnvironmentId.make("environment-foreign"),
          }),
        ),
      );
      yield* Stream.runForEach(matchingRequests, (request) =>
        broker.respond({
          clientId: "client-matching",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "matching",
        }),
      ).pipe(Effect.forkScoped);
      yield* Stream.runForEach(foreignRequests, (request) =>
        broker.respond({
          clientId: "client-foreign",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "foreign",
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe(
        "matching",
      );
    }),
  ),
);

it.effect("pins a thread to its initial host across provider-session changes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      let firstConnectionId = "";
      let secondConnectionId = "";
      const firstRequests = requestsFrom(
        yield* broker.connect(makeHost({ clientId: "client-first" })),
        (connectionId) => {
          firstConnectionId = connectionId;
        },
      );
      const secondRequests = requestsFrom(
        yield* broker.connect(makeHost({ clientId: "client-second" })),
        (connectionId) => {
          secondConnectionId = connectionId;
        },
      );
      yield* Stream.runForEach(firstRequests, (request) =>
        broker.respond({
          clientId: "client-first",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "first",
        }),
      ).pipe(Effect.forkScoped);
      yield* Stream.runForEach(secondRequests, (request) =>
        broker.respond({
          clientId: "client-second",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "second",
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      // A focus report for a connection the host no longer has is ignored, so
      // it must not decide where this thread lands.
      yield* broker.focusHost({
        clientId: "client-second",
        environmentId: scope.environmentId,
        connectionId: "connection-stale",
        focused: true,
      });
      yield* broker.focusHost({
        clientId: "client-first",
        environmentId: scope.environmentId,
        connectionId: firstConnectionId,
        focused: true,
      });
      // The thread's first request establishes its host.
      expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe("first");

      // Host ownership belongs to the thread, not to the provider session that
      // happened to issue the first request: switching Claude/Grok/etc. inside
      // the thread keeps every later request on the same desktop runtime even
      // after the user's focus moves to another host.
      yield* broker.focusHost({
        clientId: "client-second",
        environmentId: scope.environmentId,
        connectionId: secondConnectionId,
        focused: true,
      });
      expect(
        yield* broker.invoke<string>({
          scope: { ...scope, providerSessionId: "provider-session-after-switch" },
          operation: "status",
          input: {},
        }),
      ).toBe("first");
      expect(
        yield* broker.invoke<string>({
          scope: {
            ...scope,
            providerSessionId: "provider-session-after-second-switch",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          },
          operation: "status",
          input: {},
        }),
      ).toBe("first");

      // A different thread is pinned independently and lands on the host the
      // user is focused on now.
      expect(
        yield* broker.invoke<string>({
          scope: {
            ...scope,
            threadId: ThreadId.make("thread-second-pinned"),
            providerSessionId: "provider-session-other-thread",
          },
          operation: "status",
          input: {},
        }),
      ).toBe("second");
      expect(
        yield* broker.invoke<string>({
          scope: {
            ...scope,
            threadId: ThreadId.make("thread-second-pinned"),
            providerSessionId: "provider-session-other-thread-switched",
          },
          operation: "status",
          input: {},
        }),
      ).toBe("second");
    }),
  ),
);

it.effect("does not route new operations to legacy hosts that did not advertise support", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const legacyEvents = yield* broker.connect(makeHost());
      yield* Stream.runDrain(legacyEvents).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const error = yield* broker
        .invoke<void>({ scope, operation: "resize", input: { mode: "fill" } })
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(PreviewAutomationNoAvailableHostError);
      expect(error).toMatchObject({ operation: "resize", environmentId: scope.environmentId });
    }),
  ),
);

it.effect("routes resize to a capable host instead of a newer legacy connection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const capableRequests = requestsFrom(
        yield* broker.connect(
          makeHost({ clientId: "client-capable", supportedOperations: ["resize"] }),
        ),
      );
      const legacyRequests = requestsFrom(
        yield* broker.connect(makeHost({ clientId: "client-legacy" })),
      );
      yield* Stream.runForEach(capableRequests, (request) =>
        broker.respond({
          clientId: "client-capable",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "capable",
        }),
      ).pipe(Effect.forkScoped);
      yield* Stream.runForEach(legacyRequests, (request) =>
        broker.respond({
          clientId: "client-legacy",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "legacy",
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      expect(
        yield* broker.invoke<string>({ scope, operation: "resize", input: { mode: "fill" } }),
      ).toBe("capable");
    }),
  ),
);

it.effect("does not move a live legacy assignment to another runtime for resize", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const legacyRequests = requestsFrom(
        yield* broker.connect(makeHost({ clientId: "client-legacy" })),
      );
      yield* Stream.runForEach(legacyRequests, (request) =>
        broker.respond({
          clientId: "client-legacy",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "legacy",
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe(
        "legacy",
      );

      const capableRequests = requestsFrom(
        yield* broker.connect(
          makeHost({ clientId: "client-capable", supportedOperations: ["resize"] }),
        ),
      );
      yield* Stream.runForEach(capableRequests, (request) =>
        broker.respond({
          clientId: "client-capable",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "capable",
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const error = yield* broker
        .invoke<void>({ scope, operation: "resize", input: { mode: "fill" } })
        .pipe(Effect.flip);
      expect(error).toBeInstanceOf(PreviewAutomationNoAvailableHostError);
      expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe(
        "legacy",
      );
    }),
  ),
);

it.effect("ignores stale focus updates for a different environment", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      let firstConnectionId = "";
      const firstRequests = requestsFrom(
        yield* broker.connect(makeHost({ clientId: "client-first" })),
        (connectionId) => {
          firstConnectionId = connectionId;
        },
      );
      const secondRequests = requestsFrom(
        yield* broker.connect(makeHost({ clientId: "client-second" })),
      );
      yield* Stream.runForEach(firstRequests, (request) =>
        broker.respond({
          clientId: "client-first",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "first",
        }),
      ).pipe(Effect.forkScoped);
      yield* Stream.runForEach(secondRequests, (request) =>
        broker.respond({
          clientId: "client-second",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "second",
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* broker.focusHost({
        clientId: "client-first",
        environmentId: EnvironmentId.make("environment-stale"),
        connectionId: firstConnectionId,
        focused: true,
      });

      expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe(
        "second",
      );
    }),
  ),
);

it.effect("fails over a pinned provider session only after its host disconnects", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const firstTabId = PreviewTabId.make("tab-on-first-host");
      let firstConnectionId = "";
      let secondRoutedTabId: PreviewTabId | undefined;
      const firstRequests = requestsFrom(
        yield* broker.connect(makeHost({ clientId: "client-first" })),
        (connectionId) => {
          firstConnectionId = connectionId;
        },
      );
      const secondRequests = requestsFrom(
        yield* broker.connect(makeHost({ clientId: "client-second" })),
      );
      const firstConsumer = yield* Stream.runForEach(firstRequests, (request) =>
        broker.respond({
          clientId: "client-first",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: request.operation === "open" ? { host: "first", tabId: firstTabId } : "first",
        }),
      ).pipe(Effect.forkScoped);
      yield* Stream.runForEach(secondRequests, (request) => {
        secondRoutedTabId = request.tabId;
        return broker.respond({
          clientId: "client-second",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "second",
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* broker.focusHost({
        clientId: "client-first",
        environmentId: scope.environmentId,
        connectionId: firstConnectionId,
        focused: true,
      });
      expect(yield* broker.invoke({ scope, operation: "open", input: {} })).toEqual({
        host: "first",
        tabId: firstTabId,
      });

      yield* Fiber.interrupt(firstConsumer);
      yield* Effect.yieldNow;

      expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe(
        "second",
      );
      expect(secondRoutedTabId).toBeUndefined();
    }),
  ),
);

it.effect("lets the browser host resolve an active tab locally", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      let routedTabId: string | undefined;
      yield* Stream.runForEach(requests, (request) => {
        routedTabId = request.tabId;
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* broker.invoke<void>({ scope, operation: "click", input: { x: 10, y: 10 } });

      expect(routedTabId).toBeUndefined();
    }),
  ),
);

it.effect("keeps a replacement stream authoritative when the old stream finalizes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      let firstConnectionId = "";
      let replacementConnectionId = "";
      const firstRequests = requestsFrom(yield* broker.connect(makeHost()), (connectionId) => {
        firstConnectionId = connectionId;
      });
      yield* Stream.runDrain(firstRequests).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const replacementRequests = requestsFrom(
        yield* broker.connect(makeHost()),
        (connectionId) => {
          replacementConnectionId = connectionId;
        },
      );
      yield* Stream.runForEach(replacementRequests, (request) =>
        broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "replacement",
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      expect(replacementConnectionId).not.toBe(firstConnectionId);
      const result = yield* broker.invoke<string>({ scope, operation: "status", input: {} });
      expect(result).toBe("replacement");
    }),
  ),
);

it.effect("does not carry a tab id across a replacement automation stream", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const openedTabId = PreviewTabId.make("tab-first-webcontents");
      const firstRequests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(firstRequests, (request) =>
        broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result:
            request.operation === "open"
              ? { host: "first", tabId: openedTabId }
              : { host: "first" },
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      expect(yield* broker.invoke({ scope, operation: "open", input: {} })).toEqual({
        host: "first",
        tabId: openedTabId,
      });

      const routedRequests: RoutedRequest[] = [];
      const replacementRequests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(replacementRequests, (request) => {
        routedRequests.push(request);
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "replacement",
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe(
        "replacement",
      );
      expect(routedRequests.at(-1)?.tabId).toBeUndefined();
    }),
  ),
);

it.effect("fails requests assigned to the stream that is replaced", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runDrain(requests).pipe(Effect.forkScoped);
      const pending = yield* broker
        .invoke<void>({ scope, operation: "status", input: {} })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.yieldNow;

      const replacementRequests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runDrain(replacementRequests).pipe(Effect.forkScoped);

      const error = yield* Fiber.join(pending);
      expect(error).toBeInstanceOf(PreviewAutomationClientDisconnectedError);
      expect(error).toMatchObject({
        operation: "status",
        environmentId: scope.environmentId,
        threadId: scope.threadId,
        providerSessionId: scope.providerSessionId,
        providerInstanceId: scope.providerInstanceId,
        clientId: "client-1",
        requestId: "preview-0",
        timeoutMs: 15_000,
      });
    }),
  ),
);

it.effect("accepts responses only from the host that received the request", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) =>
        Effect.gen(function* () {
          yield* broker.respond({
            clientId: "client-foreign",
            connectionId: request.connectionId,
            requestId: request.requestId,
            ok: true,
            result: "foreign",
          });
          yield* broker.respond({
            clientId: "client-1",
            connectionId: "connection-stale",
            requestId: request.requestId,
            ok: true,
            result: "stale",
          });
          yield* broker.respond({
            clientId: "client-1",
            connectionId: request.connectionId,
            requestId: request.requestId,
            ok: true,
            result: "owner",
          });
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const result = yield* broker.invoke<string>({ scope, operation: "status", input: {} });
      expect(result).toBe("owner");
    }),
  ),
);

it.effect("routes to the host on the environment's own machine over a focused remote viewer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      let remoteConnectionId = "";
      const localRequests = requestsFrom(
        yield* broker.connect(makeHost({ clientId: "client-local", environmentLocal: true })),
      );
      const remoteRequests = requestsFrom(
        yield* broker.connect(makeHost({ clientId: "client-remote" })),
        (connectionId) => {
          remoteConnectionId = connectionId;
        },
      );
      yield* Stream.runForEach(localRequests, (request) =>
        broker.respond({
          clientId: "client-local",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "local",
        }),
      ).pipe(Effect.forkScoped);
      yield* Stream.runForEach(remoteRequests, (request) =>
        broker.respond({
          clientId: "client-remote",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "remote",
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      // The remote viewer is the screen the user is actually looking at, and it
      // connected last, so both of the old tie-breaks favour it. It still must
      // not host the guest: its browser profile is on the wrong machine.
      yield* broker.focusHost({
        clientId: "client-remote",
        environmentId: scope.environmentId,
        connectionId: remoteConnectionId,
        focused: true,
      });

      expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe("local");
    }),
  ),
);

it.effect("still falls back to a remote host when the environment's machine has none", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const remoteRequests = requestsFrom(
        yield* broker.connect(makeHost({ clientId: "client-remote" })),
      );
      yield* Stream.runForEach(remoteRequests, (request) =>
        broker.respond({
          clientId: "client-remote",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result: "remote",
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe(
        "remote",
      );
    }),
  ),
);

// A parent chat and its side chat share one browser on purpose. They used to
// share the implicit "current tab" too, so each call without an explicit tabId
// silently retargeted whatever the other one last touched.
it.effect("gives a parent and its side chat their own current tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread-tab-parent");
      const sideChatThreadId = ThreadId.make("thread-tab-side");
      threadShells.set(sideChatThreadId, {
        isSideChat: true,
        sideChatParentThreadId: parentThreadId,
      });
      threadShells.set(parentThreadId, {});
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      const seen: Array<PreviewAutomationRequest> = [];
      yield* Stream.runForEach(requests, (request) => {
        seen.push(request);
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          // Echo whichever tab the caller asked for; open mints a new one.
          result: { tabId: request.tabId ?? (seen.length === 1 ? "tab-parent" : "tab-side") },
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* broker.invoke<unknown>({
        scope: { ...scope, threadId: parentThreadId },
        operation: "open",
        input: {},
      });
      yield* broker.invoke<unknown>({
        scope: { ...scope, threadId: sideChatThreadId },
        operation: "open",
        input: {},
      });
      // Neither names a tab: each must land on its own, not the other's.
      yield* broker.invoke<unknown>({
        scope: { ...scope, threadId: parentThreadId },
        operation: "click",
        input: {},
      });
      yield* broker.invoke<unknown>({
        scope: { ...scope, threadId: sideChatThreadId },
        operation: "click",
        input: {},
      });

      expect(seen.map((request) => request.tabId)).toEqual([
        undefined,
        undefined,
        "tab-parent",
        "tab-side",
      ]);
      threadShells.clear();
    }),
  ),
);

it.effect("tells each caller which tabs a peer is holding", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread-held-parent");
      const sideChatThreadId = ThreadId.make("thread-held-side");
      threadShells.set(sideChatThreadId, {
        isSideChat: true,
        sideChatParentThreadId: parentThreadId,
      });
      threadShells.set(parentThreadId, {});
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      let opened = 0;
      yield* Stream.runForEach(requests, (request) => {
        const tabId = request.tabId ?? (++opened === 1 ? "tab-a" : "tab-b");
        return broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: true,
          result:
            request.operation === "status"
              ? {
                  tabId,
                  tabs: [
                    {
                      tabId: "tab-a",
                      url: null,
                      title: null,
                      loading: false,
                      visible: true,
                      active: true,
                      updatedAt: "t",
                    },
                    {
                      tabId: "tab-b",
                      url: null,
                      title: null,
                      loading: false,
                      visible: false,
                      active: false,
                      updatedAt: "t",
                    },
                  ],
                }
              : { tabId },
        });
      }).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      yield* broker.invoke<unknown>({
        scope: { ...scope, threadId: parentThreadId },
        operation: "open",
        input: {},
      });
      yield* broker.invoke<unknown>({
        scope: { ...scope, threadId: sideChatThreadId },
        operation: "open",
        input: {},
      });
      const status = (yield* broker.invoke<{
        tabs: ReadonlyArray<{ tabId: string; heldBy?: string }>;
      }>({
        scope: { ...scope, threadId: sideChatThreadId },
        operation: "status",
        input: {},
      })) as { tabs: ReadonlyArray<{ tabId: string; heldBy?: string }> };

      const heldBy = Object.fromEntries(status.tabs.map((tab) => [tab.tabId, tab.heldBy]));
      // The side chat is asking, so its own tab reads "you" and the parent's
      // reads "peer" — the signal that used to not exist at all.
      expect(heldBy["tab-b"]).toBe("you");
      expect(heldBy["tab-a"]).toBe("peer");
      threadShells.clear();
    }),
  ),
);

it.effect("records interaction on the caller's tab but ignores mobile frame polling", () =>
  Effect.gen(function* () {
    const broker = yield* makeBroker;
    const connected = yield* Deferred.make<void>();
    const events = yield* broker.connect(makeHost());
    let connectionId = "";
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") {
        connectionId = event.connectionId;
        return Deferred.succeed(connected, undefined);
      }
      if (event.type !== "request") return Effect.void;
      return broker.respond({
        clientId: "client-1",
        connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: { tabId: event.request.tabId ?? "tab-activity" },
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const start = activityReports.length;
    const tabId = PreviewTabId.make("tab-activity");
    yield* broker.invoke({ scope, tabId, operation: "click", input: {} });
    expect(activityReports.slice(start)).toEqual([
      { threadId: scope.threadId, tabId, interacted: true },
      { threadId: scope.threadId, tabId, interacted: true },
    ]);
    const afterClick = activityReports.length;
    const mobileScope = { ...scope, providerInstanceId: ProviderInstanceId.make("mobileBrowser") };
    yield* broker.invoke({ scope: mobileScope, tabId, operation: "snapshot", input: {} });
    yield* broker.invoke({ scope: mobileScope, tabId, operation: "status", input: {} });
    expect(activityReports).toHaveLength(afterClick);
    yield* broker.invoke({ scope: mobileScope, tabId, operation: "type", input: {} });
    expect(activityReports).toHaveLength(afterClick + 2);
    yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
    expect(activityReports).toHaveLength(afterClick + 4);
  }),
);

const summary = {
  id: "credential-1",
  label: "Work GitHub",
  origin: "https://github.com",
  username: "octocat",
  createdAt: "2026-09-23T00:00:00.000Z",
  updatedAt: "2026-09-23T00:00:00.000Z",
};

it.effect("sends credential vault changes only to the desktop on the environment's machine", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const answered: string[] = [];
      const seen: RoutedVaultRequest[] = [];
      const answer = (clientId: string, events: Stream.Stream<PreviewAutomationStreamEvent>) =>
        Stream.runForEach(vaultRequestsFrom(events), (request) => {
          answered.push(clientId);
          seen.push(request);
          return broker.respond({
            clientId,
            connectionId: request.connectionId,
            requestId: request.requestId,
            ok: true,
            result: [summary],
          });
        }).pipe(Effect.forkScoped);
      // A desktop viewing this environment from another computer keeps a
      // different vault, and a local host that never offered the vault (an
      // older desktop) cannot answer; neither may receive the request.
      yield* answer(
        "client-remote-desktop",
        yield* broker.connect(
          makeHost({ clientId: "client-remote-desktop", manageCredentials: true }),
        ),
      );
      yield* answer(
        "client-local-legacy",
        yield* broker.connect(
          makeHost({ clientId: "client-local-legacy", environmentLocal: true }),
        ),
      );
      yield* answer(
        "client-other-environment",
        yield* broker.connect(
          makeHost({
            clientId: "client-other-environment",
            environmentId: EnvironmentId.make("environment-2"),
            environmentLocal: true,
            manageCredentials: true,
          }),
        ),
      );
      yield* answer(
        "client-local",
        yield* broker.connect(
          makeHost({ clientId: "client-local", environmentLocal: true, manageCredentials: true }),
        ),
      );
      yield* Effect.yieldNow;

      const result = yield* broker.manageCredentials({
        environmentId: scope.environmentId,
        command: { action: "list" },
      });

      expect(result).toEqual([summary]);
      expect(answered).toEqual(["client-local"]);
      expect(seen[0]?.command).toEqual({ action: "list" });
      expect(seen[0]?.requestId).toMatch(/^credential-vault-/);
    }),
  ),
);

it.effect("says where saved passwords live when that desktop is not connected", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      yield* Stream.runDrain(
        vaultRequestsFrom(yield* broker.connect(makeHost({ manageCredentials: true }))),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const error = yield* broker
        .manageCredentials({ environmentId: scope.environmentId, command: { action: "list" } })
        .pipe(Effect.asVoid, Effect.flip);

      expect(error.reason).toBe("desktopUnavailable");
      expect(error.message).toContain("desktop app on the computer running this environment");
    }),
  ),
);

it.effect("carries the desktop's refusal as one bounded line", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const requests = vaultRequestsFrom(
        yield* broker.connect(makeHost({ environmentLocal: true, manageCredentials: true })),
      );
      yield* Stream.runForEach(requests, (request) =>
        broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: false,
          error: {
            _tag: "PreviewCredentialVaultError",
            message: `Saved passwords need an HTTPS site.\n${"x".repeat(600)}`,
          },
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const error = yield* broker
        .manageCredentials({
          environmentId: scope.environmentId,
          command: { action: "remove", id: "credential-1" },
        })
        .pipe(Effect.asVoid, Effect.flip);

      expect(error.reason).toBe("rejected");
      expect(error.message.startsWith("Saved passwords need an HTTPS site. x")).toBe(true);
      expect(error.message).not.toContain("\n");
      expect(error.message.length).toBeLessThanOrEqual(300);
    }),
  ),
);

it.effect("fails a pending vault change when its desktop disconnects", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const received = yield* Deferred.make<void>();
      const consumer = yield* Stream.runForEach(
        vaultRequestsFrom(
          yield* broker.connect(makeHost({ environmentLocal: true, manageCredentials: true })),
        ),
        () => Deferred.succeed(received, undefined),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const pending = yield* broker
        .manageCredentials({ environmentId: scope.environmentId, command: { action: "list" } })
        .pipe(Effect.asVoid, Effect.flip, Effect.forkScoped);
      yield* Deferred.await(received);
      yield* Fiber.interrupt(consumer);

      const error: PreviewCredentialVaultError = yield* Fiber.join(pending);
      expect(error.reason).toBe("desktopDisconnected");
    }),
  ),
);

it.effect("gives up on a desktop that never answers a vault change", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const received = yield* Deferred.make<void>();
      yield* Stream.runForEach(
        vaultRequestsFrom(
          yield* broker.connect(makeHost({ environmentLocal: true, manageCredentials: true })),
        ),
        () => Deferred.succeed(received, undefined),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const pending = yield* broker
        .manageCredentials({
          environmentId: scope.environmentId,
          command: { action: "list" },
          timeoutMs: 1_000,
        })
        .pipe(Effect.asVoid, Effect.flip, Effect.forkScoped);
      yield* Deferred.await(received);
      yield* TestClock.adjust(60_000);

      const error = yield* Fiber.join(pending);
      expect(error.reason).toBe("timeout");

      // A late answer to the expired request is ignored rather than
      // resolving anything or failing the stream.
      yield* broker.respond({
        clientId: "client-1",
        connectionId: "unused",
        requestId: "credential-vault-0",
        ok: true,
        result: [],
      });
    }),
  ),
);

/** Answers every request from a host, recording what reached it. */
const serveHost = Effect.fn(function* (
  broker: Effect.Success<typeof makeBroker>,
  respond: (request: RoutedRequest) => unknown = (request) => ({
    tabId: request.tabId ?? "tab-new",
  }),
) {
  const seen: RoutedRequest[] = [];
  const requests = requestsFrom(yield* broker.connect(makeHost()));
  yield* Stream.runForEach(requests, (request) => {
    seen.push(request);
    return broker.respond({
      clientId: "client-1",
      connectionId: request.connectionId,
      requestId: request.requestId,
      ok: true,
      result: respond(request),
    });
  }).pipe(Effect.forkScoped);
  yield* Effect.yieldNow;
  return seen;
});

it.effect("refuses an agent's page action on a tab the person holds, before the host sees it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const seen = yield* serveHost(broker);
      const tabId = PreviewTabId.make("tab-held");
      heldByUser.set(tabId, "2026-11-18T00:00:30.000Z");
      listedSessions = [
        { tabId, controller: "user", userControlUntil: "2026-11-18T00:00:30.000Z" },
      ];
      listRead = yield* Deferred.make<void>();
      try {
        const refused = yield* broker
          .invoke<void>({ scope, tabId, operation: "click", input: {} })
          .pipe(Effect.flip, Effect.forkScoped);
        // The refusal waits for the tab to come back before it answers.
        yield* Deferred.await(listRead);
        yield* TestClock.adjust(PREVIEW_USER_CONTROL_WAIT_MS);
        const error = yield* Fiber.join(refused);
        expect(error).toBeInstanceOf(PreviewAutomationUserInControlError);
        expect(error).toMatchObject({ controlReturned: false });
        expect(error.message).toContain("The person has taken control of tab tab-held");
        expect(error.message).toContain("still using it after a 40-second wait");
        expect(error.message).toContain("2026-11-18T00:00:30.000Z");
        expect(error.message).toContain("preview_status");
        // The model keeps waiting for this tab rather than redoing the work in
        // a new one or stopping, but stays free to open tabs for other work.
        expect(error.message).toContain("call the same action again");
        expect(error.message).toContain("do not give up, end your turn or reply AGENT_STOP");
        expect(error.message).toContain("Do not open a new tab (preview_open)");
        expect(error.message).toContain("A new tab for unrelated work");
        expect(seen).toHaveLength(0);
        // Observing still works and reaches the host.
        yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
        yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
        expect(seen.map((request) => request.operation)).toEqual(["snapshot", "status"]);
        // The refused call still marks the agent as active on the tab.
        expect(agentClaims.filter((claim) => claim.tabId === tabId).map((c) => c.take)).toEqual([
          true,
          false,
          false,
        ]);
      } finally {
        heldByUser.clear();
        listedSessions = [];
        listRead = undefined;
      }
    }),
  ),
);

it.effect("answers a refused action as soon as the person hands the tab back", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const previewEvents = yield* PubSub.unbounded<PreviewEvent>();
      const broker = yield* makeBrokerWithEvents(previewEvents);
      const seen = yield* serveHost(broker);
      const tabId = PreviewTabId.make("tab-handed-back");
      heldByUser.set(tabId, "2026-11-18T00:00:30.000Z");
      listedSessions = [
        { tabId, controller: "user", userControlUntil: "2026-11-18T00:00:30.000Z" },
      ];
      listRead = yield* Deferred.make<void>();
      try {
        const refused = yield* broker
          .invoke<void>({ scope, tabId, operation: "type", input: { text: "x" } })
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.await(listRead);
        // Another tab's change does not end the wait; this tab's hand-back does.
        listedSessions = [{ tabId, controller: "agent" }];
        yield* PubSub.publish(previewEvents, {
          type: "navigated",
          threadId: scope.threadId,
          tabId,
        } as never);
        const error = yield* Fiber.join(refused);
        expect(error).toMatchObject({ controlReturned: true });
        expect(error.message).toContain("They have handed it back now");
        expect(error.message).toContain("take a preview_snapshot first");
        // Nothing ran for the agent: the page may have changed under the person.
        expect(seen).toHaveLength(0);
      } finally {
        heldByUser.clear();
        listedSessions = [];
        listRead = undefined;
      }
    }),
  ),
);

it.effect("refuses a side chat's page action on a held tab of its parent's browser", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread-control-parent");
      const sideChatThreadId = ThreadId.make("thread-control-side");
      threadShells.set(sideChatThreadId, {
        isSideChat: true,
        sideChatParentThreadId: parentThreadId,
      });
      threadShells.set(parentThreadId, {});
      const broker = yield* makeBroker;
      const seen = yield* serveHost(broker);
      const tabId = PreviewTabId.make("tab-parent-held");
      heldByUser.set(tabId, undefined);
      try {
        const error = yield* Effect.flip(
          broker.invoke<void>({
            scope: { ...scope, threadId: sideChatThreadId },
            tabId,
            operation: "type",
            input: { text: "x" },
          }),
        );
        expect(error._tag).toBe("PreviewAutomationUserInControlError");
        // Checked against the parent's tabs, where the side chat browses.
        // Filed under the parent's tab, and remembered as the side chat's claim.
        expect(agentClaims.at(-1)).toEqual({
          threadId: parentThreadId,
          tabId,
          take: true,
          agentThreadId: sideChatThreadId,
        });
        expect(seen).toHaveLength(0);
      } finally {
        heldByUser.clear();
        threadShells.clear();
      }
    }),
  ),
);

it.effect("treats a remote viewer's page input as the person taking the tab over", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const seen = yield* serveHost(broker);
      const tabId = PreviewTabId.make("tab-remote");
      const mobileScope = {
        ...scope,
        providerInstanceId: ProviderInstanceId.make("mobileBrowser"),
      };
      const start = personReports.length;
      try {
        yield* broker.invoke({ scope: mobileScope, tabId, operation: "click", input: {} });
        expect(personReports[start]).toMatchObject({
          tabId,
          interacted: true,
          pageInput: true,
          requestControl: "user",
        });
        // The person's own taps keep working while they hold the tab.
        yield* broker.invoke({ scope: mobileScope, tabId, operation: "type", input: {} });
        expect(seen.map((request) => request.operation)).toEqual(["click", "type"]);
        expect(seen.map((request) => request.remoteUserInput)).toEqual([true, true]);
        // An agent is now refused on it.
        const error = yield* Effect.flip(
          broker.invoke<void>({ scope, tabId, operation: "navigate", input: { url: "x.test" } }),
        );
        expect(error._tag).toBe("PreviewAutomationUserInControlError");
      } finally {
        heldByUser.clear();
      }
    }),
  ),
);

it.effect("lets a remote viewer scroll without taking the tab from an agent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const seen = yield* serveHost(broker);
      const tabId = PreviewTabId.make("tab-remote-scroll");
      const mobileScope = {
        ...scope,
        providerInstanceId: ProviderInstanceId.make("mobileBrowser"),
      };
      const start = personReports.length;
      try {
        yield* broker.invoke({ scope: mobileScope, tabId, operation: "scroll", input: {} });
        expect(personReports[start]).toMatchObject({ tabId, interacted: true, pageInput: true });
        expect(personReports[start]).not.toHaveProperty("requestControl");
        expect(heldByUser.has(tabId)).toBe(false);
        // The agent keeps driving the tab.
        yield* broker.invoke({ scope, tabId, operation: "navigate", input: { url: "x.test" } });
        expect(seen.map((request) => request.operation)).toEqual(["scroll", "navigate"]);
        expect(seen.map((request) => request.remoteUserInput)).toEqual([undefined, undefined]);
      } finally {
        heldByUser.clear();
      }
    }),
  ),
);

it.effect("maps a host's refusal of an implicitly targeted action to the takeover error", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const requests = requestsFrom(yield* broker.connect(makeHost()));
      yield* Stream.runForEach(requests, (request) =>
        broker.respond({
          clientId: "client-1",
          connectionId: request.connectionId,
          requestId: request.requestId,
          ok: false,
          error: {
            _tag: "PreviewAutomationUserInControlError",
            message: "held",
            detail: { tabId: "tab-visible", userControlUntil: "2026-11-18T00:01:00.000Z" },
          },
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      const error = yield* Effect.flip(
        broker.invoke<void>({ scope, operation: "click", input: {} }),
      );
      expect(error).toBeInstanceOf(PreviewAutomationUserInControlError);
      expect(error.message).toContain("tab tab-visible");
      // The stub lists no such tab, so the wait finds it is not held any more.
      expect(error).toMatchObject({
        controlReturned: true,
        userControlUntil: "2026-11-18T00:01:00.000Z",
      });
    }),
  ),
);

it.effect("stamps each status tab with its controller alongside heldBy", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      yield* serveHost(broker, (request) =>
        request.operation === "status"
          ? {
              tabId: "tab-mine",
              tabs: ["tab-mine", "tab-taken", "tab-own"].map((tabId) => ({
                tabId,
                url: null,
                title: null,
                loading: false,
                visible: false,
                active: false,
                updatedAt: "t",
              })),
            }
          : { tabId: request.tabId ?? "tab-mine" },
      );
      listedSessions = [
        { tabId: "tab-mine", controller: "agent" },
        { tabId: "tab-taken", controller: "user", userControlUntil: "2026-11-18T00:00:30.000Z" },
        { tabId: "tab-own" },
      ];
      try {
        yield* broker.invoke({
          scope,
          tabId: PreviewTabId.make("tab-mine"),
          operation: "navigate",
          input: {},
        });
        const status = (yield* broker.invoke({ scope, operation: "status", input: {} })) as {
          controller?: string;
          tabs: ReadonlyArray<{
            tabId: string;
            heldBy?: string;
            controller?: string;
            userControlUntil?: string;
          }>;
        };
        expect(status.controller).toBe("agent");
        const byId = Object.fromEntries(status.tabs.map((tab) => [tab.tabId, tab]));
        expect(byId["tab-mine"]).toMatchObject({ heldBy: "you", controller: "agent" });
        expect(byId["tab-taken"]).toMatchObject({
          controller: "user",
          userControlUntil: "2026-11-18T00:00:30.000Z",
        });
        expect(byId["tab-own"]?.controller).toBeUndefined();
      } finally {
        listedSessions = [];
      }
    }),
  ),
);

it.effect("lets an agent open a new tab while the person holds the one it used last", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* makeBroker;
      const seen = yield* serveHost(broker, (request) => ({
        tabId: request.operation === "open" && !request.tabIdExplicit ? "tab-fresh" : request.tabId,
      }));
      const callerScope = { ...scope, threadId: ThreadId.make("thread-open-while-held") };
      const tabA = PreviewTabId.make("tab-a-last");
      yield* broker.invoke({ scope: callerScope, tabId: tabA, operation: "click", input: {} });
      heldByUser.set(tabA, "2026-11-18T00:00:30.000Z");
      const claimsOnA = () => agentClaims.filter((claim) => claim.tabId === tabA && claim.take);
      const claimedBefore = claimsOnA().length;
      try {
        const opened = (yield* broker.invoke({
          scope: callerScope,
          operation: "open",
          input: { url: "https://example.test", reuseExistingTab: false },
        })) as { tabId: string };
        expect(opened.tabId).toBe("tab-fresh");
        expect(seen.at(-1)).toMatchObject({ operation: "open", tabIdExplicit: false });
        // The new tab is the agent's; the held one was never claimed.
        expect(claimsOnA()).toHaveLength(claimedBefore);
        expect(agentClaims.at(-1)).toMatchObject({ tabId: "tab-fresh", take: true });
      } finally {
        heldByUser.clear();
      }
    }),
  ),
);

it.effect(
  "leaves an observation's own failure alone on a held tab, but explains a stopped action",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const requests = requestsFrom(yield* broker.connect(makeHost()));
        yield* Stream.runForEach(requests, (request) =>
          broker.respond({
            clientId: "client-1",
            connectionId: request.connectionId,
            requestId: request.requestId,
            ok: false,
            error: {
              _tag: "PreviewAutomationExecutionError",
              message: "failed",
              detail: { reason: "PreviewAutomationControlInterruptedError: interrupted" },
            },
          }),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        const tabId = PreviewTabId.make("tab-stopped");
        listedSessions = [
          { tabId, controller: "user", userControlUntil: "2026-11-18T00:00:30.000Z" },
        ];
        try {
          const waitError = yield* Effect.flip(
            broker.invoke<void>({ scope, tabId, operation: "waitFor", input: {} }),
          );
          expect(waitError._tag).toBe("PreviewAutomationExecutionError");
          // The click was admitted before the takeover and stopped by it; it
          // then waits for the tab like a refused one.
          listRead = yield* Deferred.make<void>();
          const stopped = yield* broker
            .invoke<void>({ scope, tabId, operation: "click", input: {} })
            .pipe(Effect.flip, Effect.forkScoped);
          yield* Deferred.await(listRead);
          yield* TestClock.adjust(PREVIEW_USER_CONTROL_WAIT_MS);
          const clickError = yield* Fiber.join(stopped);
          expect(clickError).toBeInstanceOf(PreviewAutomationUserInControlError);
          expect(clickError).toMatchObject({ interrupted: true, controlReturned: false });
          expect(clickError.message).toContain("may already have reached the page");
          expect(clickError.message).toContain("take a preview_snapshot before retrying");
        } finally {
          listedSessions = [];
          listRead = undefined;
        }
      }),
    ),
);

it.effect(
  "never lets a remote viewer or simulator session hijack the thread agent's implicit tabId",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const seen = yield* serveHost(broker);
        const simTabId = PreviewTabId.make("tab-sim-1");
        const mobileScope = {
          ...scope,
          providerInstanceId: ProviderInstanceId.make("mobileBrowser"),
        };
        listedSessions = [
          {
            tabId: simTabId,
            simulator: {
              platform: "ios",
              deviceId: "SIM-1",
              deviceName: "iPhone 17 Pro",
              deviceKind: "phone",
            },
          },
        ];
        const claimsStart = agentClaims.length;
        try {
          // Remote viewer frames and taps the simulator session.
          yield* broker.invoke({
            scope: mobileScope,
            tabId: simTabId,
            operation: "snapshot",
            input: {},
          });
          yield* broker.invoke({
            scope: mobileScope,
            tabId: simTabId,
            operation: "click",
            input: {},
          });

          // The thread's coding agent then opens a URL with no tabId: the broker
          // must NOT fill in `tab-sim-1` as its implicit reuse hint.
          yield* broker.invoke({
            scope,
            operation: "open",
            input: { url: "https://example.com" },
          });
          const agentOpenRequest = seen.at(-1);
          expect(agentOpenRequest?.operation).toBe("open");
          expect(agentOpenRequest?.tabId).toBeUndefined();
          expect(agentOpenRequest?.tabIdExplicit).toBe(false);
          // No agent control claim was placed on the simulator session.
          expect(agentClaims.slice(claimsStart).some((claim) => claim.tabId === simTabId)).toBe(
            false,
          );

          // Even an explicit agent call mentioning a simulator tab never claims
          // agent control on it and never pins it into `tabByCaller`.
          yield* broker.invoke({ scope, tabId: simTabId, operation: "click", input: {} });
          expect(agentClaims.slice(claimsStart).some((claim) => claim.tabId === simTabId)).toBe(
            false,
          );
          yield* broker.invoke({
            scope,
            operation: "open",
            input: { url: "https://example.org" },
          });
          expect(seen.at(-1)?.tabId).not.toBe(simTabId);
        } finally {
          listedSessions = [];
          heldByUser.clear();
        }
      }),
    ),
);

it.effect(
  "binds host eviction and responses to the owning auth session while permitting same-session reconnects",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const ownerSession = AuthSessionId.make("session-owner");
        const otherSession = AuthSessionId.make("session-other");
        const host = makeHost({ clientId: "shared-client" });

        const ownerStream = yield* broker.connect(host, ownerSession);
        const ownerConnected = yield* Deferred.make<string>();
        const ownerRequest =
          yield* Deferred.make<
            Extract<PreviewAutomationStreamEvent, { readonly type: "request" }>
          >();
        yield* Stream.runForEach(ownerStream, (event) => {
          if (event.type === "connected") {
            return Deferred.succeed(ownerConnected, event.connectionId).pipe(Effect.asVoid);
          }
          if (event.type === "request") {
            return Deferred.succeed(ownerRequest, event).pipe(Effect.asVoid);
          }
          return Effect.void;
        }).pipe(Effect.forkScoped);
        const ownerConnectionId = yield* Deferred.await(ownerConnected);

        // A different session trying to claim the same clientId must NOT evict the owner.
        const intruderStream = yield* broker.connect(host, otherSession);
        const intruderEvents = yield* Stream.runCollect(intruderStream);
        expect(intruderEvents).toEqual([]);

        // Start an invoke against the owner and verify a forged respond from otherSession is ignored.
        const invocation = yield* broker
          .invoke<string>({ scope, operation: "status", input: {} })
          .pipe(Effect.forkScoped);
        const requestEvent = yield* Deferred.await(ownerRequest);
        expect(requestEvent.connectionId).toBe(ownerConnectionId);

        yield* broker.respond(
          {
            clientId: host.clientId,
            connectionId: requestEvent.connectionId,
            requestId: requestEvent.request.requestId,
            ok: true,
            result: "forged",
          },
          otherSession,
        );
        yield* broker.respond(
          {
            clientId: host.clientId,
            connectionId: requestEvent.connectionId,
            requestId: requestEvent.request.requestId,
            ok: true,
            result: "authentic",
          },
          ownerSession,
        );
        expect(yield* Fiber.join(invocation)).toBe("authentic");

        // The owning session itself CAN still seamlessly reconnect and replace its own connection.
        const replacementStream = yield* broker.connect(host, ownerSession);
        const replacementHead = yield* Stream.runHead(replacementStream);
        expect(Option.isSome(replacementHead)).toBe(true);
        if (Option.isSome(replacementHead)) {
          expect(replacementHead.value.type).toBe("connected");
          expect(replacementHead.value.connectionId).not.toBe(ownerConnectionId);
        }
      }),
    ),
);

it.effect(
  "prefers an environmentLocal host over a remote client advertising more supported operations",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const localSession = AuthSessionId.make("sess-local-desktop");
        const remoteSession = AuthSessionId.make("sess-remote-client");

        const localRequests = requestsFrom(
          yield* broker.connect(
            makeHost({
              clientId: "client-local",
              environmentLocal: true,
              streamsPreviewMedia: true,
              supportedOperations: ["status", "snapshot"],
            }),
            localSession,
          ),
        );
        const remoteRequests = requestsFrom(
          yield* broker.connect(
            makeHost({
              clientId: "client-remote-superset",
              environmentLocal: false,
              streamsPreviewMedia: true,
              supportedOperations: ["status", "snapshot", "navigate", "click", "type", "evaluate"],
            }),
            remoteSession,
          ),
        );

        yield* Stream.runForEach(localRequests, (request) =>
          broker.respond(
            {
              clientId: "client-local",
              connectionId: request.connectionId,
              requestId: request.requestId,
              ok: true,
              result: "local-host",
            },
            localSession,
          ),
        ).pipe(Effect.forkScoped);
        yield* Stream.runForEach(remoteRequests, (request) =>
          broker.respond(
            {
              clientId: "client-remote-superset",
              connectionId: request.connectionId,
              requestId: request.requestId,
              ok: true,
              result: "remote-superset",
            },
            remoteSession,
          ),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;

        expect(yield* broker.invoke<string>({ scope, operation: "status", input: {} })).toBe(
          "local-host",
        );
        const mediaHost = broker.mediaHostFor({
          environmentId: scope.environmentId,
          threadId: scope.threadId,
          tabId: PreviewTabId.make("tab-1"),
        });
        expect(mediaHost?.clientId).toBe("client-local");
      }),
    ),
);

const reportMainWindow = (mainWindow: DesktopMainWindowStatus | undefined, stale = false) => {
  desktopTelemetry = Option.some({
    version: 1,
    type: "desktopTelemetry",
    sequence: 1,
    sampledAtUnixMs: 0,
    electronPid: 1,
    power: {
      source: "electron-main",
      idle: "false",
      idleSeconds: 0,
      locked: "false",
      suspended: false,
      onBattery: "false",
      lowPowerMode: "unknown",
      thermalState: "nominal",
      stale,
      updatedAt: DateTime.makeUnsafe(0),
    },
    speedLimitPercent: Option.none(),
    electronProcesses: [],
    ...(mainWindow === undefined ? {} : { mainWindow }),
  });
};

it.effect("explains a lost browser window, and works again once the reloaded page connects", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => (desktopTelemetry = Option.none())));
      const broker = yield* makeBroker;
      const failure = broker.invoke<void>({ scope, operation: "status", input: {} }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

      expect(yield* failure).toContain(
        "none has connected since the server started less than a minute ago. The reason isn't known.",
      );

      const lost = yield* Stream.runDrain(
        yield* broker.connect(makeHost({ clientId: "page-1", environmentLocal: true })),
      ).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(lost);
      yield* TestClock.adjust("3 minutes");
      const now = 3 * 60_000;
      expect(yield* failure).toContain("the last one disconnected 3 minutes ago");

      reportMainWindow({ state: "reloading", sinceUnixMs: now - 60_000, reason: "out-of-memory" });
      const reloading = yield* failure;
      expect(reloading).toBe(
        "The in-app browser isn't available for status. The desktop window was lost 1 minute ago. The reason: its page ran out of memory. It is being reloaded automatically, so try again in about 30 seconds.",
      );

      reportMainWindow({ state: "failed", sinceUnixMs: 0, reason: "crashed" });
      expect(yield* failure).toContain("someone needs to open or restart Solla Code");
      reportMainWindow({ state: "disconnected", sinceUnixMs: 0 });
      expect(yield* failure).toContain("The reason isn't known.");
      // An old sample would say "connected" about a window that has since died.
      reportMainWindow({ state: "connected", sinceUnixMs: 0 }, true);
      expect(yield* failure).toContain("the last one disconnected 3 minutes ago");
      reportMainWindow({ state: "connected", sinceUnixMs: 0 });
      expect(yield* failure).toContain("its browser isn't ready yet");

      // The reloaded page is a new client, and a call reaches it.
      const requests = requestsFrom(
        yield* broker.connect(makeHost({ clientId: "page-2", environmentLocal: true })),
      );
      yield* requests.pipe(
        Stream.runForEach((request) =>
          broker.respond({
            clientId: "page-2",
            connectionId: request.connectionId,
            requestId: request.requestId,
            ok: true,
            result: "reached",
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      expect(yield* broker.invoke({ scope, operation: "status", input: {} })).toBe("reached");
    }),
  ),
);

it.effect("keeps ids, addresses and paths out of every missing-browser message", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => (desktopTelemetry = Option.none())));
      const broker = yield* makeBroker;
      const messageFor = (operation: "resize" | "status") =>
        broker.invoke<void>({ scope, operation, input: {} }).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );
      const messages: string[] = [yield* messageFor("status")];
      for (const state of ["connected", "disconnected", "reloading", "failed"] as const) {
        reportMainWindow({ state, sinceUnixMs: 0, reason: "load-failed" });
        messages.push(yield* messageFor("status"));
      }

      // A connected browser that lacks one operation isn't a lost window.
      yield* Stream.runDrain(yield* broker.connect(makeHost())).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      const unsupported = yield* messageFor("resize");
      expect(unsupported).toContain("The connected browser doesn't support resize.");
      expect(unsupported).not.toContain("window");
      messages.push(unsupported);

      for (const message of messages) {
        for (const id of Object.values(scope).filter((value) => typeof value === "string")) {
          expect(message).not.toContain(id);
        }
        expect(message).not.toMatch(/[\\/@]|\d+\.\d+|localhost/u);
        expect(message.length).toBeLessThan(600);
      }
    }),
  ),
);
