// @effect-diagnostics globalDate:off - The download `done` callback is a
// synchronous Electron callback with no Effect context to draw a clock from.
// @effect-diagnostics nodeBuiltinImport:off - Electron raises the system save
// panel the moment the will-download handler returns without a path, so the
// directory and collision checks there have to be synchronous.
import type { Session } from "electron";
import { Notification } from "electron";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";

import {
  hasGitMetadataSegment,
  isForbiddenWorkspaceRootPath,
  isHardDeniedSensitiveHostPath,
  isUncPath,
} from "@t3tools/shared/fileView";
import type { PreviewDownload, PreviewDownloadApproval } from "@t3tools/contracts";

import { BrowserSessionDownloadDirectoryError } from "./browserSessionErrors.ts";

import {
  admitHeldDownload,
  downloadDomain,
  heldDownloadNotice,
  parseDownloadAllowlist,
  resolveDownloadApproval,
  resolveDownloadApprovalEffects,
  serializeDownloadAllowlist,
} from "./downloadApproval.ts";
import { resolveDownloadFileName, resolveUniqueDownloadPath } from "./downloadPaths.ts";

/** Where the remembered "Allow for this domain" answers live, under the state dir. */
export const DOWNLOAD_ALLOWLIST_FILE_NAME = "preview-download-allowlist.json";

const RECENT_DOWNLOAD_LIMIT = 20;
/** Downloads finishing within this window of the last one share its notification. */
const FINISHED_DOWNLOAD_GROUP_MS = 5 * 60_000;

async function readDownloadAllowlistAsync(path: string): Promise<Set<string>> {
  let raw: string;
  try {
    raw = await NodeFSP.readFile(path, "utf8");
  } catch {
    return new Set();
  }
  return new Set(parseDownloadAllowlist(raw));
}

/** Written whole into a sibling and renamed, so a crash mid-write cannot leave a half file. */
async function writeDownloadAllowlistAsync(
  path: string,
  domains: ReadonlySet<string>,
): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  const staging = `${path}.tmp`;
  await NodeFSP.writeFile(staging, serializeDownloadAllowlist(domains), "utf8");
  await NodeFSP.rename(staging, path);
}

/**
 * A download held for the user's answer, or the end of that hold.
 *
 * `settled` carries no verdict because the card only needs to know it can go;
 * an allowed file arrives through the ordinary download notice instead.
 */
export type DownloadApprovalEvent =
  | { readonly kind: "pending"; readonly approval: PreviewDownloadApproval }
  | { readonly kind: "settled"; readonly id: string };

/**
 * A download whose bytes are landing in staging while the user decides.
 *
 * Holding the *file* rather than the *transfer* is deliberate: pausing a
 * DownloadItem only resumes if the server honours range requests, so a
 * "Allow" on a plain static host could strand the file forever. Letting it
 * finish into a staging directory beside the real one costs a rename on
 * approval and an unlink on refusal, and never depends on the server.
 */
interface HeldDownload {
  readonly webContentsId: number;
  readonly domain: string;
  readonly fileName: string;
  readonly stagingPath: string;
  readonly directory: string;
  readonly item: Electron.DownloadItem;
  /** Set once the transfer finishes; until then there is nothing to move. */
  landed: boolean;
  /** Set if the user answered before the bytes arrived. */
  decision: "allow-domain" | "allow-once" | "deny" | null;
}

