// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - Native directory handles, inode checks and idle cursor expiry outside Effect.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  ProjectStorageError,
  type ProjectStorageEntry,
  type ProjectStorageInput,
  type ProjectStorageResult,
} from "@t3tools/contracts";
import { cacheReason, checkCache, type Candidate } from "./ProjectCache.ts";

const day = 86400000;
const cacheFolder =
  /^(?:\.cache|\.solla-cache|__pycache__|\.pytest_cache|\.vite|\.turbo|DerivedDataCache|\.godot|Library|\.gradle|\.parcel-cache|\.next)$/i;
const sensitive =
  /(?:^|\/)(?:\.|credentials?|secrets?|tokens?|passwords?|private|userdata|keychains?|auth|id_rsa|.*(?:secret|password|credential|token|private[-_]?key))/i;
const pageSize = 40;
const fail = (detail: string): never => {
  throw new ProjectStorageError({ detail });
};

function parts(relative: string) {
  if (!relative) return [];
  const names = relative.split("/");
  if (
    relative.length > 1024 ||
    names.length > 64 ||
    names.some(
      (name) =>
        !name ||
        name === "." ||
        name === ".." ||
        /[\\:\p{Cc}\p{Cf}\uFFFD]/u.test(name) ||
        /[. ]$/.test(name),
    )
  )
    fail("Invalid project path.");
  return names;
}

async function resolveEntry(root: string, relative: string) {
  let file = root;
  let stat = await NodeFSP.lstat(file);
  const device = stat.dev;
  if (
    !stat.isDirectory() ||
    !NodePath.isAbsolute(root) ||
    NodePath.parse(root).root === root ||
    (await NodeFSP.realpath(root)) !== root
  )
    fail("Choose a physical project folder.");
  for (const name of parts(relative)) {
    file = NodePath.join(file, name);
    stat = await NodeFSP.lstat(file);
    if (stat.isSymbolicLink() || stat.dev !== device)
      fail("Links and mounted volumes are excluded.");
  }
  if ((await NodeFSP.realpath(file)) !== file) fail("Path changed.");
  return { file, stat };
}

function allocation(stat: NodeFS.Stats) {
  return NodePath.sep === "/" && Number.isFinite(stat.blocks) ? stat.blocks * 512 : stat.size;
}
function row(relative: string, stat: NodeFS.Stats): ProjectStorageEntry {
  const bytes = stat.isFile() ? stat.size : 0;
  return {
    allocated: allocation(stat),
    path: relative,
    kind: stat.isFile() ? "file" : stat.isDirectory() ? "folder" : "skipped",
    bytes,
    cache:
      relative.split("/").some((name) => cacheFolder.test(name)) || cacheReason(relative)
        ? bytes
        : 0,
    modified: stat.mtimeMs,
  };
}

async function inspect(root: string, relative: string): Promise<ProjectStorageResult> {
  const { file, stat } = await resolveEntry(root, relative);
  if (!stat.isFile()) return fail("Select a regular file.");
  const entry = row(relative, stat);
  const hidden = {
    kind: "file" as const,
    entry,
    preview: "Preview unavailable for private, shared or binary files.",
  };
  if (
    stat.nlink !== 1 ||
    sensitive.test(relative) ||
    !/\.(txt|md|ts|js|tsx|jsx|rs|cs|cpp|h|py|css|java|gd|kt|go|xml|html|log|json|yaml|yml|csv)$/i.test(
      file,
    )
  )
    return hidden;
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const current = await handle.stat();
    if (
      !current.isFile() ||
      current.ino !== stat.ino ||
      current.dev !== stat.dev ||
      current.nlink !== 1 ||
      (await NodeFSP.realpath(file)) !== file
    )
      return hidden;
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const preview = buffer.toString("utf8", 0, bytesRead);
    const decoded = preview.replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
    if (
      /[\uFFFD\p{Cf}]|(?![\n\r\t])\p{Cc}/u.test(preview) ||
      /private[ _-]?key|pass(?:word|wd|phrase)|api[_-]?key|access[_-]?key|authorization|bearer\s|basic\s+\S+|secret|credential|token["']?\s*[:=]|cookie["']?\s*[:=]/i.test(
        decoded,
      ) ||
      /:\/\/[^\s/]+@|(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA|ASIA)[\w-]{12,}|eyJ[\w-]+\.[\w-]+\./i.test(
        decoded,
      )
    )
      return hidden;
    return {
      kind: "file",
      entry,
      preview: preview + (stat.size > bytesRead ? "\n… First 4 KiB only" : ""),
    };
  } finally {
    await handle.close();
  }
}

