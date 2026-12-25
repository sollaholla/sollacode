import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  ConnectionTransientError,
  type PlatformConnectionRegistration,
  PrimaryConnectionRegistration,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopBridge,
  type DesktopEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { createDesktopLocalTopologyReader, desktopLocalConnectionId } from "./desktopLocal.ts";
import {
  type BrowserConnectivityEnvironment,
  canRetainCachedPlatformRegistrationAfterRefreshFailure,
  canReuseCachedPlatformRegistration,
  createBrowserConnectivity,
  createBrowserWakeups,
  createPlatformConnectionSource,
  primaryRegistrationToRetainAfterTopologyRead,
  provisionDesktopSshEnvironment,
  readPrimaryEnvironmentTargetResult,
  secondaryRegistrationsToRetainAfterTopologyRead,
  secondaryBearerExpiresAtEpochMs,
  secondaryBearerRefreshAtEpochMs,
} from "./platform.ts";

const TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.example.test",
  username: "developer",
  port: 22,
};

function makeBridge(
  calls: string[],
  options?: { readonly failDescriptor?: boolean },
): DesktopBridge {
  return {
    ensureSshEnvironment: async (target: DesktopSshEnvironmentTarget) => {
      calls.push("ensure");
      return {
        target,
        httpBaseUrl: "http://127.0.0.1:3201/",
        wsBaseUrl: "ws://127.0.0.1:3201/",
        pairingToken: "pairing-token",
      };
    },
    fetchSshEnvironmentDescriptor: async () => {
      calls.push("descriptor");
      if (options?.failDescriptor === true) {
        throw new Error("descriptor unavailable");
      }
      return {
        environmentId: EnvironmentId.make("environment-ssh"),
        label: "SSH environment",
        platform: {
          os: "linux",
          arch: "x64",
        },
        serverVersion: "0.0.0-test",
        capabilities: {
          repositoryIdentity: true,
        },
      };
    },
    bootstrapSshBearerSession: async () => {
      calls.push("token");
      return {
        access_token: "bearer-token",
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 3_600,
        scope: AuthStandardClientScopes.join(" "),
      };
    },
  } as unknown as DesktopBridge;
}

describe("desktop SSH pairing", () => {
  it.effect("fetches the descriptor before consuming the one-time credential", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      const provisioned = yield* provisionDesktopSshEnvironment(makeBridge(calls), TARGET);

      expect(provisioned.environmentId).toBe(EnvironmentId.make("environment-ssh"));
      expect(calls).toEqual(["ensure", "descriptor", "token"]);
    }),
  );

  it.effect("does not consume the credential when descriptor discovery fails", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      yield* provisionDesktopSshEnvironment(
        makeBridge(calls, { failDescriptor: true }),
        TARGET,
      ).pipe(Effect.flip);

      expect(calls).toEqual(["ensure", "descriptor"]);
    }),
  );
});

