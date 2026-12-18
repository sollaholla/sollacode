/**
 * Built-in Zero-Install TypeScript/JavaScript Language Service worker script.
 * Runs `ts.createLanguageService` and all workspace file reads off the main
 * event loop while enforcing canonical root containment and sensitive host
 * path policies.
 */
export const TS_LSP_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");

const {
  root,
  tsModulePath,
  homeDir,
  stateDir,
  baseDir,
  policy,
  maxDiagnostics,
  maxCompletions,
} = workerData;
const SENSITIVE_HOME_SEGMENTS = policy.homeRelativeSegments;
const ALLOWED_STATE_WORKSPACES = policy.allowedStateDirWorkspaceEntries;
const SENSITIVE_SYSTEM_PATHS = policy.sensitiveSystemPaths;
const SENSITIVE_NESTED_STATE_DIR_RE = new RegExp(policy.nestedStateDirPattern, "giu");
const UNC_PATH_RE = new RegExp(policy.uncPathPattern, "u");
const IS_CASE_INSENSITIVE_PLATFORM = process.platform === "darwin" || process.platform === "win32";

function isUncPath(value) {
  return typeof value === "string" && UNC_PATH_RE.test(value);
}

function isGitMetadataSegment(segment) {
  const withoutAds = segment.split(":")[0] ?? segment;
  return withoutAds.replace(/[. ]+$/u, "").toLowerCase() === ".git";
}

function hasGitMetadataSegment(value) {
  return typeof value === "string" && value.replaceAll("\\", "/").split("/").some(isGitMetadataSegment);
}

function normalizeContainment(value, caseInsensitive) {
  const replaced = value.replaceAll("\\", "/").replace(/\/+/g, "/");
  const isWindowsRoot = /^[A-Za-z]:\/$/u.test(replaced);
  const trimmed = replaced.length > 1 && !isWindowsRoot ? replaced.replace(/\/+$/u, "") : replaced;
  const foldCase = caseInsensitive ?? (IS_CASE_INSENSITIVE_PLATFORM || /^[A-Za-z]:/u.test(trimmed));
  return foldCase ? trimmed.toLowerCase() : trimmed;
}

function isWithinCanonical(target, rootPath, caseInsensitive) {
  if (isUncPath(target) || isUncPath(rootPath)) return false;
  const normTarget = normalizeContainment(target, caseInsensitive);
  const normRoot = normalizeContainment(rootPath, caseInsensitive);
  if (normTarget === normRoot) return true;
  const prefix = normRoot.endsWith("/") ? normRoot : normRoot + "/";
  return normTarget.startsWith(prefix);
}

const nativeRealpathSync = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;

function safeRealpath(p) {
  if (isUncPath(p)) return p;
  const resolved = path.resolve(p);
  let probe = resolved;
  const tail = [];
  while (true) {
    try {
      const real = nativeRealpathSync(probe);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return resolved;
      tail.push(path.basename(probe));
      probe = parent;
    }
  }
}

function matchesSensitiveStateDirEntry(normalizedTarget, stateRoot) {
  const normRoot = normalizeContainment(stateRoot, true);
  if (!isWithinCanonical(normalizedTarget, normRoot, true)) return false;
  for (const allowedEntry of ALLOWED_STATE_WORKSPACES) {
    if (isWithinCanonical(normalizedTarget, normRoot + "/" + allowedEntry, true)) {
      return false;
    }
  }
  return true;
}

function isSensitiveHostPath(canonicalPath) {
  if (isUncPath(canonicalPath) || hasGitMetadataSegment(canonicalPath)) return true;
  const norm = normalizeContainment(canonicalPath, true);
  if (canonicalStateDir && matchesSensitiveStateDirEntry(norm, canonicalStateDir)) {
    return true;
  }
  if (canonicalBaseDir) {
    const base = normalizeContainment(canonicalBaseDir, true);
    if (
      matchesSensitiveStateDirEntry(norm, base + "/userdata") ||
      matchesSensitiveStateDirEntry(norm, base + "/dev")
    ) {
      return true;
    }
  }
  for (const sysPath of SENSITIVE_SYSTEM_PATHS) {
    if (isWithinCanonical(norm, sysPath, true)) return true;
  }
  for (const nestedStateMatch of norm.matchAll(SENSITIVE_NESTED_STATE_DIR_RE)) {
    const stateRootEnd = nestedStateMatch.index + nestedStateMatch[0].replace(/\/$/u, "").length;
    if (matchesSensitiveStateDirEntry(norm, norm.slice(0, stateRootEnd))) {
      return true;
    }
  }
  if (canonicalHomeDir) {
    const home = normalizeContainment(canonicalHomeDir, true);
    if (
      matchesSensitiveStateDirEntry(norm, home + "/.solla-code/userdata") ||
      matchesSensitiveStateDirEntry(norm, home + "/.solla-code/dev") ||
      matchesSensitiveStateDirEntry(norm, home + "/.t3/userdata") ||
      matchesSensitiveStateDirEntry(norm, home + "/.t3/dev")
    ) {
      return true;
    }
    for (const rel of SENSITIVE_HOME_SEGMENTS) {
      if (isWithinCanonical(norm, home + "/" + rel, true)) return true;
    }
  }
  return false;
}

