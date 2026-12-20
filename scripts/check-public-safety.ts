// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A short script run from git hooks, before anything is installed in CI.
/**
 * This repository is public, and agents working in it read real project names,
 * machine names and paths all day. This keeps those from landing here.
 *
 *   --commit-msg <file>   proposed message and Git identities
 *   --public-pin <oid>    outgoing metadata before distribution
 *   --staged    what is about to be committed (pre-commit hook)
 *   --pre-push  every outgoing commit: added lines, paths, message and author
 *   --tree      every tracked file (CI and the release gate)
 *   --hash <t>  prints the entry for a new word to add to public-safety-terms.ts
 *
 * Three sources of words: hashes in `public-safety-terms.ts`, so that the list
 * does not publish what it protects; on a person's machine, its user name and
 * the folder names of the projects in its Solla Code data, so a new project is
 * covered the day it is added; and patterns for tailnet addresses, real email
 * addresses and credentials.
 *
 * A generic word that a local project happens to be named after can be allowed
 * with PUBLIC_SAFETY_ALLOW="word,word". PNG text metadata is inspected without decoding pixels.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { isPng, maxImageBytes, pngProblem } from "./png-metadata.ts";
import { PUBLIC_SAFETY_TERM_HASHES } from "./public-safety-terms.ts";

const HASH_SALT = "solla-public-safety-v1";
const MAX_WORDS_IN_TERM = 5;
const MIN_LOCAL_TERM_LENGTH = 5;
const MAX_SCANNED_FILE_BYTES = 2 * 1024 * 1024;
const EMAIL_DOMAINS_ALLOWED = new Set([
  "anthropic.com",
  "example.com",
  "example.net",
  "example.org",
  "github.com",
  "users.noreply.github.com",
]);
/** Service and placeholder users, which name no one. */
const EMAIL_LOCAL_PARTS_ALLOWED = new Set([
  "deploy",
  "git",
  "gitlab",
  "me",
  "no-reply",
  "noreply",
  "test",
  "user",
]);
/** Folder names too common to mean anything, and this project's own. */
const LOCAL_WORDS_IGNORED = new Set([
  "admin",
  "code",
  "desktop",
  "documents",
  "projects",
  "solla",
  "t3code",
  "t3fork",
  "users",
]);

const ATTRIBUTION_TRAILER = /^(?:co-authored-by|signed-off-by|reviewed-by|reported-by):/iu;
const LOCKFILE_DEPRECATION_LINE = /^\s+deprecated:\s/u;
const TAILNET_ADDRESS = /\.tail[0-9a-f]{6}\.ts\.net/iu;
const EMAIL_ADDRESS = /[a-z0-9._%+-]+@([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})/giu;
const CREDENTIALS: ReadonlyArray<readonly [string, RegExp]> = [
  ["a GitHub token", /\b(?:ghp|gho|ghs)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/u],
  ["an API key", /\bsk-(?:ant|proj|live)-[A-Za-z0-9_-]{16,}/u],
  ["a Slack token", /\bxox[abps]-[0-9A-Za-z-]{10,}/u],
  ["an AWS key", /\bAKIA[0-9A-Z]{16}\b/u],
  ["a Stripe account", /\bacct_1[A-Za-z0-9]{15,}\b/u],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/u],
];

const hashesByTerm = new Map<string, string>();

/** Cached: the same few thousand words make up nearly every line of a codebase. */
export const hashTerm = (term: string): string => {
  const known = hashesByTerm.get(term);
  if (known !== undefined) return known;
  const hash = NodeCrypto.createHash("sha256")
    .update(`${HASH_SALT}:${normalizeTerm(term)}`)
    .digest("hex")
    .slice(0, 20);
  hashesByTerm.set(term, hash);
  return hash;
};

export const normalizeTerm = (term: string): string =>
  term.toLowerCase().replace(/[^a-z0-9]+/gu, "");

/**
 * Every way a line could spell a term: each identifier as written, and runs of
 * neighbouring words joined, so "Some Project", "some-project", "SomeProject"
 * and "someProjectTests" all offer "someproject".
 */
export function termCandidates(line: string): ReadonlySet<string> {
  const candidates = new Set<string>();
  const words: Array<string> = [];
  for (const token of line.match(/[A-Za-z0-9]+/gu) ?? []) {
    candidates.add(token.toLowerCase());
    words.push(
      ...(token.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+[a-z]*/gu) ?? [token]).map((word) =>
        word.toLowerCase(),
      ),
    );
  }
  for (let start = 0; start < words.length; start += 1) {
    let joined = "";
    for (let size = 0; size < MAX_WORDS_IN_TERM && start + size < words.length; size += 1) {
      joined += words[start + size];
      candidates.add(joined);
    }
  }
  return candidates;
}

