// @effect-diagnostics nodeBuiltinImport:off - Pure git-object hashing and POSIX path math; never reads working trees.
import * as NodePath from "node:path";

import { sha256Hex } from "./files.ts";
import {
  type InputCategory,
  type LedgerInputBlob,
  MAX_LEDGER_INPUT_ENTRIES,
  type VerificationLedgerEntry,
} from "./ledger.ts";
import type { InputScope } from "./receipts.ts";
import { repoPathProblem } from "./repoPaths.ts";
import {
  type CommitFileEntry,
  type CommitTreeReader,
  type GitSource,
  createCommitTreeReader,
  openObjectStore,
  resolveCommitIn,
  resolveIntraRepoSymlinkTarget,
} from "./snapshot.ts";

/**
 * Computes a deterministic, fail-closed `inputHash` for one verification check
 * at one exact git commit by reading blobs exclusively from the verified git
 * object store. When static tracing cannot prove completeness (opaque commands,
 * unsupported languages, dynamic/unparseable imports, or graph caps), it fails
 * closed to hashing `includeRoots` (when declared) or the full commit tree OID.
 */

export const DEFAULT_INPUT_HASH_LIMITS = {
  maxTracedFiles: 2000,
  maxDepth: 48,
  maxParsedBytes: 16 * 1024 * 1024,
  maxSingleFileBytes: 1024 * 1024,
  maxFallbackFiles: 20_000,
} as const;

export interface InputHashLimits {
  readonly maxTracedFiles?: number;
  readonly maxDepth?: number;
  readonly maxParsedBytes?: number;
  readonly maxSingleFileBytes?: number;
  readonly maxFallbackFiles?: number;
}

export interface ComputeInputHashRequest {
  readonly reader: CommitTreeReader;
  readonly commandHash: string;
  /** Optional SHA-256 of the resolved executable/runtime binary (`argv[0]`). */
  readonly toolSha256?: string;
  readonly argv: ReadonlyArray<string>;
  readonly cwdRelative?: string;
  readonly includeRoots?: ReadonlyArray<string>;
  readonly watchPaths?: ReadonlyArray<string>;
  /** Command execution environment variables (e.g., `PYTHONPATH`). */
  readonly env?: Readonly<Record<string, string>>;
  readonly limits?: InputHashLimits;
}

export interface InputFingerprint {
  readonly inputHash: string;
  readonly inputScope: InputScope;
  readonly commandHash: string;
  readonly toolSha256?: string;
  readonly tree: string;
  readonly fallbackReason?: string;
  readonly inputBlobs: ReadonlyArray<LedgerInputBlob>;
  readonly inputManifestTruncated: boolean;
}

export interface ChangedInput {
  readonly path: string;
  readonly category: InputCategory;
  readonly change: "modified" | "added" | "removed";
  /** Bounded, sanitized git diff hunk headers (`@@ ... @@ <context>`) for modified files, when available. */
  readonly hunkHeaders?: ReadonlyArray<string>;
  readonly hunkHeadersTruncated?: boolean;
}

export interface InputDiffResult {
  readonly changedInputs: ReadonlyArray<ChangedInput>;
  readonly truncated: boolean;
  readonly commandChanged: boolean;
}

type ResolvedLanguage = "dart" | "ts" | "c" | "shadergraph" | "csharp" | "csproj" | "python";

const DART_EXTENSIONS = new Set([".dart"]);
const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const C_SHADER_EXTENSIONS = new Set([
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hh",
  ".hpp",
  ".hxx",
  ".inl",
  ".hlsl",
  ".hlsli",
  ".cginc",
  ".glsl",
  ".vert",
  ".frag",
  ".comp",
  ".shader",
  ".compute",
]);
const SHADERGRAPH_EXTENSIONS = new Set([".shadergraph", ".shadersubgraph"]);
const CSHARP_EXTENSIONS = new Set([".cs", ".asmdef", ".asmref"]);
const CSPROJ_EXTENSIONS = new Set([".csproj"]);
const PYTHON_EXTENSIONS = new Set([".py", ".pyi"]);
const NON_CODE_DATA_EXTENSIONS = new Set([
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".txt",
  ".md",
  ".ini",
  ".cfg",
  ".xml",
  ".csv",
  ".meta",
  ".lock",
  ".props",
  ".targets",
  ".config",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".svg",
  ".bin",
]);

const CONFIG_BASENAMES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "jsconfig.json",
  "pubspec.yaml",
  "pubspec.lock",
  "analysis_options.yaml",
  "pyproject.toml",
  "pytest.ini",
  "setup.cfg",
  "setup.py",
  "tox.ini",
  "requirements.txt",
  "manifest.json",
  "packages-lock.json",
]);

const UNITY_BUILTIN_INCLUDES = new Set([
  "unitycg.cginc",
  "autolight.cginc",
  "lighting.cginc",
  "hlslsupport.cginc",
  "unityshadervariables.cginc",
  "unitypbslighting.cginc",
  "unityimageeffects.cginc",
  "unityshadowlibrary.cginc",
  "terrainengine.cginc",
  "unityinstancing.cginc",
  "unityglobalillumination.cginc",
  "unitylightingcommon.cginc",
  "unitystandardcore.cginc",
  "unitystandardcoreforward.cginc",
  "unitystandardcoreforwardsimple.cginc",
  "unitystandardinput.cginc",
  "unitystandardutils.cginc",
  "unitystandardbrdf.cginc",
  "unitystandardshadow.cginc",
  "unitystandardconfig.cginc",
  "unitydeprecatedextension.cginc",
  "unityui.cginc",
  "unitysprites.cginc",
  "unitycg.glslinc",
]);

const UNITY_BUILTIN_FALLBACKS = [
  "off",
  "diffuse",
  "bumped diffuse",
  "specular",
  "standard",
  "vertexlit",
  "unlit/",
  "mobile/",
  "legacy shaders/",
  "transparent/",
  "hidden/",
  "particles/",
  "sprites/",
  "ui/",
  "universal render pipeline/",
  "hdrp/",
] as const;

const utf8Strict = new TextDecoder("utf-8", { fatal: true });

function languageOf(path: string): ResolvedLanguage | undefined {
  const ext = NodePath.posix.extname(path).toLowerCase();
  if (DART_EXTENSIONS.has(ext)) return "dart";
  if (TS_EXTENSIONS.has(ext)) return "ts";
  if (C_SHADER_EXTENSIONS.has(ext)) return "c";
  if (SHADERGRAPH_EXTENSIONS.has(ext)) return "shadergraph";
  if (CSHARP_EXTENSIONS.has(ext)) return "csharp";
  if (CSPROJ_EXTENSIONS.has(ext)) return "csproj";
  if (PYTHON_EXTENSIONS.has(ext)) return "python";
  return undefined;
}

function isConfigFile(path: string): boolean {
  const base = NodePath.posix.basename(path).toLowerCase();
  if (CONFIG_BASENAMES.has(base)) return true;
  if (/^tsconfig(?:\.[^/]+)?\.json$/u.test(base)) return true;
  if (/^vitest\.config\.(?:ts|mts|cts|js|mjs|cjs)$/u.test(base)) return true;
  if (/^vite\.config\.(?:ts|mts|cts|js|mjs|cjs)$/u.test(base)) return true;
  if (base.endsWith(".asmdef") || base.endsWith(".asmref") || base.endsWith(".csproj")) return true;
  return false;
}

function isTestLikePath(path: string): boolean {
  const lower = path.toLowerCase();
  const segments = lower.split("/");
  if (
    segments.some(
      (segment) =>
        segment === "test" ||
        segment === "tests" ||
        segment === "__tests__" ||
        segment === "spec" ||
        segment === "specs",
    )
  ) {
    return true;
  }
  const base = segments[segments.length - 1] ?? "";
  return (
    base === "conftest.py" ||
    base.startsWith("test_") ||
    /(?:_test|\.(?:test|spec))\.[a-z0-9]+$/u.test(base) ||
    base.endsWith("tests.cs")
  );
}

const CATEGORY_PRIORITY: Record<InputCategory, number> = {
  test: 4,
  production: 3,
  config: 2,
  harness: 1,
};

function mergeCategory(current: InputCategory | undefined, next: InputCategory): InputCategory {
  if (!current) return next;
  return CATEGORY_PRIORITY[next] > CATEGORY_PRIORITY[current] ? next : current;
}

function normalizePosix(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/\/+/gu, "/").replace(/\/+$/u, "");
}

function resolveRepoRelative(raw: string, baseDir?: string): string | undefined {
  const cleaned = normalizePosix(raw);
  if (!cleaned) return undefined;
  if (
    cleaned.startsWith("/") ||
    /^[A-Za-z]:\//u.test(cleaned) ||
    cleaned.startsWith("{output}") ||
    cleaned.startsWith("{tmp}")
  ) {
    return undefined;
  }
  const joined = baseDir ? `${baseDir}/${cleaned}` : cleaned;
  const normalized = NodePath.posix.normalize(joined).replace(/\/+$/u, "");
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    return undefined;
  }
  return repoPathProblem(normalized) === undefined ? normalized : undefined;
}

function looksAbsoluteOutsideRepo(arg: string): boolean {
  if (arg.startsWith("{output}") || arg.startsWith("{tmp}")) return false;
  return arg.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(arg);
}

function hasGlobChars(arg: string): boolean {
  return /[*?[\]{}]/u.test(arg);
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "of",
  "new",
  "yield",
  "await",
  "else",
  "do",
  "export",
  "default",
]);

/**
 * Strips C-style comments (`//`, `/* ... *\/`) while preserving string literals.
 * Also produces `codeOnly` where string/regex literal bodies are blanked out so
 * dynamic call detection never triggers on strings, while preserving JS/TS
 * template literal `${...}` interpolation code and recognizing regex literals.
 */
function scanCStyleSource(
  source: string,
  options: {
    readonly backticks?: boolean;
    readonly tripleQuotes?: boolean;
    readonly regexLiterals?: boolean;
  } = {},
): { readonly noComments: string; readonly codeOnly: string } {
  const noComments: string[] = [];
  const codeOnly: string[] = [];
  const templateBraceStack: number[] = [];
  const len = source.length;
  let i = 0;
  let canStartRegex = true;

  const scanTemplateTail = () => {
    while (i < len) {
      const c = source[i]!;
      if (c === "\\" && i + 1 < len) {
        noComments.push(c, source[i + 1]!);
        codeOnly.push(" ", " ");
        i += 2;
        continue;
      }
      if (c === "`") {
        noComments.push("`");
        codeOnly.push("`");
        i += 1;
        canStartRegex = false;
        return;
      }
      if (c === "$" && source[i + 1] === "{") {
        noComments.push("$", "{");
        codeOnly.push("$", "{");
        templateBraceStack.push(1);
        i += 2;
        canStartRegex = true;
        return;
      }
      noComments.push(c);
      codeOnly.push(c === "\n" ? "\n" : " ");
      i += 1;
    }
    canStartRegex = false;
  };

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") {
        noComments.push(" ");
        codeOnly.push(" ");
        i += 1;
      }
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      noComments.push(" ", " ");
      codeOnly.push(" ", " ");
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        const c = source[i] === "\n" ? "\n" : " ";
        noComments.push(c);
        codeOnly.push(c);
        i += 1;
      }
      if (i + 1 < len) {
        noComments.push(" ", " ");
        codeOnly.push(" ", " ");
        i += 2;
      }
      continue;
    }
    // JS/TS regex literal (before string scanning so `/\`/` cannot open a template literal).
    if (options.regexLiterals && ch === "/" && canStartRegex) {
      noComments.push("/");
      codeOnly.push("/");
      i += 1;
      let inClass = false;
      while (i < len) {
        const rc = source[i]!;
        if (rc === "\\" && i + 1 < len) {
          noComments.push(rc, source[i + 1]!);
          codeOnly.push(" ", " ");
          i += 2;
          continue;
        }
        if (rc === "\n") {
          noComments.push("\n");
          codeOnly.push("\n");
          i += 1;
          break;
        }
        if (rc === "[") {
          inClass = true;
          noComments.push(rc);
          codeOnly.push(" ");
          i += 1;
          continue;
        }
        if (rc === "]" && inClass) {
          inClass = false;
          noComments.push(rc);
          codeOnly.push(" ");
          i += 1;
          continue;
        }
        if (rc === "/" && !inClass) {
          noComments.push("/");
          codeOnly.push("/");
          i += 1;
          while (i < len && /[a-zA-Z]/u.test(source[i]!)) {
            noComments.push(source[i]!);
            codeOnly.push(source[i]!);
            i += 1;
          }
          break;
        }
        noComments.push(rc);
        codeOnly.push(" ");
        i += 1;
      }
      canStartRegex = false;
      continue;
    }
    // Triple-quoted strings (Dart)
    if (
      options.tripleQuotes &&
      (ch === "'" || ch === '"') &&
      source[i + 1] === ch &&
      source[i + 2] === ch
    ) {
      const q = ch;
      noComments.push(q, q, q);
      codeOnly.push(q, q, q);
      i += 3;
      while (i < len) {
        if (source[i] === "\\" && i + 1 < len) {
          noComments.push(source[i]!, source[i + 1]!);
          codeOnly.push(" ", " ");
          i += 2;
          continue;
        }
        if (source[i] === q && source[i + 1] === q && source[i + 2] === q) {
          noComments.push(q, q, q);
          codeOnly.push(q, q, q);
          i += 3;
          break;
        }
        noComments.push(source[i]!);
        codeOnly.push(source[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      canStartRegex = false;
      continue;
    }
    // Template literal (JS/TS): preserves `${...}` expressions in `codeOnly`.
    if (options.backticks && ch === "`") {
      noComments.push("`");
      codeOnly.push("`");
      i += 1;
      scanTemplateTail();
      continue;
    }
    // Single / double strings
    if (ch === "'" || ch === '"') {
      const q = ch;
      noComments.push(q);
      codeOnly.push(q);
      i += 1;
      while (i < len) {
        if (source[i] === "\\" && i + 1 < len) {
          noComments.push(source[i]!, source[i + 1]!);
          codeOnly.push(" ", " ");
          i += 2;
          continue;
        }
        if (source[i] === q) {
          noComments.push(q);
          codeOnly.push(q);
          i += 1;
          break;
        }
        if (source[i] === "\n") {
          noComments.push("\n");
          codeOnly.push("\n");
          i += 1;
          break;
        }
        noComments.push(source[i]!);
        codeOnly.push(" ");
        i += 1;
      }
      canStartRegex = false;
      continue;
    }
    if (options.backticks && ch === "{") {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] =
          templateBraceStack[templateBraceStack.length - 1]! + 1;
      }
      noComments.push("{");
      codeOnly.push("{");
      i += 1;
      canStartRegex = true;
      continue;
    }
    if (options.backticks && ch === "}") {
      noComments.push("}");
      codeOnly.push("}");
      i += 1;
      if (templateBraceStack.length > 0) {
        const nextDepth = templateBraceStack[templateBraceStack.length - 1]! - 1;
        if (nextDepth === 0) {
          templateBraceStack.pop();
          scanTemplateTail();
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] = nextDepth;
      }
      canStartRegex = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      noComments.push(ch);
      codeOnly.push(ch);
      i += 1;
      continue;
    }
    if (options.regexLiterals && /[A-Za-z_$]/u.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_$]/u.test(source[i]!)) {
        noComments.push(source[i]!);
        codeOnly.push(source[i]!);
        i += 1;
      }
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(source.slice(start, i));
      continue;
    }
    if (options.regexLiterals && /[0-9]/u.test(ch)) {
      while (i < len && /[0-9a-fA-FxXoObBn._]/u.test(source[i]!)) {
        noComments.push(source[i]!);
        codeOnly.push(source[i]!);
        i += 1;
      }
      canStartRegex = false;
      continue;
    }
    if (options.regexLiterals && (ch === "+" || ch === "-") && next === ch) {
      noComments.push(ch, next);
      codeOnly.push(ch, next);
      i += 2;
      canStartRegex = false;
      continue;
    }
    noComments.push(ch);
    codeOnly.push(ch);
    i += 1;
    if (options.regexLiterals) {
      canStartRegex = ch !== ")" && ch !== "]";
    }
  }
  return { noComments: noComments.join(""), codeOnly: codeOnly.join("") };
}

