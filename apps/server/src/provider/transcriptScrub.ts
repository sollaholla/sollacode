// @effect-diagnostics nodeBuiltinImport:off
// Positional in-place writes into a file another process appends to need a raw file handle.
/**
 * Blanking text out of provider CLI transcripts on this computer: Claude
 * Code's `projects/**.jsonl` and Codex's session rollouts.
 *
 * The CLIs append to these files while a session runs, so they are never
 * rewritten. Each match is overwritten in place with the same number of `*`
 * bytes: offsets stay valid for the next append, and the line stays valid
 * JSON, since a match is the text's JSON-escaped body and `*` needs no escape.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Files written before the text existed cannot hold it; this covers clock skew. */
const MODIFIED_SLACK_MS = 60_000;
/** Transcripts are read in pieces this size, so a large one never sits in memory. */
const CHUNK_BYTES = 4 * 1024 * 1024;
/** Text shorter than this is too likely to match something else. */
const MIN_NEEDLE_CHARS = 4;
const MASK_BYTE = 0x2a;
const BACKSLASH = 0x5c;

/** The bytes each text takes inside a JSON string, as the CLIs write it. */
export function transcriptNeedles(texts: ReadonlyArray<string>): ReadonlyArray<Buffer> {
  const seen = new Set<string>();
  const needles: Buffer[] = [];
  // Surrounding whitespace is what most often differs from what the CLI wrote.
  for (const text of texts.flatMap((value) => [value, value.trim()])) {
    if (text.trim().length < MIN_NEEDLE_CHARS) continue;
    const body = JSON.stringify(text).slice(1, -1);
    if (seen.has(body)) continue;
    seen.add(body);
    needles.push(Buffer.from(body, "utf8"));
  }
  // Longest first, so a whole message is masked before a shorter piece of it.
  return needles.toSorted((left, right) => right.length - left.length);
}

/**
 * Where the needles occur. A match preceded by an odd run of backslashes
 * starts mid-escape: it is not this text, and masking it would break the line.
 */
export function findTranscriptMatches(
  content: Buffer,
  needles: ReadonlyArray<Buffer>,
): ReadonlyArray<{ readonly offset: number; readonly length: number }> {
  const matches: Array<{ offset: number; length: number }> = [];
  for (const needle of needles) {
    let from = 0;
    for (;;) {
      const offset = content.indexOf(needle, from);
      if (offset === -1) break;
      let slashes = 0;
      for (let index = offset - 1; index >= 0 && content[index] === BACKSLASH; index -= 1) {
        slashes += 1;
      }
      if (slashes % 2 === 0) matches.push({ offset, length: needle.length });
      from = offset + needle.length;
    }
  }
  return matches;
}

/** The folders the CLIs keep transcripts in, for the default and configured homes. */
export function transcriptRoots(environment: NodeJS.ProcessEnv = process.env): string[] {
  const home = NodeOS.homedir();
  const claudeHomes = [environment.CLAUDE_CONFIG_DIR, NodePath.join(home, ".claude")];
  const codexHomes = [environment.CODEX_HOME, NodePath.join(home, ".codex")];
  const roots = [
    ...claudeHomes.map((dir) => (dir?.trim() ? NodePath.join(dir.trim(), "projects") : null)),
    ...codexHomes.flatMap((dir) =>
      dir?.trim()
        ? [NodePath.join(dir.trim(), "sessions"), NodePath.join(dir.trim(), "archived_sessions")]
        : [],
    ),
  ].filter((root): root is string => root !== null);
  return [...new Set(roots.map((root) => NodePath.resolve(root)))];
}

async function* transcriptFiles(root: string): AsyncGenerator<string> {
  let entries: ReadonlyArray<import("node:fs").Dirent>;
  try {
    entries = await NodeFSP.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    // Linked folders (an account's shadow home) are walked through their target root.
    if (entry.isSymbolicLink()) continue;
    const path = NodePath.join(root, entry.name);
    if (entry.isDirectory()) yield* transcriptFiles(path);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield path;
  }
}

export interface TranscriptScrubResult {
  readonly filesChanged: number;
  readonly matches: number;
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Masks the needles in one file, a chunk at a time with an overlap one byte
 * shorter than the longest needle, so a match across two chunks is still
 * found once. Bytes appended while it reads are left for no one: the text was
 * written before the scrub began.
 */
async function scrubFile(file: string, needles: ReadonlyArray<Buffer>): Promise<number> {
  const overlap = Math.max(0, ...needles.map((needle) => needle.length - 1));
  const handle = await NodeFSP.open(file, "r+");
  let masked = 0;
  try {
    const { size } = await handle.stat();
    let carry = Buffer.alloc(0);
    for (let position = 0; position < size; position += CHUNK_BYTES) {
      const length = Math.min(CHUNK_BYTES, size - position);
      const chunk = Buffer.alloc(length);
      const { bytesRead } = await handle.read(chunk, 0, length, position);
      const window = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
      const windowStart = position - carry.length;
      for (const match of findTranscriptMatches(window, needles)) {
        // Matches wholly inside the carried bytes were masked last round.
        if (match.offset + match.length <= carry.length) continue;
        await handle.write(
          Buffer.alloc(match.length, MASK_BYTE),
          0,
          match.length,
          windowStart + match.offset,
        );
        masked += 1;
      }
      carry = Buffer.from(window.subarray(Math.max(0, window.length - overlap)));
      await yieldToEventLoop();
    }
  } finally {
    await handle.close();
  }
  return masked;
}

/** Masks the texts in every transcript modified since `sinceMs`. */
export async function scrubTranscripts(input: {
  readonly roots: ReadonlyArray<string>;
  readonly texts: ReadonlyArray<string>;
  readonly sinceMs: number;
}): Promise<TranscriptScrubResult> {
  const needles = transcriptNeedles(input.texts);
  let filesChanged = 0;
  let matches = 0;
  if (needles.length === 0) return { filesChanged, matches };
  for (const root of input.roots) {
    for await (const file of transcriptFiles(root)) {
      let stat: import("node:fs").Stats;
      try {
        stat = await NodeFSP.stat(file);
      } catch {
        continue;
      }
      if (stat.mtimeMs < input.sinceMs - MODIFIED_SLACK_MS) continue;
      const masked = await scrubFile(file, needles).catch(() => 0);
      if (masked === 0) continue;
      filesChanged += 1;
      matches += masked;
    }
  }
  return { filesChanged, matches };
}
