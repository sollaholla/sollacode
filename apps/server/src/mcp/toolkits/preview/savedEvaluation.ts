// @effect-diagnostics nodeBuiltinImport:off
/**
 * `preview_evaluate` with `saveTo`: the result goes to a file instead of the
 * model.
 *
 * Without it an agent that wanted a render out of the page read a data URL
 * back a few kilobytes per call and appended each piece to a file from the
 * shell; measured 2026-11-18, one Codex turn spent about forty tool calls per
 * picture that way, every piece passing through its context twice. Here the
 * page returns the whole data URL once and the host writes the decoded bytes.
 */
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  hasGitMetadataSegment,
  isGitMetadataSegment,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  isUncPath,
} from "@t3tools/shared/fileView";

export class SaveTargetRefused extends Error {}
export class UploadSourceRefused extends Error {}

export interface ResolveSaveTargetOptions {
  readonly sensitiveHostOptions?: {
    readonly homeDir?: string | undefined;
    readonly baseDir?: string | undefined;
    readonly stateDir?: string | undefined;
  };
  readonly caseInsensitive?: boolean | undefined;
  readonly deniedRoots?: ReadonlyArray<string> | undefined;
  readonly outsideRootsReason?: string | undefined;
}

export interface EvaluationFile {
  readonly bytes: Buffer;
  readonly contentType: string;
}

/** A data URL's header is short; a comma further in is part of the data. */
const DATA_URL_HEADER = /^data:([^,]{0,256}),/;

/**
 * What a result looks like on disk: a data URL as its decoded bytes, any
 * other string as UTF-8 text, and anything else as JSON.
 */
export function evaluationFileContents(value: unknown): EvaluationFile {
  if (typeof value === "string") {
    const header = DATA_URL_HEADER.exec(value);
    if (header !== null) {
      const parameters = header[1]!.split(";").map((part) => part.trim());
      const contentType = parameters[0] !== "" ? parameters[0]! : "text/plain";
      const body = value.slice(header[0].length);
      if (parameters.slice(1).some((part) => part.toLowerCase() === "base64")) {
        return { bytes: Buffer.from(body, "base64"), contentType };
      }
      let text = body;
      try {
        text = decodeURIComponent(body);
      } catch {
        // Not percent-encoded after all: keep it as written.
      }
      return { bytes: Buffer.from(text, "utf8"), contentType };
    }
    return { bytes: Buffer.from(value, "utf8"), contentType: "text/plain" };
  }
  return {
    bytes: Buffer.from(`${JSON.stringify(value ?? null, null, 2)}\n`, "utf8"),
    contentType: "application/json",
  };
}

const BLOCKED_WORKSPACE_CONTROL_SEGMENTS = new Set([".t3"]);
const BLOCKED_WORKSPACE_CONTROL_BASENAMES = new Set(["t3.json"]);

const normalizeControlSegment = (segment: string): string => {
  const withoutAds = segment.split(":")[0] ?? segment;
  return withoutAds.replace(/[. ]+$/u, "").toLowerCase();
};

const isBlockedWorkspaceControlPath = (target: string): boolean => {
  const segments = target.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (
    segments.some(
      (segment) =>
        isGitMetadataSegment(segment) ||
        BLOCKED_WORKSPACE_CONTROL_SEGMENTS.has(normalizeControlSegment(segment)),
    )
  ) {
    return true;
  }
  const basename = segments.at(-1);
  return (
    basename !== undefined &&
    BLOCKED_WORKSPACE_CONTROL_BASENAMES.has(normalizeControlSegment(basename))
  );
};

const pathExists = async (filePath: string): Promise<boolean> => {
  try {
    await NodeFSP.access(filePath);
    return true;
  } catch {
    return false;
  }
};

/**
 * The real path `requested` would be written at, or a `SaveTargetRefused`
 * naming why not. Links are followed before the check, so a link inside an
 * allowed folder can't send the file anywhere else; `roots` must be real
 * paths already.
 */
