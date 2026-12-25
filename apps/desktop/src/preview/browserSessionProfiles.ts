// @effect-diagnostics globalFetch:off - Checks a closed jar's session with an explicit Cookie
// header, which is exactly what must not go through a profile's own cookie store.
// @effect-diagnostics nodeBuiltinImport:off - Inspects partition directories under Electron's userData path.
import type { Session } from "electron";
import { app } from "electron";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { browserProfileOwnersKey } from "@t3tools/client-runtime/preview/browser-profile-owners";
import type { PreviewAccountEvent, ThreadId } from "@t3tools/contracts";

import { makeAccountFailureLog } from "./browserAccountFailures.ts";
import { makeBrowserAccountTracker, rewriteStoredCookies } from "./browserAccounts.ts";
import { previewBrowserProfileScope } from "./browserProfileScope.ts";
import {
  EMPTY_PROFILE_MANIFEST,
  GOOGLE_ACCOUNT_LIST_URL,
  applyProfileSweep,
  countPlaintextCookies,
  foldThreadProfilesIntoProjects,
  parseGoogleAccountList,
  planProfileSweep,
  profileRecordForScope,
  readProfileManifest,
  scrubPlaintextCookies,
  writeProfileManifest,
  type BrowserProfileInventory,
  type BrowserProfileManifest,
  type GoogleSessionProbe,
} from "./browserProfiles.ts";
import type { BrowserSessionGetSessionError } from "./browserSessionErrors.ts";
import { storageCleanupEnabled } from "../storage/storageCleanupSettings.ts";

async function pathExistsAsync(target: string): Promise<boolean> {
  try {
    await NodeFSP.access(target);
    return true;
  } catch {
    return false;
  }
}

/** Ask Google whether a closed jar's session is alive, without opening the jar. */
const probeGoogleSession: GoogleSessionProbe = async (cookieHeader) => {
  const response = await fetch(GOOGLE_ACCOUNT_LIST_URL, {
    method: "POST",
    headers: { Cookie: cookieHeader, Origin: "https://accounts.google.com" },
    signal: AbortSignal.timeout(4_000),
  });
  if (!response.ok) return null;
  return {
    liveAccounts: parseGoogleAccountList(await response.text()).filter((account) => account.live)
      .length,
  };
};

