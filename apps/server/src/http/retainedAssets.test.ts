// @effect-diagnostics nodeBuiltinImport:off - Exercises plain Node code.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import {
  readRetainedAsset,
  RETAINED_ASSET_MAX_AGE_MS,
  retainableAssetName,
  retainAssets,
} from "./retainedAssets.ts";

let root = "";
beforeEach(async () => {
  root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-kept-assets-"));
});
afterEach(() => NodeFSP.rm(root, { recursive: true, force: true }));

async function release(version: string, files: Record<string, string>) {
  const staticDir = NodePath.join(root, version);
  await NodeFSP.mkdir(NodePath.join(staticDir, "assets"), { recursive: true });
  for (const [name, text] of Object.entries(files))
    await NodeFSP.writeFile(NodePath.join(staticDir, "assets", name), text);
  return staticDir;
}

it("keeps an earlier version's files until nothing has used them for a week", async () => {
  const retainedDir = NodePath.join(root, "kept");
  const start = Date.UTC(2026, 0, 1);
  const first = await release("1", {
    "app-old.js": "old",
    "app-old.js.br": "old compressed",
    "shared-1.css": "shared",
    "intro.mp4": "video",
  });
  expect(await retainAssets({ staticDir: first, retainedDir, now: start })).toEqual({
    copied: 2,
    removed: 0,
  });
  expect((await NodeFSP.readdir(retainedDir)).toSorted()).toEqual([
    "app-old.js.br",
    "shared-1.css",
  ]);

  const second = await release("2", { "app-new.js": "new", "shared-1.css": "shared" });
  const later = start + RETAINED_ASSET_MAX_AGE_MS - 1;
  await retainAssets({ staticDir: second, retainedDir, now: later });
  expect((await readRetainedAsset(retainedDir, "app-old.js"))?.compressed).toBe(true);

  expect(await retainAssets({ staticDir: second, retainedDir, now: later + 1 })).toEqual({
    copied: 0,
    removed: 1,
  });
  expect(await readRetainedAsset(retainedDir, "app-old.js")).toBeNull();
  expect(String((await readRetainedAsset(retainedDir, "shared-1.css"))?.data)).toBe("shared");
});

it("only ever looks for the app's own flat file names", () => {
  expect(retainableAssetName("assets/app-abc.js")).toBe("app-abc.js");
  for (const path of [
    "assets/../state.sqlite",
    "assets/..%2fstate.js",
    "assets/.hidden.js",
    "assets/nested/app.js",
    "assets/clip.mp4",
    "app.js",
  ])
    expect(retainableAssetName(path), path).toBeNull();
});
