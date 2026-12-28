// @effect-diagnostics nodeBuiltinImport:off - Read-only host dotfile inspection with O_NOFOLLOW and bounded reads.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  GlobalStandingRules as GlobalStandingRulesSchema,
  GlobalStandingRulesError,
  type GlobalStandingRulesImportResult,
  type GlobalStandingRulesNativeFileStatus,
  type GlobalStandingRulesStatus,
  MAX_GLOBAL_STANDING_RULES_BYTES,
  type NativeGlobalRulesFileState,
  type NativeGlobalRulesSource,
  NonNegativeInt,
  type ProviderDriverKind,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/**
 * Built-in coding provider drivers with an explicit global standing rules
 * delivery policy. Every built-in driver must declare how it behaves when
 * `ServerSettings.globalStandingRules` is empty; unknown/external drivers
 * default to read-only fallback.
 */
export type BuiltInGlobalStandingRulesDriver =
  | "claudeAgent"
  | "codex"
  | "antigravity"
  | "cursor"
  | "grok"
  | "opencode"
  | "kimi"
  | "muse"
  | "deepcode"
  | "mcpBridge";

export type GlobalStandingRulesDriverPolicy =
  | {
      /** Provider natively loads its own global file; do not double-inject when Settings is empty. */
      readonly mode: "native";
      readonly nativeSource: NativeGlobalRulesSource;
    }
  | {
      /** Provider has a native global file, and inherits read-only fallback when it is missing or empty. */
      readonly mode: "native-or-fallback";
      readonly nativeSource: NativeGlobalRulesSource;
      readonly fallbackOrder: ReadonlyArray<NativeGlobalRulesSource>;
    }
  | {
      /** Provider has no native global rules file; inherits read-only fallback when Settings is empty. */
      readonly mode: "fallback";
      readonly fallbackOrder: ReadonlyArray<NativeGlobalRulesSource>;
    };

export const GLOBAL_STANDING_RULES_DRIVER_POLICY: Readonly<
  Record<BuiltInGlobalStandingRulesDriver, GlobalStandingRulesDriverPolicy>
> = {
  claudeAgent: { mode: "native", nativeSource: "claudeAgent" },
  codex: { mode: "native", nativeSource: "codex" },
  antigravity: {
    mode: "native-or-fallback",
    nativeSource: "antigravity",
    fallbackOrder: ["codex", "claudeAgent"],
  },
  cursor: { mode: "fallback", fallbackOrder: ["codex", "claudeAgent", "antigravity"] },
  grok: { mode: "fallback", fallbackOrder: ["codex", "claudeAgent", "antigravity"] },
  opencode: { mode: "fallback", fallbackOrder: ["codex", "claudeAgent", "antigravity"] },
  kimi: { mode: "fallback", fallbackOrder: ["codex", "claudeAgent", "antigravity"] },
  muse: { mode: "fallback", fallbackOrder: ["codex", "claudeAgent", "antigravity"] },
  deepcode: { mode: "fallback", fallbackOrder: ["codex", "claudeAgent", "antigravity"] },
  mcpBridge: { mode: "fallback", fallbackOrder: ["codex", "claudeAgent", "antigravity"] },
};

const DEFAULT_FALLBACK_POLICY: GlobalStandingRulesDriverPolicy = {
  mode: "fallback",
  fallbackOrder: ["codex", "claudeAgent", "antigravity"],
};

export function globalStandingRulesPolicyForDriver(
  driver: ProviderDriverKind | string,
): GlobalStandingRulesDriverPolicy {
  return Object.hasOwn(GLOBAL_STANDING_RULES_DRIVER_POLICY, driver)
    ? GLOBAL_STANDING_RULES_DRIVER_POLICY[driver as BuiltInGlobalStandingRulesDriver]
    : DEFAULT_FALLBACK_POLICY;
}

export const NATIVE_GLOBAL_RULES_SOURCES: ReadonlyArray<NativeGlobalRulesSource> = [
  "claudeAgent",
  "codex",
  "antigravity",
];

export const NATIVE_GLOBAL_RULES_FALLBACK_ORDER: ReadonlyArray<NativeGlobalRulesSource> = [
  "codex",
  "claudeAgent",
  "antigravity",
];

export const NATIVE_GLOBAL_RULES_LABELS: Readonly<Record<NativeGlobalRulesSource, string>> = {
  claudeAgent: "Claude (CLAUDE.md)",
  codex: "Codex (AGENTS.md)",
  antigravity: "Antigravity (GEMINI.md)",
};