function lineColumnToOffset(contents, line, column) {
  const lines = contents.split("\n");
  const clampedLine = Math.max(1, Math.min(line, lines.length));
  let offset = 0;
  for (let i = 0; i < clampedLine - 1; i += 1) {
    offset += (lines[i] ? lines[i].length : 0) + 1;
  }
  const lineText = lines[clampedLine - 1] || "";
  return offset + Math.max(0, Math.min(column - 1, lineText.length));
}

function offsetToLineColumn(contents, offset) {
  const clamped = Math.max(0, Math.min(offset, contents.length));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < clamped; i += 1) {
    if (contents.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: clamped - lastNewline };
}

const ts = require(tsModulePath);
const canonicalRoot = safeRealpath(root);
const canonicalHomeDir = homeDir ? safeRealpath(homeDir) : "";
const canonicalStateDir = stateDir ? safeRealpath(stateDir) : "";
const canonicalBaseDir = baseDir ? safeRealpath(baseDir) : "";
const MAX_OPEN_BUFFERS = 128;
const MAX_PROJECT_FILES = 4000;
const MAX_WORKER_READ_BYTES = 2 * 1024 * 1024;
const openBuffers = new Map();
const projectFileNames = new Set();

function readBoundedFileText(absPath) {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > MAX_WORKER_READ_BYTES) return undefined;
    return fs.readFileSync(absPath, "utf8");
  } catch {
    return undefined;
  }
}

function toRelativeWithinRoot(targetPath) {
  if (isUncPath(targetPath) || hasGitMetadataSegment(targetPath)) return null;
  const realTarget = safeRealpath(targetPath);
  if (!isWithinCanonical(realTarget, canonicalRoot)) return null;
  if (isSensitiveHostPath(realTarget)) return null;
  if (normalizeContainment(realTarget) === normalizeContainment(canonicalRoot)) return null;
  const normRoot = normalizeContainment(canonicalRoot, false);
  const normTarget = normalizeContainment(realTarget, false);
  const prefixLen = normRoot.endsWith("/") ? normRoot.length : normRoot.length + 1;
  const rel = normTarget.slice(prefixLen);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel;
}

let compilerOptions = {
  allowJs: true,
  checkJs: false,
  jsx: ts.JsxEmit.ReactJSX,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  skipLibCheck: true,
  noEmit: true,
};

const canonicalTsLibDir = safeRealpath(path.dirname(ts.getDefaultLibFilePath(compilerOptions)));
function isAllowedTsPath(targetPath) {
  if (isUncPath(targetPath) || hasGitMetadataSegment(targetPath)) return false;
  const canonical = safeRealpath(targetPath);
  if (isUncPath(canonical) || isSensitiveHostPath(canonical)) return false;
  return isWithinCanonical(canonical, canonicalRoot) || isWithinCanonical(canonical, canonicalTsLibDir);
}

const boundedRealpath = (targetPath) => (isAllowedTsPath(targetPath) ? safeRealpath(targetPath) : targetPath);
const boundedFileExists = (filePath) => isAllowedTsPath(filePath) && ts.sys.fileExists(filePath);
const boundedReadFile = (filePath) => (isAllowedTsPath(filePath) ? readBoundedFileText(filePath) : undefined);
const boundedDirectoryExists = (dirPath) => isAllowedTsPath(dirPath) && ts.sys.directoryExists(dirPath);
const boundedGetModifiedTime = (filePath) =>
  isAllowedTsPath(filePath) && typeof ts.sys.getModifiedTime === "function"
    ? ts.sys.getModifiedTime(filePath)
    : undefined;
const boundedGetFileSize = (filePath) =>
  isAllowedTsPath(filePath) && typeof ts.sys.getFileSize === "function"
    ? ts.sys.getFileSize(filePath)
    : 0;