export interface SafetyRules {
  readonly termHashes: ReadonlySet<string>;
  readonly localTerms: ReadonlySet<string>;
  /** Credentials and email addresses: for new text, since old fixtures may hold fakes. */
  readonly checkNewTextPatterns: boolean;
}

/** Remote URLs, URL logins and package patches share an address's shape. */
function looksLikeRealEmail(match: RegExpMatchArray, line: string): boolean {
  const address = match[0].toLowerCase();
  const domain = match[1]?.toLowerCase() ?? "";
  const localPart = address.slice(0, address.indexOf("@"));
  const before = line[(match.index ?? 0) - 1];
  if (
    EMAIL_DOMAINS_ALLOWED.has(domain) ||
    /\.(?:example\.[a-z]+|test|patch|local)$/u.test(domain)
  ) {
    return false;
  }
  return !EMAIL_LOCAL_PARTS_ALLOWED.has(localPart) && before !== ":" && before !== "/";
}

/** Why a line must not be published, or null. Never includes the line itself. */
export function findProblem(line: string, rules: SafetyRules, file?: string): string | null {
  if (TAILNET_ADDRESS.test(line)) return "a real tailnet address";
  if (rules.checkNewTextPatterns) {
    for (const [name, pattern] of CREDENTIALS) {
      if (pattern.test(line)) return name;
    }
    const isLockfileDeprecation =
      file !== undefined &&
      NodePath.basename(file) === "pnpm-lock.yaml" &&
      LOCKFILE_DEPRECATION_LINE.test(line);
    if (!isLockfileDeprecation) {
      for (const match of line.matchAll(EMAIL_ADDRESS)) {
        if (looksLikeRealEmail(match, line)) return "a real email address";
      }
    }
  }
  for (const candidate of termCandidates(line)) {
    if (rules.localTerms.has(candidate)) return "a name from this computer";
    if (rules.termHashes.has(hashTerm(candidate))) return "a name on the private list";
  }
  return null;
}

const git = (...args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync("git", [...args], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

/** Each added line of a unified diff, with the file it went into. */
export function addedLines(
  diff: string,
): ReadonlyArray<{ readonly file: string; readonly text: string }> {
  const added: Array<{ file: string; text: string }> = [];
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line.replace(/^\+\+\+ (?:b\/)?/u, "");
      added.push({ file, text: file });
    } else if (line.startsWith("+")) {
      added.push({ file, text: line.slice(1) });
    }
  }
  return added;
}

/** A computer's own names. Nothing here is written anywhere; CI has none. */
function readLocalTerms(): ReadonlySet<string> {
  const terms = new Set<string>();
  const allowed = new Set(
    (process.env.PUBLIC_SAFETY_ALLOW ?? "").split(",").map(normalizeTerm).filter(Boolean),
  );
  const add = (name: string) => {
    const term = normalizeTerm(name);
    if (
      term.length >= MIN_LOCAL_TERM_LENGTH &&
      !LOCAL_WORDS_IGNORED.has(term) &&
      !allowed.has(term)
    ) {
      terms.add(term);
    }
  };
  if (process.env.CI) return terms;
  add(NodeOS.userInfo().username);
  const database = NodePath.join(NodeOS.homedir(), ".solla-code", "userdata", "state.sqlite");
  if (!NodeFS.existsSync(database)) return terms;
  try {
    const connection = new NodeSqlite.DatabaseSync(database, { readOnly: true });
    try {
      const rows = connection
        .prepare("SELECT workspace_root AS root FROM projection_projects")
        .all();
      for (const { root } of rows) {
        // App plumbing, not a person's project.
        if (
          typeof root !== "string" ||
          root.includes(".solla-code") ||
          root.endsWith(NodePath.basename(process.cwd()))
        ) {
          continue;
        }
        add(root.split(/[\\/]/u).pop() ?? "");
      }
    } finally {
      connection.close();
    }
  } catch {
    // The hash list and patterns still apply.
  }
  return terms;
}

export function outgoingRules(): SafetyRules {
  return {
    termHashes: new Set(PUBLIC_SAFETY_TERM_HASHES),
    localTerms: readLocalTerms(),
    checkNewTextPatterns: true,
  };
}

export function redactMessageBody(message: string, rules: SafetyRules): string {
  return message
    .split("\n")
    .map((line) => {
      // Also protect recognizable credit lines outside the parsed trailer block.
      if (ATTRIBUTION_TRAILER.test(line) || !findProblem(line, rules)) return line;
      return "[Private commit text removed]";
    })
    .join("\n");
}