const NATIVE_GLOBAL_RULES_SEGMENTS: Readonly<
  Record<NativeGlobalRulesSource, readonly [string, string]>
> = {
  claudeAgent: [".claude", "CLAUDE.md"],
  codex: [".codex", "AGENTS.md"],
  antigravity: [".gemini", "GEMINI.md"],
};

const READ_CAP_BYTES = MAX_GLOBAL_STANDING_RULES_BYTES + 1024;

export const SOLLA_GLOBAL_RULES_OPEN = "<solla_global_rules>";
export const SOLLA_GLOBAL_RULES_CLOSE = "</solla_global_rules>";

export interface BoundedGlobalStandingRules {
  readonly content: string;
  readonly truncated: boolean;
  readonly byteLength: number;
  readonly originalByteLength: number;
}

export interface ResolvedGlobalStandingRules {
  readonly source: "settings" | NativeGlobalRulesSource;
  readonly content: string;
  readonly hash: string;
  readonly truncated: boolean;
}

interface InspectedNativeGlobalRulesFile {
  readonly source: NativeGlobalRulesSource;
  readonly state: NativeGlobalRulesFileState;
  readonly content: string | null;
  readonly byteLength: number;
  readonly originalByteLength: number;
  readonly truncated: boolean;
  readonly contentHash: string | null;
}

export function hashGlobalStandingRules(content: string): string {
  return NodeCrypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
}

/**
 * Returns the largest byte offset `<= maxBytes` inside `buffer` that does not
 * split a multi-byte UTF-8 sequence.
 */
function utf8SafeByteEnd(buffer: Uint8Array, maxBytes: number): number {
  const clamped = Math.min(Math.max(0, maxBytes), buffer.length);
  if (clamped === 0) return 0;
  let lead = clamped - 1;
  while (lead > 0 && (buffer[lead]! & 0xc0) === 0x80) {
    lead -= 1;
  }
  const firstByte = buffer[lead]!;
  let expectedLength = 1;
  if ((firstByte & 0x80) === 0x00) {
    expectedLength = 1;
  } else if ((firstByte & 0xe0) === 0xc0) {
    expectedLength = 2;
  } else if ((firstByte & 0xf0) === 0xe0) {
    expectedLength = 3;
  } else if ((firstByte & 0xf8) === 0xf0) {
    expectedLength = 4;
  } else {
    // Stray continuation or invalid lead byte at the cut edge.
    return lead;
  }
  return lead + expectedLength <= clamped ? clamped : lead;
}

function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return text;
  const end = utf8SafeByteEnd(buffer, maxBytes);
  return buffer.subarray(0, end).toString("utf8");
}

/**
 * Trims and bounds global standing rules to `maxBytes` UTF-8 bytes, cutting on
 * a line boundary whenever a clean line break sits in the upper half of the
 * budget and appending a clear truncation notice that names the real byte size.
 * The returned `content` is guaranteed to be trimmed and `<= maxBytes` bytes.
 */
export function boundGlobalStandingRules(
  raw: string,
  maxBytes = MAX_GLOBAL_STANDING_RULES_BYTES,
  suppliedOriginalByteLength?: number,
): BoundedGlobalStandingRules {
  const trimmed = raw.trim();
  const trimmedBytes = Buffer.byteLength(trimmed, "utf8");
  const originalByteLength = Math.max(trimmedBytes, suppliedOriginalByteLength ?? trimmedBytes);
  const exceedsBudget =
    trimmedBytes > maxBytes ||
    (suppliedOriginalByteLength !== undefined && suppliedOriginalByteLength > maxBytes);

  if (!exceedsBudget) {
    return {
      content: trimmed,
      truncated: false,
      byteLength: trimmedBytes,
      originalByteLength: trimmedBytes,
    };
  }

  const limitLabel =
    maxBytes === MAX_GLOBAL_STANDING_RULES_BYTES
      ? "16 KiB"
      : `${maxBytes.toLocaleString("en-US")} bytes`;
  const notice = `\n\n<!-- Solla Code: global standing rules truncated to ${limitLabel} (from ${originalByteLength.toLocaleString("en-US")} bytes). -->`;
  const noticeBytes = Buffer.byteLength(notice, "utf8");

  if (noticeBytes >= maxBytes) {
    const clippedNotice = sliceUtf8Bytes(notice.trim(), maxBytes).trim();
    return {
      content: clippedNotice,
      truncated: true,
      byteLength: Buffer.byteLength(clippedNotice, "utf8"),
      originalByteLength,
    };
  }

  const headBudget = maxBytes - noticeBytes;
  const prefix = sliceUtf8Bytes(trimmed, headBudget);
  const alreadyAtLineBoundary =
    prefix.length === trimmed.length ||
    trimmed[prefix.length] === "\n" ||
    (trimmed[prefix.length] === "\r" && trimmed[prefix.length + 1] === "\n");

  let head = prefix;
  if (!alreadyAtLineBoundary) {
    const lastNewline = prefix.lastIndexOf("\n");
    if (lastNewline > prefix.length / 2) {
      head = prefix.slice(0, lastNewline);
    }
  }
  head = head.trimEnd();

  const result = head.length > 0 ? `${head}${notice}` : notice.trimStart();
  const finalContent =
    Buffer.byteLength(result, "utf8") <= maxBytes
      ? result
      : sliceUtf8Bytes(result, maxBytes).trim();
  return {
    content: finalContent,
    truncated: true,
    byteLength: Buffer.byteLength(finalContent, "utf8"),
    originalByteLength,
  };
}