const boundedGetAccessibleFileSystemEntries = (dirPath) => {
  if (!dirPath || !isAllowedTsPath(dirPath)) return { files: [], directories: [] };
  const canonicalDir = safeRealpath(dirPath);
  if (!isAllowedTsPath(canonicalDir)) return { files: [], directories: [] };
  let dirents;
  try {
    dirents = fs.readdirSync(canonicalDir, { withFileTypes: true });
  } catch {
    return { files: [], directories: [] };
  }
  const files = [];
  const directories = [];
  for (const entry of dirents) {
    if (isGitMetadataSegment(entry.name)) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (!isAllowedTsPath(fullPath)) continue;
    if (entry.isSymbolicLink()) {
      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) directories.push(entry.name);
      else if (stat.isFile()) files.push(entry.name);
    } else if (entry.isDirectory()) {
      directories.push(entry.name);
    } else if (entry.isFile()) {
      files.push(entry.name);
    }
  }
  return { files, directories };
};
const boundedGetDirectories = (dirPath) => boundedGetAccessibleFileSystemEntries(dirPath).directories;
const boundedReadDirectory = (dirPath, extensions, excludes, includes, depth) => {
  if (!dirPath || !isAllowedTsPath(dirPath)) return [];
  const safeIncludes = Array.isArray(includes)
    ? includes.filter((pattern) => {
        if (typeof pattern !== "string") return false;
        const trimmed = pattern.trim();
        if (!trimmed || isUncPath(trimmed) || trimmed.startsWith("..")) return false;
        if (path.isAbsolute(trimmed) && !isAllowedTsPath(trimmed)) return false;
        return true;
      })
    : includes;
  if (Array.isArray(includes) && includes.length > 0 && (!safeIncludes || safeIncludes.length === 0)) {
    return [];
  }
  if (typeof ts.matchFiles === "function") {
    return ts
      .matchFiles(
        dirPath,
        extensions,
        excludes,
        safeIncludes,
        ts.sys.useCaseSensitiveFileNames,
        canonicalRoot,
        depth,
        boundedGetAccessibleFileSystemEntries,
        boundedRealpath,
      )
      .filter((entry) => isAllowedTsPath(entry));
  }
  return [];
};
const boundedSys = {
  ...ts.sys,
  fileExists: boundedFileExists,
  readFile: boundedReadFile,
  readDirectory: boundedReadDirectory,
  directoryExists: boundedDirectoryExists,
  getDirectories: boundedGetDirectories,
  getAccessibleFileSystemEntries: boundedGetAccessibleFileSystemEntries,
  realpath: boundedRealpath,
  getModifiedTime: boundedGetModifiedTime,
  getFileSize: boundedGetFileSize,
};

const configPath = ts.findConfigFile(root, boundedFileExists, "tsconfig.json");
if (configPath && toRelativeWithinRoot(configPath) !== null) {
  const read = ts.readConfigFile(configPath, boundedReadFile);
  if (!read.error && read.config) {
    const parsed = ts.parseJsonConfigFileContent(read.config, boundedSys, path.dirname(configPath));
    compilerOptions = { ...compilerOptions, ...parsed.options, noEmit: true };
    for (const f of parsed.fileNames) {
      if (projectFileNames.size >= 4000) break;
      if (toRelativeWithinRoot(f) !== null && isAllowedTsPath(f)) {
        projectFileNames.add(path.resolve(f));
      }
    }
  }
}

const host = {
  getScriptFileNames: () => Array.from(new Set([...projectFileNames, ...openBuffers.keys()])),
  getScriptVersion: (fileName) => {
    const abs = path.resolve(fileName);
    const buf = openBuffers.get(abs);
    if (buf) return String(buf.version);
    if (!isAllowedTsPath(abs)) return "0";
    try {
      return String(fs.statSync(abs).mtimeMs);
    } catch {
      return "0";
    }
  },
  getScriptSnapshot: (fileName) => {
    const abs = path.resolve(fileName);
    const buf = openBuffers.get(abs);
    if (buf) return ts.ScriptSnapshot.fromString(buf.contents);
    if (!isAllowedTsPath(abs)) return undefined;
    const text = readBoundedFileText(abs);
    return text !== undefined ? ts.ScriptSnapshot.fromString(text) : undefined;
  },
  getCurrentDirectory: () => root,
  getCompilationSettings: () => compilerOptions,
  getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
  fileExists: boundedFileExists,
  readFile: boundedReadFile,
  readDirectory: boundedReadDirectory,
  directoryExists: boundedDirectoryExists,
  getDirectories: boundedGetDirectories,
};

const service = ts.createLanguageService(host, ts.createDocumentRegistry());

function updateBuffer(absPath, contents, version) {
  if (isUncPath(absPath) || hasGitMetadataSegment(absPath)) return null;
  const resolved = path.resolve(absPath);
  if (!isAllowedTsPath(resolved)) return null;
  const existing = openBuffers.get(resolved);
  const nextVersion = version !== undefined ? version : existing ? existing.version + 1 : 1;
  if (openBuffers.has(resolved)) {
    openBuffers.delete(resolved);
  }
  while (openBuffers.size >= MAX_OPEN_BUFFERS) {
    const oldestKey = openBuffers.keys().next().value;
    if (oldestKey === undefined) break;
    openBuffers.delete(oldestKey);
  }
  openBuffers.set(resolved, { contents, version: nextVersion });
  if (projectFileNames.has(resolved)) {
    projectFileNames.delete(resolved);
  } else if (projectFileNames.size >= MAX_PROJECT_FILES) {
    const oldestProjectFile = projectFileNames.values().next().value;
    if (oldestProjectFile !== undefined) projectFileNames.delete(oldestProjectFile);
  }
  projectFileNames.add(resolved);
  return resolved;
}

