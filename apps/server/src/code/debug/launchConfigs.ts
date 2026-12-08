// @effect-diagnostics nodeBuiltinImport:off - Debug launch discovery and process termination use Node fs/path/url/child_process APIs directly.
// @effect-diagnostics globalTimers:off - SIGKILL escalation grace timer runs outside Effect.
import type * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  type CodeDebugBreakpointSpec,
  type CodeDebugControlInput,
  type CodeDebugEvaluateResult,
  type CodeDebugLaunchConfig,
  type CodeDebugRuntimeKind,
  type CodeDebugSessionSnapshot,
} from "@t3tools/contracts";
import {
  hasGitMetadataSegment,
  isPathWithinCanonicalRoot,
  isUncPath,
} from "@t3tools/shared/fileView";

import { scrubServerProcessEnv } from "../../process/scrubServerEnv.ts";
import { terminateChildProcessTree } from "../../processTree.ts";

export const MAX_CONSOLE_ENTRIES = 400;
export const CDP_REQUEST_TIMEOUT_MS = 5_000;
const DEBUG_CHILD_SIGKILL_GRACE_MS = 2_000;

export interface ActiveDebugSession {
  readonly sessionId: string;
  readonly runtime: CodeDebugRuntimeKind;
  readonly root: string;
  readonly program: string;
  snapshot(): CodeDebugSessionSnapshot;
  waitForState(
    predicate: (snapshot: CodeDebugSessionSnapshot) => boolean,
    timeoutMs?: number,
  ): Promise<CodeDebugSessionSnapshot>;
  control(action: CodeDebugControlInput["action"]): Promise<CodeDebugSessionSnapshot>;
  setBreakpoints(breakpoints: ReadonlyArray<CodeDebugBreakpointSpec>): Promise<void>;
  evaluate(expression: string, callFrameId?: string): Promise<CodeDebugEvaluateResult>;
  dispose(): void;
}

export async function findExecutable(
  names: ReadonlyArray<string>,
  platform: string,
): Promise<string | null> {
  const isWin = platform === "win32";
  const exts = isWin ? [".exe", ".cmd", ""] : [""];
  const dirs = (process.env.PATH ?? "").split(NodePath.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = NodePath.join(dir, `${name}${ext}`);
        try {
          await NodeFSP.access(candidate, NodeFS.constants.X_OK);
          return candidate;
        } catch {
          // continue
        }
      }
    }
  }
  return null;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function safeRealpathAsync(p: string): Promise<string> {
  if (isUncPath(p)) return p;
  const resolved = NodePath.resolve(p);
  let probe = resolved;
  const tail: string[] = [];
  while (true) {
    try {
      const real = await NodeFSP.realpath(probe);
      return tail.length === 0 ? real : NodePath.join(real, ...tail.toReversed());
    } catch {
      const parent = NodePath.dirname(probe);
      if (parent === probe) return resolved;
      tail.push(NodePath.basename(probe));
      probe = parent;
    }
  }
}

export function toWorkspaceRelativePath(
  canonicalRoot: string,
  fileUrlOrPath: string,
): string | null {
  try {
    const absPath = fileUrlOrPath.startsWith("file://")
      ? NodeURL.fileURLToPath(fileUrlOrPath)
      : fileUrlOrPath;
    const normalizedRoot = NodePath.resolve(canonicalRoot);
    const normalizedAbs = NodePath.resolve(absPath);
    const rel = NodePath.relative(normalizedRoot, normalizedAbs);
    if (!rel || rel.startsWith("..") || NodePath.isAbsolute(rel)) return null;
    return rel.replaceAll("\\", "/");
  } catch {
    return null;
  }
}

export function buildNodeDebugSpawnEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  nodeBin?: string,
): NodeJS.ProcessEnv {
  const scrubbed = scrubServerProcessEnv(baseEnv);
  if (nodeBin === undefined || nodeBin === process.execPath) {
    scrubbed.ELECTRON_RUN_AS_NODE = "1";
  }
  return scrubbed;
}

