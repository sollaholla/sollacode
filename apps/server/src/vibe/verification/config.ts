// @effect-diagnostics nodeBuiltinImport:off - The owner file is read with descriptor checks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import type * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { VIBE_MAX_REVIEW_CHECKS } from "@t3tools/contracts";

import { isWindows, readBoundedFile, sha256Hex } from "./files.ts";
import { repoPathProblem } from "./repoPaths.ts";

/**
 * Owner configuration for the Vibe verification runner. It lives in the Solla
 * state directory, outside every checkout, and only the person who owns the
 * install edits it. Nothing a builder, reviewer or item brief writes can add
 * or change a command. Absent means the runner is off.
 */
export const VERIFICATION_CONFIG_FILE = "vibe-verification.json";

const MAX_CONFIG_BYTES = 256 * 1024;
const GiB = 1024 * 1024 * 1024;
const MiB = 1024 * 1024;

export const DEFAULT_LIMITS = {
  maxFiles: 200_000,
  maxSnapshotBytes: 4 * GiB,
  diskReserveBytes: 2 * GiB,
  /**
   * Host memory kept free while a command runs. This is a guard checked
   * twice a second, not a hard cap: a run is stopped once free memory falls
   * below it. 0 turns the guard off.
   */
  memoryReserveBytes: 2 * GiB,
  maxOutputBytes: 8 * MiB,
  maxResultBytes: 8 * MiB,
} as const;

// Any control character, or a quote that would end the TOML literal string the
// sandbox profile is written with.
// eslint-disable-next-line no-control-regex
const UNSAFE_PATH = /[\u0000-\u001f\u007f']/u;
/**
 * A path that names one place whatever the current directory or drive: on
 * Windows a drive letter and separator (`C:/Tools`), never `\Tools`, which
 * resolves against whichever drive a process starts on, nor a UNC or device
 * path; elsewhere a leading `/`.
 */
export function fullyQualified(path: string, windows = isWindows): boolean {
  if (UNSAFE_PATH.test(path)) return false;
  return windows ? /^[A-Za-z]:[\\/](?![\\/])/u.test(path) : path.startsWith("/");
}

const AbsolutePath = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(1024),
  Schema.makeFilter((value) => fullyQualified(value), {
    expected:
      "a fully qualified path (with a drive letter on Windows) without quotes or control characters",
  }),
);
const RepoPath = Schema.String.check(
  Schema.makeFilter((value) => repoPathProblem(value) === undefined, {
    expected: "a relative repository path",
  }),
);
// NUL ends a native argument early; line breaks would forge log lines.
// eslint-disable-next-line no-control-regex
const ARGUMENT_BREAK = /[\u0000\r\n]/u;
const Argument = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.makeFilter((value) => !ARGUMENT_BREAK.test(value), {
    expected: "an argument without NUL or line breaks",
  }),
);
/**
 * A sha256 pin in either case, stored lowercase: PowerShell's `Get-FileHash`
 * prints uppercase, `sha256sum` lowercase, and both name the same file.
 */
const Sha256 = Schema.String.check(
  Schema.isPattern(/^[0-9a-fA-F]{64}$/u, { expected: "a sha256 of 64 hex digits" }),
).pipe(
  Schema.decodeTo(
    Schema.String.check(
      Schema.makeFilter((value) => /^[0-9a-f]{64}$/u.test(value), {
        expected: "64 hex digits",
      }),
    ),
    SchemaTransformation.toLowerCase(),
  ),
);
const unique = <T>(values: ReadonlyArray<T>) => new Set(values).size === values.length;

// Shells and script hosts would turn one argument into a program. Interpreters
// that run a repository file with an argument list (python, node) are allowed:
// the sandbox, not the argv, contains what that code does.
const SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "csh",
  "tcsh",
  "cmd",
  "powershell",
  "pwsh",
  "wsl",
  "env",
  "wscript",
  "cscript",
  "mshta",
  "rundll32",
]);
const SCRIPT_EXTENSIONS = new Set([".cmd", ".bat", ".ps1", ".sh", ".vbs", ".vbe", ".js", ".wsf"]);

export function programProblem(program: string): string | undefined {
  if (!fullyQualified(program)) return "not-absolute";
  const base = NodePath.basename(program).toLowerCase();
  const extension = NodePath.extname(base);
  if (SCRIPT_EXTENSIONS.has(extension)) return "script";
  const stem = extension === ".exe" || extension === ".com" ? base.slice(0, -4) : base;
  return SHELLS.has(stem) ? "shell" : undefined;
}