parentPort.on("message", (msg) => {
  try {
    if (msg.op === "sync") {
      const resolved = updateBuffer(msg.absPath, msg.contents, msg.version);
      if (resolved === null) {
        parentPort.postMessage({ id: msg.id, ok: false, error: "File path is outside the allowed workspace." });
        return;
      }
      const syntactic = service.getSyntacticDiagnostics(resolved);
      const semantic = service.getSemanticDiagnostics(resolved);
      const all = [...syntactic, ...semantic].slice(0, maxDiagnostics);
      const results = [];
      for (const diag of all) {
        const start = diag.start ?? 0;
        const length = Math.max(1, diag.length ?? 1);
        const startPos = offsetToLineColumn(msg.contents, start);
        const endPos = offsetToLineColumn(msg.contents, start + length);
        const severity =
          diag.category === ts.DiagnosticCategory.Error
            ? "error"
            : diag.category === ts.DiagnosticCategory.Warning
              ? "warning"
              : "info";
        results.push({
          line: startPos.line,
          column: startPos.column,
          endLine: Math.max(startPos.line, endPos.line),
          endColumn: Math.max(1, endPos.column),
          severity,
          message: ts.flattenDiagnosticMessageText(diag.messageText, "\n"),
          source: "ts(" + diag.code + ")",
        });
      }
      parentPort.postMessage({ id: msg.id, ok: true, result: results });
      return;
    }
    if (msg.op === "complete") {
      const resolved = updateBuffer(msg.absPath, msg.contents);
      if (resolved === null) {
        parentPort.postMessage({ id: msg.id, ok: false, error: "File path is outside the allowed workspace." });
        return;
      }
      const offset = lineColumnToOffset(msg.contents, msg.line, msg.column);
      const info = service.getCompletionsAtPosition(resolved, offset, {
        includeCompletionsForModuleExports: false,
        includeInsertTextCompletions: true,
      });
      const items = !info
        ? []
        : info.entries.slice(0, maxCompletions).map((entry) => ({
            label: entry.name,
            kind: entry.kind,
            ...(entry.kindModifiers ? { detail: entry.kindModifiers } : {}),
            ...(entry.insertText ? { insertText: entry.insertText } : {}),
          }));
      parentPort.postMessage({ id: msg.id, ok: true, result: items });
      return;
    }
    if (msg.op === "hover") {
      const resolved = updateBuffer(msg.absPath, msg.contents);
      if (resolved === null) {
        parentPort.postMessage({ id: msg.id, ok: false, error: "File path is outside the allowed workspace." });
        return;
      }
      const offset = lineColumnToOffset(msg.contents, msg.line, msg.column);
      const info = service.getQuickInfoAtPosition(resolved, offset);
      if (!info) {
        parentPort.postMessage({ id: msg.id, ok: true, result: null });
        return;
      }
      const display = ts.displayPartsToString(info.displayParts);
      const docs = ts.displayPartsToString(info.documentation);
      parentPort.postMessage({
        id: msg.id,
        ok: true,
        result: docs ? display + "\n\n" + docs : display || null,
      });
      return;
    }
    if (msg.op === "definition") {
      const resolved = updateBuffer(msg.absPath, msg.contents);
      if (resolved === null) {
        parentPort.postMessage({ id: msg.id, ok: false, error: "File path is outside the allowed workspace." });
        return;
      }
      const offset = lineColumnToOffset(msg.contents, msg.line, msg.column);
      const defs = service.getDefinitionAtPosition(resolved, offset);
      const results = [];
      if (defs) {
        for (const def of defs.slice(0, 10)) {
          const targetAbs = path.resolve(def.fileName);
          const rel = toRelativeWithinRoot(targetAbs);
          if (!rel) continue;
          let targetText = openBuffers.get(targetAbs)?.contents;
          if (targetText === undefined) {
            if (!isAllowedTsPath(targetAbs)) continue;
            targetText = readBoundedFileText(targetAbs);
            if (targetText === undefined) continue;
          }
          const pos = offsetToLineColumn(targetText, def.textSpan.start);
          results.push({
            relativePath: rel,
            line: pos.line,
            column: pos.column,
          });
        }
      }
      parentPort.postMessage({ id: msg.id, ok: true, result: results });
      return;
    }
    parentPort.postMessage({ id: msg.id, ok: false, error: "Unknown op" });
  } catch (error) {
    parentPort.postMessage({
      id: msg.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
`;
