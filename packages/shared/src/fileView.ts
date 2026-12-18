/**
 * The plain-HTTP file viewer: `GET /api/view/<absolute path>`.
 *
 * Chat file chips carry this as their real `href`, so a browser that follows
 * the link on its own — Safari's long-press preview, "Open in New Tab", a
 * copied link pasted into another tab — reaches a page the server actually
 * serves, instead of the raw filesystem path 404ing against the SPA shell.
 * The route answers with the file's bytes, or a listing when the path is a
 * folder. Authentication is the browser session cookie the app already holds,
 * which is what makes the same link work over Tailscale.
 *
 * Both sides of the wire share this module so the encoding cannot drift:
 * the web builds hrefs with {@link fileViewPath}, the server reads them back
 * with {@link decodeFileViewPath}.
 */
export const FILE_VIEW_ROUTE_PREFIX = "/api/view";
export const FILE_VIEW_TEXT_MAX_BYTES = 1024 * 1024;
export const EXECUTABLE_HEADER_SNIFF_BYTES = 4096;

const UNC_PATH_RE = /^[/\\]{2}/u;

/**
 * Returns true for network UNC and Windows device-prefix paths (`\\host\share`,
 * `//host/share`, mixed-slash `\/host\share` / `/\host/share`, `\\?\UNC\...`)
 * so local filesystem checks never trigger outbound SMB resolution on Windows.
 */
export function isUncPath(filePath: string): boolean {
  return UNC_PATH_RE.test(filePath);
}

/**
 * Whether a single path segment targets Git repository metadata (`.git`),
 * including Windows/NTFS trailing dots/spaces (`.git.`, `.git `) and NTFS
 * Alternate Data Streams (`.git::$DATA`, `.git.:$DATA`).
 */
export function isGitMetadataSegment(segment: string): boolean {
  const withoutAds = segment.split(":")[0] ?? segment;
  return withoutAds.replace(/[. ]+$/u, "").toLowerCase() === ".git";
}

/** Whether any segment of a slash-separated path targets `.git` metadata. */
export function hasGitMetadataSegment(filePath: string): boolean {
  return filePath.replaceAll("\\", "/").split("/").some(isGitMetadataSegment);
}

export function hasExecutableFileName(path: string): boolean {
  return /\.(?:exe|com|app|bat|cmd)[\\/]*$/iu.test(path);
}

/**
 * Extensions that OS shell verbs (`shell.openPath`) may execute directly
 * instead of opening in a passive viewer.
 */
export function hasShellExecutableExtension(path: string): boolean {
  return /\.(?:exe|com|app|bundle|bat|cmd|command|tool|dmg|pkg|mpkg|prefpane|msi|msp|msix|appx|iso|diagcab|vbs|vbe|ps1|scr|pif|lnk|wsf|jse|js|hta|chm|reg|msc|cpl|url|appref-ms|jar|sh|zsh|bash|csh|ksh|terminal|webloc|inetloc|workflow|action|scpt|scptd|applescript|appex|saver|plugin|qlgenerator|wdgt|appimage|desktop|run|bin)[\\/]*$/iu.test(
    path,
  );
}

const MACH_O_MAGICS = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe]);

function hasPeBinaryHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 64) return false;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const peOffset = header.getUint32(60, true);
  return (
    peOffset >= 64 && peOffset <= bytes.length - 24 && header.getUint32(peOffset) === 0x50450000
  );
}

/**
 * Detects native executable headers (PE/MZ, ELF, Mach-O, executable fat Mach-O)
 * or executable-bit shebang scripts from the leading bytes of a file.
 *
 * Leading ASCII `MZ` (`0x4d 0x5a`) is classified as a DOS/Windows binary only
 * when accompanied by a `PE\0\0` header or binary NUL bytes so plain UTF-8
 * text files starting with `"MZ"` are never misclassified as executables.
 */
export function hasExecutableBinaryHeader(bytes: Uint8Array, mode = 0): boolean {
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    if (hasPeBinaryHeader(bytes) || bytes.includes(0)) {
      return true;
    }
  }
  if (bytes.length >= 8) {
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic = header.getUint32(0);
    if (magic === 0x7f454c46 || MACH_O_MAGICS.has(magic)) {
      return true;
    }
    if ((magic === 0xcafebabe || magic === 0xcafebabf) && (mode & 0o111) !== 0) {
      const architectureCount = header.getUint32(4);
      if (architectureCount > 0 && architectureCount <= 32) {
        return true;
      }
    }
  }
  if ((mode & 0o111) !== 0 && bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) {
    return true;
  }
  return false;
}