export const OUTPUT_PLACEHOLDER = "{output}";
export const TMP_PLACEHOLDER = "{tmp}";

/**
 * Variables the runner sets for every command. Windows matches names
 * regardless of case, so owner variables may not use these in any case.
 */
export const RUNNER_ENV = new Set([
  "PATH",
  "SYSTEMROOT",
  "WINDIR",
  "SYSTEMDRIVE",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SOLLA_SCRATCH_DIR",
  "CODEX_HOME",
  "LOCALAPPDATA",
]);

/** A review criterion ID as the item brief numbers it (C1, C2, …), as attested CI uses. */
export const CriterionId = Schema.String.check(
  Schema.isPattern(/^C[1-9][0-9]{0,2}$/u, { expected: "a criterion ID such as C1" }),
);
/** The criteria a command's passed receipt may be cited for. */
export const CommandCriteria = Schema.Array(CriterionId).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(VIBE_MAX_REVIEW_CHECKS),
  Schema.makeFilter(unique, { expected: "unique criterion IDs" }),
);

/**
 * Stage scope of a configured verification command.
 * - `"item"` (default): per-item check evaluated during Builder/Reviewer/Merge
 *   and gated as required on review/merge when `required: true`.
 * - `"whole-system"`: expensive post-merge/deploy whole-system gate owned by
 *   Deploy on `targetBranch`; excluded from per-branch required blockers.
 */
export const VerificationCommandScope = Schema.Literals(["item", "whole-system"]).annotate({
  expected: '"item" or "whole-system"',
});
export type VerificationCommandScope = typeof VerificationCommandScope.Type;

export const commandScope = (
  command: Pick<VerificationCommand, "scope">,
): VerificationCommandScope => command.scope ?? "item";

/**
 * Relative runtime cost tier of a verification command.
 * - `"fast"`: quick unit/lint/type checks (default for `"item"` scope).
 * - `"medium"`: moderate integration checks.
 * - `"heavy"`: expensive whole-system / simulation suites (default for
 *   `"whole-system"` scope), eligible for fail-closed pre-launch hunk
 *   reachability auditing when `STALE`.
 */
export const VerificationCommandCostTier = Schema.Literals(["fast", "medium", "heavy"]).annotate({
  expected: '"fast", "medium", or "heavy"',
});
export type VerificationCommandCostTier = typeof VerificationCommandCostTier.Type;

export const commandCostTier = (
  command: Pick<VerificationCommand, "costTier" | "scope">,
): VerificationCommandCostTier =>
  command.costTier ?? (commandScope(command) === "whole-system" ? "heavy" : "fast");

/** Artifact names captured output takes. */
const RESERVED_RESULTS = new Set(["stdout.txt", "stderr.txt"]);