export const makeBrowserSessionDownloads = (options: {
  readonly homeDirectory: string;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly browserArtifactsDir: string;
  readonly runFork: (effect: Effect.Effect<void>) => unknown;
}) =>
  Effect.gen(function* () {
    const { homeDirectory, baseDir, stateDir, browserArtifactsDir, runFork } = options;
    const runSync = Effect.runSyncWith(yield* Effect.context<never>());
    const canonicalSensitiveHostOptions = yield* Effect.promise(async () => {
      const [homeDir, canonicalBaseDir, canonicalStateDir] = await Promise.all([
        NodeFSP.realpath(homeDirectory).catch(() => homeDirectory),
        NodeFSP.realpath(baseDir).catch(() => baseDir),
        NodeFSP.realpath(stateDir).catch(() => stateDir),
      ]);
      return { homeDir, baseDir: canonicalBaseDir, stateDir: canonicalStateDir };
    });

    const resolveValidatedDownloadDirectory = async (directory: string): Promise<string> => {
      const trimmed = directory.trim();
      if (
        trimmed.length === 0 ||
        trimmed.includes("\0") ||
        isUncPath(trimmed) ||
        !NodePath.isAbsolute(trimmed)
      ) {
        throw new Error("Download directory must be a local absolute path.");
      }
      if (hasGitMetadataSegment(trimmed)) {
        throw new Error("Download directory cannot target repository metadata (.git).");
      }
      const resolved = NodePath.resolve(trimmed);
      if (isUncPath(resolved) || hasGitMetadataSegment(resolved)) {
        throw new Error("Download directory is not an allowed local path.");
      }

      let canonical: string;
      const existingStat = await NodeFSP.lstat(resolved).catch(() => null);
      if (existingStat !== null) {
        try {
          canonical = await NodeFSP.realpath(resolved);
        } catch {
          throw new Error("Download directory target cannot be resolved safely.");
        }
        const realStat = await NodeFSP.stat(canonical).catch(() => null);
        if (realStat === null || !realStat.isDirectory()) {
          throw new Error("Download directory must be a directory.");
        }
      } else {
        // Allow creating a single leaf folder (e.g. `<workspace>/downloads`)
        // beneath an existing, validated workspace directory, but never an
        // arbitrary deep nonexistent path or sensitive/forbidden parent.
        const parent = NodePath.dirname(resolved);
        if (parent === resolved) {
          throw new Error("Download directory cannot target a filesystem root.");
        }
        let canonicalParent: string;
        try {
          canonicalParent = await NodeFSP.realpath(parent);
        } catch {
          throw new Error("Download directory parent must already exist.");
        }
        const parentStat = await NodeFSP.stat(canonicalParent).catch(() => null);
        if (parentStat === null || !parentStat.isDirectory()) {
          throw new Error("Download directory parent must be a directory.");
        }
        if (
          isUncPath(canonicalParent) ||
          hasGitMetadataSegment(canonicalParent) ||
          isHardDeniedSensitiveHostPath(canonicalParent, canonicalSensitiveHostOptions) ||
          isForbiddenWorkspaceRootPath(canonicalParent, canonicalSensitiveHostOptions)
        ) {
          throw new Error("Download directory parent is a protected or forbidden host directory.");
        }
        canonical = NodePath.join(canonicalParent, NodePath.basename(resolved));
      }

      if (
        isUncPath(canonical) ||
        hasGitMetadataSegment(canonical) ||
        isHardDeniedSensitiveHostPath(canonical, canonicalSensitiveHostOptions) ||
        isForbiddenWorkspaceRootPath(canonical, canonicalSensitiveHostOptions)
      ) {
        throw new Error("Download directory cannot target a protected or forbidden host path.");
      }

      // Ensure an existing `.pending-approval` entry inside the directory is
      // never a symbolic link or non-directory that could redirect staging
      // writes or abandoned-hold sweeps to an arbitrary host directory.
      const stagingPath = NodePath.join(canonical, ".pending-approval");
      const stagingStat = await NodeFSP.lstat(stagingPath).catch(() => null);
      if (stagingStat !== null) {
        if (stagingStat.isSymbolicLink() || !stagingStat.isDirectory()) {
          throw new Error(
            "Download staging directory (.pending-approval) cannot be a symbolic link or non-directory.",
          );
        }
        const canonicalStaging = await NodeFSP.realpath(stagingPath).catch(() => null);
        if (canonicalStaging !== stagingPath) {
          throw new Error(
            "Download staging directory (.pending-approval) must resolve directly inside the download directory.",
          );
        }
      }
      return canonical;
    };

    /**
     * Verifies `directory` and its `.pending-approval` child are real,
     * non-symlink directories whose canonical paths match before any mkdir,
     * readdir, recursive sweep, or file move runs.
     */
    const verifyStagingDirectoryAsync = async (directory: string): Promise<string | null> => {
      const dirStat = await NodeFSP.lstat(directory).catch(() => null);
      if (dirStat === null || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return null;
      }
      const canonicalDir = await NodeFSP.realpath(directory).catch(() => null);
      if (canonicalDir === null) return null;
      const stagingDirectory = NodePath.join(canonicalDir, ".pending-approval");
      const stagingStat = await NodeFSP.lstat(stagingDirectory).catch(() => null);
      if (stagingStat === null || stagingStat.isSymbolicLink() || !stagingStat.isDirectory()) {
        return null;
      }
      const canonicalStaging = await NodeFSP.realpath(stagingDirectory).catch(() => null);
      return canonicalStaging === stagingDirectory ? canonicalStaging : null;
    };

    const isSafeNonSymlinkDirectorySync = (targetPath: string, allowMissing: boolean): boolean => {
      try {
        const stat = NodeFS.lstatSync(targetPath);
        return !stat.isSymbolicLink() && stat.isDirectory();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        return allowMissing && code === "ENOENT";
      }
    };

    const pathExistsSync = (candidate: string): boolean => {
      try {
        NodeFS.lstatSync(candidate);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        return code !== "ENOENT";
      }
    };

    const pendingRemovals = new Set<Promise<void>>();

    const removeStagedDownloadSafely = (directory: string, stagingPath: string): Promise<void> => {
      const task = (async () => {
        let candidate: string | null = null;
        try {
          const verifiedStaging = await verifyStagingDirectoryAsync(directory);
          if (verifiedStaging === null) return;
          candidate = NodePath.join(verifiedStaging, NodePath.basename(stagingPath));
          const stat = await NodeFSP.lstat(candidate).catch(() => null);
          if (stat === null || stat.isSymbolicLink() || !stat.isFile()) return;
          await NodeFSP.unlink(candidate);
        } catch {
          // A staged file we cannot remove is not worth failing the answer over.
        } finally {
          inFlightDownloadPaths.delete(stagingPath);
          if (candidate !== null) inFlightDownloadPaths.delete(candidate);
        }
      })();
      pendingRemovals.add(task);
      void task.finally(() => {
        pendingRemovals.delete(task);
      });
      return task;
    };
    /**
     * Where a preview download lands.
     *
     * Downloads used to raise the system save panel, which meant an agent could
     * fetch a file only if a human was there to click Save — a background agent
     * just hung on it. Giving the item a path up front is what suppresses that
     * panel, so this sits beside the other browser artifacts, where the app
     * already keeps things it produced on the user's behalf.
     */
    let fallbackDownloadsDir = NodePath.join(browserArtifactsDir, "downloads");
    /** Partition -> the workspace directory last nominated for it. */
    const downloadDirectories = new Map<string, string>();
    /** Partition + thread -> that thread's own workspace, which can be a worktree. */
    const threadDownloadDirectories = new Map<string, string>();
    const guestThreads = new Map<number, string>();
    const downloadDirectoryFor = (partition: string, webContentsId: number): string => {
      const threadId = guestThreads.get(webContentsId);
      return (
        (threadId === undefined
          ? undefined
          : threadDownloadDirectories.get(`${partition}\u0000${threadId}`)) ??
        downloadDirectories.get(partition) ??
        fallbackDownloadsDir
      );
    };

    /**
     * Recently finished downloads, newest first.
     *
     * Suppressing the save panel also removed the only sign a download had
     * happened — to the user *and* to the agent that asked for it. One agent
     * re-fetched the same 28 MB video eight times because each silent success
     * looked like a failure. This is what `preview_snapshot` reports back.
     */
    const recentDownloads: Array<PreviewDownload> = [];
    const downloadListeners = new Set<(webContentsId: number, download: PreviewDownload) => void>();

    /**
     * Sites the user has said may write into the workspace.
     *
     * Loaded from and written back to disk, so an answer survives the restart
     * every update forces. See `downloadApproval.ts` for the file format and
     * for why an unreadable file means "ask", not "allow".
     */
    const allowedDownloadDomainsPath = NodePath.join(stateDir, DOWNLOAD_ALLOWLIST_FILE_NAME);
    const allowedDownloadDomains = yield* Effect.promise(() =>
      readDownloadAllowlistAsync(allowedDownloadDomainsPath),
    );
    let allowlistWriteQueue: Promise<void> = Promise.resolve();
    const persistAllowedDownloadDomains = (): Promise<void> => {
      const snapshot = new Set(allowedDownloadDomains);
      const write = allowlistWriteQueue.then(async () => {
        try {
          await writeDownloadAllowlistAsync(allowedDownloadDomainsPath, snapshot);
        } catch (cause) {
          // The answer still holds for this run; only its memory across restarts
          // is lost, which is worth a log line and not a failed download.
          runFork(
            Effect.logWarning("Could not persist the download allowlist.", {
              path: allowedDownloadDomainsPath,
              cause,
            }),
          );
        }
      });
      allowlistWriteQueue = write;
      return write;
    };

    /**
     * Paths reserved by currently in-flight downloads so two simultaneous
     * transfers of the same filename never pick the same destination before
     * Chromium creates the file on disk. Entries are released as soon as each
     * transfer completes, cancels, or settles; on-disk occupancy is always
     * checked live via `lstatSync` / `readdir`.
     */
    const inFlightDownloadPaths = new Set<string>();
    const approvalListeners = new Set<
      (webContentsId: number, event: DownloadApprovalEvent) => void
    >();
    const heldDownloads = new Map<string, HeldDownload>();
    let heldDownloadSeq = 0;
    let heldDownloadNotifiedAtMs: number | null = null;
    // Downloads that finish close together share one system notification: an
    // agent saving forty files used to leave forty notifications to clear.
    let finishedNotice: {
      readonly notification: Electron.Notification;
      readonly count: number;
      readonly atMs: number;
    } | null = null;

    const notifyApproval = (webContentsId: number, event: DownloadApprovalEvent) => {
      for (const listener of approvalListeners) {
        try {
          listener(webContentsId, event);
        } catch {
          // One bad listener must not stop the notice reaching the rest.
        }
      }
    };

    const publishDownload = (webContentsId: number, download: PreviewDownload) => {
      recentDownloads.unshift(download);
      recentDownloads.length = Math.min(recentDownloads.length, RECENT_DOWNLOAD_LIMIT);
      for (const listener of downloadListeners) {
        try {
          listener(webContentsId, download);
        } catch {
          // One bad listener must not stop the notice reaching the rest.
        }
      }
      if (!download.succeeded || !Notification.isSupported()) return;
      // The panel used to be the confirmation. Without it a file arriving is
      // invisible, so say so where the user is looking.
      const nowMs = Date.now();
      const count =
        finishedNotice !== null && nowMs - finishedNotice.atMs < FINISHED_DOWNLOAD_GROUP_MS
          ? finishedNotice.count + 1
          : 1;
      finishedNotice?.notification.close();
      const notification = new Notification({
        title: count === 1 ? "Download finished" : `${count} downloads finished`,
        body: `${count === 1 ? "" : "Latest: "}${download.fileName} — saved to ${NodePath.dirname(download.path)}`,
      });
      finishedNotice = { notification, count, atMs: nowMs };
      notification.show();
    };

    /**
     * Removes staged files no live hold is waiting on.
     *
     * A crash or a force quit while a card was on screen leaves bytes the user
     * never allowed sitting under their workspace — the exact thing the hold
     * exists to prevent. Runs when a workspace is nominated, which is often
     * enough and never mid-question, because anything still being decided is
     * still in `heldDownloads`.
     */
    const sweepAbandonedHolds = async (directory: string): Promise<void> => {
      const stagingDirectory = await verifyStagingDirectoryAsync(directory);
      if (stagingDirectory === null) {
        return;
      }
      let staged: ReadonlyArray<string>;
      try {
        staged = await NodeFSP.readdir(stagingDirectory);
      } catch {
        return;
      }
      const awaited = new Set([...heldDownloads.values()].map((held) => held.stagingPath));
      for (const entry of staged) {
        const stagedPath = NodePath.join(stagingDirectory, entry);
        if (awaited.has(stagedPath)) continue;
        try {
          await NodeFSP.rm(stagedPath, { force: true, recursive: true });
          inFlightDownloadPaths.delete(stagedPath);
        } catch {
          // A file we cannot remove is not worth failing the workspace change.
        }
      }
    };

    const prepareDownloadDirectory = async (directory: string): Promise<void> => {
      const existingDirStat = await NodeFSP.lstat(directory).catch(() => null);
      if (existingDirStat !== null) {
        if (existingDirStat.isSymbolicLink() || !existingDirStat.isDirectory()) {
          runSync(
            Effect.logWarning("refused symlink or non-directory download target", {
              directory,
            }),
          );
          return;
        }
      } else {
        await NodeFSP.mkdir(directory, { recursive: true }).catch((error) => {
          runSync(
            Effect.logWarning("failed to prepare download directory", {
              directory,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        });
      }

      const canonicalDir = await NodeFSP.realpath(directory).catch(() => null);
      if (canonicalDir === null) return;
      const stagingDirectory = NodePath.join(canonicalDir, ".pending-approval");
      const existingStagingStat = await NodeFSP.lstat(stagingDirectory).catch(() => null);
      if (existingStagingStat !== null) {
        if (existingStagingStat.isSymbolicLink() || !existingStagingStat.isDirectory()) {
          runSync(
            Effect.logWarning("refused symlink or non-directory download staging path", {
              stagingDirectory,
            }),
          );
          return;
        }
      } else {
        await NodeFSP.mkdir(stagingDirectory).catch((error) => {
          runSync(
            Effect.logWarning("failed to prepare download staging directory", {
              stagingDirectory,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        });
      }

      const verifiedStaging = await verifyStagingDirectoryAsync(canonicalDir);
      if (verifiedStaging === null) return;
      await sweepAbandonedHolds(canonicalDir);
    };

    const moveStagedFileToUniqueDestination = async (
      verifiedStagingPath: string,
      canonicalDir: string,
      fileName: string,
    ): Promise<string> => {
      const occupiedPaths = new Set<string>();
      for (;;) {
        // Synchronously probe disk + `inFlightDownloadPaths` and immediately reserve
        // with zero `await` in between so concurrent settlements cannot pick the same path.
        const candidate = resolveUniqueDownloadPath({
          directory: canonicalDir,
          fileName,
          join: NodePath.join,
          exists: (target) =>
            occupiedPaths.has(target) ||
            inFlightDownloadPaths.has(target) ||
            pathExistsSync(target),
        });
        if (candidate === null) {
          throw new Error("Could not allocate a unique download path.");
        }
        inFlightDownloadPaths.add(candidate);
        try {
          try {
            // Atomic non-overwriting link + unlink prevents POSIX silent overwrites
            // even if an external writer drops a file between existence check and move.
            await NodeFSP.link(verifiedStagingPath, candidate);
            await NodeFSP.unlink(verifiedStagingPath).catch(() => undefined);
            return candidate;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | null)?.code;
            if (code === "EEXIST") {
              occupiedPaths.add(candidate);
              continue;
            }
            if (code === "EXDEV" || code === "ENOTSUP" || code === "EPERM" || code === "ENOSYS") {
              await NodeFSP.rename(verifiedStagingPath, candidate);
              return candidate;
            }
            throw error;
          }
        } finally {
          inFlightDownloadPaths.delete(candidate);
        }
      }
    };

    /**
     * Applies an answer to a download whose bytes are already in staging.
     *
     * Only ever called with both halves present — an answer and a finished
     * transfer — so the two orders the user can produce (answer first, or let it
     * land first) converge here.
     */
    const settleHeldDownload = async (id: string, held: HeldDownload): Promise<void> => {
      const decision = held.decision;
      if (decision === null || !held.landed) return;
      heldDownloads.delete(id);
      const { keepFile, rememberDomain } = resolveDownloadApprovalEffects(decision);
      let persistPromise: Promise<void> | null = null;
      if (rememberDomain && held.domain.length > 0 && !allowedDownloadDomains.has(held.domain)) {
        allowedDownloadDomains.add(held.domain);
        persistPromise = persistAllowedDownloadDomains();
      }
      notifyApproval(held.webContentsId, { kind: "settled", id });
      if (!keepFile) {
        inFlightDownloadPaths.delete(held.stagingPath);
        await removeStagedDownloadSafely(held.directory, held.stagingPath);
        if (persistPromise !== null) await persistPromise;
        return;
      }
      let verifiedStagingPath: string | null = null;
      try {
        const verifiedStaging = await verifyStagingDirectoryAsync(held.directory);
        if (verifiedStaging === null) {
          throw new Error("Download directory or staging directory is no longer a safe directory.");
        }
        const canonicalDir = NodePath.dirname(verifiedStaging);
        verifiedStagingPath = NodePath.join(verifiedStaging, NodePath.basename(held.stagingPath));
        const stagedStat = await NodeFSP.lstat(verifiedStagingPath);
        if (stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
          throw new Error("Staged download entry is not a regular file.");
        }
        const finalPath = await moveStagedFileToUniqueDestination(
          verifiedStagingPath,
          canonicalDir,
          held.fileName,
        );
        publishDownload(held.webContentsId, {
          fileName: NodePath.basename(finalPath),
          path: finalPath,
          completedAt: new Date().toISOString(),
          succeeded: true,
        });
      } catch {
        // The bytes are there but could not be moved into place. Report it as a
        // failed download rather than claiming a file the user cannot find.
        publishDownload(held.webContentsId, {
          fileName: held.fileName,
          path: held.stagingPath,
          completedAt: new Date().toISOString(),
          succeeded: false,
        });
      } finally {
        inFlightDownloadPaths.delete(held.stagingPath);
        if (verifiedStagingPath !== null) inFlightDownloadPaths.delete(verifiedStagingPath);
      }
      if (persistPromise !== null) await persistPromise;
    };

    const attachWillDownload = (browserSession: Session, partition: string): void => {
      browserSession.on("will-download", (_downloadEvent, item, guest) => {
        // Must be synchronous: Electron raises the save panel as soon as
        // this handler returns without a path set. Download directories
        // and existing-path indexes are prepared asynchronously ahead of time.
        try {
          const webContentsId = guest?.id ?? -1;
          const directory = downloadDirectoryFor(partition, webContentsId);
          const fileName = resolveDownloadFileName(item.getFilename());
          // The guest's own URL is the fallback for downloads with no host
          // of their own — `data:`, and the `blob:null` a sandboxed frame
          // produces.
          let pageUrl = "";
          try {
            pageUrl = guest?.getURL() ?? "";
          } catch {
            // A guest torn down mid-download has no URL to offer.
          }
          const domain = downloadDomain(item.getURL(), pageUrl);
          const approval = resolveDownloadApproval({
            domain,
            allowedDomains: allowedDownloadDomains,
          });

          if (approval === "allowed") {
            if (!isSafeNonSymlinkDirectorySync(directory, true)) {
              item.cancel();
              return;
            }
            const savePath = resolveUniqueDownloadPath({
              directory,
              fileName,
              join: NodePath.join,
              exists: (candidate) =>
                inFlightDownloadPaths.has(candidate) || pathExistsSync(candidate),
            });
            if (savePath === null) {
              item.cancel();
              return;
            }
            item.setSavePath(savePath);
            inFlightDownloadPaths.add(savePath);
            try {
              item.once("done", (_doneEvent, state) => {
                inFlightDownloadPaths.delete(savePath);
                publishDownload(webContentsId, {
                  fileName: NodePath.basename(savePath),
                  path: savePath,
                  completedAt: new Date().toISOString(),
                  succeeded: state === "completed",
                });
              });
            } catch (error) {
              inFlightDownloadPaths.delete(savePath);
              try {
                item.cancel();
              } catch {
                // Best-effort abort if attaching `done` fails after `setSavePath`.
              }
              throw error;
            }
            return;
          }

          // Unapproved: the transfer runs, but into a staging directory
          // beside the real one, so the file only enters the workspace if
          // the user says so. Same filesystem, so approving is a rename.
          const stagingDirectory = NodePath.join(directory, ".pending-approval");
          if (
            !isSafeNonSymlinkDirectorySync(directory, true) ||
            !isSafeNonSymlinkDirectorySync(stagingDirectory, true)
          ) {
            item.cancel();
            return;
          }
          const admission = admitHeldDownload({
            heldCount: heldDownloads.size,
            lastNotifiedAtMs: heldDownloadNotifiedAtMs,
            nowMs: Date.now(),
          });
          if (!admission.admit) {
            // Enough are already waiting on the person; this one never starts.
            item.cancel();
            return;
          }
          heldDownloadSeq += 1;
          const id = `download-approval-${heldDownloadSeq}`;
          const stagingPath = resolveUniqueDownloadPath({
            directory: stagingDirectory,
            fileName,
            join: NodePath.join,
            exists: (candidate) =>
              inFlightDownloadPaths.has(candidate) || pathExistsSync(candidate),
          });
          if (stagingPath === null) {
            item.cancel();
            return;
          }
          item.setSavePath(stagingPath);
          inFlightDownloadPaths.add(stagingPath);
          const held: HeldDownload = {
            webContentsId,
            domain,
            fileName,
            stagingPath,
            directory,
            item,
            landed: false,
            decision: null,
          };
          heldDownloads.set(id, held);
          let pendingNotified = false;
          try {
            // Wire `done` BEFORE emitting the pending approval card so a failing
            // listener registration never leaves an orphaned card or untracked bytes.
            item.once("done", (_doneEvent, state) => {
              if (!heldDownloads.has(id)) {
                inFlightDownloadPaths.delete(stagingPath);
                return;
              }
              if (state !== "completed") {
                // Cancelled or interrupted before any answer. There is
                // nothing to approve, so drop the card and the staged bytes.
                heldDownloads.delete(id);
                inFlightDownloadPaths.delete(stagingPath);
                notifyApproval(webContentsId, { kind: "settled", id });
                void removeStagedDownloadSafely(directory, stagingPath);
                return;
              }
              held.landed = true;
              void settleHeldDownload(id, held);
            });
            notifyApproval(webContentsId, {
              kind: "pending",
              approval: { id, domain, fileName },
            });
            pendingNotified = true;
            if (admission.notify && Notification.isSupported()) {
              heldDownloadNotifiedAtMs = Date.now();
              try {
                new Notification(
                  heldDownloadNotice({ heldCount: heldDownloads.size, domain, fileName }),
                ).show();
              } catch {
                // Desktop notification failures are non-fatal; the in-app approval card stays live.
              }
            }
          } catch (error) {
            heldDownloads.delete(id);
            inFlightDownloadPaths.delete(stagingPath);
            try {
              item.cancel();
            } catch {
              // Best-effort abort so unapproved bytes never download untracked.
            }
            if (pendingNotified) {
              notifyApproval(webContentsId, { kind: "settled", id });
            }
            void removeStagedDownloadSafely(directory, stagingPath);
            throw error;
          }
        } catch {
          // Falling through to the save panel is the graceful failure here:
          // the user is asked where to put it rather than losing the file.
        }
      });
    };

    const setDownloadDirectoryForPartition = (
      partition: string,
      directory: string,
      threadId?: string,
    ): Effect.Effect<void, BrowserSessionDownloadDirectoryError> =>
      Effect.gen(function* () {
        const canonicalDirectory = yield* Effect.tryPromise({
          try: () => resolveValidatedDownloadDirectory(directory),
          catch: (error) =>
            new BrowserSessionDownloadDirectoryError({
              directory,
              reason: error instanceof Error ? error.message : String(error),
            }),
        });
        downloadDirectories.set(partition, canonicalDirectory);
        if (threadId !== undefined) {
          threadDownloadDirectories.set(`${partition}\u0000${threadId}`, canonicalDirectory);
        }
        yield* Effect.promise(() => prepareDownloadDirectory(canonicalDirectory));
      });

    const forgetDownloadDomains = Effect.fn("BrowserSession.forgetDownloadDomains")(function* () {
      if (allowedDownloadDomains.size === 0) return;
      allowedDownloadDomains.clear();
      yield* Effect.promise(() => persistAllowedDownloadDomains());
    });

    const answerDownloadApproval = Effect.fn("BrowserSession.answerDownloadApproval")(function* (
      id: string,
      decision: "allow-domain" | "allow-once" | "deny",
    ) {
      const held = heldDownloads.get(id);
      if (!held) return;
      held.decision = decision;
      // Denying while bytes are still arriving stops the transfer too; the
      // `done` handler then finds the hold already gone and leaves it alone.
      if (decision === "deny" && !held.landed) {
        heldDownloads.delete(id);
        notifyApproval(held.webContentsId, { kind: "settled", id });
        // An item that already finished cannot be cancelled; the staged
        // file below is removed either way.
        yield* Effect.try(() => held.item.cancel()).pipe(Effect.ignore);
        yield* Effect.promise(() => removeStagedDownloadSafely(held.directory, held.stagingPath));
        return;
      }
      yield* Effect.promise(() => settleHeldDownload(id, held));
    });

    return {
      attachWillDownload,
      prepareFallbackDirectory: () =>
        Effect.promise(async () => {
          await prepareDownloadDirectory(fallbackDownloadsDir);
          fallbackDownloadsDir = await NodeFSP.realpath(fallbackDownloadsDir).catch(
            () => fallbackDownloadsDir,
          );
        }),
      setDownloadDirectoryForPartition,
      recentDownloads: () => [...recentDownloads],
      onDownload: (listener: (webContentsId: number, download: PreviewDownload) => void) => {
        downloadListeners.add(listener);
        return () => {
          downloadListeners.delete(listener);
        };
      },
      onDownloadApproval: (
        listener: (webContentsId: number, event: DownloadApprovalEvent) => void,
      ) => {
        approvalListeners.add(listener);
        return () => {
          approvalListeners.delete(listener);
        };
      },
      forgetDownloadDomains,
      answerDownloadApproval,
      noteGuestThread: (webContentsId: number, threadId: string | null) => {
        if (threadId === null) guestThreads.delete(webContentsId);
        else guestThreads.set(webContentsId, threadId);
      },
      flushPendingDownloadCleanups: () =>
        Effect.promise(async () => {
          while (pendingRemovals.size > 0) {
            await Promise.all(pendingRemovals);
          }
        }),
    };
  });
