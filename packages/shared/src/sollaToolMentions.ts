import type { SollaToolMentionEntry } from "@t3tools/contracts";

export interface SollaToolMentionItem {
  readonly type: "solla-tool";
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly referenceName: string;
}

export function sollaToolShortName(tool: SollaToolMentionEntry): string {
  const prefix = `${tool.category.slice("t3-".length).replaceAll("-", "_")}_`;
  return tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name;
}

export function searchSollaToolMentions(
  catalog: ReadonlyArray<SollaToolMentionEntry> | undefined,
  query: string,
): SollaToolMentionItem[] {
  const normalized = query.toLowerCase();
  if (
    !catalog ||
    (normalized !== "" && !"t3-".startsWith(normalized) && !normalized.startsWith("t3-"))
  ) {
    return [];
  }
  const separator = normalized.indexOf("/");
  const categoryQuery = separator < 0 ? normalized : normalized.slice(0, separator);
  const toolQuery = separator < 0 ? null : normalized.slice(separator + 1);
  const makeItem = (value: string, referenceName: string): SollaToolMentionItem => ({
    type: "solla-tool",
    id: `solla-tool:${value}`,
    label: `@${value}`,
    description: `Reference the ${referenceName} tool to your agent`,
    referenceName,
  });
  if (toolQuery === null) {
    return [...new Set(catalog.map((tool) => tool.category))]
      .filter((category) => category.startsWith(categoryQuery))
      .sort()
      .map((category) => makeItem(category, category));
  }
  return catalog
    .filter(
      (tool) =>
        tool.category === categoryQuery &&
        (tool.name.includes(toolQuery) || sollaToolShortName(tool).includes(toolQuery)),
    )
    .map((tool) => makeItem(`${tool.category}/${tool.name}`, tool.name));
}

/** Keep the reserved tool namespace out of bare file mentions. */
export function isSollaToolMentionBody(value: string): boolean {
  return /^t3-[a-z0-9-]+(?:\/[a-z0-9_-]+)?[.,;:!?]?$/i.test(value);
}

const SOLLA_TOOL_MENTION =
  /(?:^|[\s([{>"'`])@(t3-[a-z0-9-]+)(?:\/([a-z0-9_-]+))?(?![\w/-]|\.[\w])/gi;

export function* findSollaToolMentions(text: string) {
  if (!text.includes("@")) return;
  for (const match of text.matchAll(SOLLA_TOOL_MENTION)) {
    const source = match[0].slice(match[0].indexOf("@"));
    const start = match.index + match[0].length - source.length;
    yield {
      source,
      start,
      end: start + source.length,
      category: match[1]!.toLowerCase(),
      name: match[2]?.toLowerCase(),
    };
  }
}

export function resolveSollaToolMention<T extends SollaToolMentionEntry>(
  catalog: ReadonlyArray<T>,
  category: string,
  name: string | undefined,
): ReadonlyArray<T> {
  const tools = catalog.filter((tool) => tool.category === category);
  if (!name) return tools;
  const exact = tools.find((tool) => tool.name === name);
  if (exact) return [exact];
  const aliases = tools.filter((tool) => sollaToolShortName(tool) === name);
  return aliases.length === 1 ? aliases : [];
}
