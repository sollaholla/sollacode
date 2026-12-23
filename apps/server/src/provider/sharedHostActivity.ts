import type { ThreadId } from "@t3tools/contracts";

/** A tool call can carry a whole file. The path that says where it runs comes early. */
const MAX_VALUES = 200;
const MAX_TEXT_CHARS = 16_384;

const endsPath = (next: string | undefined) => next === undefined || !/[\w.-]/u.test(next);

function mentions(text: string, directory: string): boolean {
  for (let at = text.indexOf(directory); at !== -1; at = text.indexOf(directory, at + 1)) {
    if (endsPath(text[at - 1]) && endsPath(text[at + directory.length])) return true;
  }
  return false;
}

/**
 * The chats whose working directory a native tool call names. The shared agent works for
 * many chats in one conversation, and its tool calls do not say which; most of them do
 * name a path. A directory two chats share, or one too short to be a project, names nobody.
 */
export function chatsWorkedOn(
  payload: unknown,
  directories: ReadonlyMap<ThreadId, string>,
): ReadonlyArray<ThreadId> {
  const owners = new Map<string, ThreadId | null>();
  for (const [chatId, raw] of directories) {
    const directory = raw.replace(/[\\/]+$/u, "");
    if (directory.split(/[\\/]/u).filter(Boolean).length < 2) continue;
    owners.set(directory, owners.has(directory) ? null : chatId);
  }
  if (owners.size === 0) return [];

  const found = new Set<string>();
  const queue: unknown[] = [payload];
  let textLeft = MAX_TEXT_CHARS;
  for (let seen = 0; seen < queue.length && seen < MAX_VALUES && textLeft > 0; seen += 1) {
    const value = queue[seen];
    if (typeof value === "string") {
      const text = value.slice(0, textLeft);
      textLeft -= text.length;
      for (const directory of owners.keys()) {
        if (!found.has(directory) && mentions(text, directory)) found.add(directory);
      }
    } else if (value !== null && typeof value === "object") {
      for (const entry of Object.values(value)) {
        if (queue.length >= MAX_VALUES) break;
        queue.push(entry);
      }
    }
  }
  // A chat in a folder inside another chat's folder: the path belongs to the inner one.
  const inside = (outer: string) =>
    [...found].some(
      (other) => other !== outer && other.startsWith(outer) && !endsName(other, outer),
    );
  return [...found].flatMap((directory) => {
    const owner = owners.get(directory);
    return owner && !inside(directory) ? [owner] : [];
  });
}

/** `/work/app-2` starts with `/work/app` without being inside it. */
const endsName = (longer: string, shorter: string) => !/[\\/]/u.test(longer[shorter.length] ?? "");
