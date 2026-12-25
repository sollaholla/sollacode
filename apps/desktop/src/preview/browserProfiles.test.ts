// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Exercises real cookie files on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import type { Session } from "electron";

const encodeJsonSync = Schema.encodeSync(Schema.UnknownFromJsonString);

let mockUserDataDir: string | null = null;

vi.mock("electron", () => ({
  app: {
    getPath: () => mockUserDataDir ?? NodePath.dirname(partitionsDir),
  },
}));

import {
  EMPTY_PROFILE_MANIFEST,
  PROFILE_MANIFEST_FILE,
  RETIRED_PROFILE_RETENTION_MS,
  UNOWNED_PROFILE_MIN_AGE_MS,
  agentProfileScope,
  applyProfileSweep,
  cookieSiteGroup,
  countPlaintextCookies,
  foldThreadProfilesIntoProjects,
  parseGoogleAccountList,
  planProfileSweep,
  profileDirectoryForScope,
  projectProfileScope,
  readProfileManifest,
  type BrowserProfileInventory,
  type GoogleSessionProbe,
} from "./browserProfiles.ts";
import { ACCOUNT_FAILURE_REPORT_INTERVAL_MS } from "./browserAccountFailures.ts";
import { makeBrowserSessionProfiles } from "./browserSessionProfiles.ts";

const ENVIRONMENT = "env-1";
const FILETIME_OFFSET_MS = 11_644_473_600_000;
const NOW = 1_800_000_000_000;

let partitionsDir: string;

interface SeedCookie {
  readonly host: string;
  readonly name: string;
  readonly value: string;
  readonly seenMs: number;
}

function seedJar(directory: string, cookies: ReadonlyArray<SeedCookie>): void {
  const profile = NodePath.join(partitionsDir, directory);
  NodeFS.mkdirSync(profile, { recursive: true });
  const database = new NodeSqlite.DatabaseSync(NodePath.join(profile, "Cookies"));
  database.exec(`CREATE TABLE IF NOT EXISTS cookies (
    host_key TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL,
    value TEXT NOT NULL, encrypted_value BLOB NOT NULL DEFAULT x'',
    last_access_utc INTEGER NOT NULL,
    UNIQUE (host_key, name, path))`);
  const insert = database.prepare(
    "INSERT OR REPLACE INTO cookies (host_key, name, path, value, last_access_utc) VALUES (?, ?, '/', ?, ?)",
  );
  for (const cookie of cookies) {
    insert.run(
      cookie.host,
      cookie.name,
      cookie.value,
      (cookie.seenMs + FILETIME_OFFSET_MS) * 1_000,
    );
  }
  database.close();
}

function cookiesIn(
  directory: string,
): ReadonlyArray<{ host_key: string; name: string; value: string }> {
  const database = new NodeSqlite.DatabaseSync(NodePath.join(partitionsDir, directory, "Cookies"), {
    readOnly: true,
  });
  try {
    return database
      .prepare("SELECT host_key, name, value FROM cookies ORDER BY host_key, name")
      .all() as unknown as ReadonlyArray<{ host_key: string; name: string; value: string }>;
  } finally {
    database.close();
  }
}

const threadDirectory = (threadId: string) =>
  profileDirectoryForScope(agentProfileScope(ENVIRONMENT, threadId));
const projectDirectory = (projectId: string) =>
  profileDirectoryForScope(projectProfileScope(ENVIRONMENT, projectId));

const inventory = (overrides: Partial<BrowserProfileInventory> = {}): BrowserProfileInventory => ({
  environmentId: ENVIRONMENT,
  projects: [{ projectId: "project-a", threadIds: ["thread-1", "thread-2"] }],
  agentRootThreadIds: [],
  hostedEnvironmentIds: [ENVIRONMENT],
  ...overrides,
});

const noLiveGoogle: GoogleSessionProbe = async () => ({ liveAccounts: 0 });

beforeEach(() => {
  partitionsDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "browser-profiles-"));
});

afterEach(() => {
  NodeFS.rmSync(partitionsDir, { recursive: true, force: true });
});

describe("cookieSiteGroup", () => {
  it("groups subdomains and keeps Google's domains together", () => {
    expect(cookieSiteGroup(".app.example.com")).toBe("example.com");
    expect(cookieSiteGroup("www.example.co.uk")).toBe("example.co.uk");
    expect(cookieSiteGroup(".google.com")).toBe("google");
    expect(cookieSiteGroup("accounts.google.com")).toBe("google");
    expect(cookieSiteGroup(".youtube.com")).toBe("google");
    expect(cookieSiteGroup("localhost")).toBe("localhost");
  });
});

