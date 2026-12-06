import type { ConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopBridge,
  type DesktopEnvironmentBootstrap,
} from "@t3tools/contracts";

/**
 * Desktop-local secondary backends (e.g. a parallel WSL backend) are registered
 * by the connection platform source as bearer connections whose id carries this
 * prefix. It is the renderer's single signal that an environment is a
 * host-managed local backend rather than a user-saved remote, SSH, or relay
 * environment.
 *
 * Keep this the one source of truth: the producer (`connection/platform.ts`)
 * mints ids via {@link desktopLocalConnectionId} and every consumer classifies
 * via {@link isDesktopLocalConnectionTarget}, so the convention can never drift
 * between the two.
 */
export const DESKTOP_LOCAL_CONNECTION_ID_PREFIX = "local:";

export function desktopLocalConnectionId(backendId: string): string {
  return `${DESKTOP_LOCAL_CONNECTION_ID_PREFIX}${backendId}`;
}

export function isDesktopLocalConnectionTarget(
  target: ConnectionTarget,
): target is Extract<ConnectionTarget, { readonly _tag: "BearerConnectionTarget" }> {
  return (
    target._tag === "BearerConnectionTarget" &&
    target.connectionId.startsWith(DESKTOP_LOCAL_CONNECTION_ID_PREFIX)
  );
}

/**
 * Whether this Electron runtime owns the machine that serves an environment.
 *
 * A desktop must never instantiate a guest for a saved remote/SSH environment:
 * doing so reproduces the URL with this machine's cookies and DOM state. The
 * environment owner's desktop renders that guest; remote clients consume its
 * frame and forward input.
 */
export function isDesktopOwnedConnectionTarget(target: ConnectionTarget): boolean {
  return target._tag === "PrimaryConnectionTarget" || isDesktopLocalConnectionTarget(target);
}

export function desktopLocalBackendId(target: ConnectionTarget): string | null {
  return isDesktopLocalConnectionTarget(target)
    ? target.connectionId.slice(DESKTOP_LOCAL_CONNECTION_ID_PREFIX.length)
    : null;
}

export type DesktopSecondaryBootstrapsRead =
  | {
      readonly _tag: "Success";
      readonly bootstraps: ReadonlyArray<DesktopEnvironmentBootstrap>;
    }
  | {
      readonly _tag: "Failure";
      readonly cause: unknown;
    };

export interface DesktopSecondaryBootstrapsReader {
  readonly readResult: () => DesktopSecondaryBootstrapsRead;
  readonly readSnapshot: () => ReadonlyArray<DesktopEnvironmentBootstrap>;
  readonly readSnapshotAsync: () => Promise<ReadonlyArray<DesktopEnvironmentBootstrap>>;
}

/**
 * Build a topology reader whose snapshot advances only after successful bridge
 * reads. A successful empty read is authoritative; a thrown read preserves the
 * previous snapshot so UI consumers cannot temporarily disagree with the
 * platform's retained registrations.
 */
export function createDesktopSecondaryBootstrapsReader(
  resolveBridge: () =>
    | Pick<DesktopBridge, "getLocalEnvironmentBootstraps" | "getLocalEnvironmentBootstrapsAsync">
    | undefined,
): DesktopSecondaryBootstrapsReader {
  let snapshot: ReadonlyArray<DesktopEnvironmentBootstrap> = [];

  const readResult = (): DesktopSecondaryBootstrapsRead => {
    const bridge = resolveBridge();
    if (bridge === undefined) {
      snapshot = [];
      return { _tag: "Success", bootstraps: snapshot };
    }
    try {
      snapshot = bridge
        .getLocalEnvironmentBootstraps()
        .filter((entry) => entry.id !== PRIMARY_LOCAL_ENVIRONMENT_ID);
      return { _tag: "Success", bootstraps: snapshot };
    } catch (cause) {
      return { _tag: "Failure", cause };
    }
  };

  const readSnapshotAsync = async (): Promise<ReadonlyArray<DesktopEnvironmentBootstrap>> => {
    const bridge = resolveBridge();
    if (bridge === undefined) {
      snapshot = [];
      return snapshot;
    }
    if (typeof bridge.getLocalEnvironmentBootstrapsAsync === "function") {
      try {
        const entries = await bridge.getLocalEnvironmentBootstrapsAsync();
        snapshot = entries.filter((entry) => entry.id !== PRIMARY_LOCAL_ENVIRONMENT_ID);
        return snapshot;
      } catch {
        return snapshot;
      }
    }
    const result = readResult();
    return result._tag === "Success" ? result.bootstraps : snapshot;
  };

  return {
    readResult,
    readSnapshot: () => {
      const result = readResult();
      return result._tag === "Success" ? result.bootstraps : snapshot;
    },
    readSnapshotAsync,
  };
}

const desktopSecondaryBootstrapsReader = createDesktopSecondaryBootstrapsReader(
  () => window.desktopBridge,
);

const bootstrapChangeListeners = new Set<() => void>();

/** Notify renderer subscribers that local desktop backend topology may have changed. */
export function notifyDesktopLocalBootstrapsChanged(): void {
  for (const listener of bootstrapChangeListeners) {
    listener();
  }
}

export function onDesktopLocalBootstrapsChanged(listener: () => void): () => void {
  bootstrapChangeListeners.add(listener);
  return () => {
    bootstrapChangeListeners.delete(listener);
  };
}

/** Read the topology while preserving failures for platform cache policy. */
export function readDesktopSecondaryBootstrapsResult(): DesktopSecondaryBootstrapsRead {
  return desktopSecondaryBootstrapsReader.readResult();
}

/** Read the latest successful topology snapshot for renderer consumers. */
export function readDesktopSecondaryBootstraps(): ReadonlyArray<DesktopEnvironmentBootstrap> {
  return desktopSecondaryBootstrapsReader.readSnapshot();
}

/** Non-blocking async topology read for steady-state Electron renderer consumers. */
export function readDesktopSecondaryBootstrapsAsync(): Promise<
  ReadonlyArray<DesktopEnvironmentBootstrap>
> {
  return desktopSecondaryBootstrapsReader.readSnapshotAsync();
}
