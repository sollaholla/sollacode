import type { Session } from "electron";
import { session } from "electron";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as Layer from "effect/Layer";
import * as SynchronizedRef from "effect/SynchronizedRef";

import type { PreviewAccountEvent, PreviewDownload } from "@t3tools/contracts";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import type { BrowserAccountTracker } from "./browserAccounts.ts";
import type { BrowserProfileInventory } from "./browserProfiles.ts";
import {
  DOWNLOAD_ALLOWLIST_FILE_NAME,
  makeBrowserSessionDownloads,
  type DownloadApprovalEvent,
} from "./browserSessionDownloads.ts";
import {
  BrowserSessionCacheClearError,
  BrowserSessionCreationError,
  BrowserSessionDownloadDirectoryError,
  BrowserSessionError,
  BrowserSessionGetSessionError,
  BrowserSessionPartitionDerivationError,
  BrowserSessionStorageClearError,
  isBrowserSessionError,
  isBrowserSessionGetSessionError,
} from "./browserSessionErrors.ts";
import {
  isAppTabAudioCapture,
  makeBrowserSessionInstrumentation,
  type BrowserSessionNetworkEvent,
} from "./browserSessionInstrumentation.ts";
import { makeBrowserSessionProfiles } from "./browserSessionProfiles.ts";

export {
  BrowserSessionCacheClearError,
  BrowserSessionCreationError,
  BrowserSessionDownloadDirectoryError,
  BrowserSessionError,
  BrowserSessionGetSessionError,
  BrowserSessionPartitionDerivationError,
  BrowserSessionStorageClearError,
  DOWNLOAD_ALLOWLIST_FILE_NAME,
  isAppTabAudioCapture,
  isBrowserSessionError,
  isBrowserSessionGetSessionError,
  type BrowserSessionNetworkEvent,
  type DownloadApprovalEvent,
};

const PREVIEW_PARTITION_PREFIX = "persist:t3code-preview-";

export class BrowserSession extends Context.Service<
  BrowserSession,
  {
    readonly getPartition: (
      scope: string,
    ) => Effect.Effect<string, BrowserSessionPartitionDerivationError>;
    readonly isPartition: (partition: string) => boolean;
    /**
     * Take in what exists in an environment. The first report folds its old
     * per-thread folders into per-project ones; every report lets the sweep
     * retire profiles whose project or agent is gone.
     */
    readonly reconcileProfiles: (inventory: BrowserProfileInventory) => Effect.Effect<void>;
    /** Who is signed in where, and sign-in events. */
    readonly accounts: BrowserAccountTracker;
    /** Owner of a profile folder, if it has one. */
    readonly profileKind: (directory: string) => "project" | "agent" | null;
    /** The periodic pass: retire what has lost its owner and re-check who is signed in. */
    readonly maintainProfiles: () => Effect.Effect<void>;
    readonly profileCounts: () => Effect.Effect<{
      readonly profiles: number;
      readonly retired: number;
      readonly encrypted: number;
    }>;
    /** The folder for a scope, so a tab or account action can name a profile. */
    readonly directoryForScope: (
      scope: string,
    ) => Effect.Effect<string, BrowserSessionPartitionDerivationError>;
    readonly onAccountEvent: (listener: (event: PreviewAccountEvent) => void) => () => void;
    /** Which thread a guest belongs to, so its downloads follow that thread's worktree. */
    readonly noteGuestThread: (webContentsId: number, threadId: string | null) => void;
    readonly getSession: (scope: string) => Effect.Effect<Session, BrowserSessionGetSessionError>;
    /**
     * Where downloads made in this scope's tabs are written.
     *
     * The renderer owns this: only it knows which workspace a thread is
     * working in. Unset scopes fall back to the app's own artifacts folder, so
     * a download never has nowhere to go.
     */
    readonly setDownloadDirectory: (
      scope: string,
      directory: string,
      threadId?: string,
    ) => Effect.Effect<
      void,
      BrowserSessionPartitionDerivationError | BrowserSessionDownloadDirectoryError
    >;
    /** Recently finished downloads, newest first. */
    readonly recentDownloads: () => ReadonlyArray<PreviewDownload>;
    /**
     * Called as each download finishes, with the guest that started it, so the
     * manager can put the notice on that specific tab.
     */
    readonly onDownload: (
      listener: (webContentsId: number, download: PreviewDownload) => void,
    ) => () => void;
    /**
     * Called when a download from an unapproved site starts, and again when
     * that hold is settled, so the manager can raise and clear the card on the
     * tab that asked for the file.
     */
    readonly onDownloadApproval: (
      listener: (webContentsId: number, event: DownloadApprovalEvent) => void,
    ) => () => void;
    /**
     * Called when a guest completes or fails an HTTP(S) network request on this
     * browser partition, enabling live in-app network diagnostics without attaching
     * a CDP debugger session.
     */
    readonly onNetworkEvent?: (listener: (event: BrowserSessionNetworkEvent) => void) => () => void;
    /** Answer a held download. Unknown ids are ignored: the hold is gone. */
    readonly answerDownloadApproval: (
      id: string,
      decision: "allow-domain" | "allow-once" | "deny",
    ) => Effect.Effect<void>;
    /**
     * Forget every site remembered by "Allow for this domain", in memory and
     * on disk, so each asks again on its next download.
     */
    readonly forgetDownloadDomains: () => Effect.Effect<void>;
    /** Drains any in-flight asynchronous staging cleanup promises (e.g. cancelled holds). */
    readonly flushPendingDownloadCleanups?: () => Effect.Effect<void>;
    readonly clearCookies: () => Effect.Effect<void, BrowserSessionStorageClearError>;
    readonly clearCache: () => Effect.Effect<void, BrowserSessionCacheClearError>;
  }
