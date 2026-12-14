/**
 * Rules for paths inside a verification snapshot. They come from a commit the
 * builder controls, so they are hostile input on every filesystem the runner
 * may write to, including case-insensitive and Windows ones.
 */

/** Runner-owned directory at the snapshot root holding output, temp and home. */
export const RUNNER_DIRECTORY = ".solla-verify";

const MAX_PATH_LENGTH = 4096;
const MAX_SEGMENT_LENGTH = 255;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/u;
// Characters Windows or git refuse in names, plus all control characters.
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\u0000-\u001f\u007f\\:*?"<>|]/u;

/** Why `path` cannot be written into a snapshot, or undefined when it can. */
export function repoPathProblem(path: string): string | undefined {
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) return "length";
  if (FORBIDDEN.test(path) || abortsWindowsPath(path)) return "character";
  const segments = path.split("/");
  for (const [index, segment] of segments.entries()) {
    if (segment === "" || segment === "." || segment === "..") return "segment";
    if (segment.length > MAX_SEGMENT_LENGTH) return "length";
    if (/[. ]$/u.test(segment)) return "trailing";
    // The same folding as collisions: `.gıt` or `.ſolla-verify` would land on
    // `.git` or the runner's folder on a case-insensitive filesystem.
    const folded = foldedPath(segment).toLowerCase();
    // `git~1` is the 8.3 short name Windows may give `.git`.
    if (folded === ".git" || folded === "git~1") return "git";
    // Any other `~<digit>` name could be the 8.3 alias NTFS gives a sibling
    // with a long name, so two committed paths would land in one place.
    if (/~\d/u.test(folded)) return "short-name";
    if (WINDOWS_DEVICE.test(folded.split(".")[0] ?? "")) return "device";
    if (index === 0 && folded === RUNNER_DIRECTORY) return "reserved";
  }
  return undefined;
}

/** Comparison key for case- and normalization-insensitive filesystems. */
/**
 * One code point's simple case mapping: the mapping when it stays one code
 * point, otherwise the code point itself (NTFS never expands `ß` to `SS`).
 */
const simpleCase = (char: string, map: (value: string) => string) => {
  const mapped = map(char);
  return [...mapped].length === 1 ? mapped : char;
};

/**
 * Comparison key for case- and normalization-insensitive filesystems. NTFS
 * compares names through an uppercase table, so lowercasing alone misses
 * pairs such as `σ` and `ς`, which both uppercase to `Σ`. Each code point is
 * lowercased and then uppercased, which joins every such pair; merging more
 * than a filesystem would only refuses a snapshot, never splits one.
 */
export const foldedPath = (path: string) =>
  [...path.normalize("NFC")]
    .map((char) =>
      simpleCase(
        simpleCase(char, (value) => value.toLowerCase()),
        (value) => value.toUpperCase(),
      ),
    )
    .join("");

/**
 * Tracks written paths so two entries that would land on the same file on a
 * case-insensitive filesystem, or a file that shadows a directory, are refused.
 */
export class PathCollisions {
  private readonly files = new Set<string>();
  /** Folded directory path to the exact spelling first seen. */
  private readonly directories = new Map<string, string>();

  /**
   * Records `path`; false when it collides with an earlier one, including a
   * directory spelled differently (`Tests/` and `tests/`), which a
   * case-insensitive filesystem would merge into one.
   */
  add(path: string): boolean {
    const folded = foldedPath(path);
    if (this.files.has(folded) || this.directories.has(folded)) return false;
    const segments = folded.split("/");
    const spelled = path.split("/");
    if (spelled.length !== segments.length) return false;
    for (let end = 1; end < segments.length; end++) {
      const directory = segments.slice(0, end).join("/");
      const spelling = spelled.slice(0, end).join("/");
      if (this.files.has(directory)) return false;
      const seen = this.directories.get(directory);
      if (seen !== undefined && seen !== spelling) return false;
      this.directories.set(directory, spelling);
    }
    this.files.add(folded);
    return true;
  }
}

/** True when `path` is `root` or lies beneath it, both as repository paths. */
export const isUnderRoot = (path: string, root: string) =>
  path === root || path.startsWith(root + "/");

/**
 * Whether a name could abort the Node process on Windows. libuv before 1.52
 * (the runtime Solla ships today) asserts while converting some code points
 * in a path, which kills the process past every error handler. Noncharacters
 * and the supplementary private-use planes are refused wherever a hostile
 * name could reach a filesystem call.
 */
export function abortsWindowsPath(name: string): boolean {
  for (const char of name) {
    const point = char.codePointAt(0)!;
    if (point >= 0xf0000 || (point >= 0xfdd0 && point <= 0xfdef) || (point & 0xfffe) === 0xfffe)
      return true;
  }
  return false;
}
