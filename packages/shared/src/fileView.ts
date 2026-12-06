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

export function hasExecutableFileName(path: string): boolean {
  return /\.(?:exe|com|app|bat|cmd)[\\/]*$/iu.test(path);
}

/**
 * Extensions that OS shell verbs (`shell.openPath`) may execute directly
 * instead of opening in a passive viewer.
 */
export function hasShellExecutableExtension(path: string): boolean {
  return /\.(?:exe|com|app|bat|cmd|command|dmg|pkg|msi|vbs|vbe|ps1|scr|pif|lnk|wsf|jse|jar|sh|zsh|bash|csh|ksh|workflow|action|scpt|applescript|appimage|desktop|run|bin)[\\/]*$/iu.test(
    path,
  );
}

const MACH_O_MAGICS = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe]);

/**
 * Detects native executable headers (PE/MZ, ELF, Mach-O, executable fat Mach-O)
 * or executable-bit shebang scripts from the leading bytes of a file.
 */
export function hasExecutableBinaryHeader(bytes: Uint8Array, mode = 0): boolean {
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    return true;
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

function normalizeContainmentPath(filePath: string): string {
  const unified = filePath.replaceAll("\\", "/").replace(/\/+/g, "/");
  const isWindowsDriveRoot = /^[A-Za-z]:\/$/u.test(unified);
  const trimmed =
    unified.length > 1 && !isWindowsDriveRoot ? unified.replace(/\/+$/u, "") : unified;
  return /^[A-Za-z]:/u.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/** Whether `canonicalPath` equals or sits strictly beneath `canonicalRoot`. */
export function isPathWithinCanonicalRoot(canonicalPath: string, canonicalRoot: string): boolean {
  const target = normalizeContainmentPath(canonicalPath);
  const root = normalizeContainmentPath(canonicalRoot);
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
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".config/gh",
  ".config/opencode",
  ".config/autostart",
  ".claude",
  ".codex",
  ".cursor",
  "Library/Keychains",
  "Library/LaunchAgents",
  "Library/LaunchDaemons",
] as const;

const SENSITIVE_NESTED_STATE_DIR_RE = /\/(?:\.t3|\.solla-code)\/(?:userdata|dev)(?:\/|$)/iu;

const SENSITIVE_STATE_DIR_ENTRIES = [
  "secrets",
  "state.sqlite",
  "state.sqlite-wal",
  "state.sqlite-shm",
  "state.sqlite-journal",
  "settings.json",
  "keybindings.json",
  "server-runtime.json",
  "environment-id",
  "anonymous-id",
] as const;

const SENSITIVE_SYSTEM_PATHS = ["/etc/shadow", "/etc/gshadow", "/etc/master.passwd"] as const;

function matchesSensitiveStateDirEntry(normalizedTarget: string, stateRoot: string): boolean {
  const root = normalizeContainmentPath(stateRoot);
  if (!isPathWithinCanonicalRoot(normalizedTarget, root)) return false;
  for (const entry of SENSITIVE_STATE_DIR_ENTRIES) {
    if (isPathWithinCanonicalRoot(normalizedTarget, `${root}/${entry}`)) return true;
  }
  const relative = normalizedTarget.slice(root.endsWith("/") ? root.length : root.length + 1);
  if (/^state\.sqlite/iu.test(relative)) return true;
  return false;
}

/**
 * Paths that must never be served by `/api/view/*` or opened via desktop
 * `shell.openPath`: Solla's own secrets/database/settings files and standard
 * host credential stores. Workspace folders under `stateDir` (such as
 * `orchestrator` and `agents`) remain accessible when registered as workspaces.
 */
export function isHardDeniedSensitiveHostPath(
  canonicalPath: string,
  options: {
    readonly stateDir?: string | undefined;
    readonly baseDir?: string | undefined;
    readonly homeDir?: string | undefined;
  },
): boolean {
  const normalizedTarget = normalizeContainmentPath(canonicalPath);
  if (
    options.stateDir !== undefined &&
    options.stateDir.length > 0 &&
    matchesSensitiveStateDirEntry(normalizedTarget, options.stateDir)
  ) {
    return true;
  }
  if (options.baseDir !== undefined && options.baseDir.length > 0) {
    const base = normalizeContainmentPath(options.baseDir);
    if (
      matchesSensitiveStateDirEntry(normalizedTarget, `${base}/userdata`) ||
      matchesSensitiveStateDirEntry(normalizedTarget, `${base}/dev`)
    ) {
      return true;
    }
  }
  for (const systemPath of SENSITIVE_SYSTEM_PATHS) {
    if (isPathWithinCanonicalRoot(normalizedTarget, systemPath)) return true;
  }
  const nestedStateMatch = SENSITIVE_NESTED_STATE_DIR_RE.exec(normalizedTarget);
  if (nestedStateMatch !== null) {
    const stateRootEnd = nestedStateMatch.index + nestedStateMatch[0].replace(/\/$/u, "").length;
    if (matchesSensitiveStateDirEntry(normalizedTarget, normalizedTarget.slice(0, stateRootEnd))) {
      return true;
    }
  }
  if (options.homeDir !== undefined && options.homeDir.length > 0) {
    const home = normalizeContainmentPath(options.homeDir);
    if (
      matchesSensitiveStateDirEntry(normalizedTarget, `${home}/.solla-code/userdata`) ||
      matchesSensitiveStateDirEntry(normalizedTarget, `${home}/.solla-code/dev`) ||
      matchesSensitiveStateDirEntry(normalizedTarget, `${home}/.t3/userdata`) ||
      matchesSensitiveStateDirEntry(normalizedTarget, `${home}/.t3/dev`)
    ) {
      return true;
    }
    for (const rel of SENSITIVE_HOME_RELATIVE_SEGMENTS) {
      if (isPathWithinCanonicalRoot(normalizedTarget, `${home}/${rel}`)) {
        return true;
      }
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
  const segments = decoded.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  const isWindowsDrive = /^[A-Za-z]:$/.test(segments[0] ?? "");
  if (isWindowsDrive) {
    return segments.length === 1 ? `${segments[0]}/` : segments.join("/");
  }
  return `/${decoded}`;
}
