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

/** One read of the desktop's local backends: the primary plus any secondaries. */
export type DesktopLocalTopologyRead =
  | {
      readonly _tag: "Success";
      readonly primary: DesktopEnvironmentBootstrap | null;
      /** Secondary backends only; the primary is never in this list. */
      readonly bootstraps: ReadonlyArray<DesktopEnvironmentBootstrap>;
    }
  | {
      readonly _tag: "Failure";
      readonly cause: unknown;
    };

export interface DesktopLocalTopologyReader {
  /** Never rejects: a failed bridge read resolves to `Failure`. */
  readonly readTopology: () => Promise<DesktopLocalTopologyRead>;
  readonly readSnapshotAsync: () => Promise<ReadonlyArray<DesktopEnvironmentBootstrap>>;
}

/**
 * Build a topology reader whose snapshot of the secondaries advances only after
 * successful bridge reads. A successful empty read is authoritative; a failed
 * read preserves the previous snapshot so UI consumers cannot temporarily
 * disagree with the platform's retained registrations.
 *
 * Several consumers read at once, so replies can arrive out of order. A reply
 * never replaces a snapshot taken from a read that started later.
 */
export function createDesktopLocalTopologyReader(
  resolveBridge: () =>
    | Pick<DesktopBridge, "getLocalEnvironmentBootstraps" | "getLocalEnvironmentBootstrapsAsync">
    | undefined,
): DesktopLocalTopologyReader {
  let snapshot: ReadonlyArray<DesktopEnvironmentBootstrap> = [];
  let lastStartedRead = 0;
  let snapshotRead = 0;

  const readTopology = async (): Promise<DesktopLocalTopologyRead> => {
    lastStartedRead += 1;
    const read = lastStartedRead;
    try {
      const bridge = resolveBridge();
      // Desktop shells that predate the async channel only have the blocking one.
      const entries =
        bridge === undefined
          ? []
          : typeof bridge.getLocalEnvironmentBootstrapsAsync === "function"
            ? await bridge.getLocalEnvironmentBootstrapsAsync()
            : bridge.getLocalEnvironmentBootstraps();
      const primary = entries.find((entry) => entry.id === PRIMARY_LOCAL_ENVIRONMENT_ID) ?? null;
      const bootstraps = entries.filter((entry) => entry.id !== PRIMARY_LOCAL_ENVIRONMENT_ID);
      if (read > snapshotRead) {
        snapshotRead = read;
        snapshot = bootstraps;
      }
      return { _tag: "Success", primary, bootstraps };
    } catch (cause) {
      return { _tag: "Failure", cause };
    }
  };

  return {
    readTopology,
    readSnapshotAsync: async () => {
      await readTopology();
      return snapshot;
    },
  };
}

const desktopLocalTopologyReader = createDesktopLocalTopologyReader(() => window.desktopBridge);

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

/** Read the primary and secondaries without blocking, keeping failures for platform cache policy. */
export function readDesktopLocalTopology(): Promise<DesktopLocalTopologyRead> {
  return desktopLocalTopologyReader.readTopology();
}

/** Read the latest successful snapshot of the secondaries for renderer consumers. */
export function readDesktopSecondaryBootstrapsAsync(): Promise<
  ReadonlyArray<DesktopEnvironmentBootstrap>
> {
  return desktopLocalTopologyReader.readSnapshotAsync();
}
