// @effect-diagnostics nodeBuiltinImport:off - Exercises real profile folders on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import type { Cookie, Session } from "electron";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { afterEach, beforeEach, describe, expect, vi } from "vite-plus/test";

import type { PreviewAccountEvent } from "@t3tools/contracts";

const { fold } = vi.hoisted(() => ({ fold: vi.fn() }));
let userDataDir: string;

vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: () => userDataDir },
}));

vi.mock("./browserProfiles.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./browserProfiles.ts")>();
  fold.mockImplementation(original.foldThreadProfilesIntoProjects);
  return { ...original, foldThreadProfilesIntoProjects: fold };
});

import {
  PROFILE_MANIFEST_FILE,
  profileDirectoryForScope,
  projectProfileScope,
  type BrowserProfileInventory,
} from "./browserProfiles.ts";
import { makeBrowserSessionProfiles } from "./browserSessionProfiles.ts";

const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);
const ENVIRONMENT = "env-1";
const ACCOUNT = "ada@example.com";

const scopeOf = (projectId: string) => projectProfileScope(ENVIRONMENT, projectId);
const directoryOf = (projectId: string) => profileDirectoryForScope(scopeOf(projectId));

const inventory = (...projectIds: ReadonlyArray<string>): BrowserProfileInventory => ({
  environmentId: ENVIRONMENT,
  projects: projectIds.map((projectId) => ({ projectId, threadIds: [] })),
  agentRootThreadIds: [],
  hostedEnvironmentIds: [ENVIRONMENT],
});

/** One row of Google's account list, in the positions the parser reads. */
const googleAccountList = () => {
  const row: Array<unknown> = Array.from({ length: 17 }, () => null);
  row[3] = ACCOUNT;
  row[9] = 1;
  return encodeJson(["gaia.l.a.r", [row]]);
};

/** A profile signed in to Google, whose cookies can change the way Chromium reports it. */
function signedInSession() {
  const listeners: Array<
    (event: unknown, cookie: Cookie, cause: string, removed: boolean) => void
  > = [];
  let signedIn = true;
  const sid = (value: string) =>
    ({ name: "SID", domain: ".google.com", path: "/", secure: true, value }) as Cookie;
  const cookies = {
    on: (_event: string, listener: (typeof listeners)[number]) => listeners.push(listener),
    get: async (filter: { readonly name?: string }) =>
      signedIn && filter.name === "SID" ? [sid("first")] : [],
    set: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  };
  return {
    cookies,
    session: {
      cookies,
      fetch: async () => new Response(googleAccountList(), { status: 200 }),
    } as unknown as Session,
    rotate: (value: string) => {
      for (const listener of listeners) listener({}, sid(value), "inserted", false);
    },
    signOut: () => {
      signedIn = false;
      for (const listener of listeners) listener({}, sid("first"), "expired", true);
    },
  };
}

/** The manager over real folders, with sessions attached the way `getSession` does it. */
const makeManager = Effect.fn(function* () {
  const opened: Array<string> = [];
  const events: Array<PreviewAccountEvent> = [];
  const sessions = new Map<string, ReturnType<typeof signedInSession>>();
  const manager = yield* makeBrowserSessionProfiles({
    logDir: userDataDir,
    serverSettingsPath: NodePath.join(userDataDir, "settings.json"),
    runFork: () => undefined,
    sessionsRef: SynchronizedRef.makeUnsafe<ReadonlyMap<string, Session>>(new Map()),
    directoryOfPartition: (partition) => partition,
    openSession: (scope) =>
      Effect.sync(() => {
        opened.push(scope);
        const directory = profileDirectoryForScope(scope);
        const browser = sessions.get(directory) ?? signedInSession();
        sessions.set(directory, browser);
        manager.accounts.attach(directory, browser.session);
        return browser.session;
      }),
  });
  manager.onAccountEvent((event) => events.push(event));
  const browserOf = (projectId: string) => {
    const browser = sessions.get(directoryOf(projectId));
    if (!browser) throw new Error(`No browser was opened for ${projectId}`);
    return browser;
  };
  return { manager, opened, events, browserOf };
});

/** Runs a test with a queue that receives one item per finished account check. */
const withAccountChecks = <A, E>(
  use: (checks: Queue.Queue<void>) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const checks = yield* Queue.unbounded<void>();
    const logger = Logger.make(({ message }) => {
      if (String(message).includes("Checked who is signed in")) {
        Queue.offerUnsafe(checks, undefined);
      }
    });
    return yield* use(checks).pipe(Effect.provide(Logger.layer([logger])));
  });