describe("parseGoogleAccountList", () => {
  const row = (email: string, valid: number, signedOut: number | null) => {
    const account: Array<unknown> = Array.from({ length: 17 }, () => null);
    account[3] = email;
    account[9] = valid;
    account[14] = signedOut;
    return account;
  };

  it("reports a remembered but signed out account as not live", () => {
    const body = JSON.stringify([
      "gaia.l.a.r",
      [row("work@example.com", 1, null), row("old@example.com", 0, 1)],
    ]);
    expect(parseGoogleAccountList(body)).toEqual([
      { email: "work@example.com", live: true },
      { email: "old@example.com", live: false },
    ]);
  });
});

describe("foldThreadProfilesIntoProjects", () => {
  it("merges a project's thread folders, keeping the freshest sign-in per site", async () => {
    seedJar(threadDirectory("thread-1"), [
      { host: ".site-a.com", name: "session", value: "older", seenMs: NOW - 5_000 },
      { host: ".site-b.com", name: "session", value: "only-in-1", seenMs: NOW - 5_000 },
    ]);
    seedJar(threadDirectory("thread-2"), [
      { host: ".site-a.com", name: "session", value: "newer", seenMs: NOW - 1_000 },
    ]);

    const result = await foldThreadProfilesIntoProjects({
      partitionsDir,
      inventory: inventory(),
      manifest: EMPTY_PROFILE_MANIFEST,
      openDirectories: new Set(),
      probeGoogle: noLiveGoogle,
      nowMs: NOW,
    });

    const target = projectDirectory("project-a");
    expect(cookiesIn(target)).toEqual([
      { host_key: ".site-a.com", name: "session", value: "newer" },
      { host_key: ".site-b.com", name: "session", value: "only-in-1" },
    ]);
    expect(result.manifest.migratedEnvironments).toEqual([ENVIRONMENT]);
    expect(result.manifest.profiles[target]).toEqual({
      environmentId: ENVIRONMENT,
      kind: "project",
      ownerId: "project-a",
    });
    expect(NodeFS.existsSync(NodePath.join(partitionsDir, threadDirectory("thread-1")))).toBe(
      false,
    );
    expect(NodeFS.existsSync(NodePath.join(partitionsDir, threadDirectory("thread-2")))).toBe(
      false,
    );
    const retired = NodeFS.readdirSync(partitionsDir).filter((name) => name.includes(".retired-"));
    expect(retired).toHaveLength(1);
  });

  it("takes Google from the folder Google says is signed in, not the newest one", async () => {
    seedJar(threadDirectory("thread-1"), [
      { host: ".google.com", name: "SID", value: "live-session", seenMs: NOW - 90_000 },
      { host: ".youtube.com", name: "LOGIN_INFO", value: "live-yt", seenMs: NOW - 90_000 },
    ]);
    seedJar(threadDirectory("thread-2"), [
      { host: ".google.com", name: "SID", value: "dead-session", seenMs: NOW - 1_000 },
      { host: ".youtube.com", name: "LOGIN_INFO", value: "dead-yt", seenMs: NOW - 1_000 },
    ]);

    await foldThreadProfilesIntoProjects({
      partitionsDir,
      inventory: inventory(),
      manifest: EMPTY_PROFILE_MANIFEST,
      openDirectories: new Set(),
      probeGoogle: async (header) => ({ liveAccounts: header.includes("live-session") ? 1 : 0 }),
      nowMs: NOW,
    });

    expect(cookiesIn(projectDirectory("project-a"))).toEqual([
      { host_key: ".google.com", name: "SID", value: "live-session" },
      { host_key: ".youtube.com", name: "LOGIN_INFO", value: "live-yt" },
    ]);
  });

  it("takes nothing from a deleted thread's folder, and asks Google nothing about it", async () => {
    const asked: Array<string> = [];
    seedJar("t3code-preview-" + "a".repeat(20), [
      { host: ".google.com", name: "SID", value: "orphan-session", seenMs: NOW - 1_000 },
    ]);

    await foldThreadProfilesIntoProjects({
      partitionsDir,
      inventory: inventory({ projects: [{ projectId: "project-a", threadIds: [] }] }),
      manifest: EMPTY_PROFILE_MANIFEST,
      openDirectories: new Set(),
      probeGoogle: async (header) => {
        asked.push(header);
        return { liveAccounts: 1 };
      },
      nowMs: NOW,
    });

    expect(asked).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(partitionsDir, projectDirectory("project-a")))).toBe(
      false,
    );
  });

  it("leaves an agent's folder alone and records it as the agent's", async () => {
    const agentDirectory = threadDirectory("agent-thread");
    seedJar(agentDirectory, [
      { host: ".site-a.com", name: "session", value: "agent", seenMs: NOW },
    ]);

    const result = await foldThreadProfilesIntoProjects({
      partitionsDir,
      inventory: inventory({
        projects: [{ projectId: "project-a", threadIds: [] }],
        agentRootThreadIds: ["agent-thread"],
      }),
      manifest: EMPTY_PROFILE_MANIFEST,
      openDirectories: new Set(),
      probeGoogle: noLiveGoogle,
      nowMs: NOW,
    });

    expect(cookiesIn(agentDirectory)).toEqual([
      { host_key: ".site-a.com", name: "session", value: "agent" },
    ]);
    expect(result.manifest.profiles[agentDirectory]).toEqual({
      environmentId: ENVIRONMENT,
      kind: "agent",
      ownerId: "agent-thread",
    });
  });

  it("never replaces a project folder that already exists", async () => {
    seedJar(projectDirectory("project-a"), [
      { host: ".site-a.com", name: "session", value: "current", seenMs: NOW },
    ]);
    seedJar(threadDirectory("thread-1"), [
      { host: ".site-a.com", name: "session", value: "stale", seenMs: NOW + 5_000 },
    ]);

    await foldThreadProfilesIntoProjects({
      partitionsDir,
      inventory: inventory(),
      manifest: EMPTY_PROFILE_MANIFEST,
      openDirectories: new Set(),
      probeGoogle: noLiveGoogle,
      nowMs: NOW,
    });

    expect(cookiesIn(projectDirectory("project-a"))).toEqual([
      { host_key: ".site-a.com", name: "session", value: "current" },
    ]);
  });

  it("asks Google about a copied session only once", async () => {
    const asked: Array<string> = [];
    for (const thread of ["thread-1", "thread-2"]) {
      seedJar(threadDirectory(thread), [
        { host: ".google.com", name: "SID", value: "same-session", seenMs: NOW },
      ]);
    }
    await foldThreadProfilesIntoProjects({
      partitionsDir,
      inventory: inventory(),
      manifest: EMPTY_PROFILE_MANIFEST,
      openDirectories: new Set(),
      probeGoogle: async (header) => {
        asked.push(header);
        return { liveAccounts: 0 };
      },
      nowMs: NOW,
    });
    expect(asked).toHaveLength(1);
  });
});

