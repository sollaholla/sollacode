// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  formatVibeDirectoryIdentity,
  identityWithoutDevice,
  sameVibeDirectoryIdentity,
} from "./fileIdentity.ts";
import { vibeDirectoryIdentity } from "./vibeRepository.ts";

const same = sameVibeDirectoryIdentity;

describe("sameVibeDirectoryIdentity", () => {
  it("accepts a new device number in every saved format", () => {
    for (const [saved, current] of [
      ["1:10:", "v2/2:10:500"],
      ["1:10:1:11", "v2/2:10:500/2:11:501"],
      ["1:10:1:11:1:12", "v2/2:10:500/2:11:501/2:12:502"],
      ["v2/1:10:500/1:11:501", "v2/2:10:500/2:11:501"],
      ["v2/1:10:", "v2/2:10:500"],
      ["v2/1:10:500", "v2/2:10:"],
      // Large 64-bit file ids are reported as negative numbers.
      ["1:-10:", "v2/2:-10:500"],
    ] as const)
      assert.isTrue(same(saved, current), `${saved} -> ${current}`);
  });

  it("refuses a changed inode in any position", () => {
    const current = "v2/2:10:500/2:11:501/2:12:502";
    for (const saved of [
      "1:99:1:11:1:12",
      "1:10:1:99:1:12",
      "1:10:1:11:1:99",
      "2:99:2:11:2:12",
      "v2/2:10:500/2:11:501/2:99:502",
    ])
      assert.isFalse(same(saved, current), saved);
  });

  it("refuses added, removed or changed kinds of .git", () => {
    assert.isFalse(same("1:10:", "v2/1:10:500/1:11:501"));
    assert.isFalse(same("1:10:1:11", "v2/1:10:500"));
    assert.isFalse(same("1:10:1:11", "v2/1:10:500/1:11:501/1:12:502"));
  });

  it("uses creation time only to tell another disk apart", () => {
    assert.isFalse(same("v2/1:10:500", "v2/2:10:999"));
    assert.isFalse(same("v2/1:10:500/1:11:501", "v2/2:10:500/2:11:999"));
    assert.isTrue(same("v2/1:10:500", "v2/1:10:400"));
  });

  it("refuses a new device when the filesystem has no file ids", () => {
    assert.isFalse(same("1:0:", "v2/2:0:500"));
    assert.isTrue(same("1:0:", "v2/1:0:500"));
  });

  it("refuses malformed values", () => {
    const current = "v2/1:10:500";
    for (const saved of [
      "",
      ":",
      "1:10:1",
      "1:x:",
      "v2/",
      "v2/1:10",
      "v2/1:10:500:1",
      "v2/1:10:500/",
      "v3/1:10:500",
    ])
      assert.isFalse(same(saved, current), saved);
    const tooMany = "1:10:1:11:1:12:1:13";
    assert.isFalse(same(tooMany, "v2/1:10:/1:11:/1:12:/1:13:"));
  });
});

it("drops only device numbers from other saved checkout ids", () => {
  assert.strictEqual(identityWithoutDevice("1:10"), "10");
  assert.strictEqual(identityWithoutDevice("1:10:11:900"), "10:11:900");
  assert.strictEqual(identityWithoutDevice("1:10/1:11/1:12/1:13:900"), "10/11/12/13:900");
  assert.strictEqual(identityWithoutDevice("missing"), "missing");
});

it("records creation time unless the filesystem has none", () => {
  const stat = { dev: 1n, ino: 10n, birthtimeNs: 500n, ctimeNs: 900n };
  assert.strictEqual(
    formatVibeDirectoryIdentity([
      stat,
      { ...stat, ino: 11n, birthtimeNs: 0n },
      { ...stat, ino: 12n, birthtimeNs: 900n },
    ]),
    "v2/1:10:500/1:11:/1:12:",
  );
});

it.effect("matches identities saved for a folder, a repository and a linked worktree", () =>
  Effect.gen(function* () {
    const scratch = yield* Effect.acquireRelease(
      Effect.sync(() =>
        NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-identity-"))),
      ),
      (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
    );
    const make = (name: string) => {
      const path = NodePath.join(scratch, name);
      NodeFS.mkdirSync(path, { recursive: true });
      return path;
    };
    const saved = (paths: ReadonlyArray<string>) =>
      paths
        .map((path) => NodeFS.lstatSync(path, { bigint: true }))
        .map(({ dev, ino }) => `${dev + 2n}:${ino}`)
        .join(":") + (paths.length === 1 ? ":" : "");
    const read = (path: string) =>
      vibeDirectoryIdentity(path, () => false).pipe(Effect.map((value) => value ?? ""));

    const folder = make("folder");
    assert.isTrue(same(saved([folder]), yield* read(folder)));

    const repository = make("repository");
    const metadata = make("repository/.git");
    assert.isTrue(same(saved([repository, metadata]), yield* read(repository)));

    const linked = make("linked");
    const gitfile = NodePath.join(linked, ".git");
    const admin = make("admin");
    NodeFS.writeFileSync(gitfile, `gitdir: ${admin}\n`);
    const before = saved([linked, gitfile, admin]);
    assert.isTrue(same(before, yield* read(linked)));
    // Swapping only the linked Git directory is still a different checkout.
    NodeFS.renameSync(admin, NodePath.join(scratch, "aside"));
    make("admin");
    assert.isFalse(same(before, yield* read(linked)));
  }),
);