describe("reconcileProfiles", () => {
  beforeEach(() => {
    userDataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-session-profiles-"));
    const partitions = NodePath.join(userDataDir, "Partitions");
    const projects = ["project-a", "project-b"];
    for (const projectId of projects) {
      NodeFS.mkdirSync(NodePath.join(partitions, directoryOf(projectId)), { recursive: true });
    }
    NodeFS.writeFileSync(
      NodePath.join(partitions, PROFILE_MANIFEST_FILE),
      encodeJson({
        version: 1,
        migratedEnvironments: [ENVIRONMENT],
        profiles: Object.fromEntries(
          projects.map((projectId) => [
            directoryOf(projectId),
            { environmentId: ENVIRONMENT, kind: "project", ownerId: projectId },
          ]),
        ),
        encryptedJars: [],
        pendingScrub: [],
        accountLinks: [
          { provider: "google", profiles: [directoryOf("project-a"), directoryOf("project-b")] },
        ],
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    fold.mockClear();
    NodeFS.rmSync(userDataDir, { recursive: true, force: true });
  });

  it.effect("opens every profile once, then nothing until the owners change", () =>
    withAccountChecks((checks) =>
      Effect.gen(function* () {
        const { manager, opened } = yield* makeManager();

        yield* manager.reconcileProfiles(inventory("project-a", "project-b"));
        yield* Queue.take(checks);
        expect(opened.splice(0).toSorted()).toEqual([scopeOf("project-a"), scopeOf("project-b")]);

        // The same owners in another order, and with a new chat, are the same report.
        yield* manager.reconcileProfiles(inventory("project-b", "project-a"));
        yield* manager.reconcileProfiles({
          ...inventory("project-a"),
          projects: [
            { projectId: "project-a", threadIds: ["new-chat"] },
            { projectId: "project-b", threadIds: [] },
          ],
        });
        expect(opened).toEqual([]);

        // A new project's first browser tab records its profile and makes its folder.
        const added = directoryOf("project-c");
        yield* manager.prepareProfileForSession(scopeOf("project-c"), added);
        NodeFS.mkdirSync(NodePath.join(userDataDir, "Partitions", added));
        yield* manager.reconcileProfiles(inventory("project-a", "project-b", "project-c"));
        yield* Queue.take(checks);
        expect(opened.toSorted()).toEqual([
          scopeOf("project-a"),
          scopeOf("project-b"),
          scopeOf("project-c"),
        ]);
        // A check started by a repeat would have finished before the last one.
        expect(yield* Queue.size(checks)).toBe(0);
      }),
    ),
  );

  it.effect("still syncs a sign-in change and a sign-out after a skipped repeat", () =>
    withAccountChecks((checks) =>
      Effect.gen(function* () {
        const { manager, events, browserOf } = yield* makeManager();
        const report = inventory("project-a", "project-b");
        yield* manager.reconcileProfiles(report);
        yield* Queue.take(checks);
        yield* manager.reconcileProfiles(report);
        const liveIn = (projectId: string) =>
          manager.accounts
            .sessions()
            .some((entry) => entry.directory === directoryOf(projectId) && entry.live);
        expect([liveIn("project-a"), liveIn("project-b")]).toEqual([true, true]);

        // The tracker re-reads a profile two seconds after its cookies change.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        browserOf("project-a").rotate("second");
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
        expect(browserOf("project-b").cookies.set).toHaveBeenCalledWith(
          expect.objectContaining({ name: "SID", value: "second" }),
        );

        browserOf("project-a").signOut();
        expect(events).toContainEqual(
          expect.objectContaining({
            reason: "signed-out",
            identity: ACCOUNT,
            directory: directoryOf("project-a"),
          }),
        );
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
        expect([liveIn("project-a"), liveIn("project-b")]).toEqual([false, true]);
        yield* Effect.promise(() => manager.accounts.flushLog?.() ?? Promise.resolve());
      }),
    ),
  );

  it.effect("tries a failed fold again when the same owners are reported", () =>
    withAccountChecks((checks) =>
      Effect.gen(function* () {
        const { manager } = yield* makeManager();
        const report = { ...inventory("project-a"), environmentId: "env-2" };
        fold.mockRejectedValueOnce(new Error("The folder is busy"));

        yield* manager.reconcileProfiles(report);
        yield* Queue.take(checks);
        yield* manager.reconcileProfiles(report);
        expect(fold).toHaveBeenCalledTimes(2);
        yield* Queue.take(checks);

        // The second fold worked, so a third report has nothing left to do.
        yield* manager.reconcileProfiles(report);
        expect(fold).toHaveBeenCalledTimes(2);
      }),
    ),
  );
});
