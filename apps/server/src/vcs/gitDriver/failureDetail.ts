import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";

/**
 * Turns git's stderr into a short, safe reason a person can act on.
 *
 * `gitStderrExcerpt` keeps git's own `fatal:`/`error:`/`warning:` lines, folds
 * thousands of near-identical lines (one per file) into one example and a
 * count, redacts credentials and the home folder, and caps the result. Every
 * `executeGit` failure carries it, so a failed `worktree add`, pull or fetch
 * says why instead of only that it failed.
 *
 * `describeWorktreeAddFailure` maps the common `git worktree add` refusals to
 * a plain-language reason plus the step that fixes it.
 */

/** How a git command that ran out of time starts its failure detail. */
export const GIT_TIMED_OUT_DETAIL_PREFIX = "Git command timed out";

/** Marks where git's own words start in a failure detail. */
export const GIT_SAID_PREFIX = "Git said: ";

const MAX_EXCERPT_LINES = 8;
const MAX_EXCERPT_LINE_CHARS = 300;
const MAX_EXCERPT_CHARS = 1_200;
// The collector already bounds stderr; this keeps a direct caller cheap too.
const MAX_SCANNED_STDERR_CHARS = 256 * 1024;
const OMITTED_MARKER_RE = /^\[… \d+ characters of Git output omitted …\]$/mu;

/** The line a bounded stderr collector puts where it dropped the middle. */
export function gitOutputOmittedMarker(omittedChars: number): string {
  return `[… ${omittedChars} characters of Git output omitted …]`;
}

/** Cuts `text` to its first quarter and last three quarters of `limit`, at line boundaries. */
function boundToLines(
  text: string,
  limit: number,
): { readonly text: string; readonly cut: boolean } {
  if (text.length <= limit) return { text, cut: false };
  const headEnd = text.lastIndexOf("\n", limit / 4);
  const tailStart = text.indexOf("\n", text.length - (limit * 3) / 4);
  const head = headEnd > 0 ? text.slice(0, headEnd) : "";
  const tail = tailStart >= 0 ? text.slice(tailStart + 1) : "";
  return {
    text: `${head}\n${gitOutputOmittedMarker(text.length - head.length - tail.length)}\n${tail}`,
    cut: true,
  };
}

const ANSI_SEQUENCE_RE =
  // CSI (`ESC [ … final`), OSC (`ESC ] … BEL|ST`), then any other two-byte escape.
  // eslint-disable-next-line no-control-regex
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-_]/gu;
// C0 except tab and newline, DEL, C1, and bidi/direction marks that can disguise text.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/gu;
const LEVEL_LINE_RE = /^(fatal|error|warning):\s*/iu;
const TOKEN_RES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /\b(?:gh[opsur]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{16,})/gu,
    "[redacted token]",
  ],
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "$1 [redacted]"],
  [/(extraheader\s*[=:]?\s*)\S.*$/giu, "$1[redacted]"],
];

export interface GitStderrExcerptOptions {
  /** Replaced with `~` wherever a path starts with it. */
  readonly homeDir?: string | null | undefined;
  /** The command's arguments: option values git echoes back (`--opt=value`, `-c key=value`) are redacted. */
  readonly args?: ReadonlyArray<string> | undefined;
}

// Shorter values (`--format=%H`, `-c core.quotepath=off`) are noise, not secrets.
const MIN_REDACTED_ARGUMENT_CHARS = 6;

/** Option values in `args` that git may echo into its errors, longest first. */
export function gitArgumentValues(args: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  const list = args ?? [];
  const values = new Set<string>();
  for (const [index, arg] of list.entries()) {
    const value =
      list[index - 1] === "-c"
        ? arg.includes("=")
          ? arg.slice(arg.indexOf("=") + 1)
          : null
        : (/^--?[^=\s]+=(.+)$/su.exec(arg)?.[1] ?? null);
    if (value !== null && value.length >= MIN_REDACTED_ARGUMENT_CHARS) values.add(value);
  }
  return [...values].toSorted((left, right) => right.length - left.length);
}

