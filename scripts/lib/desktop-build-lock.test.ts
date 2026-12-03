// @effect-diagnostics nodeBuiltinImport:off - Exercises a lock made of real directories in a temp folder.
// @effect-diagnostics globalDate:off - Lock ages are wall-clock times.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { it as effectIt } from "@effect/vitest";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  desktopBuildLock,
  releaseDesktopBuildLock,
  tryAcquireDesktopBuildLock,
} from "./desktop-build-lock.ts";

let root: string;
let lockDir: string;

beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desktop-build-lock-"));
  lockDir = NodePath.join(root, "release", ".desktop-build.lock");
});
afterEach(() => {
  NodeFS.rmSync(root, { recursive: true, force: true });
});

const nowIso = () => new Date().toISOString();
const writeOwner = (owner: object) => {
  NodeFS.mkdirSync(lockDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(lockDir, "owner.json"), JSON.stringify(owner));
};

describe("desktop build lock", () => {
  it("is held by one build at a time and let go by its holder", () => {
    const first = tryAcquireDesktopBuildLock({ lockDir, platform: "mac", pid: 101 });
    expect(first._tag).toBe("Acquired");
    const second = tryAcquireDesktopBuildLock({
      lockDir,
      platform: "win",
      pid: 202,
      isProcessAlive: () => true,
    });
    expect(second).toMatchObject({ _tag: "Held", holder: { pid: 101, platform: "mac" } });
    if (first._tag !== "Acquired") throw new Error("unreachable");
    releaseDesktopBuildLock(lockDir, first.owner);
    expect(NodeFS.existsSync(lockDir)).toBe(false);
    expect(tryAcquireDesktopBuildLock({ lockDir, platform: "win", pid: 202 })._tag).toBe(
      "Acquired",
    );
  });

  it("takes over a lock whose build died on this machine", () => {
    writeOwner({
      pid: 999_999,
      host: NodeOS.hostname(),
      platform: "mac",
      startedAt: new Date().toISOString(),
    });
    const result = tryAcquireDesktopBuildLock({
      lockDir,
      platform: "win",
      pid: 202,
      isProcessAlive: (pid) => pid !== 999_999,
    });
    expect(result).toMatchObject({ _tag: "Acquired", owner: { pid: 202, platform: "win" } });
  });

  it("takes over a lock older than any real build phase, even from another host", () => {
    writeOwner({
      pid: 1,
      host: "some-other-host",
      platform: "mac",
      startedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });
    expect(
      tryAcquireDesktopBuildLock({
        lockDir,
        platform: "win",
        pid: 202,
        isProcessAlive: () => true,
      })._tag,
    ).toBe("Acquired");
  });

  it("puts back a lock that a live build took between this build's look and its move", () => {
    // This build looked and saw a dead holder; by the time it moves the lock,
    // another build has replaced it with a live one.
    writeOwner({ pid: 404, host: NodeOS.hostname(), platform: "win", startedAt: nowIso() });
    const result = tryAcquireDesktopBuildLock({
      lockDir,
      platform: "mac",
      pid: 101,
      // Reports the first holder dead, and checks only once.
      isProcessAlive: (() => {
        let first = true;
        return () => {
          if (first) {
            first = false;
            writeOwner({ pid: 505, host: NodeOS.hostname(), platform: "win", startedAt: nowIso() });
            return false;
          }
          return true;
        };
      })(),
    });
    expect(result._tag).toBe("Held");
    expect(NodeFS.existsSync(lockDir)).toBe(true);
    expect(JSON.parse(NodeFS.readFileSync(NodePath.join(lockDir, "owner.json"), "utf8")).pid).toBe(
      505,
    );
    expect(
      NodeFS.readdirSync(NodePath.dirname(lockDir)).filter((n) => n.includes(".stale-")),
    ).toEqual([]);
  });

  it("does not remove a lock another build took over after this one was presumed dead", () => {
    const first = tryAcquireDesktopBuildLock({ lockDir, platform: "mac", pid: 101 });
    if (first._tag !== "Acquired") throw new Error("expected the lock");
    writeOwner({ ...first.owner, pid: 303, startedAt: new Date().toISOString() });
    releaseDesktopBuildLock(lockDir, first.owner);
    expect(NodeFS.existsSync(lockDir)).toBe(true);
  });

  // Live clock: the lock polls with real sleeps and compares wall-clock ages.
  effectIt.live("waits for the holder, then holds the lock for the scope", () =>
    Effect.gen(function* () {
      writeOwner({
        pid: process.pid,
        host: NodeOS.hostname(),
        platform: "mac",
        startedAt: nowIso(),
      });
      // The holder lets go shortly after the waiter starts polling.
      yield* Effect.forkChild(
        Effect.sleep(30).pipe(
          Effect.andThen(
            Effect.sync(() => NodeFS.rmSync(lockDir, { recursive: true, force: true })),
          ),
        ),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const owner = yield* desktopBuildLock({ lockDir, platform: "win", pollMs: 10 });
          expect(owner.platform).toBe("win");
          expect(NodeFS.existsSync(lockDir)).toBe(true);
        }),
      );
      expect(NodeFS.existsSync(lockDir)).toBe(false);
    }),
  );

  effectIt.live("gives up with a clear error when the holder never finishes", () =>
    Effect.gen(function* () {
      writeOwner({
        pid: process.pid,
        host: NodeOS.hostname(),
        platform: "mac",
        startedAt: nowIso(),
      });
      const error = yield* Effect.flip(
        Effect.scoped(desktopBuildLock({ lockDir, platform: "win", pollMs: 5, timeoutMs: 20 })),
      );
      expect(error._tag).toBe("DesktopBuildLockTimeoutError");
      expect(error.message).toContain(`pid ${process.pid}`);
    }),
  );
});