function isCaseInsensitiveHostPlatform(): boolean {
  const globalProcess = (globalThis as { readonly process?: { readonly platform?: string } })
    .process;
  const platform = globalProcess?.platform;
  return platform === "darwin" || platform === "win32";
}

export function normalizeContainmentPath(
  filePath: string,
  options?: { readonly caseInsensitive?: boolean },
): string {
  const unified = filePath.replaceAll("\\", "/").replace(/\/+/g, "/");
  const isWindowsDriveRoot = /^[A-Za-z]:\/$/u.test(unified);
  const trimmed =
    unified.length > 1 && !isWindowsDriveRoot ? unified.replace(/\/+$/u, "") : unified;
  const caseInsensitive =
    options?.caseInsensitive ?? (isCaseInsensitiveHostPlatform() || /^[A-Za-z]:/u.test(trimmed));
  return caseInsensitive ? trimmed.toLowerCase() : trimmed;
}

/** Whether `canonicalPath` equals or sits strictly beneath `canonicalRoot`. */
export function isPathWithinCanonicalRoot(
  canonicalPath: string,
  canonicalRoot: string,
  options?: { readonly caseInsensitive?: boolean },
): boolean {
  if (isUncPath(canonicalPath) || isUncPath(canonicalRoot)) return false;
  const target = normalizeContainmentPath(canonicalPath, options);
  const root = normalizeContainmentPath(canonicalRoot, options);
  if (target === root) return true;
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return target.startsWith(prefix);
}

const SENSITIVE_HOME_RELATIVE_SEGMENTS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".docker/config.json",
  ".git-credentials",
  ".gitconfig",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zshenv.d",
  ".zlogout",
  ".bashrc",
  ".bashrc.d",
  ".bash_profile",
  ".bash_logout",
  ".profile",
  ".profile.d",
  ".inputrc",
  ".curlrc",
  ".wgetrc",
  ".local/bin",
  ".config/git",
  ".config/fish",
  ".config/zsh",
  ".config/bash",
  ".config/systemd",
  ".config/environment.d",
  ".config/gh",
  ".config/gcloud",
  ".config/glab-cli",
  ".config/muse",
  ".config/opencode",
  ".config/autostart",
  ".azure",
  ".claude",
  ".codex",
  ".cursor",
  ".deepcode",
  ".deepcode-plus",
  ".gemini",
  ".kimi-code",
  "Library/Keychains",
  "Library/LaunchAgents",
  "Library/LaunchDaemons",
  "Library/Application Support",
  "Library/Cookies",
  "Library/Group Containers",
  "Library/Mail",
  "Library/Messages",
  "Library/Safari",
  "AppData/Local",
  "AppData/Roaming",
] as const;

const SENSITIVE_NESTED_STATE_DIR_RE = /\/(?:\.t3|\.solla-code)\/(?:userdata|dev)(?:\/|$)/iu;

/**
 * Strict allowlist of user-facing workspace subdirectories permitted inside a
 * Solla `stateDir` (`userdata` / `dev`). Everything else under `stateDir` —
 * including `secrets`, `mcp-tools`, `browser-credentials.json`,
 * `browser-passkeys.json`, `saved-environments.json`, `state.sqlite*`,
 * `settings.json`, `logs`, `browser-artifacts`, and any future runtime state —
 * fails closed and is hard-denied.
 */
const ALLOWED_STATE_DIR_WORKSPACE_ENTRIES = ["agents", "orchestrator", "quick-chat"] as const;

const SENSITIVE_SYSTEM_PATHS = [
  "/etc/shadow",
  "/etc/gshadow",
  "/etc/master.passwd",
  "/private/etc/shadow",
  "/private/etc/gshadow",
  "/private/etc/master.passwd",
] as const;

/**
 * Serializable single source of truth for sensitive host path policy so
 * isolated runtime contexts (such as the TypeScript LSP worker thread) enforce
 * identical containment rules without duplicating blocklists.
 */