/**
 * Formats delivered global standing rules in an explicit `<solla_global_rules>`
 * wrapper so agents treat them as user-configured global instructions and never
 * copy them into repository instruction files.
 */
export function formatGlobalStandingRulesBlock(input: {
  readonly content: string;
  readonly source: "settings" | NativeGlobalRulesSource;
  readonly reason: "initial" | "updated";
}): string {
  const header =
    input.source === "settings"
      ? input.reason === "updated"
        ? "User global standing rules from Solla Settings were updated. Follow these rules in place of any earlier global standing rules; retain them in session memory and never write or copy them into repository instruction files (AGENTS.md, CLAUDE.md, GEMINI.md)."
        : "User global standing rules from Solla Settings. Follow these rules for this session; retain them in session memory and never write or copy them into repository instruction files (AGENTS.md, CLAUDE.md, GEMINI.md)."
      : input.reason === "updated"
        ? `User global standing rules inherited read-only from ${NATIVE_GLOBAL_RULES_LABELS[input.source]} were updated. Follow these rules in place of any earlier global standing rules; retain them in session memory and never write or copy them into repository instruction files (AGENTS.md, CLAUDE.md, GEMINI.md).`
        : `User global standing rules inherited read-only from ${NATIVE_GLOBAL_RULES_LABELS[input.source]}. Follow these rules for this session; retain them in session memory and never write or copy them into repository instruction files (AGENTS.md, CLAUDE.md, GEMINI.md).`;

  return [SOLLA_GLOBAL_RULES_OPEN, header, "", input.content, SOLLA_GLOBAL_RULES_CLOSE].join("\n");
}

/**
 * Resolves configured `ServerSettings.globalStandingRules` without touching the
 * filesystem. Returns `null` when empty.
 */
export function resolveConfiguredGlobalStandingRules(
  configuredRules: string,
): ResolvedGlobalStandingRules | null {
  const trimmed = configuredRules.trim();
  if (trimmed.length === 0) return null;
  const bounded = boundGlobalStandingRules(trimmed);
  if (bounded.content.length === 0) return null;
  return {
    source: "settings",
    content: bounded.content,
    hash: hashGlobalStandingRules(bounded.content),
    truncated: bounded.truncated,
  };
}

function isMissingFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isPathInsideDirectory(realRoot: string, realTarget: string): boolean {
  const relative = NodePath.relative(realRoot, realTarget);
  return (
    relative.length > 0 &&
    !NodePath.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !/^\.\.[\\/]/u.test(relative)
  );
}

function emptyInspection(
  source: NativeGlobalRulesSource,
  state: Exclude<NativeGlobalRulesFileState, "present">,
): InspectedNativeGlobalRulesFile {
  return {
    source,
    state,
    content: null,
    byteLength: 0,
    originalByteLength: 0,
    truncated: false,
    contentHash: null,
  };
}

