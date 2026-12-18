import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  type CodeGitBlameInput,
  type CodeGitBlameLine,
  type CodeGitBlameResult,
  type CodeGitCommitEntry,
  type CodeGitDiffMarker,
  type CodeGitFileHistoryInput,
  type CodeGitFileHistoryResult,
  type CodeGitRevisionDiffInput,
  type CodeGitRevisionDiffResult,
  type CodeGitWorkingDiffMarkersInput,
  type CodeGitWorkingDiffMarkersResult,
  CodeIdeError,
} from "@t3tools/contracts";

import { hasGitMetadataSegment, isHardDeniedSensitiveHostPath, isUncPath } from "../fileView.ts";
import { resolveCanonicalSensitiveHostOptions } from "../sensitiveHostOptions.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  resolveCanonicalPathWithinRootAsync,
  safeRealpathAsync,
} from "./lsp/executableDiscovery.ts";

const COMMIT_HASH_PATTERN = /^[0-9a-fA-F]{4,40}$/;
const UNCOMMITTED_HASH_PREFIX = "0000000000000000000000000000000000000000";
const MAX_BLAME_LINES = 20_000;
const MAX_DIFF_BYTES = 262_144;
const MAX_REVISION_FILE_BYTES = 512_000;
const DEFAULT_HISTORY_LIMIT = 40;
const MAX_HISTORY_LIMIT = 200;

export class CodeGitService extends Context.Service<
  CodeGitService,
  {
    readonly blameFile: (
      input: CodeGitBlameInput,
    ) => Effect.Effect<CodeGitBlameResult, CodeIdeError>;
    readonly fileHistory: (
      input: CodeGitFileHistoryInput,
    ) => Effect.Effect<CodeGitFileHistoryResult, CodeIdeError>;
    readonly revisionDiff: (
      input: CodeGitRevisionDiffInput,
    ) => Effect.Effect<CodeGitRevisionDiffResult, CodeIdeError>;
    readonly workingDiffMarkers: (
      input: CodeGitWorkingDiffMarkersInput,
    ) => Effect.Effect<CodeGitWorkingDiffMarkersResult, CodeIdeError>;
  }
>()("t3/code/CodeGitService") {}

/**
 * Parses `git blame --line-porcelain` output into structured per-line author metadata.
 * Deliberately ignores `author-mail` / `committer-mail` headers so emails are never
 * exposed to client UI surfaces.
 */
export function parseGitBlamePorcelain(stdout: string): {
  readonly lines: ReadonlyArray<CodeGitBlameLine>;
  readonly truncated: boolean;
} {
  if (stdout.length === 0) return { lines: [], truncated: false };
  const rawLines = stdout.split("\n");
  const lines: CodeGitBlameLine[] = [];
  let truncated = false;

  let currentHash = "";
  let currentFinalLine = 0;
  let currentAuthor = "Unknown";
  let currentAuthorTime = 0;
  let currentSummary = "";
  let inBlock = false;

  for (const rawLine of rawLines) {
    if (!inBlock) {
      const headerMatch = /^([0-9a-f]{40})\s+\d+\s+(\d+)(?:\s+\d+)?$/.exec(rawLine);
      if (headerMatch) {
        currentHash = headerMatch[1]!;
        currentFinalLine = Number.parseInt(headerMatch[2]!, 10);
        currentAuthor = "Unknown";
        currentAuthorTime = 0;
        currentSummary = "";
        inBlock = true;
      }
      continue;
    }

    if (rawLine.startsWith("\t")) {
      // Content line closes the current porcelain block
      const isUncommitted = currentHash === UNCOMMITTED_HASH_PREFIX;
      if (currentFinalLine > 0) {
        if (lines.length >= MAX_BLAME_LINES) {
          truncated = true;
          break;
        }
        lines.push({
          line: currentFinalLine,
          hash: currentHash,
          shortHash: currentHash.slice(0, 8),
          authorName: isUncommitted ? "You" : currentAuthor,
          authoredAtIso:
            currentAuthorTime > 0
              ? DateTime.formatIso(DateTime.makeUnsafe(currentAuthorTime * 1000))
              : DateTime.formatIso(DateTime.makeUnsafe(0)),
          summary: isUncommitted ? "Uncommitted changes" : currentSummary,
          isUncommitted,
        });
      }
      inBlock = false;
      continue;
    }

    if (rawLine.startsWith("author ")) {
      currentAuthor = rawLine.slice("author ".length).trim() || "Unknown";
    } else if (rawLine.startsWith("author-time ")) {
      const parsed = Number.parseInt(rawLine.slice("author-time ".length).trim(), 10);
      if (Number.isFinite(parsed) && parsed > 0) currentAuthorTime = parsed;
    } else if (rawLine.startsWith("summary ")) {
      currentSummary = rawLine.slice("summary ".length).trim();
    }
  }

  return { lines, truncated };
}