/**
 * Gracefully stops a debuggee child process tree (`SIGTERM` -> `SIGKILL` on
 * the POSIX process group, or `taskkill.exe /T /F` on Windows).
 */
export function terminateDebugChildProcess(
  proc: NodeChildProcess.ChildProcess | null,
  graceMs = DEBUG_CHILD_SIGKILL_GRACE_MS,
): void {
  terminateChildProcessTree(proc, graceMs);
}

function stripJsonComments(source: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      if (i < source.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

export async function discoverDebugLaunchConfigs(
  root: string,
  activeFilePath?: string,
): Promise<ReadonlyArray<CodeDebugLaunchConfig>> {
  const configs: CodeDebugLaunchConfig[] = [];

  if (activeFilePath && !isUncPath(activeFilePath) && !hasGitMetadataSegment(activeFilePath)) {
    if (/\.(?:js|mjs|cjs|ts|mts|cts)$/i.test(activeFilePath)) {
      configs.push({
        id: `active-node:${activeFilePath}`,
        name: `Debug ${NodePath.basename(activeFilePath)} (Node)`,
        runtime: "node",
        program: activeFilePath,
        args: [],
        source: "active-file",
      });
    } else if (/\.py$/i.test(activeFilePath)) {
      configs.push({
        id: `active-python:${activeFilePath}`,
        name: `Debug ${NodePath.basename(activeFilePath)} (Python)`,
        runtime: "python",
        program: activeFilePath,
        args: [],
        source: "active-file",
      });
    }
  }

  const MAX_LAUNCH_JSON_BYTES = 256 * 1024;
  if (isUncPath(root) || hasGitMetadataSegment(root)) {
    return configs;
  }
  const launchJsonPath = NodePath.join(root, ".vscode", "launch.json");
  try {
    const [canonicalRoot, canonicalLaunch] = await Promise.all([
      NodeFSP.realpath(root),
      NodeFSP.realpath(launchJsonPath),
    ]);
    if (
      isUncPath(canonicalRoot) ||
      isUncPath(canonicalLaunch) ||
      hasGitMetadataSegment(canonicalRoot) ||
      hasGitMetadataSegment(canonicalLaunch) ||
      !isPathWithinCanonicalRoot(canonicalLaunch, canonicalRoot)
    ) {
      return configs;
    }
    const stat = await NodeFSP.stat(canonicalLaunch);
    if (!stat.isFile() || stat.size > MAX_LAUNCH_JSON_BYTES) {
      return configs;
    }
    const fileText = await NodeFSP.readFile(canonicalLaunch, "utf8");
    const raw = stripJsonComments(fileText);
    const parsed = JSON.parse(raw) as {
      configurations?: Array<{
        name?: string;
        type?: string;
        program?: string;
        args?: string[];
      }>;
    };
    for (const cfg of parsed.configurations ?? []) {
      const trimmedName = typeof cfg.name === "string" ? cfg.name.trim() : "";
      const rawProgram = typeof cfg.program === "string" ? cfg.program : "";
      const cleanedProgram = rawProgram
        .replace("${workspaceFolder}/", "")
        .replace("${workspaceFolder}\\", "")
        .trim();
      if (
        !trimmedName ||
        !cleanedProgram ||
        isUncPath(cleanedProgram) ||
        hasGitMetadataSegment(cleanedProgram)
      ) {
        continue;
      }
      const runtime: CodeDebugRuntimeKind | null =
        cfg.type === "python" || cfg.type === "debugpy"
          ? "python"
          : cfg.type === "node" || cfg.type === "pwa-node"
            ? "node"
            : null;
      if (!runtime) continue;
      configs.push({
        id: `launch:${trimmedName}`,
        name: trimmedName,
        runtime,
        program: cleanedProgram,
        args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
        source: "launch-json",
      });
    }
  } catch {
    // ignore missing or invalid launch.json
  }

  return configs;
}