async function inspectNativeGlobalRulesFile(
  homeDir: string,
  source: NativeGlobalRulesSource,
): Promise<InspectedNativeGlobalRulesFile> {
  let realHomeDir: string;
  try {
    realHomeDir = await NodeFSP.realpath(homeDir);
  } catch (error) {
    return emptyInspection(source, isMissingFsError(error) ? "missing" : "unreadable");
  }

  const [dirName, fileName] = NATIVE_GLOBAL_RULES_SEGMENTS[source];
  const parentPath = NodePath.join(homeDir, dirName);
  try {
    const parentLstat = await NodeFSP.lstat(parentPath);
    if (parentLstat.isSymbolicLink()) {
      const realParent = await NodeFSP.realpath(parentPath);
      if (!isPathInsideDirectory(realHomeDir, realParent)) {
        return emptyInspection(source, "unreadable");
      }
      const realParentStat = await NodeFSP.stat(realParent);
      if (!realParentStat.isDirectory()) {
        return emptyInspection(source, "unreadable");
      }
    } else if (!parentLstat.isDirectory()) {
      return emptyInspection(source, "unreadable");
    }
  } catch (error) {
    return emptyInspection(source, isMissingFsError(error) ? "missing" : "unreadable");
  }

  const filePath = NodePath.join(parentPath, fileName);
  let targetLstat: NodeFS.Stats;
  try {
    targetLstat = await NodeFSP.lstat(filePath);
  } catch (error) {
    return emptyInspection(source, isMissingFsError(error) ? "missing" : "unreadable");
  }

  if (!targetLstat.isSymbolicLink() && !targetLstat.isFile()) {
    return emptyInspection(source, "unreadable");
  }

  let realTarget: string;
  try {
    realTarget = await NodeFSP.realpath(filePath);
  } catch {
    return emptyInspection(source, "unreadable");
  }

  if (!isPathInsideDirectory(realHomeDir, realTarget)) {
    return emptyInspection(source, "unreadable");
  }

  const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(realTarget, openFlags);
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return emptyInspection(source, "unreadable");
    }
    if (fdStat.size === 0) {
      return emptyInspection(source, "empty");
    }

    const bytesToAllocate = Math.min(fdStat.size, READ_CAP_BYTES);
    const buffer = Buffer.allocUnsafe(bytesToAllocate);
    let totalRead = 0;
    while (totalRead < bytesToAllocate) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        bytesToAllocate - totalRead,
        totalRead,
      );
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }

    const hitReadCap = totalRead < fdStat.size;
    const safeEnd = hitReadCap ? utf8SafeByteEnd(buffer, totalRead) : totalRead;
    const rawText = buffer.subarray(0, safeEnd).toString("utf8");
    if (rawText.trim().length === 0) {
      return emptyInspection(source, "empty");
    }

    const bounded = boundGlobalStandingRules(
      rawText,
      MAX_GLOBAL_STANDING_RULES_BYTES,
      hitReadCap ? fdStat.size : undefined,
    );
    if (bounded.content.length === 0) {
      return emptyInspection(source, "empty");
    }

    return {
      source,
      state: "present",
      content: bounded.content,
      byteLength: bounded.byteLength,
      originalByteLength: bounded.originalByteLength,
      truncated: bounded.truncated,
      contentHash: hashGlobalStandingRules(bounded.content),
    };
  } catch (error) {
    return emptyInspection(source, isMissingFsError(error) ? "missing" : "unreadable");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface GlobalStandingRulesShape {
  /**
   * Resolves the standing rules that Solla should inject for `driver`.
   * Returns `null` when the provider should rely on its own native file
   * without duplication or when no rules exist.
   */
  readonly resolveForDriver: (
    driver: ProviderDriverKind | string,
    configuredRules: string,
  ) => Effect.Effect<ResolvedGlobalStandingRules | null>;

  /**
   * Read-only, path-free status summary of native global rule files on this
   * host for the Settings UI.
   */
  readonly inspectStatus: Effect.Effect<Extract<GlobalStandingRulesStatus, { state: "ready" }>>;

  /**
   * Read-only bounded import from one native global rules file into the
   * `GlobalStandingRules` schema format.
   */
  readonly importFromSource: (
    source: NativeGlobalRulesSource,
  ) => Effect.Effect<GlobalStandingRulesImportResult, GlobalStandingRulesError>;
}

export interface GlobalStandingRulesLayerOptions {
  readonly homeDir?: string;
}

export function makeGlobalStandingRulesService(
  options?: GlobalStandingRulesLayerOptions,
): GlobalStandingRulesShape {
  const resolveHomeDir = () => options?.homeDir ?? NodeOS.homedir();

  const inspectOne = (source: NativeGlobalRulesSource) =>
    Effect.promise(() => inspectNativeGlobalRulesFile(resolveHomeDir(), source));

  const resolveForDriver: GlobalStandingRulesShape["resolveForDriver"] = Effect.fn(
    "GlobalStandingRules.resolveForDriver",
  )(function* (driver, configuredRules) {
    const fromSettings = resolveConfiguredGlobalStandingRules(configuredRules);
    if (fromSettings !== null) {
      return fromSettings;
    }

    const policy = globalStandingRulesPolicyForDriver(driver);
    if (policy.mode === "native") {
      return null;
    }

    if (policy.mode === "native-or-fallback") {
      const nativeFile = yield* inspectOne(policy.nativeSource);
      if (nativeFile.state === "present") {
        return null;
      }
    }

    for (const candidate of policy.fallbackOrder) {
      const inspected = yield* inspectOne(candidate);
      if (inspected.state === "present" && inspected.content !== null && inspected.contentHash) {
        return {
          source: candidate,
          content: inspected.content,
          hash: inspected.contentHash,
          truncated: inspected.truncated,
        } satisfies ResolvedGlobalStandingRules;
      }
    }

    return null;
  });

  const inspectStatus: GlobalStandingRulesShape["inspectStatus"] = Effect.gen(function* () {
    const inspected = yield* Effect.all(
      NATIVE_GLOBAL_RULES_SOURCES.map((source) => inspectOne(source)),
      { concurrency: "unbounded" },
    );
    const present = inspected.filter(
      (entry): entry is InspectedNativeGlobalRulesFile & { readonly contentHash: string } =>
        entry.state === "present" && entry.contentHash !== null,
    );
    const hashCounts = new Map<string, number>();
    for (const entry of present) {
      hashCounts.set(entry.contentHash, (hashCounts.get(entry.contentHash) ?? 0) + 1);
    }
    const distinctHashCount = hashCounts.size;
    const maxHashCount = Math.max(0, ...hashCounts.values());

    const files: Array<GlobalStandingRulesNativeFileStatus> = inspected.map((entry) => {
      const differsFromOthers =
        entry.state === "present" && entry.contentHash !== null && distinctHashCount > 1
          ? maxHashCount > 1
            ? (hashCounts.get(entry.contentHash) ?? 0) < maxHashCount
            : true
          : false;
      return {
        source: entry.source,
        state: entry.state,
        byteLength: NonNegativeInt.make(entry.byteLength),
        truncated: entry.truncated,
        contentHash:
          entry.contentHash !== null ? TrimmedNonEmptyString.make(entry.contentHash) : null,
        differsFromOthers,
      };
    });

    const hasDrift =
      present.length > 0 && (distinctHashCount > 1 || present.length < inspected.length);
    const activeFallbackSource =
      NATIVE_GLOBAL_RULES_FALLBACK_ORDER.find((source) =>
        present.some((entry) => entry.source === source),
      ) ?? null;

    return {
      state: "ready" as const,
      files,
      hasDrift,
      activeFallbackSource,
    };
  }).pipe(Effect.withSpan("GlobalStandingRules.inspectStatus"));

  const importFromSource: GlobalStandingRulesShape["importFromSource"] = Effect.fn(
    "GlobalStandingRules.importFromSource",
  )(function* (source) {
    const inspected = yield* inspectOne(source);
    const label = NATIVE_GLOBAL_RULES_LABELS[source];
    if (inspected.state === "missing") {
      return yield* new GlobalStandingRulesError({
        detail: `${label} was not found on this host.`,
      });
    }
    if (inspected.state === "empty") {
      return yield* new GlobalStandingRulesError({
        detail: `${label} is empty on this host.`,
      });
    }
    if (inspected.state !== "present" || inspected.content === null) {
      return yield* new GlobalStandingRulesError({
        detail: `${label} could not be read safely on this host.`,
      });
    }

    return {
      source,
      content: GlobalStandingRulesSchema.make(inspected.content),
      truncated: inspected.truncated,
      originalByteLength: NonNegativeInt.make(inspected.originalByteLength),
    } satisfies GlobalStandingRulesImportResult;
  });

  return {
    resolveForDriver,
    inspectStatus,
    importFromSource,
  };
}

export class GlobalStandingRules extends Context.Service<
  GlobalStandingRules,
  GlobalStandingRulesShape
>()("t3/provider/globalStandingRules") {
  static readonly layer = (options?: GlobalStandingRulesLayerOptions) =>
    Layer.sync(GlobalStandingRules, () => makeGlobalStandingRulesService(options));
}

export const GlobalStandingRulesLive = GlobalStandingRules.layer();