function createScan(root: string, folder: string) {
  const entries: ProjectStorageEntry[] = [];
  const candidates: Candidate[] = [];
  const links = new Set<string>();
  let count = 0,
    skipped = 0,
    total = 0,
    allocated = 0,
    cache = 0,
    limited = false,
    candidatesLimited = false,
    done = false;
  async function* walk(directory: string, parent?: ProjectStorageEntry): AsyncGenerator<void> {
    const { file, stat } = await resolveEntry(root, directory);
    if (!stat.isDirectory()) return fail("Folder unavailable.");
    if (!parent) allocated = allocation(stat);
    const dir = await NodeFSP.opendir(file);
    try {
      if ((await NodeFSP.lstat(file)).ino !== stat.ino || (await NodeFSP.realpath(file)) !== file)
        return fail("Folder changed.");
      while (!limited) {
        const child = await dir.read();
        if (!child) break;
        if (++count > 250000 || (!parent && entries.length >= 10000)) {
          limited = true;
          break;
        }
        const relative = directory ? directory + "/" + child.name : child.name;
        let item: ProjectStorageEntry | undefined;
        try {
          parts(relative);
          const info = await NodeFSP.lstat(NodePath.join(file, child.name));
          if (
            info.dev !== stat.dev ||
            info.isSymbolicLink() ||
            (!info.isDirectory() && !info.isFile())
          )
            throw new Error();
          item = row(relative, info);
          if (!parent) entries.push(item);
          const owner = parent ?? item;
          if (info.isDirectory()) {
            allocated += item.allocated;
            if (parent) Object.assign(parent, { allocated: parent.allocated + item.allocated });
            yield;
            yield* walk(relative, owner);
          } else {
            if (info.nlink > 1) {
              const key = info.dev + ":" + info.ino;
              if (links.has(key)) {
                yield;
                continue;
              }
              links.add(key);
            }
            allocated += item.allocated;
            total += item.bytes;
            cache += item.cache;
            if (parent)
              Object.assign(parent, {
                allocated: parent.allocated + item.allocated,
                bytes: parent.bytes + item.bytes,
                cache: parent.cache + item.cache,
              });
            const reason = cacheReason(relative);
            if (
              reason &&
              info.nlink === 1 &&
              info.size > 0 &&
              info.size <= 16777216 &&
              info.uid === process.getuid?.()
            ) {
              if (candidates.length >= 10000) candidatesLimited = true;
              else candidates.push({ entry: { ...item, reason }, identity: identity(info) });
            }
          }
        } catch {
          skipped++;
          if (!parent && !item && relative.length <= 1024 && !/[\p{Cc}\p{Cf}]/u.test(relative))
            entries.push({
              path: relative,
              kind: "skipped",
              allocated: 0,
              bytes: 0,
              cache: 0,
              modified: 0,
            });
          if (item) Object.assign(item, { reason: "Incomplete folder" });
        }
        yield;
      }
    } finally {
      await dir.close();
    }
  }
  const iterator = walk(folder);
  return {
    candidates,
    close: () => iterator.return(undefined),
    async page(
      session: string,
      offset: number,
      candidateOffset = 0,
    ): Promise<ProjectStorageResult> {
      if (!done) {
        const until = Date.now() + 350;
        do {
          done = !!(await iterator.next()).done;
        } while (!done && Date.now() < until);
        if (done) {
          entries.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
          candidates.sort(
            (a, b) =>
              b.entry.modified - a.entry.modified || a.entry.path.localeCompare(b.entry.path),
          );
        }
      }
      return {
        kind: "listing",
        session,
        done,
        count,
        skipped,
        total,
        allocated,
        cache,
        limited,
        folders: entries.length,
        entries: (done ? entries : [...entries].sort((a, b) => b.bytes - a.bytes)).slice(
          offset,
          offset + pageSize,
        ),
        candidatesLimited,
        candidateOffset,
        candidateCount: done && !limited && !candidatesLimited ? candidates.length : 0,
        candidates:
          done && !limited && !candidatesLimited
            ? candidates.slice(candidateOffset, candidateOffset + pageSize).map((c) => c.entry)
            : [],
      };
    },
    get complete() {
      return done && !limited && !candidatesLimited;
    },
  };
}