export const makeBrowserSessionProfiles = (options: {
  readonly logDir: string;
  readonly serverSettingsPath: string;
  readonly runFork: (effect: Effect.Effect<void>) => unknown;
  readonly sessionsRef: SynchronizedRef.SynchronizedRef<ReadonlyMap<string, Session>>;
  readonly directoryOfPartition: (partition: string) => string;
  readonly openSession: (scope: string) => Effect.Effect<Session, BrowserSessionGetSessionError>;
}) =>
  Effect.gen(function* () {
    const { logDir, serverSettingsPath, runFork, sessionsRef, directoryOfPartition, openSession } =
      options;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

    const partitionsDir = () => NodePath.join(app.getPath("userData"), "Partitions");
    let manifestCache: BrowserProfileManifest | null = yield* Effect.promise(async () => {
      try {
        return await readProfileManifest(partitionsDir());
      } catch {
        return null;
      }
    });
    let manifestWriteQueue: Promise<void> = Promise.resolve();
    const ensureManifestLoaded = async (): Promise<BrowserProfileManifest> => {
      if (manifestCache !== null) return manifestCache;
      manifestCache = await readProfileManifest(partitionsDir()).catch(
        () => EMPTY_PROFILE_MANIFEST,
      );
      return manifestCache;
    };
    const manifest = (): BrowserProfileManifest => manifestCache ?? EMPTY_PROFILE_MANIFEST;
    const saveManifest = (next: BrowserProfileManifest): Promise<void> => {
      manifestCache = next;
      const write = manifestWriteQueue.then(async () => {
        try {
          await writeProfileManifest(partitionsDir(), next);
        } catch (cause) {
          runFork(Effect.logWarning("Could not save the browser profile manifest.", { cause }));
        }
      });
      manifestWriteQueue = write;
      return write;
    };

    const inventories = new Map<string, BrowserProfileInventory>();
    /** The owners each environment's last finished reconcile was for. */
    const reconciledOwners = new Map<string, string>();
    let hostedEnvironmentIds: ReadonlyArray<string> = [];
    const accountEventListeners = new Set<(event: PreviewAccountEvent) => void>();

    const scopeOfDirectory = (directory: string): string | null => {
      const record = manifest().profiles[directory];
      if (!record) return null;
      return record.kind === "project"
        ? previewBrowserProfileScope(record.environmentId, {
            kind: "project",
            projectId: record.ownerId,
          })
        : previewBrowserProfileScope(record.environmentId, {
            kind: "agent",
            rootThreadId: record.ownerId as ThreadId,
          });
    };

    const reportableFailure = makeAccountFailureLog();
    const accounts = makeBrowserAccountTracker({
      logPath: NodePath.join(logDir, "browser-accounts.ndjson"),
      ownerOf: (directory) => manifest().profiles[directory] ?? null,
      linksOf: () => manifest().accountLinks,
      addLink: (link) => {
        if (link.profiles[0] === link.profiles[1]) return;
        const current = manifest();
        const exists = current.accountLinks.some(
          (known) =>
            known.provider === link.provider &&
            known.profiles.includes(link.profiles[0]) &&
            known.profiles.includes(link.profiles[1]),
        );
        if (!exists) saveManifest({ ...current, accountLinks: [...current.accountLinks, link] });
      },
      removeLink: (provider, directory) => {
        const current = manifest();
        saveManifest({
          ...current,
          accountLinks: current.accountLinks.filter(
            (link) => link.provider !== provider || !link.profiles.includes(directory),
          ),
        });
      },
      openSession: (directory) => {
        const scope = scopeOfDirectory(directory);
        return scope === null
          ? Promise.resolve(null)
          : runPromise(openSession(scope).pipe(Effect.orElseSucceed(() => null)));
      },
      onEvent: (event) => {
        for (const listener of accountEventListeners) {
          try {
            listener(event);
          } catch {
            // One bad listener must not stop the notice reaching the rest.
          }
        }
      },
      onFailure: (operation, cause) => {
        runFork(
          Effect.gen(function* () {
            const report = reportableFailure(operation, cause, yield* Clock.currentTimeMillis);
            if (report === null) return;
            // The span is what carries this line into the trace file, and it wraps only
            // the line so a held-back repeat writes nothing at all.
            yield* Effect.logWarning("A browser account check failed.", report).pipe(
              Effect.withSpan("BrowserSession.accountCheckFailed"),
            );
          }),
        );
      },
    });

    const prepareProfileForSession = (scope: string, directory: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const record = profileRecordForScope(scope);
        if (record !== null && manifest().profiles[directory] === undefined) {
          const current = manifest();
          saveManifest({
            ...current,
            profiles: { ...current.profiles, [directory]: record },
          });
        }
        if (manifest().pendingScrub.includes(directory)) {
          yield* Effect.tryPromise(() => scrubPlaintextCookies(partitionsDir(), directory)).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not scrub a browser profile's old cookies.", {
                directory,
                cause,
              }),
            ),
          );
          const current = manifest();
          saveManifest({
            ...current,
            pendingScrub: current.pendingScrub.filter((name) => name !== directory),
          });
        }
      });

    /** Encrypt what a jar stored before encryption was on, before any page can load in it. */
    const encryptStoredCookies = Effect.fn("BrowserSession.encryptStoredCookies")(function* (
      directory: string,
      browserSession: Session,
    ) {
      if (!app.isPackaged || manifest().encryptedJars.includes(directory)) return;
      const plainBefore = yield* Effect.tryPromise(() =>
        countPlaintextCookies(partitionsDir(), directory),
      ).pipe(Effect.orElseSucceed(() => 0));
      if (plainBefore > 0) {
        const result = yield* Effect.tryPromise(() => rewriteStoredCookies(browserSession));
        const plainAfter = yield* Effect.tryPromise(() =>
          countPlaintextCookies(partitionsDir(), directory),
        ).pipe(Effect.orElseSucceed(() => plainBefore));
        yield* Effect.logInfo("Encrypted a browser profile's stored cookies.", {
          directory,
          ...result,
          plainBefore,
          plainAfter,
        });
        // Nothing moved: this build has encryption off, so the plain rows are all
        // the jar has and scrubbing them would sign it out of everything.
        if (plainAfter >= plainBefore) return;
      }
      const current = manifest();
      saveManifest({
        ...current,
        encryptedJars: [...current.encryptedJars, directory],
        pendingScrub: plainBefore > 0 ? [...current.pendingScrub, directory] : current.pendingScrub,
      });
    });

    const sweepProfiles = Effect.fn("BrowserSession.sweepProfiles")(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const sessions = yield* SynchronizedRef.get(sessionsRef);
      const purgeEnabled = yield* Effect.tryPromise(() =>
        storageCleanupEnabled(serverSettingsPath),
      ).pipe(Effect.orElseSucceed(() => false));
      const plan = yield* Effect.tryPromise(() =>
        planProfileSweep({
          partitionsDir: partitionsDir(),
          manifest: manifest(),
          inventories,
          hostedEnvironmentIds,
          openDirectories: new Set([...sessions.keys()].map(directoryOfPartition)),
          nowMs,
        }),
      );
      if (plan.retire.length === 0 && plan.purge.length === 0 && plan.forget.length === 0) return;
      const applied = yield* Effect.tryPromise(() =>
        applyProfileSweep({
          partitionsDir: partitionsDir(),
          manifest: manifest(),
          plan,
          nowMs,
          purgeEnabled,
        }),
      );
      saveManifest(applied.manifest);
      yield* Effect.logInfo("Browser profile sweep complete.", {
        retired: applied.retired.length,
        purged: applied.purged.length,
        failures: applied.failures,
      });
    });

    /** A count only, so the logs can show this ran without saying who is signed in. */
    const checkAccounts = Effect.fn("BrowserSession.checkAccounts")(function* () {
      yield* Effect.tryPromise(() => accounts.refreshAll()).pipe(Effect.ignoreCause({ log: true }));
      const sessions = accounts.sessions();
      yield* Effect.logInfo("Checked who is signed in to the browser profiles.", {
        sessions: sessions.length,
        live: sessions.filter((session) => session.live).length,
      });
    });

    /**
     * Folds, sweeps and opens one environment's profiles. A report with the same
     * owners as the last finished pass does nothing: cookie changes and the hourly
     * check keep the accounts current without it.
     */
    const reconcileProfiles = Effect.fn("BrowserSession.reconcileProfiles")(function* (
      inventory: BrowserProfileInventory,
    ) {
      yield* Effect.promise(() => ensureManifestLoaded());
      inventories.set(inventory.environmentId, inventory);
      hostedEnvironmentIds = inventory.hostedEnvironmentIds;
      const ownersKey = browserProfileOwnersKey(inventory);
      if (
        reconciledOwners.get(inventory.environmentId) === ownersKey &&
        // A failed fold leaves this unset, and the next report should try it again.
        manifest().migratedEnvironments.includes(inventory.environmentId)
      ) {
        return;
      }
      reconciledOwners.delete(inventory.environmentId);
      yield* SynchronizedRef.updateEffect(sessionsRef, (sessions) =>
        Effect.gen(function* () {
          if (manifest().migratedEnvironments.includes(inventory.environmentId)) return sessions;
          const nowMs = yield* Clock.currentTimeMillis;
          const result = yield* Effect.tryPromise(() =>
            foldThreadProfilesIntoProjects({
              partitionsDir: partitionsDir(),
              inventory,
              manifest: manifest(),
              openDirectories: new Set([...sessions.keys()].map(directoryOfPartition)),
              probeGoogle: probeGoogleSession,
              nowMs,
            }),
          );
          saveManifest(result.manifest);
          yield* Effect.logInfo("Folded per-thread browser profiles into projects.", {
            environmentId: inventory.environmentId,
            folded: result.folded,
          });
          return sessions;
        }),
      ).pipe(
        // Guests are waiting on this. A failed fold costs a sign-in, never the browser.
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not fold browser profiles.", { cause }),
        ),
      );
      // Sweep dead/superseded/retired profiles BEFORE opening owned profiles on
      // startup so dead-owner profiles are never added to openDirectories first
      // (which previously prevented retirement and churned their disk caches).
      yield* sweepProfiles().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not sweep browser profiles.", { cause }),
        ),
      );
      const liveProjects = new Set(inventory.projects.map((project) => project.projectId));
      const liveAgents = new Set(inventory.agentRootThreadIds);
      // Opening live owned profiles encrypts what they hold and lets the tracker
      // see who is signed in, so the page and the sign-in offers have answers.
      for (const directory of Object.keys(manifest().profiles)) {
        const record = manifest().profiles[directory];
        if (record?.environmentId !== inventory.environmentId) continue;
        const ownerAlive =
          record.kind === "project"
            ? liveProjects.has(record.ownerId)
            : liveAgents.has(record.ownerId);
        if (!ownerAlive) continue;
        if (
          !(yield* Effect.promise(() => pathExistsAsync(NodePath.join(partitionsDir(), directory))))
        ) {
          continue;
        }
        const scope = scopeOfDirectory(directory);
        if (scope !== null) yield* openSession(scope).pipe(Effect.ignore);
      }
      // A newer report that arrived meanwhile answers for itself.
      if (inventories.get(inventory.environmentId) === inventory) {
        reconciledOwners.set(inventory.environmentId, ownersKey);
      }
      yield* checkAccounts().pipe(Effect.forkDetach);
    });

    const profileCounts = Effect.fn("BrowserSession.profileCounts")(function* () {
      yield* Effect.promise(() => ensureManifestLoaded());
      const entries = yield* Effect.promise(() =>
        NodeFSP.readdir(partitionsDir()).catch(() => [] as Array<string>),
      );
      const onDisk = new Set(entries);
      return {
        // A project with no browser yet has a record but nothing stored.
        profiles: Object.keys(manifest().profiles).filter((name) => onDisk.has(name)).length,
        retired: entries.filter((name) => name.includes(".retired-")).length,
        encrypted: manifest().encryptedJars.filter((name) => onDisk.has(name)).length,
      };
    });

    return {
      accounts,
      ensureManifestLoaded,
      prepareProfileForSession,
      encryptStoredCookies,
      reconcileProfiles,
      profileKind: (directory: string) => manifest().profiles[directory]?.kind ?? null,
      maintainProfiles: () =>
        sweepProfiles().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not sweep browser profiles.", { cause }),
          ),
          Effect.andThen(checkAccounts()),
        ),
      profileCounts,
      onAccountEvent: (listener: (event: PreviewAccountEvent) => void) => {
        accountEventListeners.add(listener);
        return () => {
          accountEventListeners.delete(listener);
        };
      },
    };
  });