describe("planProfileSweep", () => {
  const unowned = "t3code-preview-" + "b".repeat(20);
  const inventories = () => new Map([[ENVIRONMENT, inventory()]]);
  const migrated = { ...EMPTY_PROFILE_MANIFEST, migratedEnvironments: [ENVIRONMENT] };
  const age = (directory: string, ageMs: number) => {
    const time = new Date(NOW - ageMs);
    const profile = NodePath.join(partitionsDir, directory);
    NodeFS.utimesSync(NodePath.join(profile, "Cookies"), time, time);
  };

  it("retires a folder whose project is gone and forgets its record once it moves", async () => {
    const directory = projectDirectory("project-gone");
    seedJar(directory, [{ host: ".site.com", name: "a", value: "b", seenMs: NOW }]);
    const manifest = {
      ...migrated,
      profiles: {
        [directory]: { environmentId: ENVIRONMENT, kind: "project", ownerId: "project-gone" },
      },
      accountLinks: [{ provider: "google", profiles: [directory, "other"] }],
    } as typeof migrated;
    const plan = await planProfileSweep({
      partitionsDir,
      manifest,
      inventories: inventories(),
      hostedEnvironmentIds: [ENVIRONMENT],
      openDirectories: new Set(),
      nowMs: NOW,
    });
    expect(plan.retire).toEqual([directory]);

    const applied = await applyProfileSweep({
      partitionsDir,
      manifest,
      plan,
      nowMs: NOW,
      purgeEnabled: true,
    });
    expect(applied.manifest.profiles[directory]).toBeUndefined();
    expect(applied.manifest.accountLinks).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(partitionsDir, directory))).toBe(false);
  });

  it("keeps a folder for an environment that has not reported yet", async () => {
    const directory = projectDirectory("project-elsewhere");
    seedJar(directory, [{ host: ".site.com", name: "a", value: "b", seenMs: NOW }]);
    const plan = await planProfileSweep({
      partitionsDir,
      manifest: {
        ...migrated,
        profiles: {
          [directory]: { environmentId: "env-2", kind: "project", ownerId: "project-elsewhere" },
        },
      },
      inventories: inventories(),
      hostedEnvironmentIds: [ENVIRONMENT, "env-2"],
      openDirectories: new Set(),
      nowMs: NOW,
    });
    expect(plan.retire).toEqual([]);
  });

  it("waits on an unowned folder until every environment is folded and it has gone idle", async () => {
    seedJar(unowned, [{ host: ".site.com", name: "a", value: "b", seenMs: NOW }]);
    age(unowned, UNOWNED_PROFILE_MIN_AGE_MS + 1_000);

    const notFolded = await planProfileSweep({
      partitionsDir,
      manifest: migrated,
      inventories: inventories(),
      hostedEnvironmentIds: [ENVIRONMENT, "env-2"],
      openDirectories: new Set(),
      nowMs: NOW,
    });
    expect(notFolded.retire).toEqual([]);

    const folded = await planProfileSweep({
      partitionsDir,
      manifest: migrated,
      inventories: inventories(),
      hostedEnvironmentIds: [ENVIRONMENT],
      openDirectories: new Set(),
      nowMs: NOW,
    });
    expect(folded.retire).toEqual([unowned]);
  });

  it("does not retire a recently used unowned folder, or one that is open", async () => {
    seedJar(unowned, [{ host: ".site.com", name: "a", value: "b", seenMs: NOW }]);
    age(unowned, 1_000);
    expect(
      (
        await planProfileSweep({
          partitionsDir,
          manifest: migrated,
          inventories: inventories(),
          hostedEnvironmentIds: [ENVIRONMENT],
          openDirectories: new Set(),
          nowMs: NOW,
        })
      ).retire,
    ).toEqual([]);

    age(unowned, UNOWNED_PROFILE_MIN_AGE_MS + 1_000);
    expect(
      (
        await planProfileSweep({
          partitionsDir,
          manifest: migrated,
          inventories: inventories(),
          hostedEnvironmentIds: [ENVIRONMENT],
          openDirectories: new Set([unowned]),
          nowMs: NOW,
        })
      ).retire,
    ).toEqual([]);
  });

  it("purges retired folders only after their window, and never when cleanup is off", async () => {
    const expired = `${unowned}.retired-${NOW - RETIRED_PROFILE_RETENTION_MS - 1}`;
    const recent = `${unowned}.retired-${NOW - 1_000}`;
    NodeFS.mkdirSync(NodePath.join(partitionsDir, expired));
    NodeFS.mkdirSync(NodePath.join(partitionsDir, recent));
    const plan = await planProfileSweep({
      partitionsDir,
      manifest: migrated,
      inventories: inventories(),
      hostedEnvironmentIds: [ENVIRONMENT],
      openDirectories: new Set(),
      nowMs: NOW,
    });
    expect(plan.purge).toEqual([expired]);

    await applyProfileSweep({
      partitionsDir,
      manifest: migrated,
      plan,
      nowMs: NOW,
      purgeEnabled: false,
    });
    expect(NodeFS.existsSync(NodePath.join(partitionsDir, expired))).toBe(true);

    await applyProfileSweep({
      partitionsDir,
      manifest: migrated,
      plan,
      nowMs: NOW,
      purgeEnabled: true,
    });
    expect(NodeFS.existsSync(NodePath.join(partitionsDir, expired))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(partitionsDir, recent))).toBe(true);
  });

  it("ignores anything that does not look like a profile", async () => {
    NodeFS.mkdirSync(NodePath.join(partitionsDir, "something-else"));
    NodeFS.writeFileSync(NodePath.join(partitionsDir, PROFILE_MANIFEST_FILE), "{}");
    const plan = await planProfileSweep({
      partitionsDir,
      manifest: migrated,
      inventories: inventories(),
      hostedEnvironmentIds: [ENVIRONMENT],
      openDirectories: new Set(),
      nowMs: NOW,
    });
    expect(plan).toEqual({ retire: [], purge: [], forget: [] });
  });

  it("ignores GPU/Dawn and Service Worker cache churn when deciding orphan partition idle age", async () => {
    seedJar(unowned, [{ host: ".site.com", name: "a", value: "b", seenMs: NOW }]);
    age(unowned, UNOWNED_PROFILE_MIN_AGE_MS + 1_000);
    for (const rel of [
      "GPUCache/data_0",
      "DawnWebGPUCache/shader.bin",
      "Service Worker/CacheStorage/entry",
      "Service Worker/ScriptCache/script.js",
    ]) {
      const target = NodePath.join(partitionsDir, unowned, rel);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.writeFileSync(target, "cache-churn");
      NodeFS.utimesSync(target, new Date(NOW), new Date(NOW));
    }
    const plan = await planProfileSweep({
      partitionsDir,
      manifest: migrated,
      inventories: inventories(),
      hostedEnvironmentIds: [ENVIRONMENT],
      openDirectories: new Set(),
      nowMs: NOW,
    });
    expect(plan.retire).toEqual([unowned]);
  });

  effectIt.effect(
    "reconcileProfiles sweeps dead-owner and orphan partitions before opening live owned profiles and preserves live cookies",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const fakeUserData = NodePath.join(NodePath.dirname(partitionsDir), "reconcile-userdata");
        const realPartitionsDir = NodePath.join(fakeUserData, "Partitions");
        NodeFS.mkdirSync(realPartitionsDir, { recursive: true });
        mockUserDataDir = fakeUserData;
        const previousPartitionsDir = partitionsDir;
        partitionsDir = realPartitionsDir;
        try {
          const liveDir = projectDirectory("project-a");
          const deadDir = projectDirectory("project-gone");
          seedJar(liveDir, [
            { host: ".site-a.com", name: "session", value: "keep-me", seenMs: NOW },
          ]);
          seedJar(deadDir, [
            { host: ".gone.com", name: "session", value: "retire-me", seenMs: NOW },
          ]);
          seedJar(unowned, [
            { host: ".orphan.com", name: "session", value: "orphan", seenMs: NOW },
          ]);
          age(unowned, UNOWNED_PROFILE_MIN_AGE_MS + 1_000);

          NodeFS.writeFileSync(
            NodePath.join(realPartitionsDir, PROFILE_MANIFEST_FILE),
            encodeJsonSync({
              version: 1,
              migratedEnvironments: [ENVIRONMENT],
              profiles: {
                [liveDir]: { environmentId: ENVIRONMENT, kind: "project", ownerId: "project-a" },
                [deadDir]: { environmentId: ENVIRONMENT, kind: "project", ownerId: "project-gone" },
              },
              encryptedJars: [liveDir, deadDir],
              pendingScrub: [],
              accountLinks: [],
            }),
          );

          const openedScopes: Array<string> = [];
          const sessionsRef = SynchronizedRef.makeUnsafe<ReadonlyMap<string, Session>>(new Map());
          const fakeSession = {
            cookies: {
              get: async () => [],
              set: async () => undefined,
              flushStore: async () => undefined,
            },
          } as unknown as Session;
          const settingsPath = NodePath.join(fakeUserData, "settings.json");
          NodeFS.writeFileSync(settingsPath, encodeJsonSync({ storageCleanupEnabled: true }));

          const manager = yield* makeBrowserSessionProfiles({
            logDir: fakeUserData,
            serverSettingsPath: settingsPath,
            runFork: () => undefined,
            sessionsRef,
            directoryOfPartition: (partition) => partition.replace(/^persist:/u, ""),
            openSession: (scope) =>
              Effect.sync(() => {
                openedScopes.push(scope);
                return fakeSession;
              }),
          });

          yield* manager.reconcileProfiles(inventory());

          // Dead-owner and orphan partitions must be retired BEFORE live profiles open and must NEVER be opened.
          expect(openedScopes).toEqual([projectProfileScope(ENVIRONMENT, "project-a")]);
          expect(NodeFS.existsSync(NodePath.join(realPartitionsDir, deadDir))).toBe(false);
          expect(NodeFS.existsSync(NodePath.join(realPartitionsDir, unowned))).toBe(false);
          // Live owned profile and its cookies remain intact.
          expect(cookiesIn(liveDir)).toEqual([
            { host_key: ".site-a.com", name: "session", value: "keep-me" },
          ]);
        } finally {
          partitionsDir = previousPartitionsDir;
          mockUserDataDir = null;
          NodeFS.rmSync(fakeUserData, { recursive: true, force: true });
        }
      }),
  );
});

