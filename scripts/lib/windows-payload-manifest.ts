/**
 * Payload manifest for a Windows desktop build: SHA-256 hashes of files that
 * change with every build, so the guarded installer
 * (scripts/windows-release-install.ps1) can prove the new payload landed.
 * ProductVersion cannot: every Vibe build of one version shares it.
 *
 * Paths are relative to the unpacked app directory, which is also the install
 * directory, and always use forward slashes. The PowerShell reader applies the
 * same rules as {@link parseWindowsPayloadManifest}; keep them in step.
 */

/**
 * `app.asar`'s header records a hash of every unpacked file, so it changes
 * with any server or web change. The unpacked server entry and web index are
 * checked as well because the server runs from `app.asar.unpacked`, which a
 * partial install could leave stale next to a fresh `app.asar`.
 */
export const WINDOWS_PAYLOAD_FILES = [
  "resources/app.asar",
  "resources/app.asar.unpacked/apps/server/dist/bin.mjs",
  "resources/app.asar.unpacked/apps/server/dist/client/index.html",
] as const;

export const WINDOWS_PAYLOAD_MANIFEST_SCHEMA_VERSION = 1;
export const WINDOWS_PAYLOAD_MANIFEST_MAX_BYTES = 16 * 1024;
export const WINDOWS_PAYLOAD_MANIFEST_MAX_FILES = 16;

const PAYLOAD_PATH_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export interface WindowsPayloadFile {
  readonly path: string;
  readonly sha256: string;
}

export interface WindowsPayloadManifest {
  readonly schemaVersion: typeof WINDOWS_PAYLOAD_MANIFEST_SCHEMA_VERSION;
  readonly files: ReadonlyArray<WindowsPayloadFile>;
}

/** electron-builder's unpacked output folder (`computeAppOutDir` + `getArchSuffix`). */
export function windowsUnpackedDirName(arch: "x64" | "arm64"): string {
  return arch === "x64" ? "win-unpacked" : `win-${arch}-unpacked`;
}

function payloadFileProblem(file: unknown, index: number): string | undefined {
  if (typeof file !== "object" || file === null || Array.isArray(file)) {
    return `entry ${String(index)} is not an object`;
  }
  const { path, sha256 } = file as { readonly path?: unknown; readonly sha256?: unknown };
  if (
    typeof path !== "string" ||
    !PAYLOAD_PATH_PATTERN.test(path) ||
    path.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    return `entry ${String(index)} has an invalid path`;
  }
  if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) {
    return `entry ${String(index)} (${path}) has an invalid sha256`;
  }
  return undefined;
}

function validatedManifest(value: unknown): WindowsPayloadManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Windows payload manifest is not an object.");
  }
  const { schemaVersion, files } = value as {
    readonly schemaVersion?: unknown;
    readonly files?: unknown;
  };
  if (schemaVersion !== WINDOWS_PAYLOAD_MANIFEST_SCHEMA_VERSION) {
    throw new Error(
      `Windows payload manifest has schemaVersion ${String(schemaVersion)}; expected ${String(WINDOWS_PAYLOAD_MANIFEST_SCHEMA_VERSION)}.`,
    );
  }
  if (
    !Array.isArray(files) ||
    files.length === 0 ||
    files.length > WINDOWS_PAYLOAD_MANIFEST_MAX_FILES
  ) {
    throw new Error(
      `Windows payload manifest must list 1 to ${String(WINDOWS_PAYLOAD_MANIFEST_MAX_FILES)} files.`,
    );
  }
  const seen = new Set<string>();
  const parsed = files.map((file: unknown, index) => {
    const problem = payloadFileProblem(file, index);
    if (problem) throw new Error(`Windows payload manifest ${problem}.`);
    const { path, sha256 } = file as WindowsPayloadFile;
    // Windows paths are case-insensitive, so so is the duplicate check.
    const key = path.toLowerCase();
    if (seen.has(key)) throw new Error(`Windows payload manifest lists ${path} twice.`);
    seen.add(key);
    return { path, sha256 };
  });
  return { schemaVersion: WINDOWS_PAYLOAD_MANIFEST_SCHEMA_VERSION, files: parsed };
}

/** Serializes a manifest, rejecting anything the installer would refuse to read. */
export function formatWindowsPayloadManifest(files: ReadonlyArray<WindowsPayloadFile>): string {
  const text = `${JSON.stringify(
    validatedManifest({ schemaVersion: WINDOWS_PAYLOAD_MANIFEST_SCHEMA_VERSION, files }),
  )}\n`;
  if (Buffer.byteLength(text, "utf8") > WINDOWS_PAYLOAD_MANIFEST_MAX_BYTES) {
    throw new Error("Windows payload manifest is too large.");
  }
  return text;
}

/** Parses and validates a manifest written by {@link formatWindowsPayloadManifest}. */
export function parseWindowsPayloadManifest(text: string): WindowsPayloadManifest {
  if (Buffer.byteLength(text, "utf8") > WINDOWS_PAYLOAD_MANIFEST_MAX_BYTES) {
    throw new Error("Windows payload manifest is too large.");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("Windows payload manifest is not valid JSON.");
  }
  return validatedManifest(value);
}