/** Strips terminal escapes and control characters, keeping what a terminal would finally show. */
export function sanitizeGitOutput(text: string): string {
  return boundToLines(text, MAX_SCANNED_STDERR_CHARS)
    .text.replace(ANSI_SEQUENCE_RE, "")
    .replace(/\r\n/gu, "\n")
    .split("\n")
    .map((line) => {
      // Progress meters redraw a line with `\r`; only the last drawing was ever visible.
      const drawings = line.split("\r").filter((segment) => segment.trim().length > 0);
      return (drawings.at(-1) ?? "").replace(CONTROL_CHARS_RE, "").trimEnd();
    })
    .join("\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Replaces the home folder with `~` in either slash style and any letter case, only as a whole path prefix. */
export function redactHomePath(text: string, homeDir: string | null | undefined): string {
  const home = homeDir?.trim().replace(/[\\/]+$/u, "") ?? "";
  // A bare root or drive would turn every absolute path into `~`.
  if (home.length < 3 || /^[A-Za-z]:$/u.test(home)) return text;
  const pattern = home
    .split(/[\\/]+/u)
    .map(escapeRegExp)
    .join(String.raw`[\\/]+`);
  return text.replace(
    new RegExp(String.raw`(?<![\w.~\\/-])${pattern}(?=[\\/]|$|[\s'"\x60:;,)\]])`, "giu"),
    "~",
  );
}

/**
 * Redacts echoed option values, then URL credentials, emails, IPs and private
 * hosts, then bare tokens, then the home folder, in one line of git output.
 * URLs go before tokens so a token used as URL userinfo is replaced whole.
 */
export function redactGitOutputLine(
  line: string,
  homeDir: string | null | undefined,
  argumentValues: ReadonlyArray<string> = [],
): string {
  let redacted = line;
  for (const value of argumentValues) {
    redacted = redacted.replaceAll(value, "[redacted]");
  }
  redacted = redactSensitiveTextInline(redacted);
  for (const [pattern, replacement] of TOKEN_RES) {
    redacted = redacted.replace(pattern, replacement);
  }
  return redactHomePath(redacted, homeDir);
}

/** Groups lines that differ only in the file they name, e.g. one `Filename too long` per file. */
function similarityKey(line: string): string {
  const level = LEVEL_LINE_RE.exec(line)?.[1]?.toLowerCase() ?? "";
  const rest = line.replace(LEVEL_LINE_RE, "");
  const lastSeparator = rest.lastIndexOf(": ");
  const reason =
    lastSeparator >= 0
      ? rest.slice(lastSeparator + 2)
      : rest.replace(/'[^'\n]*'|"[^"\n]*"/gu, "''").replace(/\S*[\\/]\S*/gu, "<path>");
  const words = rest
    .split(/\s+/u)
    .slice(0, 3)
    .filter((word) => /^[A-Za-z-]+$/u.test(word));
  return `${level}|${words.join(" ")}|${reason.trim().toLowerCase()}`;
}

function truncateLine(line: string): string {
  return line.length > MAX_EXCERPT_LINE_CHARS
    ? `${line.slice(0, MAX_EXCERPT_LINE_CHARS - 1)}…`
    : line;
}

/**
 * A bounded, redacted excerpt of git's stderr, or `null` when git said nothing
 * useful. Redaction runs before truncation so a cut can't split a secret out
 * of its pattern.
 */
export function gitStderrExcerpt(
  stderr: string,
  options: GitStderrExcerptOptions = {},
): string | null {
  const sanitized = sanitizeGitOutput(stderr);
  // Counts are lower bounds once the middle of the output was dropped.
  const partial = OMITTED_MARKER_RE.test(sanitized);
  const lines = sanitized
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^hint:/iu.test(line));
  if (lines.length === 0) return null;

  const levelLines = lines.filter((line) => LEVEL_LINE_RE.test(line));
  const chosen = levelLines.length > 0 ? levelLines : lines.slice(-3);

  const groups = new Map<string, { first: string; count: number }>();
  for (const line of chosen) {
    const key = similarityKey(line);
    const group = groups.get(key);
    if (group) group.count += 1;
    else groups.set(key, { first: line, count: 1 });
  }
  const collapsed = [...groups.values()].map(({ first, count }) =>
    count > 1 ? { line: first, more: count - 1 } : { line: first, more: 0 },
  );
  // Git's last `fatal:` is the summary of what it gave up on; never fold it away.
  const finalFatal = chosen.findLast((line) => /^fatal:/iu.test(line));
  if (finalFatal !== undefined && !collapsed.some(({ line }) => line === finalFatal)) {
    collapsed.push({ line: finalFatal, more: 0 });
  }

  const argumentValues = gitArgumentValues(options.args);
  let rendered = collapsed.map(({ line, more }) => {
    const text = truncateLine(redactGitOutputLine(line, options.homeDir, argumentValues));
    if (more === 0) return text;
    return `${text} (and ${partial ? "at least " : ""}${more.toLocaleString("en-US")} more like it)`;
  });
  if (rendered.length > MAX_EXCERPT_LINES) {
    rendered = [...rendered.slice(0, MAX_EXCERPT_LINES - 1), rendered.at(-1)!];
  }
  // Keep the first (usually the cause) and the last (git's summary); drop from just before the end.
  while (rendered.length > 1 && rendered.join("\n").length > MAX_EXCERPT_CHARS) {
    rendered.splice(rendered.length - 2, 1);
  }
  const excerpt = rendered.join("\n");
  return excerpt.length > MAX_EXCERPT_CHARS
    ? `${excerpt.slice(0, MAX_EXCERPT_CHARS - 1)}…`
    : excerpt;
}

/** `summary`, then git's own words on the following lines when there are any. */
export function formatGitFailureDetail(summary: string, excerpt: string | null): string {
  return excerpt ? `${summary}\n${GIT_SAID_PREFIX}${excerpt}` : summary;
}

/** Splits a detail built by `formatGitFailureDetail` back into its summary and git's words. */
export function splitGitFailureDetail(detail: string): {
  readonly summary: string;
  readonly gitSaid: string | null;
} {
  const marker = `\n${GIT_SAID_PREFIX}`;
  const index = detail.indexOf(marker);
  if (index < 0) return { summary: detail, gitSaid: null };
  return { summary: detail.slice(0, index), gitSaid: detail.slice(index + marker.length) };
}

/** A Markdown code block for `text` whose fence no line inside it can close. */
export function markdownCodeBlock(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/gu) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}text\n${text}\n${fence}`;
}

/**
 * Git refuses a repository owned by another account ("dubious ownership"),
 * which on Windows is any folder an elevated process created. It is still a
 * repository, so say why git won't use it and how to allow it rather than
 * reporting no repository at all.
 */
export function gitOwnershipRefusal(stderr: string, cwd: string): string | null {
  if (!/dubious ownership/iu.test(stderr)) return null;
  const owner = /is owned by:\s*\n\s*(\S[^\n(]*?)\s*(?:\(|\n)/u.exec(stderr)?.[1]?.trim();
  const path = cwd.replaceAll("\\", "/");
  return [
    `Git won't use this folder because it is owned by ${owner ? owner.replaceAll("/", "\\") : "another account"}, not the account Solla Code runs as.`,
    `To allow it, run: git config --global --add safe.directory ${path}`,
  ].join(" ");
}

