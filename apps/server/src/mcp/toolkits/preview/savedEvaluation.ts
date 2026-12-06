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
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export class SaveTargetRefused extends Error {}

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

const isInside = (path: string, root: string): boolean =>
  path === root || path.startsWith(root.endsWith(NodePath.sep) ? root : `${root}${NodePath.sep}`);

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
): Promise<string> {
  if (!NodePath.isAbsolute(requested)) {
    throw new SaveTargetRefused("it isn't an absolute path. Give the full path.");
  }
  const resolved = NodePath.resolve(requested);
  let existing = NodePath.dirname(resolved);
  while (!(await pathExists(existing))) {
    const parent = NodePath.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  let target = NodePath.join(
    await NodeFSP.realpath(existing),
    NodePath.relative(existing, resolved),
  );
  const current = await NodeFSP.lstat(target).catch(() => undefined);
  if (current?.isSymbolicLink()) {
    try {
      target = await NodeFSP.realpath(target);
    } catch {
      throw new SaveTargetRefused("it is a link to nothing.");
    }
  }
  if (!roots.some((root) => isInside(target, root))) {
    throw new SaveTargetRefused(
      "it is outside the folders this can write to: the chat's project folder, its agent folder, and the temp folder.",
    );
  }
  const stat = await NodeFSP.stat(target).catch(() => undefined);
  if (stat !== undefined && !stat.isFile()) {
    throw new SaveTargetRefused("something other than a file is already there.");
  }
  return target;
}

/** Real paths of the folders that exist, without repeats. */
export async function realRoots(paths: ReadonlyArray<string>): Promise<ReadonlyArray<string>> {
  const roots = new Set<string>();
  for (const path of paths) {
    try {
      roots.add(await NodeFSP.realpath(path));
    } catch {
      // A folder that doesn't exist can't hold the file.
    }
  }
  return [...roots];
}
