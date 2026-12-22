interface FileIdentity {
  readonly dev: string;
  readonly ino: string;
  /** Creation time in nanoseconds, or empty when it was not recorded. */
  readonly birth: string;
}

const integer = /^-?\d+$/u;
const versionPrefix = "v2/";

/** Format a directory identity: the folder, its `.git`, then any linked Git directory. */
export function formatVibeDirectoryIdentity(
  stats: ReadonlyArray<{
    readonly dev: bigint;
    readonly ino: bigint;
    readonly birthtimeNs: bigint;
    readonly ctimeNs: bigint;
  }>,
): string {
  // Filesystems without a creation time report zero or repeat the change time.
  const entries = stats.map(({ dev, ino, birthtimeNs, ctimeNs }) =>
    [dev, ino, birthtimeNs === 0n || birthtimeNs === ctimeNs ? "" : birthtimeNs].join(":"),
  );
  return versionPrefix + entries.join("/");
}

/** Read the current format and the older `dev:ino:`, `dev:ino:dev:ino` and six-part forms. */
function parseVibeDirectoryIdentity(value: string): ReadonlyArray<FileIdentity> | null {
  const entries: FileIdentity[] = [];
  if (value.startsWith(versionPrefix)) {
    for (const entry of value.slice(versionPrefix.length).split("/")) {
      const [dev = "", ino = "", birth, ...rest] = entry.split(":");
      if (birth === undefined || rest.length > 0) return null;
      entries.push({ dev, ino, birth });
    }
  } else {
    const parts = value.split(":");
    // A folder without `.git` was saved with a trailing separator.
    if (parts.length === 3 && parts[2] === "") parts.pop();
    if (parts.length % 2 !== 0) return null;
    for (let index = 0; index < parts.length; index += 2) {
      entries.push({ dev: parts[index] ?? "", ino: parts[index + 1] ?? "", birth: "" });
    }
  }
  const valid = entries.every(
    ({ dev, ino, birth }) =>
      integer.test(dev) && integer.test(ino) && (birth === "" || integer.test(birth)),
  );
  return valid && entries.length <= 3 ? entries : null;
}

/**
 * Compare a saved directory identity with the one on disk now. A restart can
 * give the same volume a new device number, so a different device is accepted
 * when every inode matches and no known creation time contradicts it. Creation
 * time is ignored on the same device because restoring an older modified time
 * can move it back on macOS.
 */
export function sameVibeDirectoryIdentity(saved: string, current: string): boolean {
  if (saved === current) return true;
  const before = parseVibeDirectoryIdentity(saved);
  const now = parseVibeDirectoryIdentity(current);
  if (!before || !now || before.length !== now.length) return false;
  return before.every((entry, index) => {
    const other = now[index];
    if (!other || entry.ino !== other.ino) return false;
    if (entry.dev === other.dev) return true;
    // An inode of zero means the filesystem has no usable file ids.
    if (entry.ino === "0") return false;
    return entry.birth === "" || other.birth === "" || entry.birth === other.birth;
  });
}

/**
 * Drop the leading device number from each `/`-separated `dev:ino...` part, for
 * comparing other saved checkout ids across restarts. Never save or send the result.
 */
export function identityWithoutDevice(identity: string): string {
  return identity
    .split("/")
    .map((part) => part.slice(part.indexOf(":") + 1))
    .join("/");
}