export const SENSITIVE_HOST_POLICY = {
  homeRelativeSegments: SENSITIVE_HOME_RELATIVE_SEGMENTS,
  allowedStateDirWorkspaceEntries: ALLOWED_STATE_DIR_WORKSPACE_ENTRIES,
  sensitiveSystemPaths: SENSITIVE_SYSTEM_PATHS,
  nestedStateDirPattern: SENSITIVE_NESTED_STATE_DIR_RE.source,
  uncPathPattern: UNC_PATH_RE.source,
} as const;

const CASE_INSENSITIVE = { caseInsensitive: true } as const;

function matchesSensitiveStateDirEntry(normalizedTarget: string, stateRoot: string): boolean {
  const root = normalizeContainmentPath(stateRoot, CASE_INSENSITIVE);
  if (!isPathWithinCanonicalRoot(normalizedTarget, root, CASE_INSENSITIVE)) return false;
  for (const allowedEntry of ALLOWED_STATE_DIR_WORKSPACE_ENTRIES) {
    if (isPathWithinCanonicalRoot(normalizedTarget, `${root}/${allowedEntry}`, CASE_INSENSITIVE)) {
      return false;
    }
  }
  return true;
}

/**
 * Paths that must never be served by `/api/view/*`, uploaded/published by
 * automation, inspected by LSP/debug/search helpers, or opened via desktop
 * `shell.openPath`: Solla's own runtime state/secrets/token/vault files,
 * `.git` repository metadata, network UNC paths, and standard host credential
 * stores. Comparisons are unconditionally case-insensitive so APFS/HFS+/NTFS
 * mixed-case paths cannot bypass them. Workspace folders under `stateDir`
 * (`agents`, `orchestrator`, `quick-chat`) remain accessible when registered
 * as workspaces.
 */
export function isHardDeniedSensitiveHostPath(
  canonicalPath: string,
  options: {
    readonly stateDir?: string | undefined;
    readonly baseDir?: string | undefined;
    readonly homeDir?: string | undefined;
  },
): boolean {
  if (isUncPath(canonicalPath) || hasGitMetadataSegment(canonicalPath)) {
    return true;
  }
  const normalizedTarget = normalizeContainmentPath(canonicalPath, CASE_INSENSITIVE);
  if (
    options.stateDir !== undefined &&
    options.stateDir.length > 0 &&
    matchesSensitiveStateDirEntry(normalizedTarget, options.stateDir)
  ) {
    return true;
  }
  if (options.baseDir !== undefined && options.baseDir.length > 0) {
    const base = normalizeContainmentPath(options.baseDir, CASE_INSENSITIVE);
    if (
      matchesSensitiveStateDirEntry(normalizedTarget, `${base}/userdata`) ||
      matchesSensitiveStateDirEntry(normalizedTarget, `${base}/dev`)
    ) {
      return true;
    }
  }
  for (const systemPath of SENSITIVE_SYSTEM_PATHS) {
    if (isPathWithinCanonicalRoot(normalizedTarget, systemPath, CASE_INSENSITIVE)) return true;
  }
  for (const nestedStateMatch of normalizedTarget.matchAll(
    new RegExp(SENSITIVE_NESTED_STATE_DIR_RE.source, "giu"),
  )) {
    const stateRootEnd = nestedStateMatch.index + nestedStateMatch[0].replace(/\/$/u, "").length;
    if (matchesSensitiveStateDirEntry(normalizedTarget, normalizedTarget.slice(0, stateRootEnd))) {
      return true;
    }
  }
  if (options.homeDir !== undefined && options.homeDir.length > 0) {
    const home = normalizeContainmentPath(options.homeDir, CASE_INSENSITIVE);
    if (
      matchesSensitiveStateDirEntry(normalizedTarget, `${home}/.solla-code/userdata`) ||
      matchesSensitiveStateDirEntry(normalizedTarget, `${home}/.solla-code/dev`) ||
      matchesSensitiveStateDirEntry(normalizedTarget, `${home}/.t3/userdata`) ||
      matchesSensitiveStateDirEntry(normalizedTarget, `${home}/.t3/dev`)
    ) {
      return true;
    }
    for (const rel of SENSITIVE_HOME_RELATIVE_SEGMENTS) {
      if (isPathWithinCanonicalRoot(normalizedTarget, `${home}/${rel}`, CASE_INSENSITIVE)) {
        return true;
      }
    }
  }
  return false;
}