export const VerificationCommand = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/u)),
  argv: Schema.Array(Argument).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(64),
    Schema.makeFilter((argv) => programProblem(argv[0] ?? "") === undefined, {
      expected: "an absolute native program as the first argument, not a shell or script",
    }),
  ),
  /** Repository paths to copy. Absent copies the whole tree; present is a partial snapshot. */
  includeRoots: Schema.optionalKey(
    Schema.Array(RepoPath).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(64),
      Schema.makeFilter(unique),
    ),
  ),
  /** Additional repository paths whose blob changes invalidate carried-forward receipts. */
  watchPaths: Schema.optionalKey(
    Schema.Array(RepoPath).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(64),
      Schema.makeFilter(unique),
    ),
  ),
  timeoutSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 * 3600 })),
  /**
   * Files the command writes to `{output}` that become artifacts. Absent
   * decodes as `[]`, so both spellings hash alike and old receipts still count.
   */
  resultFiles: Schema.Array(
    Schema.String.check(
      Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),
      Schema.makeFilter((name) => repoPathProblem(name) === undefined, {
        expected: "a file name that is safe on every host",
      }),
      Schema.makeFilter((name) => !RESERVED_RESULTS.has(name.toLowerCase()), {
        expected: "a name other than stdout.txt or stderr.txt, which captured output uses",
      }),
    ),
  )
    .check(
      Schema.isMaxLength(16),
      Schema.makeFilter((names) => unique(names.map((name) => name.toLowerCase())), {
        expected: "result file names that differ by more than letter case",
      }),
    )
    .pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))),
  /** Keep standard output as an artifact; a bounded tail is always kept. */
  captureStdout: Schema.optionalKey(Schema.Boolean),
  /** Parse the final Python unittest line into run, failure, error and skip counts. */
  summary: Schema.optionalKey(Schema.Literal("python-unittest")),
  /**
   * The acceptance criteria (by ID, such as C1) a passed receipt of this command
   * proves. A receipt counts only for these; absent means it proves none.
   */
  criteria: Schema.optionalKey(CommandCriteria),
  /** Approval needs a passed receipt of this command for the reviewed commit. */
  required: Schema.optionalKey(Schema.Boolean),
  /** Stage scope: `"item"` (default per-branch check) or `"whole-system"` (post-merge Deploy gate). */
  scope: Schema.optionalKey(VerificationCommandScope),
  /** Relative runtime cost tier (`"fast" | "medium" | "heavy"`). Defaults to `"heavy"` for `"whole-system"` and `"fast"` for `"item"`. */
  costTier: Schema.optionalKey(VerificationCommandCostTier),
  /**
   * Optional repository paths naming the suite's execution entrypoints (e.g.
   * simulation runners or test entrypoints). Surfaced on `STALE` diagnostics
   * for fail-closed reachability auditing without changing `inputHash`.
   */
  entrypointRoots: Schema.optionalKey(
    Schema.Array(RepoPath).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(64),
      Schema.makeFilter(unique),
    ),
  ),
  /** Owner-declared reason this command cannot run here, such as a licensed GPU. */
  unsupported: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  ),
});
export type VerificationCommand = typeof VerificationCommand.Type;

const Limits = Schema.Struct({
  maxFiles: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 })),
  ),
  maxSnapshotBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 * GiB })),
  ),
  diskReserveBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1024 * GiB })),
  ),
  memoryReserveBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1024 * GiB })),
  ),
  maxOutputBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 * MiB })),
  ),
  maxResultBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 * MiB })),
  ),
});

const PinnedTool = Schema.Struct({ path: AbsolutePath, sha256: Sha256 });

export const VerificationProject = Schema.Struct({
  repositoryRoot: AbsolutePath,
  /** The Codex executable that provides the sandbox, pinned by hash. */
  codex: PinnedTool,
  /**
   * The native git executable that reads the repository's objects, pinned by
   * hash. On Windows use Git's `mingw64/bin/git.exe`, not the `cmd` launcher.
   */
  git: PinnedTool,
  /** Owner directories commands may read, such as an interpreter or toolchain. */
  readRoots: Schema.optionalKey(
    Schema.Array(AbsolutePath).check(Schema.isMaxLength(16), Schema.makeFilter(unique)),
  ),
  /** The only environment variables commands get besides the runner's own. */
  env: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u)),
      Argument,
    ).check(
      Schema.isMaxProperties(32),
      Schema.makeFilter(
        (env) => Object.keys(env).every((name) => !RUNNER_ENV.has(name.toUpperCase())),
        { expected: "no variable the runner sets itself (PATH, SystemRoot, TEMP, …) in any case" },
      ),
      Schema.makeFilter((env) => unique(Object.keys(env).map((name) => name.toUpperCase())), {
        expected: "variable names that differ by more than letter case",
      }),
    ),
  ),
  limits: Schema.optionalKey(Limits),
  commands: Schema.Array(VerificationCommand).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(32),
    Schema.makeFilter((commands) => unique(commands.map((command) => command.id)), {
      expected: "unique command ids",
    }),
  ),
});
export type VerificationProject = typeof VerificationProject.Type;

export const VerificationConfig = Schema.Struct({
  version: Schema.Literal(1),
  projects: Schema.Array(VerificationProject).check(Schema.isMaxLength(32)),
});
export type VerificationConfig = typeof VerificationConfig.Type;

const decodeConfig = Schema.decodeUnknownExit(Schema.fromJsonString(VerificationConfig));

const MAX_REASON_LENGTH = 300;
/**
 * Key names a reason may echo: only the schema's own field names. Any other
 * key, such as an unknown setting or an `env` variable name, is file content
 * and shows as `[…]`.
 */