describe("account check failures", () => {
  effectIt.effect("logs a readable, private reason once an hour while it repeats", () => {
    const directory = projectDirectory("project-a");
    const secrets = [
      "cookie-value-abc123",
      "ya29.made-up-token",
      "ada@example.com",
      "https://mail.example.com",
      directory,
    ];
    const cause = Object.assign(new Error(`${secrets.join(" ")} is not valid JSON`), {
      code: "ENOENT",
      syscall: "open",
      path: `/Users/me/Partitions/${directory}/Cookies`,
    });
    const session = {
      cookies: {
        on: () => undefined,
        get: async () => {
          throw cause;
        },
      },
    } as unknown as Session;

    const logged: Array<unknown> = [];
    const captureLogs = Logger.make(({ message }) => {
      logged.push(message);
    });
    const spans: Array<Tracer.NativeSpan> = [];
    const recordingTracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const failureSpans = () =>
      spans.filter((span) => span.name === "BrowserSession.accountCheckFailed");

    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const started: Array<Effect.Effect<void>> = [];
      const manager = yield* makeBrowserSessionProfiles({
        logDir: partitionsDir,
        serverSettingsPath: NodePath.join(partitionsDir, "settings.json"),
        runFork: (effect) => started.push(effect),
        sessionsRef: SynchronizedRef.makeUnsafe<ReadonlyMap<string, Session>>(new Map()),
        directoryOfPartition: (partition) => partition,
        openSession: () => Effect.succeed(session),
      });
      manager.accounts.attach(directory, session);
      const check = Effect.gen(function* () {
        yield* Effect.promise(() => manager.accounts.refresh(directory));
        yield* Effect.all(started.splice(0));
        return { logged: logged.splice(0), spans: failureSpans().length };
      });
      const report = (provider: string, repeatsSinceLastReport: number) => [
        "A browser account check failed.",
        {
          operation: `refresh ${provider}`,
          errorName: "Error",
          errorMessage: "ENOENT open",
          repeatsSinceLastReport,
        },
      ];
      const providers = ["google", "github", "microsoft", "apple"];

      expect(yield* check).toEqual({
        logged: providers.map((provider) => report(provider, 0)),
        spans: providers.length,
      });
      // Held back: no log line, and no empty span written to the trace file either.
      expect(yield* check).toEqual({ logged: [], spans: providers.length });
      yield* TestClock.adjust(ACCOUNT_FAILURE_REPORT_INTERVAL_MS - 1);
      expect(yield* check).toEqual({ logged: [], spans: providers.length });
      yield* TestClock.adjust(1);
      expect(yield* check).toEqual({
        logged: providers.map((provider) => report(provider, 2)),
        spans: providers.length * 2,
      });

      // The trace file stores the line as the text of a span event.
      const traced = failureSpans().flatMap((span) => span.events.map(([name]) => name));
      expect(traced).toHaveLength(providers.length * 2);
      expect(traced[0]).toContain("ENOENT open");
      const everything = encodeJsonSync(
        failureSpans().map((span) => [span.name, [...span.attributes], span.events.map(String)]),
      );
      for (const secret of secrets) expect(everything).not.toContain(secret);
    }).pipe(
      Effect.provide(
        Logger.layer([captureLogs, Logger.tracerLogger], { mergeWithExisting: false }),
      ),
      Effect.withTracer(recordingTracer),
    );
  });
});

describe("cookie verification helpers", () => {
  it("counts rows still stored in plain text", async () => {
    seedJar(threadDirectory("thread-1"), [
      { host: ".site.com", name: "a", value: "plain", seenMs: NOW },
      { host: ".site.com", name: "b", value: "", seenMs: NOW },
    ]);
    expect(await countPlaintextCookies(partitionsDir, threadDirectory("thread-1"))).toBe(1);
  });

  it("treats an unreadable manifest as nothing migrated yet", async () => {
    NodeFS.writeFileSync(NodePath.join(partitionsDir, PROFILE_MANIFEST_FILE), "not json");
    expect(await readProfileManifest(partitionsDir)).toEqual(EMPTY_PROFILE_MANIFEST);
  });
});