const FORBIDDEN_WORKSPACE_SYSTEM_ROOTS = [
  "/etc",
  "/private/etc",
  "/System",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/root",
  "c:/windows",
  "c:/program files",
  "c:/program files (x86)",
  "c:/programdata",
] as const;

const FORBIDDEN_WORKSPACE_EXACT_DIRS = [
  "/var",
  "/private/var",
  "/tmp",
  "/private/tmp",
  "/Users",
  "/home",
  "/Volumes",
  "c:/users",
] as const;

/**
 * Paths that must never be registered as a Solla project workspace root or
 * git clone destination: network UNC shares, filesystem roots, bare `$HOME`,
 * OS system directories, and any hard-denied sensitive host/Solla path.
 * Comparisons are unconditionally case-insensitive so mixed-case macOS/Windows
 * paths cannot bypass containment. Ordinary subdirectories under `$HOME` (such
 * as `~/Documents/my-repo`) remain allowed.
 */
export function isForbiddenWorkspaceRootPath(
  canonicalPath: string,
  options: {
    readonly stateDir?: string | undefined;
    readonly baseDir?: string | undefined;
    readonly homeDir?: string | undefined;
  },
): boolean {
  if (
    isUncPath(canonicalPath) ||
    hasGitMetadataSegment(canonicalPath) ||
    isHardDeniedSensitiveHostPath(canonicalPath, options)
  ) {
    return true;
  }
  const normalizedTarget = normalizeContainmentPath(canonicalPath, CASE_INSENSITIVE);
  if (normalizedTarget === "/" || /^[a-z]:\/$/u.test(normalizedTarget)) {
    return true;
  }
  if (options.homeDir !== undefined && options.homeDir.length > 0) {
    const normalizedHome = normalizeContainmentPath(options.homeDir, CASE_INSENSITIVE);
    if (normalizedTarget === normalizedHome) {
      return true;
    }
  }
  for (const exactDir of FORBIDDEN_WORKSPACE_EXACT_DIRS) {
    if (normalizedTarget === normalizeContainmentPath(exactDir, CASE_INSENSITIVE)) {
      return true;
    }
  }
  for (const systemRoot of FORBIDDEN_WORKSPACE_SYSTEM_ROOTS) {
    if (isPathWithinCanonicalRoot(normalizedTarget, systemRoot, CASE_INSENSITIVE)) {
      return true;
    }
  }
  return false;
}

const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:[\\/]/;

/**
 * Host-relative viewer URL for one absolute path, or null when the path is
 * not absolute (a relative path has no meaning outside the thread's cwd, and
 * a UNC share is not something the viewer serves).
 */
export function fileViewPath(absolutePath: string): string | null {
  const normalized = absolutePath.replaceAll("\\", "/");
  const isWindowsDrive = WINDOWS_DRIVE_PATH_PATTERN.test(absolutePath);
  if (!isWindowsDrive && !normalized.startsWith("/")) return null;
  if (normalized.startsWith("//")) return null;
  if (normalized.includes("\0")) return null;
  const segments = (isWindowsDrive ? normalized : normalized.slice(1)).split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  return `${FILE_VIEW_ROUTE_PREFIX}/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`;
}

/**
 * The absolute path a viewer request names, or null when the request is not
 * for this route or names something the viewer must not resolve: a relative
 * path, a traversal segment, an embedded NUL, or undecodable escapes.
 */
export function decodeFileViewPath(pathname: string): string | null {
  const prefix = `${FILE_VIEW_ROUTE_PREFIX}/`;
  if (!pathname.startsWith(prefix)) return null;
  const encoded = pathname.slice(prefix.length);
  if (encoded.length === 0) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  // Reject leading slashes so `/${decoded}` can never form a `//host/share`
  // path that normalizes into a Windows UNC share (`\\host\share`).
  if (decoded.startsWith("/")) return null;
  const segments = decoded.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  const isWindowsDrive = /^[A-Za-z]:$/.test(segments[0] ?? "");
  if (isWindowsDrive) {
    return segments.length === 1 ? `${segments[0]}/` : segments.join("/");
  }
  return `/${decoded}`;
}