const FIELD_NAMES: ReadonlySet<string> = new Set(
  [VerificationConfig, VerificationProject, VerificationCommand, Limits, PinnedTool].flatMap(
    (schema) => Object.keys(schema.fields),
  ),
);

const describeKey = (key: PropertyKey) =>
  typeof key === "number"
    ? `[${key}]`
    : typeof key === "string" && FIELD_NAMES.has(key)
      ? `.${key}`
      : "[…]";

const describePath = (path: ReadonlyArray<PropertyKey>) =>
  path.map(describeKey).join("").replace(/^\./u, "");

/** What a schema node accepts, from the schema alone. */
function expectedOf(ast: SchemaAST.AST): string {
  switch (ast._tag) {
    case "String":
      return "a string";
    case "Number":
      return "a number";
    case "Boolean":
      return "true or false";
    case "Arrays":
      return "a list";
    case "Objects":
      return "an object";
    case "Literal":
      return JSON.stringify(ast.literal);
    case "Union": {
      const expected = ast.annotations?.expected;
      if (typeof expected === "string") return expected;
      if (ast.types.every((member) => member._tag === "Literal")) {
        return ast.types.map((member) => JSON.stringify(member.literal)).join(" or ");
      }
      return "a different value";
    }
    default: {
      const expected = ast.annotations?.expected;
      return typeof expected === "string" ? expected : "a different value";
    }
  }
}

/**
 * Flattens a decode issue into `path: expectation` lines. Only the schema and
 * the failing location are described; the file's values never are, so a
 * reason can be shown to a reviewer without leaking an env value or a path.
 */
function locatedIssues(
  issue: SchemaIssue.Issue,
  path: ReadonlyArray<PropertyKey>,
  out: string[],
): void {
  const at = (message: string) => {
    const where = describePath(path);
    out.push(where ? `${where}: ${message}` : message);
  };
  switch (issue._tag) {
    case "Pointer":
      return locatedIssues(issue.issue, [...path, ...issue.path], out);
    case "Composite":
      if (issue.issues.length === 0) return at(`expected ${expectedOf(issue.ast)}`);
      for (const inner of issue.issues) locatedIssues(inner, path, out);
      return;
    case "AnyOf": {
      const expected = issue.ast.annotations?.expected;
      if (typeof expected === "string") return at(`expected ${expected}`);
      if (
        issue.ast._tag === "Union" &&
        issue.ast.types.every((member) => member._tag === "Literal")
      ) {
        return at(
          `expected ${issue.ast.types.map((member) => JSON.stringify(member.literal)).join(" or ")}`,
        );
      }
      if (issue.issues.length === 0) return at(`expected ${expectedOf(issue.ast)}`);
      for (const inner of issue.issues) locatedIssues(inner, path, out);
      return;
    }
    case "Encoding":
      return locatedIssues(issue.issue, path, out);
    case "Filter": {
      const expected = issue.filter.annotations?.expected;
      if (issue.issue._tag !== "InvalidValue") return locatedIssues(issue.issue, path, out);
      return at(typeof expected === "string" ? `expected ${expected}` : "not allowed");
    }
    case "MissingKey":
      return at("missing");
    case "UnexpectedKey":
      return at("unknown setting");
    case "InvalidType":
      return at(`expected ${expectedOf(issue.ast)}`);
    case "InvalidValue":
      // At the root this is the JSON parser, whose message quotes the file.
      return at(path.length === 0 ? "not valid JSON" : "invalid value");
    case "Forbidden":
    case "OneOf":
      return at("invalid value");
  }
}

/** A located, bounded reason for a schema failure, e.g. `projects[0].commands[0].resultFiles: missing`. */
export function describeConfigIssue(issue: SchemaIssue.Issue): string {
  const lines: string[] = [];
  locatedIssues(issue, [], lines);
  const unique = [...new Set(lines)];
  const text = unique.length ? unique.join("; ") : "does not match the verification schema";
  const chars = Array.from(text);
  return chars.length <= MAX_REASON_LENGTH
    ? text
    : chars.slice(0, MAX_REASON_LENGTH - 1).join("") + "…";
}

export type LoadedVerificationConfig =
  | { readonly status: "absent" }
  | { readonly status: "invalid"; readonly reason: string }
  | { readonly status: "ok"; readonly config: VerificationConfig };

export const formatVerificationSchemaError = describeConfigIssue;

