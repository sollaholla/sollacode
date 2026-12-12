// @effect-diagnostics nodeBuiltinImport:off - Real filesystem fixtures for hard links and open handles.
import { execFileSync } from "node:child_process";
import {
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { ProjectId, type ProjectStorageInput } from "@t3tools/contracts";
import { createProjectStorage } from "./ProjectStorage.ts";

describe("project storage", () => {
  let root: string;
  let storage: ReturnType<typeof createProjectStorage>;
  const run = (request: ProjectStorageInput["request"]) =>
    storage(root, { projectId: ProjectId.make("project"), request });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "storage-")));
    storage = createProjectStorage();
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  it("sorts nested totals, counts shared inodes once and skips links", async () => {
    await mkdir(join(root, ".cache"));
    await writeFile(join(root, ".cache/data"), "abcde");
    await writeFile(join(root, "source"), "ab");
    await link(join(root, "source"), join(root, "alias"));
    await symlink(root, join(root, "loop"));
    const result = await run({ action: "scan", path: "" });
    expect(result).toMatchObject({ kind: "listing", total: 7, cache: 5, skipped: 1 });
    if (result.kind !== "listing") throw new Error();
    expect(result.entries[0]?.path).toBe(".cache");
    await run({ action: "cancel", session: result.session });
    await expect(run({ action: "page", offset: 0, session: result.session })).rejects.toThrow();
  });
  it("bounds text, hides credentials and blocks traversals and linked parents", async () => {
    await writeFile(join(root, "data.txt"), "x".repeat(5000));
    await writeFile(join(root, ".env.txt"), "hidden");
    await symlink(root, join(root, "linked"));
    for (const path of ["../data.txt", "/data.txt", "linked/data.txt", "..\\data.txt"]) {
      await expect(run({ action: "inspect", path })).rejects.toThrow();
    }
    const result = await run({ action: "inspect", path: "data.txt" });
    expect(result).toMatchObject({ preview: "x".repeat(4096) + "\n… First 4 KiB only" });
    expect(await run({ action: "inspect", path: ".env.txt" })).toMatchObject({
      preview: expect.stringContaining("unavailable"),
    });
  });
  const path = ".cache/app.tsbuildinfo";
  const data = JSON.stringify({ version: "5.7.0", fileNames: ["app.ts"], fileInfos: ["hash"] });
  async function prepare() {
    git("init", "-q");
    await mkdir(join(root, ".cache"), { mode: 0o700 });
    await writeFile(join(root, ".gitignore"), ".cache/\n");
    await writeFile(join(root, path), data, { mode: 0o600 });
    await utimes(join(root, path), 1, 1);
    const result = await run({ action: "scan", path: "" });
    if (result.kind !== "listing") throw new Error();
    return { action: "review" as const, session: result.session, days: 7, keep: 0, paths: [path] };
  }
  it.runIf(process.platform === "darwin")(
    "requires a single-use dry run and honors retention",
    async () => {
      const request = await prepare();
      await expect(run({ ...request, keep: 1 })).rejects.toThrow();
      const review = await run(request);
      if (review.kind !== "review") throw new Error();
      expect(await readFile(join(root, path), "utf8")).toBe(data);
      const remove = { action: "delete" as const, confirmation: review.confirmation };
      expect(await run(remove)).toMatchObject({ kind: "receipt", removed: 1, failures: [] });
      await expect(run(remove)).rejects.toThrow();
      await expect(readFile(join(root, path))).rejects.toThrow();
    },
  );
  it
    .runIf(process.platform === "darwin")
    .each(["replace", "open", "track", "link", "symlink", "lock"])(
    "refuses concurrent change: %s",
    async (change) => {
      const request = await prepare();
      const review = await run(request);
      if (review.kind !== "review") throw new Error();
      const file = join(root, path);
      const handle = change === "open" ? await open(file) : null;
      try {
        if (change === "replace") await writeFile(file, "new");
        if (change === "track") git("add", "-f", path);
        if (change === "link") await link(file, join(root, "shared"));
        if (change === "lock") await writeFile(file + ".lock", "");
        if (change === "symlink") {
          await rename(join(root, ".cache"), join(root, "old"));
          await symlink(join(root, "old"), join(root, ".cache"));
        }
        expect(await run({ action: "delete", confirmation: review.confirmation })).toMatchObject({
          removed: 0,
          failures: [path],
        });
        expect(await readFile(file, "utf8")).toBe(change === "replace" ? "new" : data);
      } finally {
        await handle?.close();
      }
    },
  );
});
