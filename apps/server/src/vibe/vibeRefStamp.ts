// @effect-diagnostics nodeBuiltinImport:off - Reads the files Git keeps its refs in.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

/**
 * Lets a poll that runs every few seconds skip a Git process when nothing Git
 * would read has changed. Git stays the only thing that resolves a name: a
 * stamp only says that asking again would give the same answer. A repository or
 * name this file does not fully understand has no stamp, and Git is asked.
 */

const STAMP_TIMEOUT = "5 seconds";
/** Ref files hold one object id. Anything longer is told apart by its details alone. */
const MAX_REF_FILE_BYTES = 1024;
const MAX_LINK_FILE_BYTES = 16 * 1024;
/** A file this fresh could be replaced again without its details changing. */
const SETTLED_MS = 2_000;

/** There is no stamp to rely on: ask Git. */
class Unstampable extends Error {}

/** `null` when nothing is there. */
const lstatOrNull = async (path: string) => {
  try {
    return await NodeFSP.lstat(path, { bigint: true });
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      return null;
    throw error;
  }
};

type FileStat = NonNullable<Awaited<ReturnType<typeof lstatOrNull>>>;

const details = (stat: FileStat) =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

/** A small file by content and details. A link, or a ref to another ref, has no stamp. */
const fileStamp = async (path: string) => {
  const stat = await lstatOrNull(path);
  if (stat === null) return "none";
  // A folder of refs with this name; Git does not read it as one.
  if (stat.isDirectory()) return "folder";
  if (!stat.isFile()) throw new Unstampable();
  if (stat.size > MAX_REF_FILE_BYTES) return detailStamp(path);
  const content = await NodeFSP.readFile(path, "utf8");
  if (content.includes("ref:")) throw new Unstampable();
  return `${details(stat)}:${content}`;
};

/** Something too large to read, by its details alone. No stamp while it is fresh. */
const detailStamp = async (path: string) => {
  const stat = await lstatOrNull(path);
  if (stat === null) return "none";
  if (stat.isSymbolicLink()) throw new Unstampable();
  // Real time, because it is compared with the file system's.
  // @effect-diagnostics-next-line globalDate:off
  if (Date.now() - Number(stat.mtimeNs / 1_000_000n) < SETTLED_MS) throw new Unstampable();
  return details(stat);
};

const readLink = async (path: string) => {
  const stat = await NodeFSP.stat(path);
  if (!stat.isFile() || stat.size > MAX_LINK_FILE_BYTES) throw new Unstampable();
  return (await NodeFSP.readFile(path, "utf8")).replace(/\r?\n$/u, "");
};

/** The checkout's own Git folder and the one it shares, which are the same outside a linked worktree. */
const gitFolders = async (root: string) => {
  const dotGit = NodePath.join(root, ".git");
  let own = dotGit;
  if (!(await NodeFSP.stat(dotGit)).isDirectory()) {
    const link = /^gitdir: (.+)$/u.exec(await readLink(dotGit));
    if (!link) throw new Unstampable();
    own = NodePath.resolve(root, link[1]!);
  }
  // Without it Git takes the folder for no repository, and looks in the ones above.
  if ((await lstatOrNull(NodePath.join(own, "HEAD"))) === null) throw new Unstampable();
  const commonFile = NodePath.join(own, "commondir");
  const common =
    (await lstatOrNull(commonFile)) === null
      ? own
      : NodePath.resolve(own, await readLink(commonFile));
  return own === common ? [own] : [own, common];
};

/** Whether Git reads `name` as nothing but a ref or an object id. */
const isPlainRefName = (name: string) =>
  name.length > 0 &&
  name.length <= 1024 &&
  name !== "HEAD" &&
  name !== "@" &&
  // eslint-disable-next-line no-control-regex -- Git refuses these in a ref name.
  !/[\u0000-\u0020\u007f~^:?*[\\]|\.\.|@\{|\/\/|(?:^|\/)\.|^[-/]|[/.]$/u.test(name);

const orNoStamp = (read: () => Promise<string>): Effect.Effect<string | null> =>
  Effect.tryPromise(read).pipe(
    Effect.timeout(STAMP_TIMEOUT),
    Effect.orElseSucceed(() => null),
  );

/**
 * Changes whenever `git rev-parse <name>` in `root` could give another answer:
 * it covers every place Git looks a name up, so a tag that starts to hide a
 * branch counts as a change. `null` when that cannot be told.
 */
export const refStamp = (root: string, name: string): Effect.Effect<string | null> =>
  isPlainRefName(name)
    ? orNoStamp(async () => {
        const folders = await gitFolders(root);
        const parts = await Promise.all(
          folders.flatMap((folder) => [
            ...[
              name,
              `refs/${name}`,
              `refs/tags/${name}`,
              `refs/heads/${name}`,
              `refs/remotes/${name}`,
              `refs/remotes/${name}/HEAD`,
              "reftable/tables.list",
            ].map((path) => fileStamp(NodePath.join(folder, path))),
            // Replacement objects change what a commit's files are.
            ...["packed-refs", "refs/replace"].map((path) =>
              detailStamp(NodePath.join(folder, path)),
            ),
          ]),
        );
        return JSON.stringify([folders, parts]);
      })
    : Effect.succeed(null);

/** Changes whenever a checkout could belong to another repository. `null` when that cannot be told. */
export const checkoutLinkStamp = (root: string): Effect.Effect<string | null> =>
  orNoStamp(async () => {
    const folders = await gitFolders(root);
    const parts = await Promise.all(
      folders.map(async (folder) => {
        const stat = await NodeFSP.stat(folder, { bigint: true });
        return `${stat.dev}:${stat.ino}`;
      }),
    );
    return JSON.stringify([folders, parts]);
  });

/**
 * Remembers answers while their stamp stays the same. `keepMs` says how long an
 * answer may be reused at most; 0 is not at all.
 */
export function makeStampedAnswers<A>(keepMs: (answer: A) => number, limit = 256) {
  const saved = new Map<
    string,
    { readonly stamp: string; readonly answer: A; readonly until: number }
  >();
  return <E, R>(
    key: string,
    readStamp: Effect.Effect<string | null>,
    ask: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const stamp = yield* readStamp;
      if (stamp === null) return yield* ask;
      const hit = saved.get(key);
      if (hit?.stamp === stamp && (yield* Clock.currentTimeMillis) < hit.until) return hit.answer;
      const answer = yield* ask;
      const keep = keepMs(answer);
      // A ref that moved while Git ran may not be the one Git answered for.
      if (keep > 0 && (yield* readStamp) === stamp) {
        if (!saved.has(key) && saved.size >= limit) saved.clear();
        saved.set(key, { stamp, answer, until: (yield* Clock.currentTimeMillis) + keep });
      }
      return answer;
    });
}