>()("@t3tools/desktop/preview/BrowserSession") {}

export const make = Effect.gen(function* BrowserSessionMake() {
  const crypto = yield* Crypto.Crypto;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  // Permission handlers are synchronous Electron callbacks, so logging from
  // them has to be forked into the app's logger rather than awaited.
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  const downloads = yield* makeBrowserSessionDownloads({
    homeDirectory: environment.homeDirectory,
    baseDir: environment.baseDir,
    stateDir: environment.stateDir,
    browserArtifactsDir: environment.browserArtifactsDir,
    runFork,
  });
  const instrumentation = makeBrowserSessionInstrumentation({ runFork });
  const sessionsRef = yield* SynchronizedRef.make<ReadonlyMap<string, Session>>(new Map());

  // No default scope. A caller that lost its environment id used to fall
  // through to a `"shared"` scope, which silently minted a *second*, empty
  // profile: the user stayed signed in on their own tabs while agent tabs
  // attached to the empty jar and read every site as logged out. Requiring the
  // scope turns that into a compile error instead of a phantom profile.
  const getPartition = Effect.fn("BrowserSession.getPartition")(function* (scope: string) {
    const digest = yield* crypto.digest("SHA-256", new TextEncoder().encode(scope)).pipe(
      Effect.mapError(
        (cause) =>
          new BrowserSessionPartitionDerivationError({
            scope,
            cause,
          }),
      ),
    );
    return `${PREVIEW_PARTITION_PREFIX}${Encoding.encodeHex(digest).slice(0, 20)}`;
  });

  // Electron strips the `persist:` marker when it names the on-disk folder.
  const directoryOfPartition = (partition: string) => partition.slice("persist:".length);

  const profiles = yield* makeBrowserSessionProfiles({
    logDir: environment.logDir,
    serverSettingsPath: environment.serverSettingsPath,
    runFork,
    sessionsRef,
    directoryOfPartition,
    openSession: (scope): Effect.Effect<Session, BrowserSessionGetSessionError> =>
      getSession(scope),
  });

  const getSession = Effect.fn("BrowserSession.getSession")(function* (
    scope: string,
  ): Effect.fn.Return<Session, BrowserSessionGetSessionError> {
    yield* Effect.promise(() => profiles.ensureManifestLoaded());
    const partition = yield* getPartition(scope);
    const directory = directoryOfPartition(partition);
    return yield* SynchronizedRef.modifyEffect(sessionsRef, (sessions) =>
      Effect.gen(function* () {
        const existing = sessions.get(partition);
        if (existing) return [existing, sessions] as const;
        yield* profiles.prepareProfileForSession(scope, directory);
        const opened = yield* Effect.try({
          try: () => {
            const browserSession = session.fromPartition(partition);
            downloads.attachWillDownload(browserSession, partition);
            instrumentation.attach(browserSession);
            const next = new Map(sessions);
            next.set(partition, browserSession);
            return [browserSession, next] as const;
          },
          catch: (cause) =>
            new BrowserSessionCreationError({
              scope,
              partition,
              cause,
            }),
        });
        // Held under the sessions lock: no guest can attach until this finishes.
        yield* profiles.encryptStoredCookies(directory, opened[0]).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not encrypt a browser profile's cookies.", {
              directory,
              cause,
            }),
          ),
        );
        profiles.accounts.attach(directory, opened[0]);
        return opened;
      }),
    );
  });

  const setDownloadDirectory = Effect.fn("BrowserSession.setDownloadDirectory")(function* (
    scope: string,
    directory: string,
    threadId?: string,
  ) {
    const partition = yield* getPartition(scope);
    yield* downloads.setDownloadDirectoryForPartition(partition, directory, threadId);
  });

  // Nothing ever nominates the fallback directory, so a hold staged there —
  // a download in a tab with no workspace of its own — would outlive the run
  // that created it with no later sweep to catch it. Startup is that sweep:
  // no hold can be live yet, so anything still staged is abandoned.
  yield* downloads.prepareFallbackDirectory();

  return BrowserSession.of({
    getPartition,
    setDownloadDirectory,
    recentDownloads: downloads.recentDownloads,
    onDownload: downloads.onDownload,
    onDownloadApproval: downloads.onDownloadApproval,
    onNetworkEvent: instrumentation.onNetworkEvent,
    forgetDownloadDomains: downloads.forgetDownloadDomains,
    flushPendingDownloadCleanups: downloads.flushPendingDownloadCleanups,
    answerDownloadApproval: downloads.answerDownloadApproval,
    isPartition: (partition) => partition.startsWith(PREVIEW_PARTITION_PREFIX),
    reconcileProfiles: profiles.reconcileProfiles,
    accounts: profiles.accounts,
    profileKind: profiles.profileKind,
    maintainProfiles: profiles.maintainProfiles,
    profileCounts: profiles.profileCounts,
    directoryForScope: (scope) => getPartition(scope).pipe(Effect.map(directoryOfPartition)),
    onAccountEvent: profiles.onAccountEvent,
    noteGuestThread: downloads.noteGuestThread,
    getSession,
    clearCookies: Effect.fn("BrowserSession.clearCookies")(function* () {
      const sessions = yield* SynchronizedRef.get(sessionsRef);
      yield* Effect.all(
        [...sessions.entries()].map(([partition, browserSession]) =>
          Effect.tryPromise({
            try: () =>
              browserSession.clearStorageData({
                storages: ["cookies", "localstorage", "indexdb", "websql", "serviceworkers"],
              }),
            catch: (cause) =>
              new BrowserSessionStorageClearError({
                partition,
                cause,
              }),
          }),
        ),
        { concurrency: "unbounded", discard: true },
      );
    }),
    clearCache: Effect.fn("BrowserSession.clearCache")(function* () {
      const sessions = yield* SynchronizedRef.get(sessionsRef);
      yield* Effect.all(
        [...sessions.entries()].map(([partition, browserSession]) =>
          Effect.tryPromise({
            try: () => browserSession.clearCache(),
            catch: (cause) =>
              new BrowserSessionCacheClearError({
                partition,
                cause,
              }),
          }),
        ),
        { concurrency: "unbounded", discard: true },
      );
    }),
  });
}).pipe(Effect.withSpan("BrowserSession.make"));

export const layer = Layer.effect(BrowserSession, make);