const maxMessageBytes = 256 * 1024;
const maxHistoryCommits = 4096;
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

// Keep attribution addresses, but never exempt an entire line from secret checks.
function metadataProblem(identities: readonly string[], message: string, rules: SafetyRules) {
  const inspect = (line: string, credit: boolean) => {
    if (line.length > 8192) return "an oversized metadata line";
    if (credit) {
      const problem = findProblem(line, { ...rules, checkNewTextPatterns: false });
      if (problem) return problem;
      for (const [name, pattern] of CREDENTIALS) if (pattern.test(line)) return name;
      line = line.replace(/<[^<>\s@]+@[^<>\s@]+>\s*$/u, "");
    }
    return findProblem(line, rules);
  };
  for (const identity of identities) {
    const problem = inspect(identity, true);
    if (problem) return problem;
  }
  for (const line of message.split(/\r?\n/u)) {
    const problem = inspect(line, ATTRIBUTION_TRAILER.test(line));
    if (problem) return problem;
  }
  return null;
}

function boundedGit(args: string[]): string {
  const output = NodeChildProcess.execFileSync("git", ["--no-replace-objects", ...args], {
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  return new TextDecoder("utf-8", { fatal: true }).decode(output);
}

function checkMessage(path: string, rules: SafetyRules) {
  const stat = NodeFS.lstatSync(path);
  if (!stat.isFile() || stat.size > maxMessageBytes) throw new Error();
  const fd = NodeFS.openSync(path, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    const data = Buffer.alloc(maxMessageBytes + 1);
    const size = NodeFS.readSync(fd, data, 0, data.length, 0);
    if (size !== stat.size || size > maxMessageBytes) throw new Error();
    const message = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, size));
    if (message.includes("\0")) throw new Error();
    const identities = ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"].map((key) =>
      boundedGit(["var", key])
        .trimEnd()
        .replace(/ \d+ [+-]\d{4}$/u, ""),
    );
    return metadataProblem(identities, message, rules);
  } finally {
    NodeFS.closeSync(fd);
  }
}

// Inspect metadata in one bounded walk, including every side of merges. The full
// diff and image scan remains mandatory at push. A private ref is never a baseline.
function checkHistory(tip: string, base: string, rules: SafetyRules) {
  if (
    !objectId.test(tip) ||
    !objectId.test(base) ||
    boundedGit(["rev-parse", "--is-shallow-repository"]).trim() !== "false"
  )
    throw new Error();
  const grafts = boundedGit(["rev-parse", "--git-path", "info/grafts"]).trimEnd();
  if (NodeFS.existsSync(grafts)) throw new Error();
  const output = boundedGit([
    "log",
    "--no-notes",
    "--no-show-signature",
    "-z",
    "--format=%H%x00%an <%ae>%x00%cn <%ce>%x00%B",
    "--max-count=" + (maxHistoryCommits + 1),
    tip + "^{commit}",
    "^" + base + "^{commit}",
    "--",
  ]);
  if (!output) return;
  const fields = output.split("\0");
  if (fields.pop() !== "" || fields.length % 4 || fields.length > 4 * maxHistoryCommits)
    throw new Error();
  for (let i = 0; i < fields.length; i += 4) {
    const [id, author, committer, message] = fields.slice(i, i + 4);
    if (
      !id ||
      !objectId.test(id) ||
      !author ||
      !committer ||
      message === undefined ||
      Buffer.byteLength(message) > maxMessageBytes
    )
      throw new Error();
    const problem = metadataProblem([author, committer], message, rules);
    if (problem) throw new UnsafeMetadata(id, problem);
  }
}

class UnsafeMetadata extends Error {
  constructor(id: string, problem: string) {
    super(
      `Public history blocked at ${id.slice(0, 10)} (message or identity contains ${problem}).`,
    );
  }
}

