// @effect-diagnostics nodeBuiltinImport:off - Reads which drive real folders are on.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, assert, describe, it } from "vite-plus/test";

import {
  clearSpacePromises,
  driveOf,
  listSpacePromises,
  openSpaceClaim,
  unmeasuredSpacePromises,
} from "./spacePromises.ts";

const total = (drive: string) => listSpacePromises(drive)();

describe("promised disk space", () => {
  afterEach(clearSpacePromises);

  it("holds one promise per claim, on one drive, until it is released", () => {
    const claim = openSpaceClaim();
    const other = openSpaceClaim();
    assert.strictEqual(total("a"), 0);
    claim.take("a", 100);
    other.take("a", 30);
    assert.strictEqual(total("a"), 130);
    assert.strictEqual(listSpacePromises("a", claim)(), 30);

    // Taking again replaces: the checkout goes to the other drive after all.
    claim.take("b", 70);
    assert.strictEqual(total("a"), 30);
    assert.strictEqual(total("b"), 70);

    claim.release();
    claim.release();
    claim.take("a", 100);
    claim.writesTo("/work/acme");
    assert.strictEqual(total("a"), 30);
    assert.strictEqual(total("b"), 0);
  });

  it("counts a checkout that starts or ends between the list and the sum", () => {
    const ending = openSpaceClaim();
    ending.take("a", 100);
    const sum = listSpacePromises("a");
    ending.release();
    const starting = openSpaceClaim();
    starting.take("a", 7);
    assert.strictEqual(sum(), 107);
    assert.strictEqual(total("a"), 7);
  });

  it("counts only what is not written yet, and measures a checkout every ten seconds at most", () => {
    const claim = openSpaceClaim();
    claim.take("a", 100);
    assert.lengthOf(unmeasuredSpacePromises("a", 0), 0);
    claim.writesTo("/work/acme");
    assert.lengthOf(unmeasuredSpacePromises("a", 0, claim), 0);
    assert.lengthOf(unmeasuredSpacePromises("b", 0), 0);

    const [due] = unmeasuredSpacePromises("a", 0);
    assert.strictEqual(due?.path, "/work/acme");
    due?.setWritten(60);
    assert.strictEqual(total("a"), 40);
    assert.lengthOf(unmeasuredSpacePromises("a", 9_999), 0);
    // A checkout can turn out larger than its estimate.
    unmeasuredSpacePromises("a", 10_000)[0]?.setWritten(120);
    assert.strictEqual(total("a"), 0);
  });
});

describe("driveOf", () => {
  it.skipIf(!NodeFS.existsSync("/dev"))(
    "follows a link to the drive it leads to, also for a folder that is not there yet",
    async () => {
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-drive-test-"));
      try {
        const here = await driveOf(scratch);
        assert.strictEqual(await driveOf(NodePath.join(scratch, "not", "there")), here);
        // The device files are a file system of their own on macOS and Linux.
        const link = NodePath.join(scratch, "link");
        NodeFS.symlinkSync("/dev", link);
        const elsewhere = await driveOf("/dev");
        assert.notStrictEqual(elsewhere, here);
        assert.strictEqual(await driveOf(link), elsewhere);
        assert.strictEqual(await driveOf(NodePath.join(link, "solla-not-there")), elsewhere);
      } finally {
        NodeFS.rmSync(scratch, { recursive: true, force: true });
      }
    },
  );
});