/** Strips Python `#` comments and produces a separate string-blanked view. */
function scanPythonSource(source: string): {
  readonly noComments: string;
  readonly codeOnly: string;
} {
  const noComments: string[] = [];
  const codeOnly: string[] = [];
  const len = source.length;
  let i = 0;
  while (i < len) {
    const ch = source[i]!;
    if (ch === "#") {
      while (i < len && source[i] !== "\n") {
        noComments.push(" ");
        codeOnly.push(" ");
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const triple = source[i + 1] === ch && source[i + 2] === ch;
      const q = ch;
      if (triple) {
        noComments.push(q, q, q);
        codeOnly.push(q, q, q);
        i += 3;
      } else {
        noComments.push(q);
        codeOnly.push(q);
        i += 1;
      }
      while (i < len) {
        if (source[i] === "\\" && i + 1 < len) {
          noComments.push(source[i]!, source[i + 1]!);
          codeOnly.push(" ", " ");
          i += 2;
          continue;
        }
        if (triple) {
          if (source[i] === q && source[i + 1] === q && source[i + 2] === q) {
            noComments.push(q, q, q);
            codeOnly.push(q, q, q);
            i += 3;
            break;
          }
        } else if (source[i] === q) {
          noComments.push(q);
          codeOnly.push(q);
          i += 1;
          break;
        } else if (source[i] === "\n") {
          noComments.push("\n");
          codeOnly.push("\n");
          i += 1;
          break;
        }
        noComments.push(source[i]!);
        codeOnly.push(source[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      continue;
    }
    noComments.push(ch);
    codeOnly.push(ch);
    i += 1;
  }
  return { noComments: noComments.join(""), codeOnly: codeOnly.join("") };
}

/** Strips JSONC comments and trailing commas for `tsconfig.json` parsing. */
function parseJsonc(text: string): unknown {
  const { noComments } = scanCStyleSource(text);
  const withoutTrailingCommas = noComments.replace(/,\s*([}\]])/gu, "$1");
  return JSON.parse(withoutTrailingCommas);
}

interface ExtractedSeeds {
  readonly ok: boolean;
  readonly reason?: string;
  readonly seedFiles: ReadonlyArray<{ readonly path: string; readonly category: InputCategory }>;
  readonly seedDirs: ReadonlyArray<{ readonly path: string; readonly pattern?: string }>;
  readonly configSeeds: ReadonlyArray<string>;
  readonly watchedArgPaths: ReadonlyArray<string>;
  readonly includeDirs: ReadonlyArray<string>;
  readonly pythonRoots: ReadonlyArray<string>;
}

const VALUE_FLAGS_COMMON = new Set([
  "-t",
  "--testNamePattern",
  "--test-name-pattern",
  "--reporter",
  "-r",
  "--timeout",
  "--testTimeout",
  "--pool",
  "--maxWorkers",
  "--minWorkers",
  "--bail",
  "--environment",
  "--name",
  "-n",
  "--plain-name",
  "-N",
  "--tags",
  "-x",
  "--exclude-tags",
  "--concurrency",
  "-j",
  "--platform",
  "-p",
  "--file-reporter",
  "--dart-define",
  "--flavor",
  "-d",
  "--device-id",
  "--filter",
  "-F",
  "--logger",
  "--results-directory",
  "--configuration",
  "--framework",
  "--verbosity",
  "-k",
  "-m",
  "-o",
  "-W",
  "-X",
  "--rootdir",
  "--output-dir",
  "--workspace-root",
  "-logFile",
  "-testResults",
  "-testPlatform",
  "-testFilter",
  "-projectPath",
  "-executeMethod",
  "--versions",
  "--pipelines",
  "--suites",
  "--platforms",
]);

const CONFIG_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "--project",
  "--env-file",
  "--import",
  "--require",
  "-include",
]);

async function resolvePythonModulePath(
  reader: CommitTreeReader,
  moduleName: string,
  roots: ReadonlyArray<string>,
  peelAttributes: boolean,
): Promise<string | undefined> {
  const parts = moduleName.split(".").filter(Boolean);
  if (parts.length === 0) return undefined;
  const minLen = peelAttributes ? 1 : parts.length;
  for (let len = parts.length; len >= minLen; len -= 1) {
    const prefix = parts.slice(0, len).join("/");
    for (const root of roots) {
      const base = root ? `${root}/${prefix}` : prefix;
      for (const candidate of [`${base}.py`, `${base}/__main__.py`, `${base}/__init__.py`]) {
        if (repoPathProblem(candidate) !== undefined) continue;
        const entry = await reader.lookup(candidate);
        if (entry && entry.mode !== "40000") return candidate;
      }
    }
  }
  return undefined;
}

async function extractSeeds(
  reader: CommitTreeReader,
  argv: ReadonlyArray<string>,
  cwdRelative?: string,
  env?: Readonly<Record<string, string>>,
): Promise<ExtractedSeeds> {
  if (argv.length === 0) {
    return {
      ok: false,
      reason: "empty argv",
      seedFiles: [],
      seedDirs: [],
      configSeeds: [],
      watchedArgPaths: [],
      includeDirs: [],
      pythonRoots: [],
    };
  }
  const programBase = NodePath.posix
    .basename(argv[0]!.replaceAll("\\", "/"))
    .toLowerCase()
    .replace(/\.exe$/u, "");
  let args = argv.slice(1);
  let effectiveCwd = cwdRelative ? normalizePosix(cwdRelative) : undefined;
  const seedFiles: Array<{ readonly path: string; readonly category: InputCategory }> = [];
  const seedDirs: Array<{ readonly path: string; readonly pattern?: string }> = [];
  const configSeeds = new Set<string>();
  const watchedArgPaths = new Set<string>();
  const includeDirs = new Set<string>();
  const pythonRoots = new Set<string>(effectiveCwd ? [effectiveCwd, "", "src"] : ["", "src"]);

  const failSeeds = (reason: string): ExtractedSeeds => ({
    ok: false,
    reason,
    seedFiles: [],
    seedDirs: [],
    configSeeds: [],
    watchedArgPaths: [],
    includeDirs: [],
    pythonRoots: [],
  });

  // Resolve `PYTHONPATH` from the execution environment into `pythonRoots` (or fail closed
  // if it names an external host directory or an unresolved repo path).
  const pythonPathEntry = env
    ? Object.entries(env).find(([key]) => key.toUpperCase() === "PYTHONPATH")?.[1]
    : undefined;
  if (pythonPathEntry !== undefined && pythonPathEntry.trim().length > 0) {
    const rawParts = pythonPathEntry.includes(";")
      ? pythonPathEntry.split(";")
      : /^[A-Za-z]:[\\/]/u.test(pythonPathEntry)
        ? [pythonPathEntry]
        : pythonPathEntry.split(":");
    for (const rawPart of rawParts) {
      const part = rawPart.trim();
      if (!part) continue;
      if (part === ".") {
        pythonRoots.add(effectiveCwd ?? "");
        continue;
      }
      if (looksAbsoluteOutsideRepo(part)) {
        return failSeeds(`external PYTHONPATH entry cannot be traced: ${part}`);
      }
      const resolved =
        resolveRepoRelative(part, effectiveCwd) ?? resolveRepoRelative(part, undefined);
      if (!resolved) {
        return failSeeds(`untraceable PYTHONPATH entry: ${part}`);
      }
      const entry = await reader.lookup(resolved);
      if (!entry || entry.mode !== "40000") {
        return failSeeds(`PYTHONPATH directory not found in commit: ${resolved}`);
      }
      pythonRoots.add(resolved);
    }
  }

  // Unwrap launcher shims injected by Solla's ad-hoc resolver (vp, pnpm, npm, flutter snapshot).
  let runnerKind: "python" | "pytest" | "dart" | "js" | "c" | "dotnet" | "generic" = "generic";
  if (programBase.startsWith("python") || programBase === "py") runnerKind = "python";
  else if (programBase === "pytest") runnerKind = "pytest";
  else if (programBase === "dart" || programBase === "flutter") runnerKind = "dart";
  else if (
    programBase === "node" ||
    programBase === "vp" ||
    programBase === "vitest" ||
    programBase === "pnpm" ||
    programBase === "npm" ||
    programBase === "npx" ||
    programBase === "tsx" ||
    programBase === "jest" ||
    programBase === "bun"
  ) {
    runnerKind = "js";
  } else if (
    programBase === "clang" ||
    programBase === "clang++" ||
    programBase === "gcc" ||
    programBase === "g++" ||
    programBase === "cl" ||
    programBase === "dxc" ||
    programBase === "fxc" ||
    programBase === "glslangvalidator"
  ) {
    runnerKind = "c";
  } else if (programBase === "dotnet") {
    runnerKind = "dotnet";
  }

  // Strip wrapper entrypoint scripts right after node/dart.
  while (args.length > 0) {
    const first = args[0]!;
    const firstPosix = normalizePosix(first);
    if (first === "--disable-dart-dev") {
      args = args.slice(1);
      continue;
    }
    if (
      firstPosix === "node_modules/vite-plus/bin/vp" ||
      firstPosix.endsWith("/pnpm.cjs") ||
      firstPosix.endsWith("/pnpm.js") ||
      firstPosix.endsWith("/npm-cli.js") ||
      firstPosix.endsWith("/npx-cli.js")
    ) {
      runnerKind = "js";
      args = args.slice(1);
      continue;
    }
    if (firstPosix.endsWith("/flutter_tools.snapshot")) {
      runnerKind = "dart";
      args = args.slice(1);
      continue;
    }
    break;
  }

  const addExistingTarget = async (
    raw: string,
    category: InputCategory = "test",
    stripPytestNodeId = false,
  ): Promise<"added" | "missing" | "untraceable"> => {
    const target = stripPytestNodeId ? raw.split("::")[0]! : raw.split("?")[0]!;
    if (!target || target.startsWith("{output}") || target.startsWith("{tmp}")) return "missing";
    if (hasGlobChars(target)) return "untraceable";
    if (looksAbsoluteOutsideRepo(target)) return "untraceable";
    const resolved =
      resolveRepoRelative(target, effectiveCwd) ?? resolveRepoRelative(target, undefined);
    if (!resolved) return "untraceable";
    const entry = await reader.lookup(resolved);
    if (!entry) return "missing";
    if (entry.mode === "40000") {
      seedDirs.push({ path: resolved });
      return "added";
    }
    seedFiles.push({ path: resolved, category });
    return "added";
  };

  // --- Python interpreter / unittest / pytest ---
  if (runnerKind === "python") {
    let idx = 0;
    while (idx < args.length) {
      const arg = args[idx]!;
      if (arg === "-c") return failSeeds("inline python -c code cannot be statically traced");
      if (arg === "-m") {
        const mod = args[idx + 1];
        if (!mod) return failSeeds("missing python -m module");
        const rest = args.slice(idx + 2);
        if (mod === "unittest") {
          let r = 0;
          let discoverMode = false;
          let startDir: string | undefined;
          let topDir: string | undefined;
          let pattern: string | undefined;
          const positional: string[] = [];
          while (r < rest.length) {
            const tok = rest[r]!;
            if (tok === "discover" && r === 0) {
              discoverMode = true;
              r += 1;
              continue;
            }
            if (discoverMode && (tok === "-s" || tok === "--start-directory")) {
              startDir = rest[r + 1];
              r += 2;
              continue;
            }
            if (discoverMode && (tok === "-t" || tok === "--top-level-directory")) {
              topDir = rest[r + 1];
              r += 2;
              continue;
            }
            if (discoverMode && (tok === "-p" || tok === "--pattern")) {
              pattern = rest[r + 1];
              r += 2;
              continue;
            }
            if (tok === "-k") {
              r += 2;
              continue;
            }
            if (tok.startsWith("-")) {
              r += 1;
              continue;
            }
            positional.push(tok);
            r += 1;
          }
          if (topDir) {
            const topResolved = resolveRepoRelative(topDir, effectiveCwd);
            if (topResolved) pythonRoots.add(topResolved);
          }
          if (discoverMode) {
            const dirCandidate = startDir
              ? resolveRepoRelative(startDir, effectiveCwd)
              : effectiveCwd;
            if (!dirCandidate)
              return failSeeds("unittest discover without explicit start directory");
            const dirEntry = await reader.lookup(dirCandidate);
            if (!dirEntry || dirEntry.mode !== "40000") {
              return failSeeds(`unittest discover start directory not found: ${dirCandidate}`);
            }
            seedDirs.push({ path: dirCandidate, ...(pattern ? { pattern } : {}) });
            pythonRoots.add(dirCandidate);
          } else {
            if (positional.length === 0) {
              return failSeeds("python -m unittest without explicit test targets");
            }
            for (const target of positional) {
              if (target.startsWith("{output}") || target.startsWith("{tmp}")) continue;
              const asFile = await addExistingTarget(target, "test");
              if (asFile === "added") continue;
              if (asFile === "untraceable")
                return failSeeds(`untraceable unittest target: ${target}`);
              const modFile = await resolvePythonModulePath(reader, target, [...pythonRoots], true);
              if (!modFile) return failSeeds(`unresolved unittest module: ${target}`);
              seedFiles.push({ path: modFile, category: "test" });
            }
          }
          return {
            ok: seedFiles.length > 0 || seedDirs.length > 0,
            ...(seedFiles.length === 0 && seedDirs.length === 0
              ? { reason: "no traceable unittest targets" }
              : {}),
            seedFiles,
            seedDirs,
            configSeeds: [...configSeeds],
            watchedArgPaths: [...watchedArgPaths],
            includeDirs: [...includeDirs],
            pythonRoots: [...pythonRoots],
          };
        }
        if (mod === "pytest") {
          runnerKind = "pytest";
          args = rest;
          break;
        }
        // Generic `python -m pkg.mod ...`
        const modFile = await resolvePythonModulePath(reader, mod, [...pythonRoots], false);
        if (!modFile) return failSeeds(`unresolved python module: ${mod}`);
        seedFiles.push({
          path: modFile,
          category: isTestLikePath(modFile) ? "test" : "production",
        });
        const extraCheck = await consumePythonExtraArgs(rest);
        if (!extraCheck.ok) return failSeeds(extraCheck.reason);
        return {
          ok: true,
          seedFiles,
          seedDirs,
          configSeeds: [...configSeeds],
          watchedArgPaths: [...watchedArgPaths],
          includeDirs: [...includeDirs],
          pythonRoots: [...pythonRoots],
        };
      }
      if (arg === "-W" || arg === "-X") {
        idx += 2;
        continue;
      }
      if (arg.startsWith("-")) {
        idx += 1;
        continue;
      }
      // First positional argument is the Python script path or executable package directory.
      if (hasGlobChars(arg) || looksAbsoluteOutsideRepo(arg)) {
        return failSeeds(`untraceable python script: ${arg}`);
      }
      const scriptResolved =
        resolveRepoRelative(arg, effectiveCwd) ?? resolveRepoRelative(arg, undefined);
      if (!scriptResolved) return failSeeds(`untraceable python script: ${arg}`);
      const scriptEntry = await reader.lookup(scriptResolved);
      if (!scriptEntry) return failSeeds(`python script not found in commit: ${scriptResolved}`);
      if (scriptEntry.mode === "40000") {
        // `python3 <dir>` executes `<dir>/__main__.py` with `<dir>` on sys.path.
        const mainPath = `${scriptResolved}/__main__.py`;
        const mainEntry = await reader.lookup(mainPath);
        if (!mainEntry || mainEntry.mode === "40000") {
          return failSeeds(`python directory target has no __main__.py: ${scriptResolved}`);
        }
        seedFiles.push({ path: mainPath, category: "test" });
        pythonRoots.add(scriptResolved);
      } else {
        seedFiles.push({ path: scriptResolved, category: "test" });
        const scriptDir = NodePath.posix.dirname(scriptResolved);
        if (scriptDir && scriptDir !== ".") pythonRoots.add(scriptDir);
      }
      const extraCheck = await consumePythonExtraArgs(args.slice(idx + 1));
      if (!extraCheck.ok) return failSeeds(extraCheck.reason);
      return {
        ok: true,
        seedFiles,
        seedDirs,
        configSeeds: [...configSeeds],
        watchedArgPaths: [...watchedArgPaths],
        includeDirs: [...includeDirs],
        pythonRoots: [...pythonRoots],
      };
    }
    if (runnerKind === "python") {
      return failSeeds("python invoked without script or module");
    }
  }

  /**
   * Fail-closed parser for extra arguments passed to `python3 <script> ...` and
   * `python3 -m <mod> ...`: captures existing repo files and directories into
   * `watchedArgPaths` and fails closed on globs, external paths, or opaque values.
   */
  async function consumePythonExtraArgs(
    rest: ReadonlyArray<string>,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
    const isScalar = (val: string) => /^(?:true|false|\d+(?:\.\d+)?)$/iu.test(val);
    const classifyValue = async (
      raw: string,
      allowScalar: boolean,
    ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> => {
      if (!raw || raw.startsWith("{output}") || raw.startsWith("{tmp}")) return { ok: true };
      if (hasGlobChars(raw) || looksAbsoluteOutsideRepo(raw)) {
        return { ok: false, reason: `untraceable python argument: ${raw}` };
      }
      const resolved =
        resolveRepoRelative(raw, effectiveCwd) ?? resolveRepoRelative(raw, undefined);
      if (resolved) {
        const entry = await reader.lookup(resolved);
        if (entry) {
          watchedArgPaths.add(resolved);
          return { ok: true };
        }
      }
      if (allowScalar && isScalar(raw)) return { ok: true };
      return { ok: false, reason: `opaque python argument cannot be traced: ${raw}` };
    };

    for (const tok of rest) {
      if (tok === "--" || tok.startsWith("{output}") || tok.startsWith("{tmp}")) continue;
      if (tok.startsWith("-")) {
        const eq = tok.indexOf("=");
        if (eq > 0) {
          const checked = await classifyValue(tok.slice(eq + 1), true);
          if (!checked.ok) return checked;
        }
        continue;
      }
      const checked = await classifyValue(tok, false);
      if (!checked.ok) return checked;
    }
    return { ok: true };
  }

  // --- Pytest / Dart / JS / C / dotnet / Generic ---
  const jsSubcommands = new Set(["exec", "vp", "test", "run", "vitest", "jest", "tsx", "ts-node"]);
  const dartSubcommands = new Set(["test", "analyze", "run"]);
  const dotnetSubcommands = new Set(["test", "build", "run"]);

  let seenPositional = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      continue;
    }
    if (
      runnerKind === "js" &&
      (arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print")
    ) {
      return failSeeds(`inline ${arg} code cannot be statically traced`);
    }
    if (arg.startsWith("{output}") || arg.startsWith("{tmp}")) {
      continue;
    }
    // Compiler include dirs: -I<dir>, -I <dir>, /I<dir>, -isystem <dir>
    if (arg === "-I" || arg === "/I" || arg === "-isystem") {
      const next = args[i + 1];
      if (next) {
        const dir = resolveRepoRelative(next, effectiveCwd);
        if (dir) includeDirs.add(dir);
      }
      i += 1;
      continue;
    }
    if ((arg.startsWith("-I") || arg.startsWith("/I")) && arg.length > 2) {
      const dir = resolveRepoRelative(arg.slice(2), effectiveCwd);
      if (dir) includeDirs.add(dir);
      continue;
    }
    // Working dir override (-C / --dir) for JS/pnpm runners
    if ((arg === "-C" || arg === "--dir") && args[i + 1]) {
      const nextDir = resolveRepoRelative(args[i + 1]!, effectiveCwd);
      if (!nextDir) return failSeeds(`untraceable working directory flag: ${args[i + 1]}`);
      effectiveCwd = nextDir;
      i += 1;
      continue;
    }
    // Config flags with path values
    if (CONFIG_VALUE_FLAGS.has(arg) && args[i + 1]) {
      const cfgPath = resolveRepoRelative(args[i + 1]!, effectiveCwd);
      if (cfgPath) {
        const entry = await reader.lookup(cfgPath);
        if (entry && entry.mode !== "40000") configSeeds.add(cfgPath);
      }
      i += 1;
      continue;
    }
    // Known value-taking flags
    if (VALUE_FLAGS_COMMON.has(arg)) {
      i += 1;
      continue;
    }
    // Flag with inline `=value`
    if (arg.startsWith("-")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        const flag = arg.slice(0, eq);
        const val = arg.slice(eq + 1);
        if (CONFIG_VALUE_FLAGS.has(flag)) {
          const cfgPath = resolveRepoRelative(val, effectiveCwd);
          if (cfgPath) {
            const entry = await reader.lookup(cfgPath);
            if (entry && entry.mode !== "40000") configSeeds.add(cfgPath);
          }
        }
      }
      continue;
    }
    // Runner subcommands before first file target
    if (!seenPositional) {
      if (runnerKind === "js" && jsSubcommands.has(arg)) continue;
      if (runnerKind === "dart" && dartSubcommands.has(arg)) continue;
      if (runnerKind === "dotnet" && dotnetSubcommands.has(arg)) continue;
    }
    seenPositional = true;
    const status = await addExistingTarget(arg, "test", runnerKind === "pytest");
    if (status === "untraceable") {
      return failSeeds(`untraceable target argument: ${arg}`);
    }
    if (status === "missing") {
      // A positional target that is not an exact path in the commit (e.g. a
      // substring filter like `vp test run auth` or an npm script name) could
      // match files anywhere in the repo, so fail closed.
      return failSeeds(`positional target not found in commit: ${arg}`);
    }
  }

  if (seedFiles.length === 0 && seedDirs.length === 0) {
    return failSeeds("no traceable file targets in argv");
  }
  return {
    ok: true,
    seedFiles,
    seedDirs,
    configSeeds: [...configSeeds],
    watchedArgPaths: [...watchedArgPaths],
    includeDirs: [...includeDirs],
    pythonRoots: [...pythonRoots],
  };
}