/** Reads the owner file. Unknown keys, oversized files and links are refused. */
export function loadVerificationConfig(stateDir: string): LoadedVerificationConfig {
  const path = NodePath.join(stateDir, VERIFICATION_CONFIG_FILE);
  if (!NodeFS.existsSync(path)) return { status: "absent" };
  const data = readBoundedFile(path, MAX_CONFIG_BYTES);
  if (!data) return { status: "invalid", reason: "unreadable or larger than 256 KiB" };
  const decoded = decodeConfig(data.toString("utf8"), { onExcessProperty: "error", errors: "all" });
  return decoded._tag === "Success"
    ? { status: "ok", config: decoded.value }
    : {
        status: "invalid",
        reason: Cause.findErrorOption(decoded.cause).pipe(
          Option.match({
            onNone: () => "does not match the verification schema",
            onSome: (error) => describeConfigIssue(error.issue),
          }),
        ),
      };
}

const comparePath = (path: string) => (isWindows ? path.toLowerCase() : path);

const realPath = (path: string) => {
  try {
    return comparePath(NodeFS.realpathSync.native(path));
  } catch {
    return undefined;
  }
};

/**
 * Whether `path` lies inside `checkout`, by real path. Anything there could be
 * the repository's own files. An unresolvable path counts as inside.
 */
export function insideCheckout(path: string, checkout: string): boolean {
  const child = realPath(path);
  const parent = realPath(checkout);
  if (child === undefined || parent === undefined) return true;
  return (
    child === parent ||
    child.startsWith(parent.endsWith(NodePath.sep) ? parent : parent + NodePath.sep)
  );
}

/** Whether the Solla state folder lies inside a checkout. */
export const stateOverlaps = (stateDir: string, checkout: string) =>
  insideCheckout(stateDir, checkout);

/**
 * The owner's entry for a repository, matched by real path. `unresolved`
 * when an entry names this repository but either side cannot be resolved
 * right now (renamed, unmounted or unreadable): required checks must then
 * fail closed instead of looking unconfigured.
 */
export function projectFor(
  config: VerificationConfig,
  repositoryRoot: string,
): VerificationProject | "unresolved" | undefined {
  const raw = comparePath(NodePath.resolve(repositoryRoot));
  const real = realPath(repositoryRoot);
  let unresolved = false;
  for (const project of config.projects) {
    const projectReal = realPath(project.repositoryRoot);
    if (real !== undefined && real === projectReal) return project;
    const projectRaw = comparePath(NodePath.resolve(project.repositoryRoot));
    if (
      projectRaw === raw ||
      projectRaw === real ||
      (projectReal !== undefined && projectReal === raw)
    )
      unresolved = true;
  }
  return unresolved ? "unresolved" : undefined;
}

export const limitsFor = (project: VerificationProject) => ({
  ...DEFAULT_LIMITS,
  // macOS counts reclaimable file cache as used memory in os.freemem(), so the
  // free-memory guard defaults to off on non-Windows hosts unless explicitly set.
  memoryReserveBytes: isWindows ? DEFAULT_LIMITS.memoryReserveBytes : 0,
  ...project.limits,
});

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .toSorted()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  return value;
}

/**
 * Identifies everything about a command that can change its result: the
 * command itself, its environment, readable roots, limits and the pinned
 * sandbox. A receipt only counts for the hash it was produced under. The
 * criteria a command is bound to, its stage `scope`, and audit metadata
 * (`costTier`, `entrypointRoots`) are gating/audit policies rather than
 * execution inputs, so updating them keeps existing receipts valid; the gate
 * and prompt formatter read the current policy instead.
 */
export function commandHash(project: VerificationProject, command: VerificationCommand): string {
  const {
    criteria: _binding,
    scope: _scope,
    costTier: _costTier,
    entrypointRoots: _entrypointRoots,
    watchPaths,
    ...result
  } = command;
  const normalizedCommand = {
    ...result,
    resultFiles: command.resultFiles ?? [],
    ...(watchPaths !== undefined ? { watchPaths } : {}),
  };
  return sha256Hex(
    JSON.stringify(
      canonical({
        command: normalizedCommand,
        codex: project.codex.sha256,
        git: project.git.sha256,
        readRoots: project.readRoots ?? [],
        env: project.env ?? {},
        limits: limitsFor(project),
        platform: isWindows ? "windows" : "posix",
      }),
    ),
  );
}
