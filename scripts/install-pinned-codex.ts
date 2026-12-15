#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off globalTimers:off - Standalone CI helper executed directly by node.
/**
 * Downloads a pinned official `openai/codex` package archive, verifies its
 * SHA-256 digest before extraction, extracts it into `--dest`, verifies the
 * extracted binary reports the exact pinned version, and optionally exports
 * `T3_TEST_CODEX_BINARY` to a GitHub Actions env file.
 *
 * Refuses any unpinned version tag or missing/mismatched checksum.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeURL from "node:url";

const isWindows = NodePath.sep === "\\";

const PINNED_TAG_PATTERN = /^rust-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/u;
const PINNED_ASSET_PATTERN = /^codex-package-[a-z0-9_-]+\.tar\.gz$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/iu;
const ALLOWED_BINARY_RELPATHS = new Set(["bin/codex", "bin/codex.exe"]);

export interface PinnedCodexSpec {
  readonly tag: string;
  readonly asset: string;
  readonly sha256: string;
  readonly binaryRelpath: string;
}

export interface ValidatedPinnedCodexSpec extends PinnedCodexSpec {
  readonly version: string;
  readonly sha256: string;
  readonly url: string;
}

export interface InstallPinnedCodexOptions extends PinnedCodexSpec {
  readonly dest: string;
  readonly githubEnvPath?: string;
  /** Local archive path for offline verification tests; skips HTTP download. */
  readonly sourceFile?: string;
  /** Skip running `<binary> --version` (for unit tests with synthetic archives). */
  readonly skipVersionCheck?: boolean;
}

export interface InstalledCodexResult {
  readonly binaryPath: string;
  readonly sha256: string;
  readonly version: string;
  readonly url: string;
}