// ---------------------------------------------------------------------------
// Per-language static import / include extractors
// ---------------------------------------------------------------------------

function extractDartUris(
  source: string,
):
  | { readonly ok: true; readonly uris: string[] }
  | { readonly ok: false; readonly reason: string } {
  const { noComments, codeOnly } = scanCStyleSource(source, { tripleQuotes: true });
  const uris: string[] = [];
  // Anchor directives to statement start with an immediate quoted URI so local
  // variables like `final part = 1;` never trigger false fallbacks.
  const directiveRe =
    /(?:^|[;\n])[ \t]*(?:import|export|part(?:[ \t]+of)?)[ \t]+(?:r?['"][^;]*);/gu;
  for (const match of codeOnly.matchAll(directiveRe)) {
    const start = match.index!;
    const end = start + match[0]!.length;
    const rawDirective = noComments.slice(start, end).replace(/^[;\s]+/u, "");
    const bodyMatch = /^(?:import|export|part(?:[ \t]+of)?)[ \t]+([\s\S]+);$/u.exec(rawDirective);
    if (!bodyMatch) continue;
    const body = bodyMatch[1]!;
    let foundQuote = false;
    for (const q of body.matchAll(/(?:r)?(['"])([^'"\n]*)\1/gu)) {
      foundQuote = true;
      const uri = q[2]!;
      if (uri.includes("$")) {
        return { ok: false, reason: "interpolated Dart directive URI" };
      }
      uris.push(uri);
    }
    if (!foundQuote) {
      return { ok: false, reason: "unparseable Dart directive" };
    }
  }
  return { ok: true, uris };
}

function readQuotedAt(source: string, quoteOffset: number): string | undefined {
  const q = source[quoteOffset];
  if (q !== "'" && q !== '"') return undefined;
  let pos = quoteOffset + 1;
  while (pos < source.length) {
    const ch = source[pos];
    if (ch === "\\") {
      pos += 2;
      continue;
    }
    if (ch === q) return source.slice(quoteOffset + 1, pos);
    if (ch === "\n") return undefined;
    pos += 1;
  }
  return undefined;
}

/** Extracts TypeScript triple-slash `<reference path="..." />` directives from the leading prologue only. */
function extractTripleSlashReferences(source: string): string[] {
  const refs: string[] = [];
  let inBlockComment = false;
  for (const rawLine of source.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (inBlockComment) {
      const endIdx = trimmed.indexOf("*/");
      if (endIdx >= 0) {
        inBlockComment = false;
        const after = trimmed.slice(endIdx + 2).trim();
        if (after && !after.startsWith("//") && !after.startsWith("/*")) break;
      }
      continue;
    }
    if (!trimmed || trimmed.startsWith("#!")) continue;
    if (trimmed.startsWith("///")) {
      const refMatch = /^\/\/\/[ \t]*<reference[ \t]+path=["']([^"']+)["'][ \t]*\/>/u.exec(trimmed);
      if (refMatch) refs.push(refMatch[1]!);
      continue;
    }
    if (trimmed.startsWith("//")) continue;
    if (trimmed.startsWith("/*")) {
      const endIdx = trimmed.indexOf("*/", 2);
      if (endIdx < 0) {
        inBlockComment = true;
      } else {
        const after = trimmed.slice(endIdx + 2).trim();
        if (after && !after.startsWith("//")) break;
      }
      continue;
    }
    break;
  }
  return refs;
}

function extractTsSpecifiers(
  source: string,
):
  | { readonly ok: true; readonly specifiers: string[] }
  | { readonly ok: false; readonly reason: string } {
  const { noComments, codeOnly } = scanCStyleSource(source, {
    backticks: true,
    regexLiterals: true,
  });
  const specifiers: string[] = [];

  if (/\bimport\s*\.\s*meta\s*\.\s*glob\s*\(/u.test(codeOnly)) {
    return { ok: false, reason: "dynamic import.meta.glob" };
  }

  for (const ref of extractTripleSlashReferences(source)) {
    specifiers.push(ref);
  }

  // Side-effect `import '...'` anchored on `codeOnly` so string literals never trigger.
  for (const match of codeOnly.matchAll(/(?:^|[;}\n])\s*import\s+(['"])/gu)) {
    const quoteOffset = match.index! + match[0]!.length - 1;
    const spec = readQuotedAt(noComments, quoteOffset);
    if (spec) specifiers.push(spec);
  }

  // Static `import ... from '...'` and `export ... from '...'` without crossing `;`.
  for (const match of codeOnly.matchAll(
    /(?:^|[;}\n])\s*(?:import|export)\s+(?:type\s+)?[^;]*?\bfrom\s+(['"])/gu,
  )) {
    const quoteOffset = match.index! + match[0]!.length - 1;
    const spec = readQuotedAt(noComments, quoteOffset);
    if (spec) specifiers.push(spec);
  }

  // Dynamic `import(...)`, CommonJS `require(...)`, `require.resolve(...)`
  // Scan call sites in `codeOnly` (so strings never false-trigger), then read
  // the actual argument text from `noComments` at the exact same offsets!
  const callRe = /(?:\bimport|\brequire(?:\s*\.\s*resolve)?)\s*\(/gu;
  for (const match of codeOnly.matchAll(callRe)) {
    const start = match.index!;
    // Ignore method definitions or property access like `obj.require(` or `function import(`.
    const before = codeOnly.slice(Math.max(0, start - 20), start);
    if (/(?:\.|function\s+)$/u.test(before.trimEnd())) continue;
    const openParen = start + match[0]!.length - 1;
    let depth = 1;
    let pos = openParen + 1;
    while (pos < noComments.length && depth > 0) {
      const c = codeOnly[pos];
      if (c === "(") depth += 1;
      else if (c === ")") depth -= 1;
      pos += 1;
    }
    if (depth !== 0) return { ok: false, reason: "unbalanced import/require call" };
    const argRaw = noComments.slice(openParen + 1, pos - 1).trim();
    // Accept static string literal (single, double, or non-interpolated template literal),
    // with optional trailing import attributes `, { with: ... }`.
    const staticSingle = /^(['"])([^'"\n]+)\1(?:\s*,[\s\S]*)?$/u.exec(argRaw);
    const staticTemplate = /^`([^`$\\]+)`(?:\s*,[\s\S]*)?$/u.exec(argRaw);
    if (staticSingle) {
      specifiers.push(staticSingle[2]!);
    } else if (staticTemplate) {
      specifiers.push(staticTemplate[1]!);
    } else {
      return { ok: false, reason: "dynamic import/require specifier" };
    }
  }

  return { ok: true, specifiers };
}

interface CIncludeSpec {
  readonly path: string;
  readonly quoted: boolean;
}

function extractCShaderDeps(
  source: string,
  isUnityShader: boolean,
):
  | {
      readonly ok: true;
      readonly includes: CIncludeSpec[];
      readonly shaderRefs: string[];
    }
  | { readonly ok: false; readonly reason: string } {
  const { noComments } = scanCStyleSource(source);
  const includes: CIncludeSpec[] = [];
  const shaderRefs: string[] = [];

  for (const line of noComments.split(/\r?\n/u)) {
    const inc = /^\s*#\s*include(?:_with_pragmas)?\s+(.+?)\s*$/u.exec(line);
    if (inc) {
      const target = inc[1]!.trim();
      const quoted = /^"([^"]+)"/u.exec(target);
      const angled = /^<([^>]+)>/u.exec(target);
      if (quoted) {
        includes.push({ path: quoted[1]!, quoted: true });
      } else if (angled) {
        includes.push({ path: angled[1]!, quoted: false });
      } else {
        return { ok: false, reason: `computed or unparseable #include: ${target.slice(0, 60)}` };
      }
    }
  }

  if (isUnityShader) {
    for (const match of noComments.matchAll(/\bUsePass\s+"([^"]+)"/gu)) {
      const full = match[1]!;
      const slash = full.lastIndexOf("/");
      if (slash > 0) shaderRefs.push(full.slice(0, slash));
    }
    for (const match of noComments.matchAll(/\bFallback\s+"([^"]+)"/gu)) {
      const name = match[1]!;
      if (name.toLowerCase() !== "off") shaderRefs.push(name);
    }
  }

  return { ok: true, includes, shaderRefs };
}

function extractShaderGraphGuids(source: string): ReadonlyArray<string> {
  const guids = new Set<string>();
  for (const match of source.matchAll(/"m_FunctionSource"\s*:\s*"([0-9a-fA-F]{32})"/gu)) {
    guids.add(match[1]!.toLowerCase());
  }
  for (const match of source.matchAll(/"m_SerializedSubGraph"\s*:\s*"((?:\\.|[^"\\])*)"/gu)) {
    try {
      const decoded = JSON.parse(`"${match[1]!}"`) as string;
      for (const inner of decoded.matchAll(/"guid"\s*:\s*"([0-9a-fA-F]{32})"/gu)) {
        guids.add(inner[1]!.toLowerCase());
      }
    } catch {
      // Ignore malformed nested string; look directly for hex guids as fallback.
      for (const inner of match[1]!.matchAll(/guid[^0-9a-fA-F]{1,10}([0-9a-fA-F]{32})/gu)) {
        guids.add(inner[1]!.toLowerCase());
      }
    }
  }
  return [...guids];
}

interface PythonImport {
  readonly kind: "import" | "from";
  readonly dots: number;
  readonly module: string;
  readonly names: ReadonlyArray<string>;
}

function extractPythonImports(
  source: string,
):
  | { readonly ok: true; readonly imports: PythonImport[] }
  | { readonly ok: false; readonly reason: string } {
  const { codeOnly } = scanPythonSource(source);

  // Detect dynamic module loading / runtime code execution / sys.path mutation outside strings & comments.
  if (
    /\bimportlib\s*\.\s*import_module\s*\(/u.test(codeOnly) ||
    /\b__import__\s*\(/u.test(codeOnly) ||
    /\brunpy\s*\.\s*run_(?:module|path)\s*\(/u.test(codeOnly) ||
    /(?<!\.)\b(?:exec|eval)\s*\(/u.test(codeOnly)
  ) {
    return { ok: false, reason: "dynamic Python import or exec/eval" };
  }
  if (
    /\bsys\s*\.\s*path\s*(?:\.\s*(?:insert|append|extend)\s*\(|\[[^\]]*\]\s*=(?!=)|\+=|=(?!=))/u.test(
      codeOnly,
    ) ||
    /\bsite\s*\.\s*addsitedir\s*\(/u.test(codeOnly)
  ) {
    return { ok: false, reason: "dynamic Python sys.path mutation" };
  }

  // Python import statements contain no string literals, so scanning `codeOnly`
  // avoids false matches inside multiline docstrings.
  const logical = codeOnly
    .replace(/\\\r?\n/gu, " ")
    .replace(/\(([^()]*)\)/gu, (_m, inner: string) => `(${inner.replace(/\r?\n/gu, " ")})`);

  const imports: PythonImport[] = [];
  for (const rawLine of logical.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    // `from ... import ...`
    const fromMatch = /^from\s+(\.*)([A-Za-z_][A-Za-z0-9_.]*)?\s+import\s+(.+)$/u.exec(line);
    if (fromMatch) {
      const dots = fromMatch[1]?.length ?? 0;
      const mod = fromMatch[2] ?? "";
      const namesRaw = fromMatch[3]!.replace(/^\(|\)$/gu, "").trim();
      const names =
        namesRaw === "*"
          ? ["*"]
          : namesRaw
              .split(",")
              .map(
                (part) =>
                  part
                    .trim()
                    .split(/\s+as\s+/u)[0]
                    ?.trim() ?? "",
              )
              .filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name));
      imports.push({ kind: "from", dots, module: mod, names });
      continue;
    }
    // `import a, b as c`
    const importMatch = /^import\s+(.+)$/u.exec(line);
    if (importMatch) {
      const mods = importMatch[1]!
        .split(",")
        .map(
          (part) =>
            part
              .trim()
              .split(/\s+as\s+/u)[0]
              ?.trim() ?? "",
        )
        .filter((name) => /^[A-Za-z_][A-Za-z0-9_.]*$/u.test(name));
      for (const mod of mods) {
        imports.push({ kind: "import", dots: 0, module: mod, names: [] });
      }
    }
  }
  return { ok: true, imports };
}

// ---------------------------------------------------------------------------
// Workspace & language index helpers (all read strictly from verified git trees)
// ---------------------------------------------------------------------------

interface TsConfigPaths {
  readonly baseDir: string;
  readonly baseUrl?: string;
  readonly paths: ReadonlyArray<readonly [pattern: string, targets: ReadonlyArray<string>]>;
}

interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly manifestPath: string;
  readonly main?: string;
  readonly module?: string;
  readonly exports?: unknown;
}

interface UnityIndices {
  readonly asmdefByName: ReadonlyMap<string, string>;
  readonly asmdefByGuid: ReadonlyMap<string, string>;
  readonly asmdefByDir: ReadonlyMap<string, string>;
  readonly asmrefByDir: ReadonlyMap<string, string>;
  readonly asmrefsByTargetAsmdef: ReadonlyMap<
    string,
    ReadonlyArray<{ readonly dir: string; readonly path: string }>
  >;
  readonly guidToAsset: ReadonlyMap<string, string>;
  readonly shaderNameToPath: ReadonlyMap<string, string>;
}

const MAX_META_READ_BYTES = 16 * 1024;
const MAX_MANIFEST_READ_BYTES = 256 * 1024;

function parsePubspecNameAndDeps(text: string): {
  readonly name?: string;
  readonly workspaceDirs: string[];
  readonly pathDeps: string[];
} {
  const name = /^name:\s*([A-Za-z0-9_]+)\s*$/mu.exec(text)?.[1];
  const workspaceDirs: string[] = [];
  const pathDeps: string[] = [];
  const lines = text.split(/\r?\n/u);
  let inWorkspace = false;
  for (const line of lines) {
    if (/^workspace:\s*$/u.test(line)) {
      inWorkspace = true;
      continue;
    }
    if (inWorkspace) {
      if (/^\S/u.test(line)) {
        inWorkspace = false;
      } else {
        const item = /^\s*-\s*['"]?([^'"#\s]+)['"]?/u.exec(line)?.[1];
        if (item) workspaceDirs.push(normalizePosix(item));
      }
    }
    const pathDep = /^\s*path:\s*['"]?([^'"#\s]+)['"]?/u.exec(line)?.[1];
    if (pathDep) pathDeps.push(normalizePosix(pathDep));
  }
  return { ...(name ? { name } : {}), workspaceDirs, pathDeps };
}

function resolvePackageExportTarget(exportsField: unknown, subpath: string): ReadonlyArray<string> {
  const collectStrings = (value: unknown, out: string[]) => {
    if (typeof value === "string") {
      out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collectStrings(item, out);
      return;
    }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      for (const key of ["source", "development", "types", "import", "default", "require"]) {
        if (key in record) collectStrings(record[key], out);
      }
    }
  };
  if (typeof exportsField === "string") {
    return subpath === "." ? [exportsField] : [];
  }
  if (!exportsField || typeof exportsField !== "object" || Array.isArray(exportsField)) {
    return [];
  }
  const record = exportsField as Record<string, unknown>;
  const out: string[] = [];
  if (subpath in record) {
    collectStrings(record[subpath], out);
    return out;
  }
  // Wildcard subpath exports like `"./*": "./src/*.ts"`
  for (const [pattern, target] of Object.entries(record)) {
    const star = pattern.indexOf("*");
    if (star < 0) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
      const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
      const templates: string[] = [];
      collectStrings(target, templates);
      for (const tmpl of templates) out.push(tmpl.replaceAll("*", matched));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Core inputHash computation
// ---------------------------------------------------------------------------

function hashInputSet(input: {
  readonly commandHash: string;
  readonly toolSha256?: string;
  readonly cwdRelative?: string;
  readonly inputScope: InputScope;
  readonly tree: string;
  readonly entries: ReadonlyArray<{
    readonly path: string;
    readonly mode: string;
    readonly oid: string;
  }>;
  readonly useTreeDigest: boolean;
}): string {
  return sha256Hex(
    JSON.stringify({
      version: "solla-input-hash-v1",
      commandHash: input.commandHash,
      toolSha256: input.toolSha256 ?? null,
      cwdRelative: input.cwdRelative ?? "",
      inputScope: input.inputScope,
      ...(input.useTreeDigest
        ? { tree: input.tree }
        : {
            blobs: input.entries.map((entry) => [entry.path, entry.mode, entry.oid]),
          }),
    }),
  );
}

/**
 * `extractTsSpecifiers`, once per file for as long as its reader lives. The
 * checks at one commit share most of their files, and scanning them is most of
 * the work of a fingerprint.
 */
const tsSpecifiersOnce = (reader: CommitTreeReader, oid: string, source: string) => {
  let known = tsSpecifiersByReader.get(reader);
  if (!known) tsSpecifiersByReader.set(reader, (known = new Map()));
  let parsed = known.get(oid);
  if (!parsed) known.set(oid, (parsed = extractTsSpecifiers(source)));
  return parsed;
};
const tsSpecifiersByReader = new WeakMap<
  CommitTreeReader,
  Map<string, ReturnType<typeof extractTsSpecifiers>>
>();

/**
 * Computes a deterministic, fail-closed `InputFingerprint` for one check at one
 * verified commit.
 */
export async function computeInputHash(
  request: ComputeInputHashRequest,
): Promise<InputFingerprint> {
  const { reader } = request;
  const limits = {
    maxTracedFiles: request.limits?.maxTracedFiles ?? DEFAULT_INPUT_HASH_LIMITS.maxTracedFiles,
    maxDepth: request.limits?.maxDepth ?? DEFAULT_INPUT_HASH_LIMITS.maxDepth,
    maxParsedBytes: request.limits?.maxParsedBytes ?? DEFAULT_INPUT_HASH_LIMITS.maxParsedBytes,
    maxSingleFileBytes:
      request.limits?.maxSingleFileBytes ?? DEFAULT_INPUT_HASH_LIMITS.maxSingleFileBytes,
    maxFallbackFiles:
      request.limits?.maxFallbackFiles ?? DEFAULT_INPUT_HASH_LIMITS.maxFallbackFiles,
  };
  const cwdRelative = request.cwdRelative ? normalizePosix(request.cwdRelative) : undefined;
  const includeRoots = request.includeRoots?.map(normalizePosix);
  const watchPaths = request.watchPaths?.map(normalizePosix);

  const blobEntries = new Map<
    string,
    { readonly path: string; readonly mode: string; readonly oid: string; category: InputCategory }
  >();

  const recordBlob = (path: string, mode: string, oid: string, category: InputCategory): void => {
    const existing = blobEntries.get(path);
    if (existing) {
      existing.category = mergeCategory(existing.category, category);
      return;
    }
    blobEntries.set(path, { path, mode, oid, category });
  };

  /** Follows an intra-repo symlink, hashing both link and resolved target. Returns false if escaping/unreadable. */
  const resolveAndRecordEntry = async (
    path: string,
    mode: string,
    oid: string,
    category: InputCategory,
    depth = 0,
  ): Promise<{
    readonly ok: boolean;
    readonly resolvedPath?: string;
    readonly resolvedOid?: string;
  }> => {
    recordBlob(path, mode, oid, category);
    if (mode !== "120000") {
      return { ok: true, resolvedPath: path, resolvedOid: oid };
    }
    if (depth > 8) return { ok: false };
    const linkBytes = await reader.readBlob(oid, 4096);
    if (!linkBytes) return { ok: false };
    const target = resolveIntraRepoSymlinkTarget(path, linkBytes);
    if (!target || !target.exact) return { ok: false };
    const targetEntry = await reader.lookup(target.resolved);
    if (!targetEntry) return { ok: false };
    if (targetEntry.mode === "40000") {
      const walked = await reader.walkSubtree(target.resolved, {
        maxFiles: limits.maxFallbackFiles,
        maxDepth: limits.maxDepth,
      });
      if (!walked.ok) return { ok: false };
      for (const file of walked.files) {
        recordBlob(file.path, file.mode, file.oid, category);
      }
      return { ok: true };
    }
    return resolveAndRecordEntry(
      target.resolved,
      targetEntry.mode,
      targetEntry.oid,
      category,
      depth + 1,
    );
  };

  /** Collects every git blob under a list of repo-relative paths (files or dirs). */
  const addRootPaths = async (
    roots: ReadonlyArray<string>,
    category: InputCategory,
    maxFiles: number,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> => {
    let addedCount = 0;
    for (const rootPath of roots) {
      const entry = await reader.lookup(rootPath);
      if (!entry) {
        // Hash absence so creating this watched path later invalidates the check.
        recordBlob(rootPath, "missing", "", category);
        continue;
      }
      if (entry.mode !== "40000") {
        const res = await resolveAndRecordEntry(rootPath, entry.mode, entry.oid, category);
        if (!res.ok) return { ok: false, reason: `unresolvable symlink under ${rootPath}` };
        addedCount += 1;
        if (addedCount > maxFiles) return { ok: false, reason: "root file limit exceeded" };
        continue;
      }
      const walked = await reader.walkSubtree(rootPath, {
        maxFiles: maxFiles - addedCount,
        maxDepth: limits.maxDepth,
      });
      if (!walked.ok) return { ok: false, reason: walked.reason };
      for (const file of walked.files) {
        const res = await resolveAndRecordEntry(
          file.path,
          file.mode,
          file.oid,
          isConfigFile(file.path) ? "config" : category,
        );
        if (!res.ok) return { ok: false, reason: `unresolvable symlink under ${file.path}` };
        addedCount += 1;
        if (addedCount > maxFiles) return { ok: false, reason: "root file limit exceeded" };
      }
    }
    return { ok: true };
  };

  /** Fail-closed fallback: `include-roots` (when declared and within cap) or `full-tree`. */
  const fallback = async (reason: string): Promise<InputFingerprint> => {
    blobEntries.clear();
    if (includeRoots && includeRoots.length > 0) {
      const combined = [...new Set([...includeRoots, ...(watchPaths ?? [])])];
      const added = await addRootPaths(combined, "harness", limits.maxFallbackFiles);
      if (added.ok) {
        const sorted = [...blobEntries.values()].toSorted((a, b) =>
          a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
        );
        const inputHash = hashInputSet({
          commandHash: request.commandHash,
          ...(request.toolSha256 ? { toolSha256: request.toolSha256 } : {}),
          ...(cwdRelative ? { cwdRelative } : {}),
          inputScope: "include-roots",
          tree: reader.identity.tree,
          entries: sorted,
          useTreeDigest: false,
        });
        const truncated = sorted.length > MAX_LEDGER_INPUT_ENTRIES;
        return {
          inputHash,
          inputScope: "include-roots",
          commandHash: request.commandHash,
          ...(request.toolSha256 ? { toolSha256: request.toolSha256 } : {}),
          tree: reader.identity.tree,
          fallbackReason: reason,
          inputBlobs: sorted.slice(0, MAX_LEDGER_INPUT_ENTRIES).map((entry) => ({
            path: entry.path,
            oid:
              entry.mode === "100644" || entry.mode === "100755"
                ? entry.oid
                : `${entry.mode}:${entry.oid}`,
            category: entry.category,
          })),
          inputManifestTruncated: truncated,
        };
      }
    }

    // Full-tree fail closed: hash the verified root tree OID directly (O(1),
    // cryptographically covers every file/mode/blob in the entire commit).
    // Also populate a bounded manifest up to MAX_LEDGER_INPUT_ENTRIES for diffing.
    const walked = await reader.walkSubtree("", {
      maxFiles: MAX_LEDGER_INPUT_ENTRIES,
      maxDepth: limits.maxDepth,
    });
    const fullBlobs: LedgerInputBlob[] = walked.ok
      ? walked.files.map((file) => ({
          path: file.path,
          oid:
            file.mode === "100644" || file.mode === "100755"
              ? file.oid
              : `${file.mode}:${file.oid}`,
          category: isConfigFile(file.path)
            ? "config"
            : isTestLikePath(file.path)
              ? "test"
              : "production",
        }))
      : [];
    const inputHash = hashInputSet({
      commandHash: request.commandHash,
      ...(request.toolSha256 ? { toolSha256: request.toolSha256 } : {}),
      ...(cwdRelative ? { cwdRelative } : {}),
      inputScope: "full-tree",
      tree: reader.identity.tree,
      entries: [],
      useTreeDigest: true,
    });
    return {
      inputHash,
      inputScope: "full-tree",
      commandHash: request.commandHash,
      ...(request.toolSha256 ? { toolSha256: request.toolSha256 } : {}),
      tree: reader.identity.tree,
      fallbackReason: reason,
      inputBlobs: fullBlobs,
      inputManifestTruncated: !walked.ok,
    };
  };

  // Step 1: Extract traceable seeds from argv.
  const extracted = await extractSeeds(reader, request.argv, cwdRelative, request.env);
  if (!extracted.ok) {
    return fallback(extracted.reason ?? "untraceable command");
  }

  // Expand any directory seeds from argv (e.g., `unittest discover -s Tools/Tests` or `pytest tests/unit`).
  const queue: Array<{
    readonly path: string;
    readonly depth: number;
    readonly category: InputCategory;
  }> = [];
  for (const seed of extracted.seedFiles) {
    queue.push({ path: seed.path, depth: 0, category: seed.category });
  }
  for (const dirSeed of extracted.seedDirs) {
    const walked = await reader.walkSubtree(dirSeed.path, {
      maxFiles: limits.maxTracedFiles,
      maxDepth: limits.maxDepth,
    });
    if (!walked.ok) return fallback(`directory seed walk failed: ${walked.reason}`);
    for (const file of walked.files) {
      const lang = languageOf(file.path);
      if (lang) {
        queue.push({ path: file.path, depth: 0, category: "test" });
      } else if (NON_CODE_DATA_EXTENSIONS.has(NodePath.posix.extname(file.path).toLowerCase())) {
        const res = await resolveAndRecordEntry(
          file.path,
          file.mode,
          file.oid,
          isConfigFile(file.path) ? "config" : "harness",
        );
        if (!res.ok) return fallback(`unresolvable symlink in ${dirSeed.path}`);
      } else {
        // Unknown code extension in targeted test dir -> fail closed.
        return fallback(`unsupported file extension in seed directory: ${file.path}`);
      }
    }
  }

  if (queue.length === 0) {
    return fallback("no traceable source files in targets");
  }

  // Verify every initial seed file is a supported language (or explicit config file).
  let hasSupportedCodeSeed = false;
  for (const item of queue) {
    if (languageOf(item.path)) {
      hasSupportedCodeSeed = true;
    } else if (!NON_CODE_DATA_EXTENSIONS.has(NodePath.posix.extname(item.path).toLowerCase())) {
      return fallback(`unsupported language for seed file: ${item.path}`);
    }
  }
  if (!hasSupportedCodeSeed) {
    return fallback("no supported language seed files");
  }

  // Record explicit config seeds from argv (`--config`, etc.).
  for (const cfg of extracted.configSeeds) {
    const entry = await reader.lookup(cfg);
    if (entry && entry.mode !== "40000") {
      const res = await resolveAndRecordEntry(cfg, entry.mode, entry.oid, "config");
      if (!res.ok) return fallback(`unresolvable config symlink: ${cfg}`);
    }
  }

  // Lazy per-language workspace caches.
  let dartPackages: Map<string, string> | undefined;
  let tsWorkspacePackages: Map<string, WorkspacePackage> | undefined;
  const tsConfigCache = new Map<string, TsConfigPaths | null>();
  let unityIndices: UnityIndices | undefined;
  const visitedAsmdefs = new Set<string>();
  const visitedCsprojs = new Set<string>();
  const visitedAncestorConfigs = new Set<string>();

  const readTextBlob = async (oid: string, maxBytes: number): Promise<string | undefined> => {
    const buf = await reader.readBlob(oid, maxBytes);
    if (!buf) return undefined;
    try {
      return utf8Strict.decode(buf);
    } catch {
      return undefined;
    }
  };

  const hashIfPresent = async (
    path: string,
    category: InputCategory,
  ): Promise<{ readonly entry: CommitFileEntry; readonly text?: string } | undefined> => {
    const entry = await reader.lookup(path);
    if (!entry || entry.mode === "40000") return undefined;
    const res = await resolveAndRecordEntry(path, entry.mode, entry.oid, category);
    if (!res.ok) return undefined;
    return { entry: { path, mode: entry.mode, oid: entry.oid } };
  };

  const includeSiblingMeta = async (path: string, category: InputCategory): Promise<void> => {
    await hashIfPresent(`${path}.meta`, category);
  };

  /** Walks ancestor directories from `filePath` up to repo root collecting language manifests. */
  const collectAncestorManifests = async (
    filePath: string,
    lang: ResolvedLanguage,
    enqueueFile: (path: string, depth: number, category: InputCategory) => void,
    depth: number,
  ): Promise<void> => {
    const dir = NodePath.posix.dirname(filePath);
    const dirs: string[] = [];
    let cur = dir === "." ? "" : dir;
    while (true) {
      dirs.push(cur);
      if (!cur) break;
      const parent = NodePath.posix.dirname(cur);
      cur = parent === "." ? "" : parent;
    }
    for (const d of dirs) {
      const cacheKey = `${lang}:${d}`;
      if (visitedAncestorConfigs.has(cacheKey)) continue;
      visitedAncestorConfigs.add(cacheKey);
      const join = (name: string) => (d ? `${d}/${name}` : name);
      if (lang === "dart") {
        for (const name of ["pubspec.yaml", "pubspec.lock", "analysis_options.yaml"]) {
          await hashIfPresent(join(name), "config");
        }
      } else if (lang === "ts") {
        for (const name of [
          "package.json",
          "tsconfig.json",
          "jsconfig.json",
          "pnpm-workspace.yaml",
          "pnpm-lock.yaml",
          "package-lock.json",
          "yarn.lock",
          "bun.lock",
          "vitest.config.ts",
          "vitest.config.mts",
          "vitest.config.js",
          "vite.config.ts",
          "vite.config.mts",
          "vite.config.js",
        ]) {
          await hashIfPresent(join(name), "config");
        }
      } else if (lang === "python") {
        for (const name of [
          "pyproject.toml",
          "pytest.ini",
          "setup.cfg",
          "setup.py",
          "tox.ini",
          "requirements.txt",
        ]) {
          await hashIfPresent(join(name), "config");
        }
        // Python imports execute ancestor `__init__.py`, and pytest loads ancestor `conftest.py`.
        for (const pyAuto of ["__init__.py", "conftest.py"]) {
          const p = join(pyAuto);
          const found = await reader.lookup(p);
          if (found && found.mode !== "40000") {
            enqueueFile(p, depth + 1, pyAuto === "conftest.py" ? "test" : "production");
          }
        }
      } else if (lang === "c" || lang === "csharp" || lang === "shadergraph") {
        for (const name of ["package.json", "CMakeLists.txt"]) {
          await hashIfPresent(join(name), "config");
        }
        if (d === "") {
          await hashIfPresent("Packages/manifest.json", "config");
          await hashIfPresent("Packages/packages-lock.json", "config");
        }
      }
    }
  };

  /** Lazily builds Dart package name -> packageDir map from `pubspec.yaml` files. */
  const ensureDartPackages = async (fromDir: string): Promise<ReadonlyMap<string, string>> => {
    if (!dartPackages) {
      dartPackages = new Map();
      const indexPubspecDir = async (dir: string) => {
        const pubspecPath = dir ? `${dir}/pubspec.yaml` : "pubspec.yaml";
        const entry = await reader.lookup(pubspecPath);
        if (!entry || entry.mode === "40000") return;
        recordBlob(pubspecPath, entry.mode, entry.oid, "config");
        const text = await readTextBlob(entry.oid, MAX_MANIFEST_READ_BYTES);
        if (!text) return;
        const parsed = parsePubspecNameAndDeps(text);
        if (parsed.name) dartPackages!.set(parsed.name, dir);
        for (const ws of parsed.workspaceDirs) {
          const wsDir = resolveRepoRelative(ws, dir || undefined);
          if (wsDir && ![...dartPackages!.values()].includes(wsDir)) {
            await indexPubspecDir(wsDir);
          }
        }
        for (const dep of parsed.pathDeps) {
          const depDir = resolveRepoRelative(dep, dir || undefined);
          if (depDir && ![...dartPackages!.values()].includes(depDir)) {
            await indexPubspecDir(depDir);
          }
        }
      };
      await indexPubspecDir("");
      // Scan 1-level `packages/*` and `apps/*` sibling packages if present.
      for (const container of ["packages", "apps"]) {
        const entries = await reader.listDirectory(container);
        for (const entry of entries ?? []) {
          if (entry.mode === "40000") {
            await indexPubspecDir(`${container}/${entry.name}`);
          }
        }
      }
    }
    // Also index pubspec along `fromDir`'s ancestors in case it lives in a nested subfolder.
    let cur = fromDir === "." ? "" : fromDir;
    while (cur) {
      const pubspecPath = `${cur}/pubspec.yaml`;
      const entry = await reader.lookup(pubspecPath);
      if (entry && entry.mode !== "40000") {
        recordBlob(pubspecPath, entry.mode, entry.oid, "config");
        const text = await readTextBlob(entry.oid, MAX_MANIFEST_READ_BYTES);
        if (text) {
          const parsed = parsePubspecNameAndDeps(text);
          if (parsed.name && !dartPackages.has(parsed.name)) {
            dartPackages.set(parsed.name, cur);
          }
          for (const dep of parsed.pathDeps) {
            const depDir = resolveRepoRelative(dep, cur);
            if (depDir) {
              const depPub = await reader.lookup(`${depDir}/pubspec.yaml`);
              if (depPub && depPub.mode !== "40000") {
                const depText = await readTextBlob(depPub.oid, MAX_MANIFEST_READ_BYTES);
                const depParsed = depText ? parsePubspecNameAndDeps(depText) : undefined;
                if (depParsed?.name) dartPackages.set(depParsed.name, depDir);
              }
            }
          }
        }
      }
      const parent = NodePath.posix.dirname(cur);
      cur = parent === "." ? "" : parent;
    }
    return dartPackages;
  };

  /** Lazily loads `tsconfig.json` `baseUrl` and `paths` (following `extends` inside the repo). */
  const loadTsConfigForDir = async (dir: string): Promise<TsConfigPaths | null> => {
    const key = dir === "." ? "" : dir;
    if (tsConfigCache.has(key)) return tsConfigCache.get(key) ?? null;

    const loadFile = async (
      configPath: string,
      depth: number,
    ): Promise<{
      readonly baseDir: string;
      readonly baseUrl?: string;
      readonly paths: Array<readonly [string, ReadonlyArray<string>]>;
    } | null> => {
      if (depth > 8) return null;
      const entry = await reader.lookup(configPath);
      if (!entry || entry.mode === "40000") return null;
      recordBlob(configPath, entry.mode, entry.oid, "config");
      const text = await readTextBlob(entry.oid, MAX_MANIFEST_READ_BYTES);
      if (!text) return null;
      let parsed: Record<string, unknown>;
      try {
        const raw = parseJsonc(text);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
        parsed = raw as Record<string, unknown>;
      } catch {
        return null;
      }
      const cfgDir = NodePath.posix.dirname(configPath);
      const baseDir = cfgDir === "." ? "" : cfgDir;
      let inherited: {
        readonly baseDir: string;
        readonly baseUrl?: string;
        readonly paths: Array<readonly [string, ReadonlyArray<string>]>;
      } | null = null;
      if (typeof parsed.extends === "string") {
        const rawExt = parsed.extends.endsWith(".json") ? parsed.extends : `${parsed.extends}.json`;
        const extPath = resolveRepoRelative(rawExt, baseDir || undefined);
        if (extPath) inherited = await loadFile(extPath, depth + 1);
      }
      const compilerOptions =
        parsed.compilerOptions &&
        typeof parsed.compilerOptions === "object" &&
        !Array.isArray(parsed.compilerOptions)
          ? (parsed.compilerOptions as Record<string, unknown>)
          : undefined;
      const ownBaseUrl =
        typeof compilerOptions?.baseUrl === "string"
          ? normalizePosix(compilerOptions.baseUrl)
          : undefined;
      const ownPaths: Array<readonly [string, ReadonlyArray<string>]> = [];
      if (
        compilerOptions?.paths &&
        typeof compilerOptions.paths === "object" &&
        !Array.isArray(compilerOptions.paths)
      ) {
        for (const [pattern, targets] of Object.entries(
          compilerOptions.paths as Record<string, unknown>,
        )) {
          if (Array.isArray(targets)) {
            ownPaths.push([
              pattern,
              targets.filter((t): t is string => typeof t === "string").map(normalizePosix),
            ]);
          }
        }
      }
      const resolvedBaseUrl = ownBaseUrl ?? inherited?.baseUrl;
      return {
        baseDir:
          ownPaths.length > 0 || ownBaseUrl !== undefined
            ? baseDir
            : (inherited?.baseDir ?? baseDir),
        ...(resolvedBaseUrl !== undefined ? { baseUrl: resolvedBaseUrl } : {}),
        paths: ownPaths.length > 0 ? ownPaths : (inherited?.paths ?? []),
      };
    };

    let cur = key;
    while (true) {
      const cfgPath = cur ? `${cur}/tsconfig.json` : "tsconfig.json";
      const loaded = await loadFile(cfgPath, 0);
      if (loaded) {
        tsConfigCache.set(key, loaded);
        return loaded;
      }
      if (!cur) break;
      const parent = NodePath.posix.dirname(cur);
      cur = parent === "." ? "" : parent;
    }
    tsConfigCache.set(key, null);
    return null;
  };

  /** Lazily indexes workspace JS/TS packages from `package.json`, `pnpm-workspace.yaml`, `packages/*`, `apps/*`. */
  const ensureTsWorkspacePackages = async (): Promise<ReadonlyMap<string, WorkspacePackage>> => {
    if (tsWorkspacePackages) return tsWorkspacePackages;
    tsWorkspacePackages = new Map();
    const candidateDirs = new Set<string>([""]);
    const expandWorkspacePattern = async (pat: string) => {
      const norm = normalizePosix(pat).replace(/^\.\//u, "");
      if (!norm || norm.startsWith("!")) return;
      if (norm.endsWith("/*")) {
        const parent = norm.slice(0, -2);
        const children = await reader.listDirectory(parent);
        for (const child of children ?? []) {
          if (child.mode === "40000") candidateDirs.add(`${parent}/${child.name}`);
        }
      } else if (!hasGlobChars(norm)) {
        candidateDirs.add(norm);
      }
    };
    const rootPkgEntry = await reader.lookup("package.json");
    if (rootPkgEntry && rootPkgEntry.mode !== "40000") {
      const text = await readTextBlob(rootPkgEntry.oid, MAX_MANIFEST_READ_BYTES);
      if (text) {
        let patterns: ReadonlyArray<unknown> = [];
        try {
          const parsed = JSON.parse(text) as { workspaces?: unknown };
          patterns = Array.isArray(parsed.workspaces)
            ? parsed.workspaces
            : parsed.workspaces &&
                typeof parsed.workspaces === "object" &&
                Array.isArray((parsed.workspaces as { packages?: unknown }).packages)
              ? (parsed.workspaces as { packages: unknown[] }).packages
              : [];
        } catch {
          // Ignore invalid JSON here.
        }
        for (const pat of patterns) {
          if (typeof pat === "string") await expandWorkspacePattern(pat);
        }
      }
    }
    const pnpmWsEntry = await reader.lookup("pnpm-workspace.yaml");
    if (pnpmWsEntry && pnpmWsEntry.mode !== "40000") {
      const text = await readTextBlob(pnpmWsEntry.oid, MAX_MANIFEST_READ_BYTES);
      if (text) {
        let inPackages = false;
        for (const line of text.split(/\r?\n/u)) {
          if (/^packages:\s*$/u.test(line)) {
            inPackages = true;
            continue;
          }
          if (inPackages) {
            if (/^\S/u.test(line)) {
              inPackages = false;
            } else {
              const item = /^\s*-\s*['"]?([^'"#\s]+)['"]?/u.exec(line)?.[1];
              if (item) await expandWorkspacePattern(item);
            }
          }
        }
      }
    }
    for (const container of ["packages", "apps"]) {
      const children = await reader.listDirectory(container);
      for (const child of children ?? []) {
        if (child.mode === "40000") candidateDirs.add(`${container}/${child.name}`);
      }
    }
    for (const dir of candidateDirs) {
      const manifestPath = dir ? `${dir}/package.json` : "package.json";
      const entry = await reader.lookup(manifestPath);
      if (!entry || entry.mode === "40000") continue;
      const text = await readTextBlob(entry.oid, MAX_MANIFEST_READ_BYTES);
      if (!text) continue;
      try {
        const parsed = JSON.parse(text) as {
          name?: unknown;
          main?: unknown;
          module?: unknown;
          exports?: unknown;
        };
        if (typeof parsed.name === "string" && parsed.name.length > 0) {
          tsWorkspacePackages.set(parsed.name, {
            name: parsed.name,
            dir,
            manifestPath,
            ...(typeof parsed.main === "string" ? { main: parsed.main } : {}),
            ...(typeof parsed.module === "string" ? { module: parsed.module } : {}),
            ...(parsed.exports !== undefined ? { exports: parsed.exports } : {}),
          });
        }
      } catch {
        // Ignore malformed non-target manifests.
      }
    }
    return tsWorkspacePackages;
  };

  /** Resolves a candidate TS/JS base path with extension and index rules. */
  const resolveTsPath = async (candidateBase: string): Promise<string | undefined> => {
    const tryFile = async (p: string) => {
      if (repoPathProblem(p) !== undefined) return undefined;
      const entry = await reader.lookup(p);
      return entry && entry.mode !== "40000" ? p : undefined;
    };
    const exact = await tryFile(candidateBase);
    if (exact) return exact;
    // Map `.js` -> `.ts`/`.tsx`, `.mjs` -> `.mts`, `.cjs` -> `.cts` (TS NodeNext / bundler style)
    const ext = NodePath.posix.extname(candidateBase).toLowerCase();
    const stem = ext ? candidateBase.slice(0, -ext.length) : candidateBase;
    if (ext === ".js") {
      for (const alt of [".ts", ".tsx", ".d.ts"]) {
        const found = await tryFile(`${stem}${alt}`);
        if (found) return found;
      }
    } else if (ext === ".jsx") {
      for (const alt of [".tsx", ".ts"]) {
        const found = await tryFile(`${stem}${alt}`);
        if (found) return found;
      }
    } else if (ext === ".mjs") {
      const found = await tryFile(`${stem}.mts`);
      if (found) return found;
    } else if (ext === ".cjs") {
      const found = await tryFile(`${stem}.cts`);
      if (found) return found;
    }
    for (const suffix of [
      ".ts",
      ".tsx",
      ".mts",
      ".cts",
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
      ".json",
      ".d.ts",
    ]) {
      const found = await tryFile(`${candidateBase}${suffix}`);
      if (found) return found;
    }
    for (const indexFile of [
      "index.ts",
      "index.tsx",
      "index.mts",
      "index.js",
      "index.jsx",
      "index.mjs",
      "index.cjs",
      "index.d.ts",
    ]) {
      const found = await tryFile(`${candidateBase}/${indexFile}`);
      if (found) return found;
    }
    return undefined;
  };

  /** Lazily builds Unity `.asmdef`, `.asmref`, `.meta` GUID, and `Shader "Name"` indices. */
  const ensureUnityIndices = async (): Promise<UnityIndices | undefined> => {
    if (unityIndices) return unityIndices;
    // Walk Unity roots if present (`Packages`, `Assets`), otherwise whole tree (bounded).
    const rootsToScan: string[] = [];
    for (const candidate of ["Packages", "Assets"]) {
      const found = await reader.lookup(candidate);
      if (found && found.mode === "40000") rootsToScan.push(candidate);
    }
    if (rootsToScan.length === 0) rootsToScan.push("");

    const allFiles: CommitFileEntry[] = [];
    for (const rootDir of rootsToScan) {
      const walked = await reader.walkSubtree(rootDir, {
        maxFiles: limits.maxFallbackFiles,
        maxDepth: limits.maxDepth,
      });
      if (!walked.ok) return undefined;
      allFiles.push(...walked.files);
    }

    const asmdefByName = new Map<string, string>();
    const asmdefByGuid = new Map<string, string>();
    const asmdefByDir = new Map<string, string>();
    const asmrefByDir = new Map<string, string>();
    const guidToAsset = new Map<string, string>();
    const shaderNameToPath = new Map<string, string>();

    const asmdefFiles: CommitFileEntry[] = [];
    const asmrefFiles: CommitFileEntry[] = [];
    const metaFiles: CommitFileEntry[] = [];
    const shaderFiles: CommitFileEntry[] = [];

    for (const file of allFiles) {
      const lower = file.path.toLowerCase();
      if (lower.endsWith(".asmdef")) asmdefFiles.push(file);
      else if (lower.endsWith(".asmref")) asmrefFiles.push(file);
      else if (
        lower.endsWith(".asmdef.meta") ||
        lower.endsWith(".hlsl.meta") ||
        lower.endsWith(".cginc.meta") ||
        lower.endsWith(".shadersubgraph.meta") ||
        lower.endsWith(".shadergraph.meta") ||
        lower.endsWith(".shader.meta")
      ) {
        metaFiles.push(file);
      } else if (lower.endsWith(".shader")) {
        shaderFiles.push(file);
      }
    }

    const readGuidFromMeta = (text: string) =>
      /^guid:\s*([0-9a-fA-F]{32})\b/mu.exec(text)?.[1]?.toLowerCase();

    for (const meta of metaFiles) {
      const text = await readTextBlob(meta.oid, MAX_META_READ_BYTES);
      if (!text) continue;
      const guid = readGuidFromMeta(text);
      if (!guid) continue;
      const assetPath = meta.path.slice(0, -".meta".length);
      guidToAsset.set(guid, assetPath);
      if (assetPath.toLowerCase().endsWith(".asmdef")) {
        asmdefByGuid.set(guid, assetPath);
      }
    }

    for (const asmdef of asmdefFiles) {
      const dir = NodePath.posix.dirname(asmdef.path);
      asmdefByDir.set(dir === "." ? "" : dir, asmdef.path);
      const text = await readTextBlob(asmdef.oid, MAX_MANIFEST_READ_BYTES);
      if (!text) continue;
      try {
        const parsed = JSON.parse(text) as { name?: unknown };
        if (typeof parsed.name === "string" && parsed.name.length > 0) {
          asmdefByName.set(parsed.name, asmdef.path);
        }
      } catch {
        // Malformed asmdef will fail closed when explicitly visited.
      }
    }

    const asmrefsByTargetAsmdef = new Map<
      string,
      Array<{ readonly dir: string; readonly path: string }>
    >();
    for (const asmref of asmrefFiles) {
      const dir = NodePath.posix.dirname(asmref.path);
      const normDir = dir === "." ? "" : dir;
      asmrefByDir.set(normDir, asmref.path);
      const text = await readTextBlob(asmref.oid, MAX_MANIFEST_READ_BYTES);
      if (!text) continue;
      try {
        const parsed = JSON.parse(text) as { reference?: unknown };
        const refName = typeof parsed.reference === "string" ? parsed.reference : "";
        const target = refName.toUpperCase().startsWith("GUID:")
          ? asmdefByGuid.get(refName.slice(5).trim().toLowerCase())
          : asmdefByName.get(refName);
        if (target) {
          const list = asmrefsByTargetAsmdef.get(target) ?? [];
          list.push({ dir: normDir, path: asmref.path });
          asmrefsByTargetAsmdef.set(target, list);
        }
      } catch {
        // Malformed asmref fails closed when visited directly.
      }
    }

    for (const shader of shaderFiles) {
      const text = await readTextBlob(shader.oid, MAX_MANIFEST_READ_BYTES);
      if (!text) continue;
      const name = /\bShader\s+"([^"]+)"/u.exec(text)?.[1];
      if (name) shaderNameToPath.set(name, shader.path);
    }

    unityIndices = {
      asmdefByName,
      asmdefByGuid,
      asmdefByDir,
      asmrefByDir,
      asmrefsByTargetAsmdef,
      guidToAsset,
      shaderNameToPath,
    };
    return unityIndices;
  };

  /** Expands a Unity `.asmdef` assembly root and recursively follows its references. */
  const expandAsmdef = async (
    asmdefPath: string,
    depth: number,
    category: InputCategory,
    indices: UnityIndices,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> => {
    if (visitedAsmdefs.has(asmdefPath)) return { ok: true };
    if (depth > limits.maxDepth) return { ok: false, reason: "asmdef reference depth exceeded" };
    visitedAsmdefs.add(asmdefPath);

    const entry = await reader.lookup(asmdefPath);
    if (!entry || entry.mode === "40000") {
      return { ok: false, reason: `missing asmdef: ${asmdefPath}` };
    }
    recordBlob(asmdefPath, entry.mode, entry.oid, "config");
    await includeSiblingMeta(asmdefPath, "config");
    await collectAncestorManifests(asmdefPath, "csharp", () => {}, depth);

    const text = await readTextBlob(entry.oid, MAX_MANIFEST_READ_BYTES);
    if (!text) return { ok: false, reason: `unreadable asmdef: ${asmdefPath}` };
    let parsed: { readonly references?: unknown };
    try {
      parsed = JSON.parse(text) as { readonly references?: unknown };
    } catch {
      return { ok: false, reason: `invalid asmdef JSON: ${asmdefPath}` };
    }

    // Walk all `.cs` and `.cs.meta` files belonging to this asmdef's directory
    // plus any external `.asmref` folders referencing this assembly
    // (stopping at nested subdirectories that declare their own `.asmdef` / `.asmref`).
    const asmDir = NodePath.posix.dirname(asmdefPath);
    const rootDir = asmDir === "." ? "" : asmDir;
    const dirQueue: string[] = [rootDir];
    for (const refFolder of indices.asmrefsByTargetAsmdef.get(asmdefPath) ?? []) {
      await hashIfPresent(refFolder.path, "config");
      await includeSiblingMeta(refFolder.path, "config");
      dirQueue.push(refFolder.dir);
    }
    while (dirQueue.length > 0) {
      const curDir = dirQueue.shift()!;
      const entries = await reader.listDirectory(curDir);
      if (!entries) continue;
      for (const child of entries) {
        const childPath = curDir ? `${curDir}/${child.name}` : child.name;
        if (child.mode === "40000") {
          if (indices.asmdefByDir.has(childPath) || indices.asmrefByDir.has(childPath)) {
            continue;
          }
          dirQueue.push(childPath);
          continue;
        }
        const lower = child.name.toLowerCase();
        if (lower.endsWith(".cs") || lower.endsWith(".cs.meta")) {
          const res = await resolveAndRecordEntry(childPath, child.mode, child.oid, category);
          if (!res.ok) return { ok: false, reason: `unresolvable symlink in ${childPath}` };
          if (blobEntries.size > limits.maxTracedFiles) {
            return { ok: false, reason: "traced file cap exceeded in asmdef" };
          }
        }
      }
    }

    // Follow references by assembly name OR `GUID:<32-hex>`.
    if (Array.isArray(parsed.references)) {
      for (const ref of parsed.references) {
        if (typeof ref !== "string" || ref.length === 0) continue;
        let targetAsmdef: string | undefined;
        if (ref.toUpperCase().startsWith("GUID:")) {
          const guid = ref.slice(5).trim().toLowerCase();
          targetAsmdef = indices.asmdefByGuid.get(guid);
        } else {
          targetAsmdef = indices.asmdefByName.get(ref);
        }
        if (targetAsmdef) {
          const sub = await expandAsmdef(
            targetAsmdef,
            depth + 1,
            isTestLikePath(targetAsmdef) ? "test" : "production",
            indices,
          );
          if (!sub.ok) return sub;
        }
      }
    }
    return { ok: true };
  };

  /** Expands a `.csproj` file's `<Compile Include>` globs and `<ProjectReference>`s. */
  const expandCsproj = async (
    csprojPath: string,
    depth: number,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> => {
    if (visitedCsprojs.has(csprojPath)) return { ok: true };
    if (depth > limits.maxDepth) return { ok: false, reason: "csproj depth exceeded" };
    visitedCsprojs.add(csprojPath);

    const entry = await reader.lookup(csprojPath);
    if (!entry || entry.mode === "40000") {
      return { ok: false, reason: `missing csproj: ${csprojPath}` };
    }
    recordBlob(csprojPath, entry.mode, entry.oid, "config");
    const text = await readTextBlob(entry.oid, MAX_MANIFEST_READ_BYTES);
    if (!text) return { ok: false, reason: `unreadable csproj: ${csprojPath}` };

    // Fail closed on custom MSBuild <Import> elements that could inject opaque items.
    if (/<Import\b/iu.test(text)) {
      return { ok: false, reason: `unsupported MSBuild <Import> in ${csprojPath}` };
    }

    const projDir = NodePath.posix.dirname(csprojPath);
    // Relative to `projDir`, so `resolveRepoRelative(expanded, projDir)` resolves
    // both `$(MSBuildProjectDirectory)/../../...` and bare `../...` consistently.
    const props = new Map<string, string>([["MSBuildProjectDirectory", "."]]);
    for (const groupMatch of text.matchAll(
      /<PropertyGroup\b[^>]*>([\s\S]*?)<\/PropertyGroup>/giu,
    )) {
      for (const propMatch of groupMatch[1]!.matchAll(
        /<([A-Za-z_][A-Za-z0-9_]*)\s*>([^<]*)<\/\1>/gu,
      )) {
        props.set(propMatch[1]!, propMatch[2]!.trim());
      }
    }

    const expandProps = (raw: string): string | undefined => {
      let current = normalizePosix(raw);
      for (let pass = 0; pass < 8; pass += 1) {
        let changed = false;
        let unknown = false;
        current = current.replace(/\$\(([A-Za-z_][A-Za-z0-9_]*)\)/gu, (_m, name: string) => {
          const val = props.get(name);
          if (val === undefined) {
            unknown = true;
            return "";
          }
          changed = true;
          return val;
        });
        if (unknown) return undefined;
        if (!changed) break;
      }
      return /\$\(/u.test(current) ? undefined : normalizePosix(current);
    };

    // Implicit default compile items unless disabled.
    const defaultCompileOff =
      (props.get("EnableDefaultCompileItems") ?? "").toLowerCase() === "false" ||
      (props.get("EnableDefaultItems") ?? "").toLowerCase() === "false";
    if (!defaultCompileOff) {
      const walked = await reader.walkSubtree(projDir === "." ? "" : projDir, {
        maxFiles: limits.maxTracedFiles,
        maxDepth: limits.maxDepth,
      });
      if (!walked.ok) return { ok: false, reason: walked.reason };
      for (const file of walked.files) {
        if (file.path.toLowerCase().endsWith(".cs")) {
          recordBlob(
            file.path,
            file.mode,
            file.oid,
            isTestLikePath(file.path) ? "test" : "production",
          );
        }
      }
    }

    // Explicit `<Compile Include="..." />`
    for (const match of text.matchAll(/<Compile\b[^>]*\bInclude="([^"]+)"/giu)) {
      for (const item of match[1]!
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)) {
        const expanded = expandProps(item);
        if (!expanded)
          return { ok: false, reason: `unresolvable MSBuild property in ${csprojPath}` };
        const globStar = expanded.indexOf("*");
        if (globStar >= 0) {
          const prefixRaw = expanded.slice(0, globStar).replace(/\/+$/u, "");
          const suffix = expanded.slice(globStar);
          const dir = resolveRepoRelative(prefixRaw, projDir === "." ? undefined : projDir);
          if (!dir) return { ok: false, reason: `unresolvable csproj glob root: ${expanded}` };
          const dirEntry = await reader.lookup(dir);
          if (!dirEntry || dirEntry.mode !== "40000") {
            return { ok: false, reason: `missing csproj glob directory: ${dir}` };
          }
          const walked = await reader.walkSubtree(dir, {
            maxFiles: limits.maxTracedFiles,
            maxDepth: limits.maxDepth,
          });
          if (!walked.ok) return { ok: false, reason: walked.reason };
          const extFilter = suffix.endsWith(".cs") ? ".cs" : undefined;
          for (const file of walked.files) {
            if (!extFilter || file.path.toLowerCase().endsWith(extFilter)) {
              recordBlob(
                file.path,
                file.mode,
                file.oid,
                isTestLikePath(file.path) ? "test" : "production",
              );
              if (blobEntries.size > limits.maxTracedFiles) {
                return { ok: false, reason: "traced file cap exceeded in csproj" };
              }
            }
          }
        } else {
          const resolved = resolveRepoRelative(expanded, projDir === "." ? undefined : projDir);
          if (!resolved)
            return { ok: false, reason: `unresolvable csproj Compile path: ${expanded}` };
          const fileEntry = await reader.lookup(resolved);
          if (!fileEntry || fileEntry.mode === "40000") {
            return { ok: false, reason: `missing csproj Compile file: ${resolved}` };
          }
          recordBlob(
            resolved,
            fileEntry.mode,
            fileEntry.oid,
            isTestLikePath(resolved) ? "test" : "production",
          );
        }
      }
    }

    // `<ProjectReference Include="..." />`
    for (const match of text.matchAll(/<ProjectReference\b[^>]*\bInclude="([^"]+)"/giu)) {
      const expanded = expandProps(match[1]!);
      if (!expanded) return { ok: false, reason: `unresolvable ProjectReference in ${csprojPath}` };
      const refPath = resolveRepoRelative(expanded, projDir === "." ? undefined : projDir);
      if (!refPath) return { ok: false, reason: `invalid ProjectReference path: ${expanded}` };
      const sub = await expandCsproj(refPath, depth + 1);
      if (!sub.ok) return sub;
    }

    return { ok: true };
  };

  // Step 2: Transitive dependency BFS over verified git blobs.
  const visitedFiles = new Set<string>();
  let totalParsedBytes = 0;

  const enqueueFile = (path: string, depth: number, category: InputCategory) => {
    const existing = blobEntries.get(path);
    if (existing) {
      existing.category = mergeCategory(existing.category, category);
    }
    if (visitedFiles.has(path)) return;
    queue.push({ path, depth, category });
  };

  while (queue.length > 0) {
    const item = queue.shift()!;
    if (visitedFiles.has(item.path)) {
      const existing = blobEntries.get(item.path);
      if (existing) existing.category = mergeCategory(existing.category, item.category);
      continue;
    }
    if (item.depth > limits.maxDepth) {
      return fallback(`dependency graph depth exceeded (${limits.maxDepth})`);
    }
    if (visitedFiles.size >= limits.maxTracedFiles) {
      return fallback(`dependency graph file cap exceeded (${limits.maxTracedFiles})`);
    }
    visitedFiles.add(item.path);

    const treeEntry = await reader.lookup(item.path);
    if (!treeEntry || treeEntry.mode === "40000") {
      return fallback(`missing traced file: ${item.path}`);
    }
    const resolvedEntry = await resolveAndRecordEntry(
      item.path,
      treeEntry.mode,
      treeEntry.oid,
      item.category,
    );
    if (!resolvedEntry.ok || !resolvedEntry.resolvedOid) {
      return fallback(`unresolvable symlink: ${item.path}`);
    }
    if (blobEntries.size > limits.maxTracedFiles) {
      return fallback(`traced file cap exceeded (${limits.maxTracedFiles})`);
    }

    const lang = languageOf(item.path);
    if (!lang) continue;

    await collectAncestorManifests(item.path, lang, enqueueFile, item.depth);

    if (lang === "csproj") {
      const expanded = await expandCsproj(item.path, item.depth);
      if (!expanded.ok) return fallback(expanded.reason);
      continue;
    }

    if (lang === "csharp") {
      const indices = await ensureUnityIndices();
      if (!indices) return fallback("could not index Unity assemblies");
      const lower = item.path.toLowerCase();
      if (lower.endsWith(".asmdef")) {
        const expanded = await expandAsmdef(item.path, item.depth, item.category, indices);
        if (!expanded.ok) return fallback(expanded.reason);
        continue;
      }
      if (lower.endsWith(".asmref")) {
        const refText = await readTextBlob(resolvedEntry.resolvedOid, MAX_MANIFEST_READ_BYTES);
        if (!refText) return fallback(`unreadable asmref: ${item.path}`);
        let refName: string | undefined;
        try {
          const parsed = JSON.parse(refText) as { reference?: unknown };
          refName = typeof parsed.reference === "string" ? parsed.reference : undefined;
        } catch {
          return fallback(`invalid asmref JSON: ${item.path}`);
        }
        const target = refName
          ? refName.toUpperCase().startsWith("GUID:")
            ? indices.asmdefByGuid.get(refName.slice(5).trim().toLowerCase())
            : indices.asmdefByName.get(refName)
          : undefined;
        if (!target) return fallback(`unresolved asmref target: ${item.path}`);
        const expanded = await expandAsmdef(target, item.depth + 1, item.category, indices);
        if (!expanded.ok) return fallback(expanded.reason);
        continue;
      }
      // `.cs` file: find nearest ancestor `.asmdef` or `.asmref`.
      await includeSiblingMeta(item.path, item.category);
      let cur = NodePath.posix.dirname(item.path);
      if (cur === ".") cur = "";
      let ownerAsmdef: string | undefined;
      while (true) {
        const direct = indices.asmdefByDir.get(cur);
        if (direct) {
          ownerAsmdef = direct;
          break;
        }
        const asmrefPath = indices.asmrefByDir.get(cur);
        if (asmrefPath) {
          const asmrefEntry = await reader.lookup(asmrefPath);
          const refText = asmrefEntry
            ? await readTextBlob(asmrefEntry.oid, MAX_MANIFEST_READ_BYTES)
            : undefined;
          if (!refText) return fallback(`unreadable asmref: ${asmrefPath}`);
          try {
            const parsed = JSON.parse(refText) as { reference?: unknown };
            const refName = typeof parsed.reference === "string" ? parsed.reference : "";
            ownerAsmdef = refName.toUpperCase().startsWith("GUID:")
              ? indices.asmdefByGuid.get(refName.slice(5).trim().toLowerCase())
              : indices.asmdefByName.get(refName);
          } catch {
            return fallback(`invalid asmref JSON: ${asmrefPath}`);
          }
          break;
        }
        if (!cur) break;
        const parent = NodePath.posix.dirname(cur);
        cur = parent === "." ? "" : parent;
      }
      if (!ownerAsmdef) {
        return fallback(`C# file has no owning .asmdef (default Assembly-CSharp): ${item.path}`);
      }
      const expanded = await expandAsmdef(ownerAsmdef, item.depth + 1, item.category, indices);
      if (!expanded.ok) return fallback(expanded.reason);
      continue;
    }

    // Read source blob for static import/include parsing.
    const rawBlob = await reader.readBlob(resolvedEntry.resolvedOid, limits.maxSingleFileBytes);
    if (!rawBlob) {
      return fallback(`source file exceeds size limit or unreadable: ${item.path}`);
    }
    totalParsedBytes += rawBlob.length;
    if (totalParsedBytes > limits.maxParsedBytes) {
      return fallback(`total parsed byte cap exceeded (${limits.maxParsedBytes})`);
    }
    let sourceText: string;
    try {
      sourceText = utf8Strict.decode(rawBlob);
    } catch {
      return fallback(`source file is not valid UTF-8: ${item.path}`);
    }

    const currentDir = NodePath.posix.dirname(item.path);
    const baseDir = currentDir === "." ? undefined : currentDir;
    const depCategory = (depPath: string): InputCategory =>
      isConfigFile(depPath) ? "config" : isTestLikePath(depPath) ? "test" : "production";

    if (lang === "dart") {
      const parsed = extractDartUris(sourceText);
      if (!parsed.ok) return fallback(`${parsed.reason} in ${item.path}`);
      const pkgs = await ensureDartPackages(currentDir);
      for (const uri of parsed.uris) {
        if (uri.startsWith("dart:")) continue;
        if (uri.startsWith("package:")) {
          const slash = uri.indexOf("/");
          if (slash < 0) return fallback(`malformed Dart package URI: ${uri}`);
          const pkgName = uri.slice("package:".length, slash);
          const relInsideLib = uri.slice(slash + 1);
          const pkgDir = pkgs.get(pkgName);
          if (pkgDir === undefined) continue; // External pub package (covered by pubspec.lock).
          const resolved = resolveRepoRelative(`lib/${relInsideLib}`, pkgDir || undefined);
          if (!resolved) return fallback(`invalid Dart package path: ${uri}`);
          const found = await reader.lookup(resolved);
          if (!found || found.mode === "40000") {
            return fallback(`unresolved Dart workspace package import: ${uri}`);
          }
          enqueueFile(resolved, item.depth + 1, depCategory(resolved));
          continue;
        }
        const resolved = resolveRepoRelative(uri, baseDir);
        if (!resolved) return fallback(`invalid Dart relative import: ${uri}`);
        const found = await reader.lookup(resolved);
        if (!found || found.mode === "40000") {
          return fallback(`unresolved Dart relative import: ${uri} from ${item.path}`);
        }
        enqueueFile(resolved, item.depth + 1, depCategory(resolved));
      }
      continue;
    }

    if (lang === "ts") {
      const parsed = tsSpecifiersOnce(reader, resolvedEntry.resolvedOid, sourceText);
      if (!parsed.ok) return fallback(`${parsed.reason} in ${item.path}`);
      const tsConfig = await loadTsConfigForDir(currentDir);
      const workspacePkgs = await ensureTsWorkspacePackages();
      for (const spec of parsed.specifiers) {
        if (spec.startsWith("node:") || spec.startsWith("bun:")) continue;
        if (spec.startsWith(".") || spec.startsWith("/")) {
          if (spec.startsWith("/")) return fallback(`absolute TS/JS import: ${spec}`);
          const candidate = resolveRepoRelative(spec, baseDir);
          if (!candidate) return fallback(`invalid TS/JS relative import: ${spec}`);
          const resolved = await resolveTsPath(candidate);
          if (!resolved) {
            return fallback(`unresolved TS/JS relative import: ${spec} from ${item.path}`);
          }
          enqueueFile(resolved, item.depth + 1, depCategory(resolved));
          continue;
        }
        // Check tsconfig `paths` aliases.
        let aliasMatched = false;
        if (tsConfig && tsConfig.paths.length > 0) {
          const aliasBase = tsConfig.baseUrl
            ? (resolveRepoRelative(tsConfig.baseUrl, tsConfig.baseDir || undefined) ??
              tsConfig.baseDir)
            : tsConfig.baseDir;
          for (const [pattern, targets] of tsConfig.paths) {
            const star = pattern.indexOf("*");
            let matchedWildcard: string | undefined;
            if (star < 0) {
              if (spec === pattern) matchedWildcard = "";
            } else {
              const prefix = pattern.slice(0, star);
              const suffix = pattern.slice(star + 1);
              if (spec.startsWith(prefix) && spec.endsWith(suffix)) {
                matchedWildcard = spec.slice(prefix.length, spec.length - suffix.length);
              }
            }
            if (matchedWildcard === undefined) continue;
            aliasMatched = true;
            let resolvedAlias: string | undefined;
            for (const target of targets) {
              const substituted = target.replaceAll("*", matchedWildcard);
              const candidate = resolveRepoRelative(substituted, aliasBase || undefined);
              if (candidate) {
                resolvedAlias = await resolveTsPath(candidate);
                if (resolvedAlias) break;
              }
            }
            if (!resolvedAlias) {
              return fallback(`unresolved tsconfig path alias '${spec}' from ${item.path}`);
            }
            enqueueFile(resolvedAlias, item.depth + 1, depCategory(resolvedAlias));
            break;
          }
        }
        if (aliasMatched) continue;

        // Check tsconfig `baseUrl` non-relative lookup.
        if (tsConfig?.baseUrl) {
          const urlBase = resolveRepoRelative(tsConfig.baseUrl, tsConfig.baseDir || undefined);
          const candidate = resolveRepoRelative(spec, urlBase);
          const resolved = candidate ? await resolveTsPath(candidate) : undefined;
          if (resolved) {
            enqueueFile(resolved, item.depth + 1, depCategory(resolved));
            continue;
          }
        }

        // Check workspace packages (`pkg` or `@scope/pkg` with optional `/subpath`).
        const specParts = spec.split("/");
        const pkgName = spec.startsWith("@")
          ? specParts.length >= 2
            ? `${specParts[0]}/${specParts[1]}`
            : spec
          : specParts[0]!;
        const pkg = workspacePkgs.get(pkgName);
        if (pkg) {
          await hashIfPresent(pkg.manifestPath, "config");
          const subpath = spec === pkgName ? "." : `./${spec.slice(pkgName.length + 1)}`;
          const candidates: string[] = [];
          if (pkg.exports !== undefined) {
            candidates.push(...resolvePackageExportTarget(pkg.exports, subpath));
          }
          if (subpath === ".") {
            if (pkg.module) candidates.push(pkg.module);
            if (pkg.main) candidates.push(pkg.main);
            candidates.push("src/index", "index");
          } else {
            const rel = subpath.slice(2);
            candidates.push(`src/${rel}`, rel);
          }
          let resolvedPkgFile: string | undefined;
          for (const rawTarget of candidates) {
            const target = resolveRepoRelative(rawTarget, pkg.dir || undefined);
            if (!target) continue;
            resolvedPkgFile = await resolveTsPath(target);
            if (resolvedPkgFile) break;
          }
          if (!resolvedPkgFile) {
            return fallback(`unresolved workspace package import '${spec}' from ${item.path}`);
          }
          enqueueFile(resolvedPkgFile, item.depth + 1, depCategory(resolvedPkgFile));
          continue;
        }
        // External npm package -> covered by package.json & lockfile.
      }
      continue;
    }

    if (lang === "c") {
      const ext = NodePath.posix.extname(item.path).toLowerCase();
      const isUnityShader = ext === ".shader";
      const isShaderLike =
        isUnityShader ||
        ext === ".hlsl" ||
        ext === ".hlsli" ||
        ext === ".cginc" ||
        ext === ".compute";
      if (isShaderLike) await includeSiblingMeta(item.path, item.category);
      const parsed = extractCShaderDeps(sourceText, isUnityShader);
      if (!parsed.ok) return fallback(`${parsed.reason} in ${item.path}`);

      for (const inc of parsed.includes) {
        const incNorm = normalizePosix(inc.path);
        const searchCandidates: string[] = [];
        if (inc.quoted) {
          const rel = resolveRepoRelative(incNorm, baseDir);
          if (rel) searchCandidates.push(rel);
        }
        const fromRoot = resolveRepoRelative(incNorm, undefined);
        if (fromRoot) searchCandidates.push(fromRoot);
        for (const incDir of extracted.includeDirs) {
          const fromInc = resolveRepoRelative(incNorm, incDir);
          if (fromInc) searchCandidates.push(fromInc);
        }
        // Common C/C++ project include roots when using `<...>` inside a repo.
        for (const common of ["include", "src"]) {
          const fromCommon = resolveRepoRelative(incNorm, common);
          if (fromCommon) searchCandidates.push(fromCommon);
        }

        let resolvedPath: string | undefined;
        for (const candidate of searchCandidates) {
          const found = await reader.lookup(candidate);
          if (found && found.mode !== "40000") {
            resolvedPath = candidate;
            break;
          }
        }
        if (resolvedPath) {
          enqueueFile(resolvedPath, item.depth + 1, depCategory(resolvedPath));
          continue;
        }
        // External headers:
        // - Angle-bracket `<...>` not found in repo (standard library / SDK headers), unless
        //   it explicitly names a repo-local `Assets/` path.
        // - Known Unity built-in `.cginc` or `Packages/com.unity.*` includes.
        const incLower = incNorm.toLowerCase();
        const isUnityBuiltIn =
          isShaderLike &&
          (UNITY_BUILTIN_INCLUDES.has(NodePath.posix.basename(incLower)) ||
            incLower.startsWith("packages/com.unity."));
        if (isUnityBuiltIn) continue;
        if (!inc.quoted && !incLower.startsWith("assets/") && !incLower.startsWith("packages/")) {
          continue;
        }
        return fallback(`unresolved #include '${inc.path}' in ${item.path}`);
      }

      if (parsed.shaderRefs.length > 0) {
        const indices = await ensureUnityIndices();
        if (!indices) return fallback("could not index Unity shaders");
        for (const shaderName of parsed.shaderRefs) {
          const target = indices.shaderNameToPath.get(shaderName);
          if (target) {
            enqueueFile(target, item.depth + 1, depCategory(target));
            continue;
          }
          const lowerName = shaderName.toLowerCase();
          if (
            UNITY_BUILTIN_FALLBACKS.some(
              (prefix) => lowerName === prefix || lowerName.startsWith(prefix),
            )
          ) {
            continue;
          }
          return fallback(`unresolved Unity shader reference '${shaderName}' in ${item.path}`);
        }
      }
      continue;
    }

    if (lang === "shadergraph") {
      await includeSiblingMeta(item.path, item.category);
      const guids = extractShaderGraphGuids(sourceText);
      if (guids.length > 0) {
        const indices = await ensureUnityIndices();
        if (!indices) return fallback("could not index Unity assets for shadergraph");
        for (const guid of guids) {
          const asset = indices.guidToAsset.get(guid);
          if (asset) {
            enqueueFile(asset, item.depth + 1, depCategory(asset));
          }
        }
      }
      continue;
    }

    if (lang === "python") {
      const parsed = extractPythonImports(sourceText);
      if (!parsed.ok) return fallback(`${parsed.reason} in ${item.path}`);
      const pyRoots = [...new Set([...(baseDir ? [baseDir] : []), ...extracted.pythonRoots])];

      for (const imp of parsed.imports) {
        if (imp.dots > 0) {
          // Relative import (`from . import x`, `from ..pkg import y`).
          let anchor = baseDir ?? "";
          let escaped = false;
          for (let up = 1; up < imp.dots; up += 1) {
            if (!anchor) {
              escaped = true;
              break;
            }
            const parent = NodePath.posix.dirname(anchor);
            anchor = parent === "." ? "" : parent;
          }
          if (escaped) return fallback(`relative Python import escapes repo in ${item.path}`);

          if (imp.module) {
            const modRel = imp.module.replaceAll(".", "/");
            const modBase = anchor ? `${anchor}/${modRel}` : modRel;
            let matchedAny = false;
            for (const candidate of [`${modBase}.py`, `${modBase}/__init__.py`]) {
              const found = await reader.lookup(candidate);
              if (found && found.mode !== "40000") {
                enqueueFile(candidate, item.depth + 1, depCategory(candidate));
                matchedAny = true;
                break;
              }
            }
            for (const name of imp.names) {
              if (name === "*") continue;
              for (const sub of [`${modBase}/${name}.py`, `${modBase}/${name}/__init__.py`]) {
                const found = await reader.lookup(sub);
                if (found && found.mode !== "40000") {
                  enqueueFile(sub, item.depth + 1, depCategory(sub));
                  matchedAny = true;
                  break;
                }
              }
            }
            if (!matchedAny) {
              return fallback(
                `unresolved relative Python import '.${".".repeat(imp.dots - 1)}${imp.module}' in ${item.path}`,
              );
            }
          } else {
            for (const name of imp.names) {
              if (name === "*") return fallback(`wildcard relative import in ${item.path}`);
              const targetBase = anchor ? `${anchor}/${name}` : name;
              let resolvedRel: string | undefined;
              for (const candidate of [`${targetBase}.py`, `${targetBase}/__init__.py`]) {
                const found = await reader.lookup(candidate);
                if (found && found.mode !== "40000") {
                  resolvedRel = candidate;
                  break;
                }
              }
              if (!resolvedRel) {
                return fallback(`unresolved relative Python import '${name}' in ${item.path}`);
              }
              enqueueFile(resolvedRel, item.depth + 1, depCategory(resolvedRel));
            }
          }
          continue;
        }

        // Absolute Python import: check repo roots; if absent, external/stdlib.
        const modPath = imp.module.replaceAll(".", "/");
        for (const rootDir of pyRoots) {
          const base = rootDir ? `${rootDir}/${modPath}` : modPath;
          let resolved: string | undefined;
          for (const candidate of [`${base}.py`, `${base}/__init__.py`]) {
            if (repoPathProblem(candidate) !== undefined) continue;
            const found = await reader.lookup(candidate);
            if (found && found.mode !== "40000") {
              resolved = candidate;
              break;
            }
          }
          if (resolved) {
            enqueueFile(resolved, item.depth + 1, depCategory(resolved));
            // Also check imported names as submodules (`from pkg import submod`).
            if (imp.kind === "from") {
              for (const name of imp.names) {
                if (name === "*") continue;
                for (const sub of [`${base}/${name}.py`, `${base}/${name}/__init__.py`]) {
                  if (repoPathProblem(sub) !== undefined) continue;
                  const found = await reader.lookup(sub);
                  if (found && found.mode !== "40000") {
                    enqueueFile(sub, item.depth + 1, depCategory(sub));
                    break;
                  }
                }
              }
            }
            break;
          }
          // Check namespace package directory (directory without `__init__.py`) for `from ns import submod`.
          if (imp.kind === "from" && repoPathProblem(base) === undefined) {
            const nsDir = await reader.lookup(base);
            if (nsDir && nsDir.mode === "40000") {
              let foundSub = false;
              for (const name of imp.names) {
                if (name === "*") continue;
                for (const sub of [`${base}/${name}.py`, `${base}/${name}/__init__.py`]) {
                  if (repoPathProblem(sub) !== undefined) continue;
                  const found = await reader.lookup(sub);
                  if (found && found.mode !== "40000") {
                    enqueueFile(sub, item.depth + 1, depCategory(sub));
                    foundSub = true;
                    break;
                  }
                }
              }
              if (foundSub) break;
            }
          }
        }
      }
    }
  }

  // Step 3: Always include every blob under declared `includeRoots`, `watchPaths`, and repo paths passed as script args.
  if (extracted.watchedArgPaths.length > 0) {
    const added = await addRootPaths(extracted.watchedArgPaths, "harness", limits.maxFallbackFiles);
    if (!added.ok) return fallback(`script argument path walk failed: ${added.reason}`);
  }
  if (includeRoots && includeRoots.length > 0) {
    const added = await addRootPaths(includeRoots, "harness", limits.maxFallbackFiles);
    if (!added.ok) return fallback(`includeRoots walk failed: ${added.reason}`);
  }
  if (watchPaths && watchPaths.length > 0) {
    const added = await addRootPaths(watchPaths, "harness", limits.maxFallbackFiles);
    if (!added.ok) return fallback(`watchPaths walk failed: ${added.reason}`);
  }

  const sorted = [...blobEntries.values()].toSorted((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  const inputHash = hashInputSet({
    commandHash: request.commandHash,
    ...(request.toolSha256 ? { toolSha256: request.toolSha256 } : {}),
    ...(cwdRelative ? { cwdRelative } : {}),
    inputScope: "traced",
    tree: reader.identity.tree,
    entries: sorted,
    useTreeDigest: false,
  });
  const truncated = sorted.length > MAX_LEDGER_INPUT_ENTRIES;
  return {
    inputHash,
    inputScope: "traced",
    commandHash: request.commandHash,
    ...(request.toolSha256 ? { toolSha256: request.toolSha256 } : {}),
    tree: reader.identity.tree,
    inputBlobs: sorted.slice(0, MAX_LEDGER_INPUT_ENTRIES).map((entry) => ({
      path: entry.path,
      oid:
        entry.mode === "100644" || entry.mode === "100755"
          ? entry.oid
          : `${entry.mode}:${entry.oid}`,
      category: entry.category,
    })),
    inputManifestTruncated: truncated,
  };
}

/** Convenience wrapper that opens a verified object store and computes `InputFingerprint` for `commit`. */
export async function computeCommitInputHash(
  source: GitSource,
  commit: string,
  options: Omit<ComputeInputHashRequest, "reader">,
  signal?: AbortSignal,
): Promise<InputFingerprint> {
  const store = await openObjectStore(source, signal);
  const identity = await resolveCommitIn(store, commit, signal);
  const reader = createCommitTreeReader(store, identity, signal);
  try {
    return await computeInputHash({ ...options, reader });
  } finally {
    await reader.close();
  }
}

/**
 * Computes the exact changed inputs between a prior passing ledger entry and
 * the current commit's `InputFingerprint`.
 */
export function diffInputManifests(
  previous: Pick<
    VerificationLedgerEntry,
    "commandHash" | "toolSha256" | "inputBlobs" | "inputManifestTruncated"
  >,
  current: Pick<
    InputFingerprint,
    "commandHash" | "toolSha256" | "inputBlobs" | "inputManifestTruncated"
  >,
): InputDiffResult {
  const commandHashChanged = previous.commandHash !== current.commandHash;
  const toolChanged = (previous.toolSha256 ?? undefined) !== (current.toolSha256 ?? undefined);
  const commandChanged = commandHashChanged || toolChanged;
  const truncated = Boolean(previous.inputManifestTruncated || current.inputManifestTruncated);

  const changedInputs: ChangedInput[] = [];
  // When either side fell back to a truncated empty manifest (e.g. a giant full-tree
  // fallback), avoid fabricating bogus "removed"/"added" entries so callers fall back
  // cleanly to git diff-tree (`changedPaths`).
  const emptyTruncatedSide =
    (previous.inputManifestTruncated === true && previous.inputBlobs.length === 0) ||
    (current.inputManifestTruncated === true && current.inputBlobs.length === 0);

  if (!emptyTruncatedSide) {
    const prevMap = new Map<string, LedgerInputBlob>();
    for (const blob of previous.inputBlobs) prevMap.set(blob.path, blob);
    const currMap = new Map<string, LedgerInputBlob>();
    for (const blob of current.inputBlobs) currMap.set(blob.path, blob);

    for (const [path, curr] of currMap) {
      const prev = prevMap.get(path);
      if (!prev) {
        changedInputs.push({ path, category: curr.category, change: "added" });
      } else if (prev.oid !== curr.oid) {
        changedInputs.push({ path, category: curr.category, change: "modified" });
      }
    }
    for (const [path, prev] of prevMap) {
      if (!currMap.has(path)) {
        changedInputs.push({ path, category: prev.category, change: "removed" });
      }
    }
    changedInputs.sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    );
  }

  if (commandHashChanged) {
    changedInputs.push({ path: "<command>", category: "config", change: "modified" });
  }
  if (toolChanged) {
    changedInputs.push({ path: "<tool>", category: "config", change: "modified" });
  }

  return {
    changedInputs,
    truncated,
    commandChanged,
  };
}
