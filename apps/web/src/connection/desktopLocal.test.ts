import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopEnvironmentBootstrap,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createDesktopLocalTopologyReader,
  desktopLocalBackendId,
  desktopLocalConnectionId,
  isDesktopLocalConnectionTarget,
  isDesktopOwnedConnectionTarget,
} from "./desktopLocal";

describe("desktop local connection identity", () => {
  it("preserves the desktop backend instance id", () => {
    const target = new BearerConnectionTarget({
      connectionId: desktopLocalConnectionId("wsl:Ubuntu"),
      environmentId: EnvironmentId.make("environment-wsl"),
      label: "WSL (Ubuntu)",
    });

    expect(isDesktopLocalConnectionTarget(target)).toBe(true);
    expect(desktopLocalBackendId(target)).toBe("wsl:Ubuntu");
  });

  it("does not classify the primary environment as desktop-local", () => {
    const target = new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make("environment-primary"),
      httpBaseUrl: "http://127.0.0.1:3773",
      label: "This device",
      wsBaseUrl: "ws://127.0.0.1:3773",
    });

    expect(isDesktopLocalConnectionTarget(target)).toBe(false);
    expect(desktopLocalBackendId(target)).toBeNull();
    expect(isDesktopOwnedConnectionTarget(target)).toBe(true);
  });

  it("does not let this desktop host a saved remote environment", () => {
    const target = new BearerConnectionTarget({
      connectionId: "remote:mac",
      environmentId: EnvironmentId.make("environment-remote"),
      label: "Mac",
    });

    expect(isDesktopOwnedConnectionTarget(target)).toBe(false);
  });
});

function deferredReply() {
  let resolve!: (value: ReadonlyArray<DesktopEnvironmentBootstrap>) => void;
  const promise = new Promise<ReadonlyArray<DesktopEnvironmentBootstrap>>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("desktop local topology reads", () => {
  const primary: DesktopEnvironmentBootstrap = {
    id: PRIMARY_LOCAL_ENVIRONMENT_ID,
    label: "Windows",
    httpBaseUrl: "http://127.0.0.1:3773",
    wsBaseUrl: "ws://127.0.0.1:3773",
  };
  const secondary: DesktopEnvironmentBootstrap = {
    id: "wsl:Ubuntu",
    label: "WSL: Ubuntu",
    httpBaseUrl: "http://127.0.0.1:4000",
    wsBaseUrl: "ws://127.0.0.1:4000",
  };

  /** A bridge with both reads, so a test can prove the blocking one is unused. */
  function makeReader(readAsync: () => Promise<ReadonlyArray<DesktopEnvironmentBootstrap>>) {
    const readSync = vi.fn((): ReadonlyArray<DesktopEnvironmentBootstrap> => []);
    const reader = createDesktopLocalTopologyReader(() => ({
      getLocalEnvironmentBootstraps: readSync,
      getLocalEnvironmentBootstrapsAsync: readAsync,
    }));
    return { reader, readSync };
  }

  it("splits the primary from the secondaries in one non-blocking read", async () => {
    const readAsync = vi.fn(async () => [primary, secondary]);
    const { reader, readSync } = makeReader(readAsync);

    expect(await reader.readTopology()).toEqual({
      _tag: "Success",
      primary,
      bootstraps: [secondary],
    });
    expect(readAsync).toHaveBeenCalledTimes(1);
    expect(readSync).not.toHaveBeenCalled();
  });

  it("distinguishes a successful empty topology from a read failure", async () => {
    const cause = new Error("IPC unavailable");
    const readAsync = vi
      .fn<() => Promise<ReadonlyArray<DesktopEnvironmentBootstrap>>>()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(cause);
    const { reader, readSync } = makeReader(readAsync);

    expect(await reader.readTopology()).toEqual({
      _tag: "Success",
      primary: null,
      bootstraps: [],
    });
    expect(await reader.readTopology()).toEqual({ _tag: "Failure", cause });
    expect(readSync).not.toHaveBeenCalled();
  });

  it("retains the last successful snapshot only until another read succeeds", async () => {
    let readAsync = async (): Promise<ReadonlyArray<DesktopEnvironmentBootstrap>> => [secondary];
    const { reader } = makeReader(() => readAsync());

    const connectedSnapshot = await reader.readSnapshotAsync();
    expect(connectedSnapshot).toEqual([secondary]);

    readAsync = async () => {
      throw new Error("IPC unavailable");
    };
    expect(await reader.readSnapshotAsync()).toBe(connectedSnapshot);

    readAsync = async () => [];
    const removedSnapshot = await reader.readSnapshotAsync();
    expect(removedSnapshot).toEqual([]);

    readAsync = async () => {
      throw new Error("IPC unavailable again");
    };
    expect(await reader.readSnapshotAsync()).toBe(removedSnapshot);
  });

  it("does not let an older reply replace a newer snapshot", async () => {
    const older = deferredReply();
    const readAsync = vi
      .fn<() => Promise<ReadonlyArray<DesktopEnvironmentBootstrap>>>()
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce([secondary]);
    const { reader } = makeReader(readAsync);

    const olderRead = reader.readSnapshotAsync();
    expect(await reader.readSnapshotAsync()).toEqual([secondary]);

    older.resolve([]);
    expect(await olderRead).toEqual([secondary]);
  });

  it("still uses an older reply when the newer read failed", async () => {
    const older = deferredReply();
    const readAsync = vi
      .fn<() => Promise<ReadonlyArray<DesktopEnvironmentBootstrap>>>()
      .mockReturnValueOnce(older.promise)
      .mockRejectedValueOnce(new Error("IPC unavailable"));
    const { reader } = makeReader(readAsync);

    const olderRead = reader.readSnapshotAsync();
    expect(await reader.readSnapshotAsync()).toEqual([]);

    older.resolve([secondary]);
    expect(await olderRead).toEqual([secondary]);
  });

  it("falls back to the blocking read when the desktop has no async one", async () => {
    const cause = new Error("IPC unavailable");
    let readSync = (): ReadonlyArray<DesktopEnvironmentBootstrap> => [primary, secondary];
    const reader = createDesktopLocalTopologyReader(() => ({
      getLocalEnvironmentBootstraps: () => readSync(),
    }));

    expect(await reader.readTopology()).toEqual({
      _tag: "Success",
      primary,
      bootstraps: [secondary],
    });

    readSync = () => {
      throw cause;
    };
    expect(await reader.readTopology()).toEqual({ _tag: "Failure", cause });
  });

  it("reports an empty topology without a desktop bridge", async () => {
    const reader = createDesktopLocalTopologyReader(() => undefined);

    expect(await reader.readTopology()).toEqual({
      _tag: "Success",
      primary: null,
      bootstraps: [],
    });
  });
});
