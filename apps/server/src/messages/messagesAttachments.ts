// @effect-diagnostics nodeBuiltinImport:off
/**
 * Files an agent texts through Messages: which ones it may send, and the
 * copies handed to Messages.
 *
 * An agent may text files from its own working folder and the temp folder,
 * so a mistaken path can't text a private file from anywhere else on the
 * Mac. Each file is copied to a staging folder under a name of its own
 * (stem plus a short random suffix): Messages reads the copy, the agent can
 * change or delete the original meanwhile, and the bridge recognizes the
 * copy when the sent row shows up in the history.
 */
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isPathWithinCanonicalRoot, isUncPath } from "@t3tools/shared/fileView";

export const MAX_TEXT_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
/** Staged copies older than this are removed; Messages has its own copy long before. */
export const STAGED_ATTACHMENT_MAX_AGE_MS = 24 * 60 * 60_000;

const ATTACHMENT_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".heic",
  ".heif",
  ".gif",
  ".webp",
  ".mp4",
  ".mov",
  ".m4v",
]);
const ATTACHMENT_TYPES_LABEL = "PNG, JPEG, HEIC, GIF, WebP, MP4, MOV or M4V";
const STAGED_DIRECTORY_PATTERN = /^(\d+)-[0-9a-f]{8}$/;

export class AttachmentRefusedError extends Error {}

const realPath = async (path: string): Promise<string | null> => {
  if (isUncPath(path)) return null;
  try {
    return await NodeFSP.realpath(path);
  } catch {
    return null;
  }
};

const isInside = (file: string, root: string): boolean => isPathWithinCanonicalRoot(file, root);

const expandHome = (path: string): string =>
  path === "~" || path.startsWith("~/") ? NodePath.join(NodeOS.homedir(), path.slice(1)) : path;

/**
 * The folders an agent may text files from, resolved through symlinks: its
 * own working folders under the agents folder (named `…--<threadId>`, under
 * any name it has had) and the temp folder.
 */
export const agentAttachmentRoots = async (input: {
  readonly agentsWorkspaceDir: string;
  readonly agentThreadId: string | null;
}): Promise<ReadonlyArray<string>> => {
  const roots: Array<string> = [];
  if (input.agentThreadId !== null) {
    try {
      for (const entry of await NodeFSP.readdir(input.agentsWorkspaceDir, {
        withFileTypes: true,
      })) {
        if (entry.isDirectory() && entry.name.endsWith(`--${input.agentThreadId}`)) {
          roots.push(NodePath.join(input.agentsWorkspaceDir, entry.name));
        }
      }
    } catch {
      // No agents folder yet: only the temp folder.
    }
  }
  roots.push(NodeOS.tmpdir(), "/tmp");
  const resolved = new Set<string>();
  for (const root of roots) {
    const real = await realPath(root);
    if (real !== null) resolved.add(real);
  }
  return [...resolved];
};

export interface StagedAttachment {
  /** The copy Messages sends. */
  readonly path: string;
  /** Its file name, which the history keeps for the sent attachment. */
  readonly name: string;
}

/**
 * Checks every file before any is copied, so a refused one sends nothing,
 * then copies them to `stagingDir`. Throws an `AttachmentRefusedError` whose
 * message the agent can act on.
 */
export const stageAttachments = async (input: {
  readonly paths: ReadonlyArray<string>;
  readonly roots: ReadonlyArray<string>;
  readonly stagingDir: string;
  readonly nowMs: number;
}): Promise<ReadonlyArray<StagedAttachment>> => {
  if (input.paths.length > MAX_TEXT_ATTACHMENTS) {
    throw new AttachmentRefusedError(
      `A text can carry at most ${MAX_TEXT_ATTACHMENTS} files; send the rest in another send_text.`,
    );
  }
  const checked: Array<{ readonly real: string; readonly extension: string }> = [];
  for (const raw of input.paths) {
    const shown = raw.trim();
    const path = expandHome(shown);
    if (path.length === 0) throw new AttachmentRefusedError("An attachment path is empty.");
    if (isUncPath(path)) {
      throw new AttachmentRefusedError(`${shown} is a network share path, which cannot be sent.`);
    }
    if (!NodePath.isAbsolute(path)) {
      throw new AttachmentRefusedError(`${shown} isn't an absolute path. Give the full path.`);
    }
    const extension = NodePath.extname(path).toLowerCase();
    if (!ATTACHMENT_EXTENSIONS.has(extension)) {
      throw new AttachmentRefusedError(
        `${shown} isn't a file type this can text. Send ${ATTACHMENT_TYPES_LABEL}.`,
      );
    }
    const real = await realPath(path);
    if (real === null) throw new AttachmentRefusedError(`There's no file at ${shown}.`);
    if (isUncPath(real)) {
      throw new AttachmentRefusedError(`${shown} is a network share path, which cannot be sent.`);
    }
    if (!input.roots.some((root) => isInside(real, root))) {
      throw new AttachmentRefusedError(
        `${shown} is outside the folders an agent may text files from: its own working folder and the temp folder. Copy the file into your working folder first, then send that copy.`,
      );
    }
    const stat = await NodeFSP.stat(real);
    if (!stat.isFile()) throw new AttachmentRefusedError(`${shown} isn't a file.`);
    if (stat.size === 0) throw new AttachmentRefusedError(`${shown} is empty.`);
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      throw new AttachmentRefusedError(
        `${shown} is ${Math.ceil(stat.size / (1024 * 1024))} MB; files are limited to ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB.`,
      );
    }
    checked.push({ real, extension });
  }
  if (checked.length === 0) return [];
  const directory = NodePath.join(
    input.stagingDir,
    `${input.nowMs}-${NodeCrypto.randomBytes(4).toString("hex")}`,
  );
  await NodeFSP.mkdir(directory, { recursive: true });
  const staged: Array<StagedAttachment> = [];
  for (const { real, extension } of checked) {
    const stem =
      NodePath.basename(real, NodePath.extname(real))
        .replace(/[^\p{L}\p{N}._ -]+/gu, "-")
        .slice(0, 60) || "file";
    const name = `${stem}-${NodeCrypto.randomBytes(3).toString("hex")}${extension}`;
    const path = NodePath.join(directory, name);
    await NodeFSP.copyFile(real, path);
    staged.push({ path, name });
  }
  return staged;
};

/** Removes staged copies older than `maxAgeMs`; only folders this module made. */
export const pruneStagedAttachments = async (
  stagingDir: string,
  nowMs: number,
  maxAgeMs: number = STAGED_ATTACHMENT_MAX_AGE_MS,
): Promise<void> => {
  let entries: ReadonlyArray<NodeFS.Dirent>;
  try {
    entries = await NodeFSP.readdir(stagingDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const match = STAGED_DIRECTORY_PATTERN.exec(entry.name);
    if (!entry.isDirectory() || match === null) continue;
    if (nowMs - Number(match[1]) <= maxAgeMs) continue;
    try {
      await NodeFSP.rm(NodePath.join(stagingDir, entry.name), { recursive: true, force: true });
    } catch {
      // Tried again next time.
    }
  }
};
