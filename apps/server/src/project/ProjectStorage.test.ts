// @effect-diagnostics nodeBuiltinImport:off - Real filesystem fixtures for hard links and open handles.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { ProjectId, type ProjectStorageInput } from "@t3tools/contracts";
import { cacheReason, checkCache } from "./ProjectCache.ts";
import { createProjectStorage } from "./ProjectStorage.ts";

const hasCleanupTools =
  NodeFS.existsSync("/usr/bin/python3") &&
  (NodeFS.existsSync("/usr/sbin/lsof") || NodeFS.existsSync("/usr/bin/lsof"));
describe("project storage", () => {
  let root: string;
  let storage: ReturnType<typeof createProjectStorage>;
  const run = (request: ProjectStorageInput["request"]) =>
    storage(root, { projectId: ProjectId.make("project"), request });
  const git = (...args: string[]) => NodeChildProcess.execFileSync("git", args, { cwd: root });
  beforeEach(async () => {
    root = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "storage-")),
    );
    storage = createProjectStorage();
  });
  afterEach(async () => {
    await NodeFSP.rm(root, { recursive: true, force: true });
  });
  it("sorts nested totals, counts shared inodes once and skips links", async () => {
    await NodeFSP.mkdir(NodePath.join(root, ".cache"));
    await NodeFSP.writeFile(NodePath.join(root, ".cache/data"), "abcde");
    await NodeFSP.writeFile(NodePath.join(root, "source"), "ab");
    await NodeFSP.link(NodePath.join(root, "source"), NodePath.join(root, "alias"));
    await NodeFSP.symlink(root, NodePath.join(root, "loop"));
    const result = await run({ action: "scan", path: "" });
    expect(result).toMatchObject({ kind: "listing", total: 7, cache: 5, skipped: 1 });
    if (result.kind !== "listing") throw new Error();
    expect(result.entries[0]?.path).toBe(".cache");
    await run({ action: "cancel", session: result.session });
    await expect(run({ action: "page", offset: 0, session: result.session })).rejects.toThrow();
  });
  it("bounds text, hides credentials and blocks traversals and linked parents", async () => {
    await NodeFSP.writeFile(NodePath.join(root, "data.txt"), "x".repeat(5000));
    await NodeFSP.writeFile(NodePath.join(root, ".env.txt"), "hidden");
    await NodeFSP.symlink(root, NodePath.join(root, "linked"));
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
  const data = JSON.stringify({
    version: "5.7.0",
    fileNames: ["app.ts"],
    fileInfos: ["a".repeat(64)],
  });
  async function prepare() {
    git("init", "-q");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    );
    await NodeFSP.mkdir(NodePath.join(root, ".cache"), { mode: 0o700 });
    await NodeFSP.writeFile(NodePath.join(root, ".gitignore"), ".cache/\n");
    await NodeFSP.writeFile(NodePath.join(root, path), data, { mode: 0o600 });
    await NodeFSP.utimes(NodePath.join(root, path), 1, 1);
    const result = await run({ action: "scan", path: "" });
    if (result.kind !== "listing") throw new Error();
    return { action: "review" as const, session: result.session, days: 7, keep: 0, paths: [path] };
  }
  it("limits cleanup to tool caches and excludes private or delivery paths", () => {
    for (const file of [
      "final.tsbuildinfo",
      "secret.tsbuildinfo",
      "build/output.zip",
      "Library/data",
      "dist/app.tsbuildinfo",
      "saved/.eslintcache",
      "credentials.json",
    ]) {
      expect(cacheReason(file)).toBeNull();
    }
    expect(cacheReason(".solla-cache/task/cache/app.tsbuildinfo")).toContain("TypeScript");
    expect(cacheReason("apps/web/.eslintcache")).toContain("ESLint");
  });
  it.runIf(hasCleanupTools)(
    "invalidates approval on cancel or when a new review replaces it",
    async () => {
      const request = await prepare();
      const first = await run(request);
      const next = await run(request);
      if (first.kind !== "review" || next.kind !== "review") throw new Error();
      await expect(run({ action: "delete", confirmation: first.confirmation })).rejects.toThrow();
      await run({ action: "cancel", session: request.session });
      await expect(run({ action: "delete", confirmation: next.confirmation })).rejects.toThrow();
      expect(await NodeFSP.readFile(NodePath.join(root, path), "utf8")).toBe(data);
    },
  );
  it("pages by size and refuses a cursor from a different project", async () => {
    for (let index = 0; index < 42; index++) {
      await NodeFSP.writeFile(NodePath.join(root, String(index)), "x".repeat(index));
    }
    const first = await run({ action: "scan", path: "" });
    if (first.kind !== "listing") throw new Error();
    expect(first.entries).toHaveLength(40);
    const page = { action: "page" as const, offset: 40, session: first.session };
    await expect(
      storage(root, { projectId: ProjectId.make("another"), request: page }),
    ).rejects.toThrow();
    expect(await run(page)).toMatchObject({ entries: [{ path: "1" }, { path: "0" }] });
  });
  it.runIf(hasCleanupTools)(
    "preserves unknown files even under an ignored compiler cache name",
    async () => {
      const request = await prepare();
      const file = NodePath.join(root, path);
      await NodeFSP.writeFile(file, "uncommitted data");
      await NodeFSP.utimes(file, 1, 1);
      const result = await run({ action: "scan", path: "" });
      if (result.kind !== "listing") throw new Error();
      expect(await run({ ...request, session: result.session })).toMatchObject({ kind: "blocked" });
      expect(await NodeFSP.readFile(file, "utf8")).toBe("uncommitted data");
    },
  );
  it.runIf(hasCleanupTools)("rechecks active work immediately before removal", async () => {
    const review = await run(await prepare());
    if (review.kind !== "review") throw new Error();
    const receipt = await storage(
      root,
      {
        projectId: ProjectId.make("project"),
        request: { action: "delete", confirmation: review.confirmation },
      },
      async () => false,
    );
    expect(receipt).toMatchObject({ removed: 0, failures: [path] });
    expect(await NodeFSP.readFile(NodePath.join(root, path), "utf8")).toBe(data);
  });
  it.runIf(hasCleanupTools)("requires a single-use dry run and honors retention", async () => {
    const request = await prepare();
    await expect(run({ ...request, keep: 1 })).rejects.toThrow();
    const review = await run(request);
    if (review.kind !== "review") throw new Error();
    expect(await NodeFSP.readFile(NodePath.join(root, path), "utf8")).toBe(data);
    const remove = { action: "delete" as const, confirmation: review.confirmation };
    expect(await run(remove)).toMatchObject({ kind: "receipt", removed: 1, failures: [] });
    await expect(run(remove)).rejects.toThrow();
    await expect(NodeFSP.readFile(NodePath.join(root, path))).rejects.toThrow();
  });
  it
    .runIf(hasCleanupTools)
    .each(["replace", "open", "track", "link", "symlink", "lock", "root lock", "staged removal"])(
    "refuses concurrent change: %s",
    async (change) => {
      const request = await prepare();
      const review = await run(request);
      if (review.kind !== "review") throw new Error();
      const file = NodePath.join(root, path);
      const handle = change === "open" ? await NodeFSP.open(file) : null;
      try {
        if (change === "replace") await NodeFSP.writeFile(file, "new");
        if (change === "track") git("add", "-f", path);
        if (change === "link") await NodeFSP.link(file, NodePath.join(root, "shared"));
        if (change === "root lock") await NodeFSP.writeFile(NodePath.join(root, ".lock"), "");
        if (change === "staged removal") {
          git("add", "-f", path);
          git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "tracked",
          );
          git("rm", "--cached", path);
        }
        if (change === "lock") await NodeFSP.writeFile(file + ".lock", "");
        if (change === "symlink") {
          await NodeFSP.rename(NodePath.join(root, ".cache"), NodePath.join(root, "old"));
          await NodeFSP.symlink(NodePath.join(root, "old"), NodePath.join(root, ".cache"));
        }
        expect(await run({ action: "delete", confirmation: review.confirmation })).toMatchObject({
          removed: 0,
          failures: [path],
        });
        expect(await NodeFSP.readFile(file, "utf8")).toBe(change === "replace" ? "new" : data);
      } finally {
        await handle?.close();
      }
    },
  );
  async function scan(folder = ".cache") {
    let result = await run({ action: "scan", path: folder });
    while (result.kind === "listing" && !result.done)
      result = await run({ action: "page", session: result.session, offset: 0 });
    if (result.kind !== "listing") throw new Error();
    return result;
  }
  it("suppresses credentials in bounded previews", async () => {
    for (const content of [
      '{"access_token":"hidden"}',
      String.raw`{"refresh_\u0074oken":"hidden"}`,
      "'token': 'hidden'",
      "Authorization: Basic hidden",
      "postgres://user:hidden@host/db",
      "AWS_ACCESS_KEY_ID=hidden",
      "ghp_" + "x".repeat(36),
      "private_key=hidden",
    ]) {
      await NodeFSP.writeFile(NodePath.join(root, "config.json"), content);
      expect(await run({ action: "inspect", path: "config.json" })).toMatchObject({
        preview: expect.stringContaining("unavailable"),
      });
    }
  });
  it.runIf(hasCleanupTools)(
    "pages a flat cache directory without truncating totals or restarting retention",
    async () => {
      const request = await prepare();
      for (let i = 0; i < 100; i++) {
        const file = NodePath.join(root, ".cache", i + ".tsbuildinfo");
        await NodeFSP.writeFile(file, data, { mode: 0o600 });
        await NodeFSP.utimes(file, 2 + i, 2 + i);
      }
      await NodeFSP.writeFile(NodePath.join(root, ".cache/other"), "other");
      const first = await scan();
      expect(first).toMatchObject({
        limited: false,
        count: 102,
        total: data.length * 101 + 5,
        candidateCount: 101,
      });
      expect(first.candidates).toHaveLength(40);
      const page = await run({
        action: "page",
        session: first.session,
        offset: 80,
        candidateOffset: 80,
      });
      if (page.kind !== "listing") throw new Error();
      expect(page.candidates).toHaveLength(21);
      expect(page.candidates.at(-1)?.path).toBe(path);
      expect(page.entries.at(-1)?.path).toBe(".cache/other");
      const review = { ...request, session: first.session, keep: 100 };
      await expect(run({ ...review, paths: [page.candidates[0]!.path] })).rejects.toThrow();
      expect(await run(review)).toMatchObject({ kind: "review" });
    },
  );
  it.runIf(hasCleanupTools).each(["directory", "gitfile"])(
    "rejects nested Git %s at review and after approval",
    async (marker) => {
      const request = await prepare();
      const nested = NodePath.join(root, "apps/web");
      await NodeFSP.mkdir(nested, { recursive: true, mode: 0o700 });
      await NodeFSP.appendFile(NodePath.join(root, ".gitignore"), "apps/\n");
      git(
        "-C",
        nested,
        "init",
        "-q",
        ...(marker === "gitfile" ? ["--separate-git-dir", NodePath.join(root, "inner")] : []),
      );
      const file = NodePath.join(nested, "app.tsbuildinfo");
      await NodeFSP.writeFile(file, "original", { mode: 0o600 });
      git("-C", nested, "add", "app.tsbuildinfo");
      git(
        "-C",
        nested,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "tracked",
      );
      await NodeFSP.writeFile(file, data);
      await NodeFSP.utimes(file, 1, 1);
      expect(git("-C", nested, "status", "--porcelain").toString()).toContain(" M app.tsbuildinfo");
      const target = "apps/web/app.tsbuildinfo";
      const review = { ...request, paths: [target], session: (await scan("apps/web")).session };
      expect(await run(review)).toMatchObject({
        kind: "blocked",
        failures: [{ path: target, reason: expect.stringContaining("nested") }],
      });
      const boundary = NodePath.join(nested, ".git"),
        held = NodePath.join(root, "held");
      await NodeFSP.rename(boundary, held);
      const plan = await run(review);
      if (plan.kind !== "review") throw new Error();
      await NodeFSP.rename(held, boundary);
      expect(await run({ action: "delete", confirmation: plan.confirmation })).toMatchObject({
        removed: 0,
        failures: [target],
      });
      expect(await NodeFSP.readFile(file, "utf8")).toBe(data);
    },
  );
  it.runIf(hasCleanupTools)(
    "reports every unsafe target and preserves valid selections",
    async () => {
      const request = await prepare();
      const tracked = ".cache/tracked.tsbuildinfo",
        open = ".cache/open.tsbuildinfo";
      for (const name of [tracked, open]) {
        await NodeFSP.writeFile(NodePath.join(root, name), data, { mode: 0o600 });
        await NodeFSP.utimes(NodePath.join(root, name), 1, 1);
      }
      git("add", "-f", tracked);
      const handle = await NodeFSP.open(NodePath.join(root, open));
      try {
        const result = await run({
          ...request,
          session: (await scan()).session,
          paths: [path, tracked, open],
        });
        expect(result).toMatchObject({
          kind: "blocked",
          failures: expect.arrayContaining([
            { path: tracked, reason: expect.stringContaining("tracked") },
            { path: open, reason: expect.stringContaining("open") },
          ]),
        });
        expect(result).not.toHaveProperty("confirmation");
      } finally {
        await handle.close();
      }
    },
  );
  it.runIf(hasCleanupTools)(
    "refuses unknown, duplicate, malformed and credential-bearing compiler fields at both stages",
    async () => {
      const request = await prepare();
      const file = NodePath.join(root, path);
      const valid = JSON.parse(data);
      for (const invalid of [
        JSON.stringify({ ...valid, fileInfos: [null], refresh_token: "hidden", notes: "keep" }),
        JSON.stringify({ ...valid, notes: "keep" }),
        JSON.stringify({ ...valid, fileInfos: [null] }),
        JSON.stringify({ ...valid, fileInfos: [{ version: "a".repeat(64), other: true }] }),
        JSON.stringify({ ...valid, options: { refresh_token: "hidden" } }),
        data.replace("{", '{"version":"hidden",'),
      ]) {
        await NodeFSP.writeFile(file, invalid);
        await NodeFSP.utimes(file, 1, 1);
        const listing = await scan();
        expect(await run({ ...request, session: listing.session })).toMatchObject({
          kind: "blocked",
        });
        const stat = await NodeFSP.stat(file);
        const identity = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join("/");
        expect(await checkCache(root, { entry: listing.candidates[0]!, identity }, true)).toContain(
          "format",
        );
        expect(await NodeFSP.readFile(file, "utf8")).toBe(invalid);
      }
    },
  );
  it.runIf(hasCleanupTools)("accepts only fully accounted clean ESLint results", async () => {
    const request = await prepare();
    const target = ".cache/.eslintcache";
    const file = NodePath.join(root, target);
    const source = NodePath.join(root, "app.js");
    const result = {
      filePath: "4",
      messages: "5",
      suppressedMessages: "6",
      errorCount: 0,
      fatalErrorCount: 0,
      warningCount: 0,
      fixableErrorCount: 0,
      fixableWarningCount: 0,
      usedDeprecatedRules: "7",
    };
    const table = [
      { [source]: "1" },
      { size: 22, mtime: 1000, results: "2", hashOfConfig: "3" },
      result,
      "abc123",
      source,
      [],
      [],
      [],
    ];
    async function review(value: unknown) {
      await NodeFSP.writeFile(file, JSON.stringify(value), { mode: 0o600 });
      await NodeFSP.utimes(file, 1, 1);
      return run({ ...request, session: (await scan()).session, paths: [target] });
    }
    expect((await review(table)).kind).toBe("review");
    expect((await review([...table, "notes"])).kind).toBe("blocked");
    expect(
      (
        await review(
          table.map((item) => (item === result ? { ...result, refresh_token: "hidden" } : item)),
        )
      ).kind,
    ).toBe("blocked");
  });
});
