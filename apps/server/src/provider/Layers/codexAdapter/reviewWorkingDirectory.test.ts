// @effect-diagnostics nodeBuiltinImport:off - Exercises real directories, links and modes.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, it } from "vite-plus/test";

import { isSameOrInside, prepareReviewWorkingDirectory } from "./reviewWorkingDirectory.ts";

// Mode bits and ownership apply where the OS reports a POSIX user id.
const posixModes = NodeOS.userInfo().uid >= 0;
const roots: string[] = [];
const root = () => {
  const dir = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-dir-test-")),
  );
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

describe("isSameOrInside", () => {
  it("treats only whole `..` segments as leaving the parent", () => {
    const sep = NodePath.sep;
    const parent = NodePath.resolve(sep, "work");
    NodeAssert.equal(isSameOrInside(parent, parent), true);
    NodeAssert.equal(isSameOrInside(NodePath.join(parent, "a", "b"), parent), true);
    NodeAssert.equal(isSameOrInside(NodePath.join(parent, "..checkout"), parent), true);
    NodeAssert.equal(isSameOrInside(NodePath.resolve(sep, "other"), parent), false);
    NodeAssert.equal(isSameOrInside(NodePath.resolve(sep, "workshop"), parent), false);
  });
});

describe("prepareReviewWorkingDirectory", () => {
  it("creates a private empty directory outside the checkout and returns its real path", () => {
    const base = root();
    const checkout = NodePath.join(base, "checkout");
    NodeFS.mkdirSync(checkout);
    const review = NodePath.join(base, "review");
    NodeAssert.equal(prepareReviewWorkingDirectory(review, checkout), review);
    if (posixModes) {
      NodeAssert.equal(NodeFS.statSync(review).mode & 0o777, 0o700);
    }
    // Reused while still empty.
    NodeAssert.equal(prepareReviewWorkingDirectory(review, checkout), review);
  });

  it("refuses a non-empty directory, a link, and a directory inside the checkout", () => {
    const base = root();
    const checkout = NodePath.join(base, "checkout");
    NodeFS.mkdirSync(checkout);
    const planted = NodePath.join(base, "planted");
    NodeFS.mkdirSync(NodePath.join(planted, ".codex"), { recursive: true });
    NodeAssert.equal(prepareReviewWorkingDirectory(planted, checkout), undefined);

    const link = NodePath.join(base, "link");
    NodeFS.symlinkSync(NodePath.join(base, "elsewhere"), link, "dir");
    NodeFS.mkdirSync(NodePath.join(base, "elsewhere"));
    NodeAssert.equal(prepareReviewWorkingDirectory(link, checkout), undefined);

    NodeAssert.equal(
      prepareReviewWorkingDirectory(NodePath.join(checkout, "review"), checkout),
      undefined,
    );
    // The same checkout reached through a link alias is still recognised.
    const alias = NodePath.join(base, "alias");
    NodeFS.symlinkSync(checkout, alias, "dir");
    NodeAssert.equal(
      prepareReviewWorkingDirectory(NodePath.join(checkout, "inner"), alias),
      undefined,
    );
  });

  it.skipIf(!posixModes)("refuses when the current user cannot be identified", () => {
    const base = root();
    const checkout = NodePath.join(base, "checkout");
    NodeFS.mkdirSync(checkout);
    NodeAssert.equal(
      prepareReviewWorkingDirectory(NodePath.join(base, "review"), checkout, -1),
      undefined,
    );
  });

  it.skipIf(!posixModes)("refuses a directory owned by another user", () => {
    const base = root();
    const checkout = NodePath.join(base, "checkout");
    NodeFS.mkdirSync(checkout);
    const review = NodePath.join(base, "review");
    NodeFS.mkdirSync(review, { mode: 0o700 });
    NodeAssert.equal(
      prepareReviewWorkingDirectory(review, checkout, NodeOS.userInfo().uid + 1),
      undefined,
    );
  });

  it.skipIf(!posixModes)("tightens a group- or world-accessible directory", () => {
    const base = root();
    const checkout = NodePath.join(base, "checkout");
    NodeFS.mkdirSync(checkout);
    const review = NodePath.join(base, "review");
    NodeFS.mkdirSync(review, { mode: 0o777 });
    NodeFS.chmodSync(review, 0o777);
    NodeAssert.equal(prepareReviewWorkingDirectory(review, checkout), review);
    NodeAssert.equal(NodeFS.statSync(review).mode & 0o777, 0o700);
  });
});