const COMMIT_RECORD_MARKER = "\x1e";
const COMMIT_FIELD_SEP = "\x1f";

/**
 * Parses `git log --numstat` formatted with RS/US delimiters into structured commits.
 * Deliberately excludes author email fields.
 */
export function parseGitFileHistoryLog(stdout: string): ReadonlyArray<CodeGitCommitEntry> {
  if (stdout.trim().length === 0) return [];
  const commits: CodeGitCommitEntry[] = [];
  const records = stdout.split(COMMIT_RECORD_MARKER);

  for (const record of records) {
    const trimmed = record.trim();
    if (trimmed.length === 0) continue;
    const parts = trimmed.split(COMMIT_FIELD_SEP);
    if (parts.length < 6) continue;
    const hash = (parts[0] ?? "").trim();
    if (!COMMIT_HASH_PATTERN.test(hash)) continue;
    const authorName = (parts[1] ?? "").trim() || "Unknown";
    const authoredAtIso = (parts[2] ?? "").trim() || DateTime.formatIso(DateTime.makeUnsafe(0));
    const parentsRaw = (parts[3] ?? "").trim();
    const subject = (parts[4] ?? "").trim();
    const rest = parts.slice(5).join(COMMIT_FIELD_SEP);

    // Body precedes the first numstat block (separated by blank line or trailing numstat lines)
    const restLines = rest.split("\n");
    const bodyLines: string[] = [];
    let additions = 0;
    let deletions = 0;
    for (const line of restLines) {
      const numstatMatch = /^(\d+|-)\t(\d+|-)\t.+/.exec(line);
      if (numstatMatch) {
        if (numstatMatch[1] !== "-") additions += Number.parseInt(numstatMatch[1]!, 10);
        if (numstatMatch[2] !== "-") deletions += Number.parseInt(numstatMatch[2]!, 10);
      } else {
        bodyLines.push(line);
      }
    }

    commits.push({
      hash,
      shortHash: hash.slice(0, 8),
      authorName,
      authoredAtIso,
      subject,
      body: bodyLines.join("\n").trim(),
      parents: parentsRaw.length > 0 ? parentsRaw.split(/\s+/).filter(Boolean) : [],
      additions,
      deletions,
    });
  }

  return commits;
}

/**
 * Parses `git diff -U0 HEAD -- <file>` hunk headers (`@@ -oldStart,oldCount +newStart,newCount @@`)
 * into per-line gutter indicators for the live editor.
 */
export function parseWorkingDiffHunkMarkers(unifiedDiff: string): ReadonlyArray<CodeGitDiffMarker> {
  if (unifiedDiff.trim().length === 0) return [];
  const markers = new Map<number, CodeGitDiffMarker["kind"]>();
  const hunkRegex = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  let match: RegExpExecArray | null;

  while ((match = hunkRegex.exec(unifiedDiff)) !== null) {
    const oldCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
    const newStart = Number.parseInt(match[3]!, 10);
    const newCount = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;

    if (newCount === 0) {
      const anchorLine = Math.max(1, newStart);
      if (!markers.has(anchorLine)) {
        markers.set(anchorLine, "deleted");
      }
      continue;
    }

    const kind: CodeGitDiffMarker["kind"] = oldCount === 0 ? "added" : "modified";
    const limit = Math.min(newCount, 5_000);
    for (let offset = 0; offset < limit; offset += 1) {
      markers.set(newStart + offset, kind);
    }
  }

  return Array.from(markers.entries())
    .map(([line, kind]) => ({ line, kind }))
    .toSorted((a, b) => a.line - b.line);
}