export interface WorktreeAddFailureContext {
  readonly cwd: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly homeDir?: string | null | undefined;
}

/**
 * Plain-language reason and next step for a failed `git worktree add`, or
 * `null` when git's message isn't one we recognise. Matches the English
 * messages `LC_ALL=C` produces. Only names fixes that exist.
 */
export function describeWorktreeAddFailure(
  stderr: string,
  context: WorktreeAddFailureContext,
): string | null {
  const text = sanitizeGitOutput(stderr);
  const folder = redactHomePath(context.worktreePath, context.homeDir);
  const repository = redactHomePath(context.cwd, context.homeDir);
  const branch = context.branch;

  const ownership = gitOwnershipRefusal(text, context.cwd);
  if (ownership) return redactHomePath(ownership, context.homeDir);

  if (/No space left on device|There is not enough space on the disk|ENOSPC/iu.test(text)) {
    return `The disk ran out of space while Git was writing the files to ${folder}. Free up space on that drive, or choose a Backup worktrees folder on a bigger drive in Settings → Storage, then Retry.`;
  }
  if (/File ?name too long/iu.test(text)) {
    return `Some file paths inside ${folder} are longer than Windows allows by default (260 characters). Allow long paths for Git in this repository with \`git config core.longpaths true\` (Solla turns it on itself only when it isn't set at all), then Retry.`;
  }
  if (
    /smudge filter lfs failed|external filter '?git-lfs|git-lfs filter-process|Error downloading object/iu.test(
      text,
    )
  ) {
    return `Git LFS could not fetch or check out the large files. Check that Git LFS is installed (\`git lfs install\`) and that this computer can reach the LFS server, then Retry.`;
  }
  if (/index\.lock'?: File exists/iu.test(text)) {
    return `Another Git process is using the repository at ${repository}. Wait for it to finish. If none is running, delete the index.lock file Git names below, then Retry.`;
  }
  if (/is already (?:checked out|used by worktree) at '([^'\n]+)'/iu.test(text)) {
    const elsewhere = /is already (?:checked out|used by worktree) at '([^'\n]+)'/iu.exec(
      text,
    )?.[1];
    const where = elsewhere ? redactHomePath(elsewhere, context.homeDir) : "another worktree";
    return `The branch ${branch} is already checked out in ${where}. Remove that worktree (\`git worktree remove\`) or switch it to another branch, then Retry.`;
  }
  if (/a branch named '[^'\n]+' already exists/iu.test(text)) {
    return `The branch ${branch} already exists, left by an earlier attempt or made by hand. See what's on it with \`git log ${branch}\`. If you don't need it, delete it with \`git branch -D ${branch}\`, then Retry.`;
  }
  if (/is a missing but (?:already registered|locked) worktree/iu.test(text)) {
    return `Git still lists a worktree at ${folder} whose folder is gone. Run \`git worktree prune\` in ${repository}, then Retry.`;
  }
  // A ref git refuses to overwrite (`'refs/heads/x' already exists`) is not a folder.
  if (/'(?!refs\/)[^'\n]+' already exists/iu.test(text)) {
    return `A folder already exists at ${folder}. Move or delete it, then Retry.`;
  }
  if (/invalid path '[^'\n]+'/iu.test(text)) {
    return `The repository has file names this system can't store (for example a ':' or a trailing dot on Windows). Rename those files in the repository, then Retry.`;
  }
  if (
    /Permission denied|Access is denied|Device or resource busy|Operation not permitted/iu.test(
      text,
    )
  ) {
    return `Git couldn't write some files in ${folder}. Another program (antivirus, an editor, Unity) may be holding them, or the folder isn't writable. Close it or fix the folder's permissions, then Retry.`;
  }
  return null;
}