export async function resolveSaveTarget(
  requested: string,
  roots: ReadonlyArray<string>,
  options: ResolveSaveTargetOptions = {},
): Promise<string> {
  if (isUncPath(requested)) {
    throw new SaveTargetRefused("network share paths cannot be written.");
  }
  if (!NodePath.isAbsolute(requested)) {
    throw new SaveTargetRefused("it isn't an absolute path. Give the full path.");
  }
  const resolved = NodePath.resolve(requested);
  const leafProbe = await NodeFSP.lstat(resolved).catch(() => undefined);
  let existing = NodePath.dirname(resolved);
  while (!(await pathExists(existing))) {
    const probeStat = await NodeFSP.lstat(existing).catch(() => undefined);
    if (probeStat?.isSymbolicLink()) {
      throw new SaveTargetRefused("it contains a link to nothing.");
    }
    const parent = NodePath.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  if (leafProbe?.isSymbolicLink()) {
    try {
      await NodeFSP.realpath(resolved);
    } catch {
      throw new SaveTargetRefused("it is a link to nothing.");
    }
  }
  if (isUncPath(existing)) {
    throw new SaveTargetRefused("network share paths cannot be written.");
  }
  let target = NodePath.join(
    await NodeFSP.realpath(existing),
    NodePath.relative(existing, resolved),
  );
  if (isUncPath(target)) {
    throw new SaveTargetRefused("network share paths cannot be written.");
  }
  const current = await NodeFSP.lstat(target).catch(() => undefined);
  if (current?.isSymbolicLink()) {
    try {
      target = await NodeFSP.realpath(target);
    } catch {
      throw new SaveTargetRefused("it is a link to nothing.");
    }
    if (isUncPath(target)) {
      throw new SaveTargetRefused("network share paths cannot be written.");
    }
  }
  if (isBlockedWorkspaceControlPath(requested) || isBlockedWorkspaceControlPath(target)) {
    throw new SaveTargetRefused(
      "repository metadata and project configuration files (.git, .t3, t3.json) cannot be overwritten.",
    );
  }
  if (isHardDeniedSensitiveHostPath(target, options.sensitiveHostOptions ?? {})) {
    throw new SaveTargetRefused("sensitive system or credential paths cannot be overwritten.");
  }
  const caseInsensitive = options.caseInsensitive ?? false;
  if (
    options.deniedRoots?.some((root) =>
      isPathWithinCanonicalRoot(target, root, { caseInsensitive }),
    )
  ) {
    throw new SaveTargetRefused(
      options.outsideRootsReason ??
        "this chat cannot write into its project or worktree folder in the current mode.",
    );
  }
  if (!roots.some((root) => isPathWithinCanonicalRoot(target, root, { caseInsensitive }))) {
    throw new SaveTargetRefused(
      options.outsideRootsReason ??
        "it is outside the folders this can write to: the chat's project folder, its agent folder, and the temp folder.",
    );
  }
  const stat = await NodeFSP.stat(target).catch(() => undefined);
  if (stat !== undefined && !stat.isFile()) {
    throw new SaveTargetRefused("something other than a file is already there.");
  }
  return target;
}

/**
 * Re-validates the save path, creates parent directories, re-validates after
 * directory creation, and writes bytes without following a leaf symlink.
 */
export async function writeEvaluatedFile(
  requested: string,
  roots: ReadonlyArray<string>,
  bytes: Buffer,
  options: ResolveSaveTargetOptions = {},
): Promise<string> {
  const preMkdirTarget = await resolveSaveTarget(requested, roots, options);
  await NodeFSP.mkdir(NodePath.dirname(preMkdirTarget), { recursive: true });
  const finalTarget = await resolveSaveTarget(requested, roots, options);
  const leafStat = await NodeFSP.lstat(finalTarget).catch(() => undefined);
  if (leafStat?.isSymbolicLink()) {
    throw new SaveTargetRefused("a symbolic link cannot be overwritten directly.");
  }
  const noFollow = NodeFS.constants.O_NOFOLLOW ?? 0;
  const flags =
    NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_TRUNC | noFollow;
  const handle = await NodeFSP.open(finalTarget, flags, 0o666);
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
  return finalTarget;
}

/**
 * Canonicalizes and validates a local file path for `preview_upload`.
 *
 * Follows symlinks before containment and sensitive-path checks so links inside
 * an allowed folder cannot exfiltrate credentials or host state. `roots` must
 * already be canonical paths.
 */
export async function resolveUploadSource(
  requested: string,
  roots: ReadonlyArray<string>,
  options: {
    readonly sensitiveHostOptions?: {
      readonly homeDir?: string | undefined;
      readonly baseDir?: string | undefined;
      readonly stateDir?: string | undefined;
    };
    readonly browserDownloadsDir?: string | undefined;
    readonly caseInsensitive?: boolean | undefined;
  } = {},
): Promise<string> {
  if (isUncPath(requested)) {
    throw new UploadSourceRefused("network share paths cannot be uploaded.");
  }
  if (!NodePath.isAbsolute(requested)) {
    throw new UploadSourceRefused("it isn't an absolute path. Give the full path.");
  }
  const resolved = NodePath.resolve(requested);
  let target: string;
  try {
    target = await NodeFSP.realpath(resolved);
  } catch {
    throw new UploadSourceRefused("the file does not exist or cannot be read.");
  }
  if (isUncPath(target)) {
    throw new UploadSourceRefused("network share paths cannot be uploaded.");
  }
  if (hasGitMetadataSegment(requested) || hasGitMetadataSegment(target)) {
    throw new UploadSourceRefused("repository metadata (.git) files cannot be uploaded.");
  }
  const caseInsensitive = options.caseInsensitive ?? false;
  const inBrowserDownloads =
    options.browserDownloadsDir !== undefined &&
    isPathWithinCanonicalRoot(target, options.browserDownloadsDir, { caseInsensitive: true });
  if (
    !inBrowserDownloads &&
    isHardDeniedSensitiveHostPath(target, options.sensitiveHostOptions ?? {})
  ) {
    throw new UploadSourceRefused("sensitive system or credential files cannot be uploaded.");
  }
  if (!roots.some((root) => isPathWithinCanonicalRoot(target, root, { caseInsensitive }))) {
    throw new UploadSourceRefused(
      "it is outside the folders this can upload from: the chat's project folder, its worktree or agent folder, browser downloads, and the temp folder.",
    );
  }
  const stat = await NodeFSP.stat(target).catch(() => undefined);
  if (stat === undefined || !stat.isFile()) {
    throw new UploadSourceRefused("it is not a regular file.");
  }
  return target;
}

/** Real paths of the folders that exist, without repeats. */
export async function realRoots(paths: ReadonlyArray<string>): Promise<ReadonlyArray<string>> {
  const roots = new Set<string>();
  for (const path of paths) {
    if (isUncPath(path)) continue;
    try {
      const real = await NodeFSP.realpath(path);
      if (!isUncPath(real)) roots.add(real);
    } catch {
      // A folder that doesn't exist can't hold the file.
    }
  }
  return [...roots];
}