describe("desktop-local bearer cache", () => {
  const registration = {} as never;

  it("refreshes a secondary bearer before it expires", () => {
    const issuedAtEpochMs = 10_000;
    const refreshAtEpochMs = secondaryBearerRefreshAtEpochMs(issuedAtEpochMs, 60);
    const expiresAtEpochMs = secondaryBearerExpiresAtEpochMs(issuedAtEpochMs, 60);
    const cached = {
      expiresAtEpochMs,
      signature: "secondary-signature",
      registration,
      refreshAtEpochMs,
    };

    expect(refreshAtEpochMs).toBe(65_000);
    expect(canReuseCachedPlatformRegistration(cached, cached.signature, 64_999)).toBe(true);
    expect(canReuseCachedPlatformRegistration(cached, cached.signature, 65_000)).toBe(false);
    expect(
      canRetainCachedPlatformRegistrationAfterRefreshFailure(cached, cached.signature, 69_999),
    ).toBe(true);
    expect(
      canRetainCachedPlatformRegistrationAfterRefreshFailure(cached, cached.signature, 70_000),
    ).toBe(false);
  });

  it("does not cache credentials whose lifetime is shorter than the refresh skew", () => {
    const refreshAtEpochMs = secondaryBearerRefreshAtEpochMs(10_000, 3);
    const cached = {
      expiresAtEpochMs: secondaryBearerExpiresAtEpochMs(10_000, 3),
      signature: "secondary-signature",
      registration,
      refreshAtEpochMs,
    };

    expect(refreshAtEpochMs).toBe(10_000);
    expect(canReuseCachedPlatformRegistration(cached, cached.signature, 10_000)).toBe(false);
  });

  it("retains only unexpired secondaries after a topology read failure", () => {
    const valid = {
      expiresAtEpochMs: 20_000,
      signature: "valid-secondary",
      registration,
      refreshAtEpochMs: 15_000,
    };
    const previous = new Map([
      ["valid-secondary", valid],
      [
        "expired-secondary",
        {
          expiresAtEpochMs: 10_000,
          signature: "expired-secondary",
          registration,
          refreshAtEpochMs: 5_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Failure", cause: new Error("IPC unavailable") },
        10_000,
      ),
    ).toEqual(new Map([["valid-secondary", valid]]));
  });

  it("treats a successful empty topology as authoritative removal", () => {
    const previous = new Map([
      [
        "secondary",
        {
          expiresAtEpochMs: 20_000,
          signature: "secondary",
          registration,
          refreshAtEpochMs: 15_000,
        },
      ],
    ]);

    expect(
      secondaryRegistrationsToRetainAfterTopologyRead(
        previous,
        { _tag: "Success", primary: null, bootstraps: [] },
        10_000,
      ),
    ).toEqual(new Map());
  });
});

describe("primary topology cache", () => {
  const registration = {} as never;
  const cached = {
    signature: "primary|http://127.0.0.1:3773/|ws://127.0.0.1:3773/",
    registration,
  };
  const previous = new Map([[PRIMARY_LOCAL_ENVIRONMENT_ID, cached]]);

  it("captures synchronous primary target read failures", () => {
    const cause = new Error("invalid primary target");

    expect(
      readPrimaryEnvironmentTargetResult(() => {
        throw cause;
      }),
    ).toEqual({ _tag: "Failure", cause });
  });

  it("retains the cached primary after a transient topology read failure", () => {
    expect(
      primaryRegistrationToRetainAfterTopologyRead(previous, {
        _tag: "Failure",
        cause: new Error("IPC unavailable"),
      }),
    ).toBe(cached);
  });

  it("treats a successful primary absence as authoritative removal", () => {
    expect(
      primaryRegistrationToRetainAfterTopologyRead(previous, {
        _tag: "Success",
        target: null,
      }),
    ).toBeUndefined();
  });
});

function deferredReply() {
  let resolve!: (value: ReadonlyArray<DesktopEnvironmentBootstrap>) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<ReadonlyArray<DesktopEnvironmentBootstrap>>(
    (resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    },
  );
  return { promise, resolve, reject };
}

describe("platform topology poll", () => {
  type Bootstraps = ReadonlyArray<DesktopEnvironmentBootstrap>;

  const PRIMARY: DesktopEnvironmentBootstrap = {
    id: PRIMARY_LOCAL_ENVIRONMENT_ID,
    label: "Local environment",
    httpBaseUrl: "http://127.0.0.1:3773",
    wsBaseUrl: "ws://127.0.0.1:3773",
  };
  const SECONDARY: DesktopEnvironmentBootstrap = {
    id: "wsl:Ubuntu",
    label: "WSL: Ubuntu",
    httpBaseUrl: "http://127.0.0.1:4000",
    wsBaseUrl: "ws://127.0.0.1:4000",
    bootstrapToken: "bootstrap-token",
  };
  const PRIMARY_URL = "http://127.0.0.1:3773/";
  const WINDOW_URL = "http://127.0.0.1:5733/";
  const SECONDARY_ID = desktopLocalConnectionId(SECONDARY.id);
  const SECONDARY_LIFETIME_MS = 60_000;

  const readSync = vi.fn((): Bootstraps => []);

  beforeEach(() => {
    readSync.mockClear();
    // The dev window origin differs from the primary, so resolving a target
    // after a failed read would show up as a moved primary. The global bridge
    // catches a blocking read made outside the injected reader.
    vi.stubGlobal("window", {
      location: new URL(WINDOW_URL),
      desktopBridge: { getLocalEnvironmentBootstraps: readSync },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    expect(readSync).not.toHaveBeenCalled();
  });

  /** The primary's address, then each secondary's connection id. */
  const summarize = (registrations: ReadonlyArray<PlatformConnectionRegistration>) =>
    registrations.map((registration) =>
      registration.target._tag === "PrimaryConnectionTarget"
        ? registration.target.httpBaseUrl
        : registration.target.connectionId,
    );

  /** Runs the real poll and reader over a fake bridge, on the test clock. */
  const startPoll = Effect.fnUntraced(function* (respond: (call: number) => Promise<Bootstraps>) {
    const readAsync = vi.fn(() => respond(readAsync.mock.calls.length));
    const primaryLoads: string[] = [];
    const reader = createDesktopLocalTopologyReader(() => ({
      getLocalEnvironmentBootstraps: readSync,
      getLocalEnvironmentBootstrapsAsync: readAsync,
    }));
    const source = yield* createPlatformConnectionSource({
      readTopology: reader.readTopology,
      loadPrimary: (resolved) =>
        Effect.sync(() => {
          primaryLoads.push(resolved.target.httpBaseUrl);
          return new PrimaryConnectionRegistration({
            target: new PrimaryConnectionTarget({
              environmentId: EnvironmentId.make("environment-primary"),
              label: "Local environment",
              ...resolved.target,
            }),
          });
        }),
      loadSecondary: Effect.fnUntraced(function* (entry) {
        if (entry.httpBaseUrl === null || entry.wsBaseUrl === null) {
          return yield* new ConnectionTransientError({
            reason: "endpoint-unavailable",
            detail: "Not ready.",
          });
        }
        const expiresAtEpochMs = (yield* Clock.currentTimeMillis) + SECONDARY_LIFETIME_MS;
        const connectionId = desktopLocalConnectionId(entry.id);
        const environmentId = EnvironmentId.make("environment-wsl");
        return {
          registration: new BearerConnectionRegistration({
            target: new BearerConnectionTarget({ environmentId, label: entry.label, connectionId }),
            profile: new BearerConnectionProfile({
              connectionId,
              environmentId,
              label: entry.label,
              httpBaseUrl: entry.httpBaseUrl,
              wsBaseUrl: entry.wsBaseUrl,
            }),
            credential: new BearerConnectionCredential({ token: "bearer-token" }),
          }),
          expiresAtEpochMs,
          refreshAtEpochMs: expiresAtEpochMs,
        };
      }),
    });
    const published = yield* Queue.unbounded<ReadonlyArray<string>>();
    yield* source.registrations.pipe(
      Stream.runForEach((registrations) => Queue.offer(published, summarize(registrations))),
      Effect.forkScoped,
    );
    return { readAsync, primaryLoads, published };
  });

  it.effect("makes one non-blocking read per tick and reuses its registrations", () =>
    Effect.gen(function* () {
      const poll = yield* startPoll(async () => [PRIMARY, SECONDARY]);

      expect(yield* Queue.take(poll.published)).toEqual([PRIMARY_URL, SECONDARY_ID]);
      for (let tick = 2; tick <= 4; tick += 1) {
        yield* TestClock.adjust("3 seconds");
        expect(yield* Queue.take(poll.published)).toEqual([PRIMARY_URL, SECONDARY_ID]);
        expect(poll.readAsync).toHaveBeenCalledTimes(tick);
      }

      expect(poll.primaryLoads).toEqual([PRIMARY_URL]);
    }),
  );

  it.effect("keeps connected environments through a failed read until one succeeds", () =>
    Effect.gen(function* () {
      const poll = yield* startPoll(async (call) => {
        if (call === 1) return [PRIMARY, SECONDARY];
        if (call === 2) throw new Error("IPC unavailable");
        return [PRIMARY];
      });
      expect(yield* Queue.take(poll.published)).toEqual([PRIMARY_URL, SECONDARY_ID]);

      yield* TestClock.adjust("3 seconds");
      expect(yield* Queue.take(poll.published)).toEqual([PRIMARY_URL, SECONDARY_ID]);

      yield* TestClock.adjust("3 seconds");
      expect(yield* Queue.take(poll.published)).toEqual([PRIMARY_URL]);

      // The primary was never re-resolved to the window origin.
      expect(poll.primaryLoads).toEqual([PRIMARY_URL]);
    }),
  );

  it.effect("uses the window origin without a blocking read when no primary is reported", () =>
    Effect.gen(function* () {
      const poll = yield* startPoll(async () => []);

      expect(yield* Queue.take(poll.published)).toEqual([WINDOW_URL]);
      expect(poll.readAsync).toHaveBeenCalledTimes(1);
      expect(readSync).not.toHaveBeenCalled();
    }),
  );

  it.effect("fails only the primary when its bootstrap is incomplete", () =>
    Effect.gen(function* () {
      const poll = yield* startPoll(async (call) =>
        call === 1 ? [PRIMARY] : [{ ...PRIMARY, wsBaseUrl: null }, SECONDARY],
      );
      expect(yield* Queue.take(poll.published)).toEqual([PRIMARY_URL]);

      yield* TestClock.adjust("3 seconds");
      expect(yield* Queue.take(poll.published)).toEqual([PRIMARY_URL, SECONDARY_ID]);
      expect(poll.primaryLoads).toEqual([PRIMARY_URL]);
    }),
  );

  it.effect("does not start another read while one is still running", () =>
    Effect.gen(function* () {
      const slow = deferredReply();
      const slowStarted = yield* Deferred.make<void>();
      const poll = yield* startPoll((call) => {
        if (call !== 2) return Promise.resolve([PRIMARY]);
        Deferred.doneUnsafe(slowStarted, Exit.void);
        return slow.promise;
      });
      yield* Queue.take(poll.published);

      yield* TestClock.adjust("3 seconds");
      yield* Deferred.await(slowStarted);
      yield* TestClock.adjust("9 seconds");
      expect(poll.readAsync).toHaveBeenCalledTimes(2);
      expect(yield* Queue.size(poll.published)).toBe(0);

      slow.resolve([PRIMARY, SECONDARY]);
      expect(yield* Queue.take(poll.published)).toEqual([PRIMARY_URL, SECONDARY_ID]);
      expect(poll.readAsync).toHaveBeenCalledTimes(2);

      yield* TestClock.adjust("3 seconds");
      expect(yield* Queue.take(poll.published)).toEqual([PRIMARY_URL]);
      expect(poll.readAsync).toHaveBeenCalledTimes(3);
    }),
  );

  it.effect("gives up on a read that never answers and tries again", () =>
    Effect.gen(function* () {
      const stuckStarted = yield* Deferred.make<void>();
      const poll = yield* startPoll((call) => {
        if (call !== 2) return Promise.resolve([PRIMARY, SECONDARY]);
        Deferred.doneUnsafe(stuckStarted, Exit.void);
        return new Promise(() => {});
      });
      yield* Queue.take(poll.published);

      yield* TestClock.adjust("3 seconds");
      yield* Deferred.await(stuckStarted);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Queue.take(poll.published)).toEqual([PRIMARY_URL, SECONDARY_ID]);
      expect(poll.readAsync).toHaveBeenCalledTimes(2);

      yield* TestClock.adjust("3 seconds");
      expect(yield* Queue.take(poll.published)).toEqual([PRIMARY_URL, SECONDARY_ID]);
      expect(poll.readAsync).toHaveBeenCalledTimes(3);
      expect(poll.primaryLoads).toEqual([PRIMARY_URL]);
    }),
  );

  it.effect("judges expiry when a slow failed read ends, not when it started", () =>
    Effect.gen(function* () {
      const slow = deferredReply();
      const slowStarted = yield* Deferred.make<void>();
      const lastFreshCall = SECONDARY_LIFETIME_MS / 3_000;
      const poll = yield* startPoll((call) => {
        if (call < lastFreshCall) return Promise.resolve([PRIMARY, SECONDARY]);
        Deferred.doneUnsafe(slowStarted, Exit.void);
        return slow.promise;
      });
      yield* Queue.take(poll.published);
      for (let call = 2; call < lastFreshCall; call += 1) {
        yield* TestClock.adjust("3 seconds");
        yield* Queue.take(poll.published);
      }

      // Starts 3 seconds before the credential expires and fails 6 seconds later.
      yield* TestClock.adjust("3 seconds");
      yield* Deferred.await(slowStarted);
      yield* TestClock.adjust("6 seconds");
      slow.reject(new Error("IPC unavailable"));

      expect(yield* Queue.take(poll.published)).toEqual([PRIMARY_URL]);
    }),
  );
});

function createFakeBrowserEnvironment(initial?: {
  readonly onLine?: boolean;
  readonly visibilityState?: DocumentVisibilityState;
}) {
  const windowTarget = new EventTarget();
  const documentTarget = new EventTarget();
  const connectionTarget = new EventTarget();
  let onLine = initial?.onLine ?? true;
  let visibilityState: DocumentVisibilityState = initial?.visibilityState ?? "visible";
  let nextIntervalId = 1;
  const intervals = new Map<number, () => void>();
  let windowListenerCount = 0;
  let documentListenerCount = 0;
  let connectionListenerCount = 0;
  const subscribed = Deferred.makeUnsafe<void>();

  const env: BrowserConnectivityEnvironment = {
    window: {
      addEventListener: ((type: string, listener: EventListenerOrEventListenerObject) => {
        windowListenerCount += 1;
        windowTarget.addEventListener(type, listener);
        Deferred.doneUnsafe(subscribed, Exit.void);
      }) as Window["addEventListener"],
      removeEventListener: ((type: string, listener: EventListenerOrEventListenerObject) => {
        windowListenerCount -= 1;
        windowTarget.removeEventListener(type, listener);
      }) as Window["removeEventListener"],
      setInterval: (handler) => {
        const id = nextIntervalId;
        nextIntervalId += 1;
        intervals.set(id, handler);
        return id;
      },
      clearInterval: (handle) => {
        intervals.delete(handle as number);
      },
    },
    document: {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: ((type: string, listener: EventListenerOrEventListenerObject) => {
        documentListenerCount += 1;
        documentTarget.addEventListener(type, listener);
      }) as Document["addEventListener"],
      removeEventListener: ((type: string, listener: EventListenerOrEventListenerObject) => {
        documentListenerCount -= 1;
        documentTarget.removeEventListener(type, listener);
      }) as Document["removeEventListener"],
    },
    navigator: {
      get onLine() {
        return onLine;
      },
      connection: {
        addEventListener: (type, listener) => {
          connectionListenerCount += 1;
          connectionTarget.addEventListener(type, listener);
        },
        removeEventListener: (type, listener) => {
          connectionListenerCount -= 1;
          connectionTarget.removeEventListener(type, listener);
        },
      },
    },
  };

  return {
    env,
    setOnLine: (value: boolean) => {
      onLine = value;
    },
    setVisibilityState: (value: DocumentVisibilityState) => {
      visibilityState = value;
    },
    dispatchWindow: (event: Event) => {
      windowTarget.dispatchEvent(event);
    },
    dispatchDocument: (event: Event) => {
      documentTarget.dispatchEvent(event);
    },
    dispatchConnectionChange: () => {
      connectionTarget.dispatchEvent(new Event("change"));
    },
    tickIntervals: () => {
      for (const handler of Array.from(intervals.values())) {
        handler();
      }
    },
    activeIntervalCount: () => intervals.size,
    awaitSubscribed: Deferred.await(subscribed).pipe(Effect.andThen(Effect.yieldNow)),
    listenerCounts: () => ({
      window: windowListenerCount,
      document: documentListenerCount,
      connection: connectionListenerCount,
    }),
  };
}

describe("browser connectivity and wakeups", () => {
  it.effect("recovers from a missed online event on visibilitychange, pageshow, and focus", () =>
    Effect.gen(function* () {
      const browser = createFakeBrowserEnvironment({ onLine: true, visibilityState: "visible" });
      const connectivity = createBrowserConnectivity(() => browser.env);
      const events = yield* Queue.unbounded<string>();

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* connectivity.changes.pipe(
            Stream.runForEach((status) => Queue.offer(events, status)),
            Effect.forkScoped,
          );
          yield* browser.awaitSubscribed;

          // Go offline and background the iOS web app.
          browser.setOnLine(false);
          browser.dispatchWindow(new Event("offline"));
          expect(yield* Queue.take(events)).toBe("offline");
          expect(browser.activeIntervalCount()).toBe(1);

          browser.setVisibilityState("hidden");
          browser.dispatchDocument(new Event("visibilitychange"));
          expect(browser.activeIntervalCount()).toBe(0);

          // Network returns while backgrounded without firing a window "online" event.
          browser.setOnLine(true);
          browser.setVisibilityState("visible");
          browser.dispatchDocument(new Event("visibilitychange"));
          expect(yield* Queue.take(events)).toBe("online");
          expect(browser.activeIntervalCount()).toBe(0);

          // Repeated wakeups while already online emit nothing extra.
          browser.dispatchWindow(new Event("focus"));
          browser.dispatchWindow(new Event("pageshow"));
          yield* Effect.yieldNow;
          expect(yield* Queue.size(events)).toBe(0);

          // Missed online event recovered via pageshow (e.g. BFCache / PWA restore).
          browser.setOnLine(false);
          browser.dispatchWindow(new Event("offline"));
          expect(yield* Queue.take(events)).toBe("offline");
          browser.setOnLine(true);
          browser.dispatchWindow(new Event("pageshow"));
          expect(yield* Queue.take(events)).toBe("online");

          // Missed online event recovered via focus (e.g. dismissing iOS Control Center).
          browser.setOnLine(false);
          browser.dispatchWindow(new Event("offline"));
          expect(yield* Queue.take(events)).toBe("offline");
          browser.setOnLine(true);
          browser.dispatchWindow(new Event("focus"));
          expect(yield* Queue.take(events)).toBe("online");
        }),
      );

      expect(browser.activeIntervalCount()).toBe(0);
      expect(browser.listenerCounts()).toEqual({ window: 0, document: 0, connection: 0 });
    }),
  );

  it.effect(
    "rechecks navigator.onLine while visible and offline when no foreground event fires",
    () =>
      Effect.gen(function* () {
        const browser = createFakeBrowserEnvironment({ onLine: false, visibilityState: "visible" });
        const connectivity = createBrowserConnectivity(() => browser.env);
        const events = yield* Queue.unbounded<string>();

        yield* Effect.scoped(
          Effect.gen(function* () {
            expect(yield* connectivity.status).toBe("offline");
            yield* connectivity.changes.pipe(
              Stream.runForEach((status) => Queue.offer(events, status)),
              Effect.forkScoped,
            );
            yield* browser.awaitSubscribed;

            expect(browser.activeIntervalCount()).toBe(1);

            // Still offline on the first recheck.
            browser.tickIntervals();
            yield* Effect.yieldNow;
            expect(yield* Queue.size(events)).toBe(0);

            // iOS flips navigator.onLine back to true without dispatching "online".
            browser.setOnLine(true);
            browser.tickIntervals();
            expect(yield* Queue.take(events)).toBe("online");
            expect(browser.activeIntervalCount()).toBe(0);
          }),
        );

        expect(browser.activeIntervalCount()).toBe(0);
        expect(browser.listenerCounts()).toEqual({ window: 0, document: 0, connection: 0 });
      }),
  );

  it.effect("re-syncs connectivity when navigator.connection changes", () =>
    Effect.gen(function* () {
      const browser = createFakeBrowserEnvironment({ onLine: false, visibilityState: "visible" });
      const connectivity = createBrowserConnectivity(() => browser.env);
      const events = yield* Queue.unbounded<string>();

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* connectivity.changes.pipe(
            Stream.runForEach((status) => Queue.offer(events, status)),
            Effect.forkScoped,
          );
          yield* browser.awaitSubscribed;

          browser.setOnLine(true);
          browser.dispatchConnectionChange();
          expect(yield* Queue.take(events)).toBe("online");
        }),
      );
    }),
  );

  it.effect("emits application-active wakeups on visibilitychange, pageshow, and focus", () =>
    Effect.gen(function* () {
      const browser = createFakeBrowserEnvironment({ onLine: true, visibilityState: "hidden" });
      const wakeups = createBrowserWakeups(() => browser.env);
      const events = yield* Queue.unbounded<string>();
      const scope = yield* Scope.make();

      const fiber = yield* wakeups.changes.pipe(
        Stream.runForEach((reason) => Queue.offer(events, reason)),
        Effect.forkIn(scope),
      );
      yield* browser.awaitSubscribed;

      // Hidden document ignores visibilitychange and focus.
      browser.dispatchDocument(new Event("visibilitychange"));
      browser.dispatchWindow(new Event("focus"));
      yield* Effect.yieldNow;
      expect(yield* Queue.size(events)).toBe(0);

      // Persisted BFCache pageshow wakes even before visibilityState flips.
      const persistedPageShow = Object.assign(new Event("pageshow"), { persisted: true });
      browser.dispatchWindow(persistedPageShow);
      expect(yield* Queue.take(events)).toBe("application-active");

      // Returning to visible emits wakeup on visibilitychange, pageshow, and focus.
      browser.setVisibilityState("visible");
      browser.dispatchDocument(new Event("visibilitychange"));
      expect(yield* Queue.take(events)).toBe("application-active");

      browser.dispatchWindow(new Event("pageshow"));
      expect(yield* Queue.take(events)).toBe("application-active");

      browser.dispatchWindow(new Event("focus"));
      expect(yield* Queue.take(events)).toBe("application-active");

      yield* Scope.close(scope, Exit.void);
      yield* Fiber.await(fiber);
      expect(browser.listenerCounts()).toEqual({ window: 0, document: 0, connection: 0 });
    }),
  );
});