export const make = Effect.gen(function* () {
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const sensitiveHostOptions = yield* resolveCanonicalSensitiveHostOptions();

  const resolveValidatedPaths = Effect.fn("CodeGitService.resolveValidatedPaths")(function* (
    cwd: string,
    relativePath?: string,
  ) {
    if (isUncPath(cwd) || hasGitMetadataSegment(cwd)) {
      return yield* new CodeIdeError({
        operation: "resolveWorkspace",
        detail: "Workspace root is not an allowed local directory.",
      });
    }
    const normalizedRoot = yield* workspacePaths.normalizeWorkspaceRoot(cwd).pipe(
      Effect.mapError(
        (cause) =>
          new CodeIdeError({
            operation: "resolveWorkspace",
            detail: cause.message,
            cause,
          }),
      ),
    );
    const canonicalRoot = yield* Effect.promise(() => safeRealpathAsync(normalizedRoot));
    if (
      isUncPath(normalizedRoot) ||
      isUncPath(canonicalRoot) ||
      hasGitMetadataSegment(normalizedRoot) ||
      hasGitMetadataSegment(canonicalRoot) ||
      isHardDeniedSensitiveHostPath(canonicalRoot, sensitiveHostOptions)
    ) {
      return yield* new CodeIdeError({
        operation: "resolveWorkspace",
        detail: "Workspace root is not an allowed local directory.",
      });
    }
    if (relativePath === undefined) {
      return { root: canonicalRoot, relativePath: undefined as string | undefined };
    }
    if (isUncPath(relativePath) || hasGitMetadataSegment(relativePath)) {
      return yield* new CodeIdeError({
        operation: "resolvePath",
        detail: `File path is not allowed in workspace: ${relativePath}`,
      });
    }
    const resolved = yield* workspacePaths
      .resolveRelativePathWithinRoot({
        workspaceRoot: canonicalRoot,
        relativePath,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new CodeIdeError({
              operation: "resolvePath",
              detail: cause.message,
              cause,
            }),
        ),
      );
    const canonicalTarget = yield* Effect.promise(() =>
      resolveCanonicalPathWithinRootAsync(
        canonicalRoot,
        resolved.absolutePath,
        sensitiveHostOptions,
      ),
    );
    if (canonicalTarget === null) {
      return yield* new CodeIdeError({
        operation: "resolvePath",
        detail: `File path resolves outside workspace root: ${resolved.relativePath}`,
      });
    }
    return { root: canonicalRoot, relativePath: resolved.relativePath };
  });

  const runGit = Effect.fn("CodeGitService.runGit")(function* (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    options?: { readonly allowNonZeroExit?: boolean; readonly maxOutputBytes?: number },
  ) {
    return yield* vcsProcess
      .run({
        operation,
        command: "git",
        args,
        cwd,
        allowNonZeroExit: options?.allowNonZeroExit ?? true,
        maxOutputBytes: options?.maxOutputBytes ?? MAX_REVISION_FILE_BYTES,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new CodeIdeError({
              operation,
              detail: cause.message,
              cause,
            }),
        ),
      );
  });

  const isGitWorkTree = Effect.fn("CodeGitService.isGitWorkTree")(function* (cwd: string) {
    const probe = yield* runGit("isInsideWorkTree", cwd, ["rev-parse", "--is-inside-work-tree"]);
    return probe.exitCode === 0 && probe.stdout.trim() === "true";
  });

  const blameFile = Effect.fn("CodeGitService.blameFile")(function* (input: CodeGitBlameInput) {
    const { root, relativePath } = yield* resolveValidatedPaths(input.cwd, input.relativePath);
    if (!(yield* isGitWorkTree(root))) {
      return { isRepo: false, lines: [], truncated: false } satisfies CodeGitBlameResult;
    }

    const result = yield* runGit(
      "gitBlame",
      root,
      ["blame", "--no-textconv", "--line-porcelain", "--", relativePath!],
      { maxOutputBytes: 4_000_000 },
    );
    if (result.exitCode !== 0) {
      // Untracked or newly created files have no blame history yet.
      return { isRepo: true, lines: [], truncated: false } satisfies CodeGitBlameResult;
    }
    const parsed = parseGitBlamePorcelain(result.stdout);
    return {
      isRepo: true,
      lines: parsed.lines,
      truncated: parsed.truncated || result.stdoutTruncated,
    } satisfies CodeGitBlameResult;
  });

  const fileHistory = Effect.fn("CodeGitService.fileHistory")(function* (
    input: CodeGitFileHistoryInput,
  ) {
    const { root, relativePath } = yield* resolveValidatedPaths(input.cwd, input.relativePath);
    if (!(yield* isGitWorkTree(root))) {
      return { isRepo: false, commits: [] } satisfies CodeGitFileHistoryResult;
    }

    const limit = Math.min(MAX_HISTORY_LIMIT, Math.max(1, input.limit ?? DEFAULT_HISTORY_LIMIT));
    const format = `${COMMIT_RECORD_MARKER}%H${COMMIT_FIELD_SEP}%an${COMMIT_FIELD_SEP}%aI${COMMIT_FIELD_SEP}%P${COMMIT_FIELD_SEP}%s${COMMIT_FIELD_SEP}%b`;
    const args = [
      "log",
      "--no-ext-diff",
      "--no-textconv",
      `--max-count=${limit}`,
      "--numstat",
      `--format=${format}`,
      ...(relativePath ? ["--follow", "--", relativePath] : []),
    ];

    const result = yield* runGit("gitFileHistory", root, args, { maxOutputBytes: 1_500_000 });
    if (result.exitCode !== 0) {
      return { isRepo: true, commits: [] } satisfies CodeGitFileHistoryResult;
    }
    return {
      isRepo: true,
      commits: parseGitFileHistoryLog(result.stdout),
    } satisfies CodeGitFileHistoryResult;
  });

  const revisionDiff = Effect.fn("CodeGitService.revisionDiff")(function* (
    input: CodeGitRevisionDiffInput,
  ) {
    if (!COMMIT_HASH_PATTERN.test(input.commitHash)) {
      return yield* new CodeIdeError({
        operation: "gitRevisionDiff",
        detail: "Invalid commit hash.",
      });
    }
    const { root, relativePath } = yield* resolveValidatedPaths(input.cwd, input.relativePath);
    const verifyResult = yield* runGit("gitVerifyCommit", root, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${input.commitHash}^{commit}`,
    ]);
    const verifiedHash = verifyResult.stdout.trim();
    if (verifyResult.exitCode !== 0 || !COMMIT_HASH_PATTERN.test(verifiedHash)) {
      return yield* new CodeIdeError({
        operation: "gitRevisionDiff",
        detail: `Commit ${input.commitHash} was not found.`,
      });
    }
    const metaFormat = `%H${COMMIT_FIELD_SEP}%an${COMMIT_FIELD_SEP}%aI${COMMIT_FIELD_SEP}%s`;
    const metaResult = yield* runGit("gitRevisionMeta", root, [
      "show",
      "--no-ext-diff",
      "--no-textconv",
      "-s",
      `--format=${metaFormat}`,
      verifiedHash,
    ]);
    if (metaResult.exitCode !== 0) {
      return yield* new CodeIdeError({
        operation: "gitRevisionDiff",
        detail: `Commit ${input.commitHash} was not found.`,
      });
    }
    const metaParts = metaResult.stdout.trim().split(COMMIT_FIELD_SEP);
    const fullHash = verifiedHash;
    const authorName = metaParts[1]?.trim() || "Unknown";
    const authoredAtIso = metaParts[2]?.trim() || DateTime.formatIso(DateTime.makeUnsafe(0));
    const subject = metaParts[3]?.trim() || "";

    const diffArgs = input.compareWithWorkingTree
      ? ["diff", "--no-ext-diff", "--no-textconv", fullHash, "--", relativePath!]
      : [
          "show",
          "--no-ext-diff",
          "--no-textconv",
          "--format=",
          "--patch",
          fullHash,
          "--",
          relativePath!,
        ];
    const diffResult = yield* runGit("gitRevisionDiff", root, diffArgs, {
      maxOutputBytes: MAX_DIFF_BYTES,
    });

    const contentResult = yield* runGit(
      "gitFileAtRevision",
      root,
      ["show", "--no-textconv", `${fullHash}:${relativePath!}`],
      { maxOutputBytes: MAX_REVISION_FILE_BYTES },
    );

    return {
      commitHash: fullHash,
      shortHash: fullHash.slice(0, 8),
      authorName,
      authoredAtIso,
      subject,
      unifiedDiff: diffResult.exitCode === 0 ? diffResult.stdout : "",
      fileAtRevision:
        contentResult.exitCode === 0 && !contentResult.stdoutTruncated
          ? contentResult.stdout
          : null,
      truncated: diffResult.stdoutTruncated || contentResult.stdoutTruncated,
    } satisfies CodeGitRevisionDiffResult;
  });

  const workingDiffMarkers = Effect.fn("CodeGitService.workingDiffMarkers")(function* (
    input: CodeGitWorkingDiffMarkersInput,
  ) {
    const { root, relativePath } = yield* resolveValidatedPaths(input.cwd, input.relativePath);
    if (!(yield* isGitWorkTree(root))) {
      return { markers: [] } satisfies CodeGitWorkingDiffMarkersResult;
    }
    const diffResult = yield* runGit(
      "gitWorkingDiffMarkers",
      root,
      ["diff", "--no-ext-diff", "--no-textconv", "-U0", "HEAD", "--", relativePath!],
      { maxOutputBytes: MAX_DIFF_BYTES },
    );
    if (diffResult.exitCode !== 0) {
      return { markers: [] } satisfies CodeGitWorkingDiffMarkersResult;
    }
    return {
      markers: parseWorkingDiffHunkMarkers(diffResult.stdout),
    } satisfies CodeGitWorkingDiffMarkersResult;
  });

  return CodeGitService.of({
    blameFile,
    fileHistory,
    revisionDiff,
    workingDiffMarkers,
  });
});

export const layer = Layer.effect(CodeGitService, make);
