// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export async function isGitRepository(cwd: string): Promise<boolean> {
  try {
    await NodeFSP.access(NodePath.join(cwd, ".git"));
    return true;
  } catch {
    return false;
  }
}