function publicOrigin() {
  if (!boundedGit(["remote"]).split("\n").includes("origin")) return false;
  const canonical =
    /^(?:https:\/\/(?:[^/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)sollaholla\/sollacode(?:\.git)?\/?$/iu;
  const fetch = boundedGit(["remote", "get-url", "origin"]).trim();
  const pushes = boundedGit(["remote", "get-url", "--push", "--all", "origin"]).trim().split("\n");
  if (!canonical.test(fetch) && !pushes.some((url) => canonical.test(url))) return false;
  if (!canonical.test(fetch) || pushes.length !== 1 || !canonical.test(pushes[0] ?? ""))
    throw new Error();
  return true;
}

function publicBase() {
  if (!publicOrigin()) throw new Error();
  return boundedGit(["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"]).trim();
}

export function assertPublicPin(tip: string) {
  try {
    checkHistory(tip, publicBase(), outgoingRules());
  } catch (error) {
    if (error instanceof UnsafeMetadata) throw error;
    // Never attach Git errors here. They may contain the rejected data.
    // oxlint-disable-next-line preserve-caught-error
    throw new Error(
      "Public history check failed. Inspect outgoing commit metadata and the public baseline before building. Do not retry installation.",
    );
  }
}

function scanCommit(commit: string, rules: SafetyRules, problems: Array<string>): void {
  const short = commit.slice(0, 10);
  const [author, committer, ...lines] = git(
    "log",
    "-1",
    "--no-notes",
    "--no-show-signature",
    "--format=%an <%ae>%n%cn <%ce>%n%B",
    commit,
  ).split("\n");
  const problem = metadataProblem([author ?? "", committer ?? ""], lines.join("\n"), rules);
  if (problem) problems.push(`${short} message or author: ${problem}`);
  const diff = git(
    "log",
    "-1",
    "-p",
    "-m",
    "--first-parent",
    "-U0",
    "--no-color",
    "--no-ext-diff",
    "--format=",
    commit,
  );
  for (const { file, text } of addedLines(diff)) {
    const problem = findProblem(text, rules, file);
    if (problem !== null) problems.push(`${short} ${file}: ${problem}`);
  }
}

// A text patch cannot establish whether a binary was safe. Read the exact
// index/commit blobs, including files removed before the final pushed tip.
function scanImages(ids: Set<string>, rules: SafetyRules, problems: string[]): void {
  if (!ids.size) return;
  const batch = (flag: string, names: string[]) =>
    NodeChildProcess.execFileSync("git", ["cat-file", flag], {
      input: names.join("\n") + "\n",
      maxBuffer: maxImageBytes + 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
  const names = [...ids];
  const sizes = batch("--batch-check", names).toString("ascii").trimEnd().split("\n");
  let group: string[] = [];
  let total = 0;
  function flush() {
    if (!group.length) return;
    const data = batch("--batch", group);
    let offset = 0;
    for (const id of group) {
      const stop = data.indexOf(10, offset);
      if (stop < 0) throw new Error("Incomplete Git batch");
      const [oid, type, size] = data.toString("ascii", offset, stop).split(" ");
      const end = stop + 1 + Number(size);
      if (oid !== id || type !== "blob" || !Number.isSafeInteger(end) || data[end] !== 10)
        throw new Error("Invalid Git blob");
      const issue = pngProblem(data.subarray(stop + 1, end), (line) => findProblem(line, rules));
      if (issue) problems.push(id.slice(0, 10) + ": " + issue);
      offset = end + 1;
    }
    group = [];
    total = 0;
  }
  for (const [index, id] of names.entries()) {
    const [oid, type, size] = (sizes[index] ?? "").split(" ");
    const bytes = Number(size);
    if (oid !== id || type !== "blob" || !Number.isSafeInteger(bytes) || bytes < 0)
      throw new Error("Missing Git blob");
    if (bytes > maxImageBytes) {
      problems.push(id.slice(0, 10) + ": exceeds binary inspection limit");
      continue;
    }
    if (total + bytes > maxImageBytes || group.length === 2048) flush();
    group.push(id);
    total += bytes;
  }
  flush();
}

function collectImages(ids: Set<string>, commit?: string): void {
  const args = commit
    ? ["diff-tree", "--root", "--no-commit-id", "-m", "-r"]
    : ["diff", "--cached"];
  const entries = git(
    ...args,
    "--no-renames",
    "--no-abbrev",
    "--raw",
    "-z",
    "--diff-filter=AMT",
    ...(commit ? [commit] : []),
    "--",
  ).split("\0");
  for (let i = 0; i < entries.length - 1; i += 2) {
    const [, mode, , id] = entries[i]!.split(" ");
    if (mode?.startsWith("100") && id) ids.add(id);
  }
}

function readPushedCommits(problems: string[], remote?: string): ReadonlyArray<string> {
  const commits = new Set<string>();
  for (const line of NodeFS.readFileSync(0, "utf8").split("\n")) {
    const [, local, , old] = line.trim().split(/\s+/u);
    if (!local || /^0+$/u.test(local)) continue;
    // Private remotes must never exempt an outgoing commit from review.
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(local)) throw new Error("Invalid push object");
    // rev-list silently returns no commits for blob and tree tags. Peel
    // annotated tags, then refuse targets outside the commit scanner.
    if (git("cat-file", "-t", local + "^{}").trim() !== "commit") {
      problems.push(local.slice(0, 10) + ": non-commit push target cannot be inspected");
      continue;
    }
    const exclude =
      old && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(old) && !/^0+$/u.test(old)
        ? ["^" + old]
        : remote && /^[a-zA-Z0-9._-]+$/u.test(remote)
          ? ["--not", "--remotes=" + remote]
          : [];
    for (const commit of git("rev-list", local, ...exclude, "--").split("\n")) {
      if (commit) commits.add(commit);
    }
  }
  return [...commits];
}

function scanTree(rules: SafetyRules, problems: Array<string>): void {
  for (const file of git("ls-files", "-z").split("\0")) {
    if (!file) continue;
    const pathProblem = findProblem(file, rules);
    if (pathProblem !== null) problems.push(`${file}: ${pathProblem}`);
    let stats: NodeFS.Stats;
    try {
      stats = NodeFS.lstatSync(file);
    } catch {
      continue;
    }
    if (!stats.isFile()) continue;
    if (stats.size > maxImageBytes) {
      problems.push("Tracked file exceeds binary inspection limit");
      continue;
    }
    const content = NodeFS.readFileSync(file);
    if (isPng(content)) {
      const issue = pngProblem(content, (line) =>
        findProblem(line, { ...rules, checkNewTextPatterns: true }),
      );
      if (issue) problems.push(file + ": " + issue);
      continue;
    }
    if (content.length > MAX_SCANNED_FILE_BYTES || content.includes(0)) continue;
    content
      .toString("utf8")
      .split("\n")
      .forEach((line, index) => {
        const problem = findProblem(line, rules);
        if (problem !== null) problems.push(`${file}:${index + 1}: ${problem}`);
      });
  }
}

function main(): void {
  const [mode, argument] = process.argv.slice(2);
  if (mode === "--hash" && argument) {
    console.log(`  "${hashTerm(argument)}",`);
    return;
  }
  if (mode === "--public-pin") {
    assertPublicPin(argument ?? "");
    return;
  }
  const baseRules = outgoingRules();
  const problems: Array<string> = [];
  if (mode === "--public-ref") {
    if (!publicOrigin()) return;
    const old = process.argv[4] ?? "";
    const ref = process.argv[5];
    const base = ref === "refs/heads/main" && !/^0+$/u.test(old) ? old : publicBase();
    checkHistory(argument ?? "", base, baseRules);
    return;
  }
  if (mode === "--commit-msg") {
    const problem = checkMessage(argument ?? "", baseRules);
    if (problem) problems.push("commit message or identity: " + problem);
  } else if (mode === "--staged") {
    const ids = new Set<string>();
    collectImages(ids);
    scanImages(ids, { ...baseRules, checkNewTextPatterns: true }, problems);
    const diff = git(
      "diff",
      "--cached",
      "-U0",
      "--no-color",
      "--no-ext-diff",
      "--diff-filter=ACMR",
    );
    for (const { file, text } of addedLines(diff)) {
      const problem = findProblem(text, { ...baseRules, checkNewTextPatterns: true }, file);
      if (problem !== null) problems.push(`${file}: ${problem}`);
    }
  } else if (mode === "--pre-push") {
    const ids = new Set<string>();
    for (const commit of readPushedCommits(problems, argument)) {
      collectImages(ids, commit);
      scanCommit(commit, { ...baseRules, checkNewTextPatterns: true }, problems);
    }
    scanImages(ids, { ...baseRules, checkNewTextPatterns: true }, problems);
  } else if (mode === "--tree") {
    scanTree({ ...baseRules, checkNewTextPatterns: false }, problems);
  } else {
    console.error(
      "Usage: check-public-safety.ts --commit-msg <path> | --public-pin <oid> | --staged | --pre-push | --tree | --hash <word>",
    );
    process.exitCode = 2;
    return;
  }
  if (problems.length === 0) return;
  console.error("This repository is public, and this would publish something private:\n");
  for (const problem of problems.slice(0, 40)) console.error(`  ${problem}`);
  if (problems.length > 40) console.error(`  ...and ${problems.length - 40} more`);
  console.error(
    "\nUse a made-up name instead: `Studio Mac`, `/Users/me`, `work@example.com`. To see a line, search the file; it is not printed here so that CI logs stay clean.",
  );
  process.exitCode = 1;
}

if (process.argv[1] && NodePath.resolve(process.argv[1]) === import.meta.filename) {
  try {
    main();
  } catch (error) {
    console.error(
      error instanceof UnsafeMetadata
        ? error.message
        : "Public safety check could not verify the input. Inspect the commit metadata, history limits and public baseline locally.",
    );
    process.exitCode = 1;
  }
}
