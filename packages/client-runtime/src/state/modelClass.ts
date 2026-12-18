/**
 * The family a model belongs to, with versions, dates and release tags removed, so
 * `claude-opus-4-1-20250805` and `claude-opus-5-5[1m]` are both `claude-opus`, while
 * `gpt-5-mini` (`gpt-mini`) stays apart from `gpt-5.2` (`gpt`).
 *
 * Chats on the same provider and model class are the ones a person usually wants to
 * move together when that model stops: same capability tier, different version.
 */
export function modelClassOf(slug: string): string {
  const tokens = slug
    .toLowerCase()
    // Context-window and variant suffixes such as `[1m]`.
    .replace(/\[[^\]]*\]/gu, "")
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0 && !IGNORED_TOKEN_RE.test(token));
  return tokens.length === 0 ? slug.toLowerCase() : tokens.join("-");
}

/**
 * Version numbers (`5`, `4o`, `2.5` split into `2` and `5`), dates and release
 * channels. Tokens that start with a letter, like `o3` or `mini`, name a class.
 */
const IGNORED_TOKEN_RE = /^(?:\d[0-9a-z]*|v\d+|latest|preview|exp|experimental|beta|alpha)$/u;

export function sameModelClass(left: string, right: string): boolean {
  return modelClassOf(left) === modelClassOf(right);
}