export function validatePinnedSpec(spec: PinnedCodexSpec): ValidatedPinnedCodexSpec {
  const tagMatch = PINNED_TAG_PATTERN.exec(spec.tag.trim());
  if (!tagMatch?.[1]) {
    throw new Error(
      `Refusing unpinned Codex release tag ${JSON.stringify(spec.tag)}; expected rust-v<semver> (for example rust-v0.177.4).`,
    );
  }
  const asset = spec.asset.trim();
  if (!PINNED_ASSET_PATTERN.test(asset)) {
    throw new Error(
      `Refusing invalid Codex asset name ${JSON.stringify(spec.asset)}; expected codex-package-<target>.tar.gz.`,
    );
  }
  const sha256 = spec.sha256.trim().toLowerCase();
  if (!SHA256_PATTERN.test(sha256)) {
    throw new Error(
      `Refusing missing or invalid SHA-256 digest ${JSON.stringify(spec.sha256)}; expected 64 hex characters.`,
    );
  }
  const binaryRelpath = spec.binaryRelpath.trim();
  if (!ALLOWED_BINARY_RELPATHS.has(binaryRelpath)) {
    throw new Error(
      `Refusing unexpected Codex binary relative path ${JSON.stringify(spec.binaryRelpath)}; expected bin/codex or bin/codex.exe.`,
    );
  }
  const tag = spec.tag.trim();
  return {
    tag,
    version: tagMatch[1],
    asset,
    sha256,
    binaryRelpath,
    url: `https://github.com/openai/codex/releases/download/${tag}/${asset}`,
  };
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

export async function verifyChecksumOrRemove(
  archivePath: string,
  expectedSha256: string,
): Promise<string> {
  const expected = expectedSha256.trim().toLowerCase();
  const actual = await sha256File(archivePath);
  if (actual !== expected) {
    NodeFS.rmSync(archivePath, { force: true });
    throw new Error(
      `SHA-256 mismatch for ${NodePath.basename(archivePath)}: expected ${expected}, got ${actual}. Removed unverified archive.`,
    );
  }
  return actual;
}

const DOWNLOAD_ATTEMPT_TIMEOUT_MS = 120_000;

async function downloadFile(url: string, destination: string): Promise<void> {
  const maxAttempts = 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        redirect: "follow",
        headers: { "User-Agent": "solla-code-ci-pinned-codex" },
        signal: AbortSignal.timeout(DOWNLOAD_ATTEMPT_TIMEOUT_MS),
      });
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status} ${response.statusText} fetching ${url}`);
      }
      await NodeStreamPromises.pipeline(
        NodeStream.Readable.fromWeb(response.body as never),
        NodeFS.createWriteStream(destination, { mode: 0o600 }),
      );
      return;
    } catch (error) {
      lastError = error;
      NodeFS.rmSync(destination, { force: true });
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 1_500));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function tarExecutable(): string {
  if (isWindows) {
    return NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  }
  return "tar";
}

function ensureExecutableOnPosix(root: string): void {
  if (isWindows) return;
  const candidates = [
    "bin/codex",
    "bin/codex-code-mode-host",
    "bin/codex-exec-server",
    "codex-path/rg",
    "codex-resources/bwrap",
  ];
  for (const rel of candidates) {
    const fullPath = NodePath.join(root, ...rel.split("/"));
    try {
      if (NodeFS.statSync(fullPath).isFile()) {
        NodeFS.chmodSync(fullPath, 0o755);
      }
    } catch {
      // Optional companion binaries vary by target OS.
    }
  }
}

export async function installPinnedCodex(
  options: InstallPinnedCodexOptions,
): Promise<InstalledCodexResult> {
  const spec = validatePinnedSpec(options);
  const dest = NodePath.resolve(options.dest);
  NodeFS.rmSync(dest, { recursive: true, force: true });
  NodeFS.mkdirSync(dest, { recursive: true, mode: 0o700 });

  const archivePath = NodePath.join(dest, `${spec.asset}.download`);
  try {
    if (options.sourceFile) {
      NodeFS.copyFileSync(options.sourceFile, archivePath);
    } else {
      await downloadFile(spec.url, archivePath);
    }
    await verifyChecksumOrRemove(archivePath, spec.sha256);

    const extracted = NodeChildProcess.spawnSync(
      tarExecutable(),
      ["-xzf", archivePath, "-C", dest],
      { encoding: "utf8" },
    );
    if (extracted.status !== 0) {
      throw new Error(
        `Failed to extract ${spec.asset} (exit ${String(extracted.status)}): ${(extracted.stderr || extracted.stdout || "").trim()}`,
      );
    }
  } finally {
    NodeFS.rmSync(archivePath, { force: true });
  }

  ensureExecutableOnPosix(dest);
  const binaryCandidate = NodePath.join(dest, ...spec.binaryRelpath.split("/"));
  if (!NodeFS.existsSync(binaryCandidate) || !NodeFS.statSync(binaryCandidate).isFile()) {
    throw new Error(`Extracted archive did not contain expected binary ${spec.binaryRelpath}.`);
  }
  const binaryPath = NodeFS.realpathSync.native(binaryCandidate);

  if (!options.skipVersionCheck) {
    const versionCheck = NodeChildProcess.spawnSync(binaryPath, ["--version"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    const reported = (versionCheck.stdout ?? "").trim();
    const expectedReported = `codex-cli ${spec.version}`;
    if (versionCheck.status !== 0 || reported !== expectedReported) {
      throw new Error(
        `Pinned Codex binary reported ${JSON.stringify(reported)} (exit ${String(versionCheck.status)}), expected ${JSON.stringify(expectedReported)}.`,
      );
    }
  }

  if (options.githubEnvPath) {
    NodeFS.appendFileSync(options.githubEnvPath, `T3_TEST_CODEX_BINARY=${binaryPath}\n`, "utf8");
  }

  return {
    binaryPath,
    sha256: spec.sha256,
    version: spec.version,
    url: spec.url,
  };
}

function parseCliArgs(argv: ReadonlyArray<string>): InstallPinnedCodexOptions {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!flag?.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${flag ?? ""}`);
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    values.set(flag, next);
    i += 1;
  }
  const required = (flag: string): string => {
    const value = values.get(flag);
    if (!value) throw new Error(`Missing required argument ${flag}`);
    return value;
  };
  return {
    tag: required("--tag"),
    asset: required("--asset"),
    sha256: required("--sha256"),
    binaryRelpath: required("--binary-relpath"),
    dest: required("--dest"),
    ...(values.get("--github-env") ? { githubEnvPath: values.get("--github-env")! } : {}),
    ...(values.get("--source-file") ? { sourceFile: values.get("--source-file")! } : {}),
  };
}

function normalizeScriptPath(filePath: string): string {
  const resolved = NodePath.resolve(filePath);
  return isWindows ? resolved.toLowerCase() : resolved;
}

const isMain =
  process.argv[1] !== undefined &&
  normalizeScriptPath(process.argv[1]) ===
    normalizeScriptPath(NodeURL.fileURLToPath(import.meta.url));

if (isMain) {
  const options = parseCliArgs(process.argv.slice(2));
  const result = await installPinnedCodex(options);
  console.log(`Verified pinned Codex ${result.version} (${result.sha256}) at ${result.binaryPath}`);
}