function identity(stat: NodeFS.Stats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join("/");
}
async function available(root: string) {
  try {
    const fs = await NodeFSP.statfs(root);
    return fs.bavail * fs.bsize;
  } catch {
    return null;
  }
}

// Each connection owns its cursors. Pulling a page advances a bounded slice of the
// traversal, so disconnects and cancellation cannot leave a background scan running.
export function createProjectStorage() {
  const scans = new Map<
    string,
    { scope: string; scan: ReturnType<typeof createScan>; timer: NodeJS.Timeout }
  >();
  const plans = new Map<
    string,
    { scope: string; session: string; targets: Candidate[]; expires: number }
  >();
  function discard(key: string) {
    const current = scans.get(key);
    if (current) {
      clearTimeout(current.timer);
      scans.delete(key);
      for (const [token, plan] of plans) if (plan.session === key) plans.delete(token);
      void current.scan.close().catch(() => undefined);
    }
  }
  return async (
    root: string,
    { projectId, request }: ProjectStorageInput,
    stillIdle: () => Promise<boolean> = async () => true,
  ): Promise<ProjectStorageResult> => {
    const scope = JSON.stringify([root, projectId]);
    if (request.action === "inspect") return inspect(root, request.path);
    if (request.action === "scan") {
      if (scans.size >= 4) discard(scans.keys().next().value!);
      const session = NodeCrypto.randomUUID();
      const scan = createScan(root, request.path);
      scans.set(session, {
        scope,
        scan,
        timer: setTimeout(() => discard(session), 300000).unref(),
      });
      try {
        return await scan.page(session, 0);
      } catch (error) {
        discard(session);
        throw error;
      }
    }
    if (request.action === "delete") {
      const plan = plans.get(request.confirmation);
      plans.delete(request.confirmation);
      if (!plan || plan.scope !== scope || plan.expires < Date.now())
        return fail("Dry run expired. Review the selection again.");
      const before = await available(root);
      const failures: string[] = [];
      for (const target of plan.targets) {
        if (
          !(await stillIdle().catch(() => false)) ||
          (await validate(root, target, true)) !== null
        )
          failures.push(target.entry.path);
      }
      const after = await available(root);
      return {
        kind: "receipt",
        removed: plan.targets.length - failures.length,
        failures,
        reclaimed: before === null || after === null ? null : Math.max(0, after - before),
      };
    }
    const current = scans.get(request.session);
    if (!current || current.scope !== scope) return fail("Scan expired. Refresh the folder.");
    current.timer.refresh();
    if (request.action === "cancel") {
      discard(request.session);
      return { kind: "cancelled" };
    }
    if (request.action === "page")
      return current.scan.page(request.session, request.offset, request.candidateOffset);
    for (const [token, plan] of plans) if (plan.session === request.session) plans.delete(token);
    const targets = current.scan.candidates
      .slice(request.keep)
      .filter(
        ({ entry }) =>
          request.paths.includes(entry.path) && entry.modified <= Date.now() - day * request.days,
      );
    if (!current.scan.complete || targets.length !== request.paths.length)
      return fail("Selection changed or protected by retention.");
    const failures: { path: string; reason: string }[] = [];
    for (const target of targets) {
      if (scans.get(request.session) !== current)
        return fail("Scan cancelled. Refresh the folder.");
      const reason = await validate(root, target, false);
      if (reason) failures.push({ path: target.entry.path, reason });
    }
    if (failures.length) return { kind: "blocked", failures };
    const confirmation = NodeCrypto.randomUUID();
    if (scans.get(request.session) !== current) return fail("Scan cancelled. Refresh the folder.");
    for (const [token, plan] of plans) if (plan.session === request.session) plans.delete(token);
    plans.set(confirmation, {
      scope,
      session: request.session,
      targets,
      expires: Date.now() + 60000,
    });
    return {
      kind: "review",
      confirmation,
      targets: targets.map((t) => t.entry),
      estimated: targets.reduce((sum, t) => sum + t.entry.allocated, 0),
    };
  };
}

async function validate(root: string, target: Candidate, remove: boolean) {
  try {
    const { stat } = await resolveEntry(root, target.entry.path);
    if (identity(stat) !== target.identity || stat.mtimeMs > Date.now() - day)
      return "File changed or is too recent.";
    return await checkCache(root, target, remove);
  } catch {
    return "Path changed or inaccessible.";
  }
}
