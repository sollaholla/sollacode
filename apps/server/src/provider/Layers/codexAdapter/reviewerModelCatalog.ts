// @effect-diagnostics nodeBuiltinImport:off - Private catalog files need synchronous Node fs and crypto calls.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expandHomePath } from "../../../pathExpansion.ts";

import {
  MAX_REVIEWER_MODELS,
  REVIEWER_CATALOG_DESCRIPTION,
} from "../codexSessionRuntime/reviewerIsolation.ts";
import { preparePrivateDirectory } from "./reviewWorkingDirectory.ts";

/**
 * Codex model catalog entries decide part of the tool surface on their own:
 * `experimental_supported_tools`, `multi_agent_version` and friends add
 * delegation, async messaging and clock tools that no feature flag removes.
 * A review session therefore runs on a copy of the user's cached catalog that
 * keeps only the fields below. Anything else, including fields a later Codex
 * adds, is dropped, so a new tool-enabling field cannot reach a reviewer.
 */
const KEPT_FIELDS = [
  "slug",
  "display_name",
  "default_reasoning_level",
  "supported_reasoning_levels",
  "visibility",
  "supported_in_api",
  "priority",
  "input_modalities",
  "context_window",
  "max_context_window",
  "effective_context_window_percent",
  "truncation_policy",
  "default_verbosity",
  "support_verbosity",
  "default_reasoning_summary",
  "tool_mode",
  "use_responses_lite",
  "supports_reasoning_effort_updates",
  "base_instructions",
] as const;

const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_INSTRUCTIONS = 512 * 1024;
const SLUG = /^[A-Za-z0-9._:-]{1,128}$/u;
const STALE_CATALOG_MS = 24 * 60 * 60 * 1000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function reviewerEntry(model: unknown): Record<string, unknown> | undefined {
  if (!isRecord(model) || typeof model.slug !== "string" || !SLUG.test(model.slug)) return;
  const template = isRecord(model.model_messages)
    ? model.model_messages.instructions_template
    : undefined;
  const instructions = typeof template === "string" ? template : model.base_instructions;
  if (typeof instructions !== "string" || instructions.length > MAX_INSTRUCTIONS) return;
  const entry: Record<string, unknown> = {};
  for (const field of KEPT_FIELDS) if (field in model) entry[field] = model[field];
  if (typeof template === "string") {
    delete entry.base_instructions;
    entry.model_messages = { instructions_template: template };
  }
  entry.description = REVIEWER_CATALOG_DESCRIPTION;
  entry.experimental_supported_tools = [];
  entry.shell_type = "disabled";
  entry.include_skills_usage_instructions = false;
  entry.include_plugin_usage_instructions = false;
  entry.include_apps_usage_instructions = false;
  return entry;
}

/** The reviewer copy of a parsed `models_cache.json`, or undefined when no entry is usable. */
export function reviewerModelCatalog(
  cache: unknown,
): { readonly models: ReadonlyArray<Record<string, unknown>> } | undefined {
  const cached: unknown = isRecord(cache) ? cache.models : undefined;
  if (!Array.isArray(cached) || cached.length > MAX_REVIEWER_MODELS) return;
  const models: Record<string, unknown>[] = [];
  for (const model of cached as ReadonlyArray<unknown>) {
    const entry = reviewerEntry(model);
    if (entry) models.push(entry);
  }
  if (models.length === 0 || new Set(models.map((model) => model.slug)).size !== models.length)
    return;
  return { models };
}

/**
 * Reads at most `max` bytes of a regular file. The path is opened without
 * following a final link and without blocking on a FIFO, then checked on the
 * descriptor, so a swapped path can neither stall the server nor be read
 * past its bound.
 */
function readBounded(path: string, max: number): string | undefined {
  const { O_RDONLY, O_NONBLOCK = 0, O_NOFOLLOW = 0 } = NodeFS.constants;
  let fd: number;
  try {
    fd = NodeFS.openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const stat = NodeFS.fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return undefined;
    // One spare byte shows a file that grew while it was read.
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = NodeFS.readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    return length === stat.size ? buffer.toString("utf8", 0, length) : undefined;
  } finally {
    NodeFS.closeSync(fd);
  }
}

function readCache(codexHome: string): unknown {
  const text = readBounded(NodePath.join(codexHome, "models_cache.json"), MAX_CACHE_BYTES);
  return text === undefined ? undefined : JSON.parse(text);
}

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

export interface ReviewerModelCatalogFile {
  readonly path: string;
  readonly sha256: string;
  readonly models: ReadonlyArray<string>;
}

/**
 * False once the catalog file holds anything other than what Solla wrote.
 * Checked before every review turn, after Codex has loaded it. A file that is
 * gone cannot feed Codex anything: cleanup by another Solla process may remove
 * it, and `model/list`, checked on the same turn, still proves the session runs
 * the reviewer catalog.
 */
export function reviewerCatalogIntact(catalog: ReviewerModelCatalogFile): boolean {
  try {
    if (!NodeFS.lstatSync(catalog.path, { throwIfNoEntry: false })) return true;
    return catalogMatches(catalog);
  } catch {
    return false;
  }
}

function catalogMatches(catalog: ReviewerModelCatalogFile): boolean {
  const text = readBounded(catalog.path, MAX_CACHE_BYTES);
  return text !== undefined && sha256(text) === catalog.sha256;
}

/**
 * Writes the reviewer catalog for `codexHome` into a private directory and
 * returns its path and model slugs, or undefined when Codex has no usable cached catalog or
 * the directory cannot be proven private. Files are content-addressed, so
 * concurrent reviews never overwrite one another.
 */
export function writeReviewerModelCatalog(
  codexHome: string,
  directory: string,
  now: number,
): ReviewerModelCatalogFile | undefined {
  try {
    const catalog = reviewerModelCatalog(readCache(codexHome));
    const root = catalog ? preparePrivateDirectory(directory) : undefined;
    if (!catalog || !root) return undefined;
    const text = JSON.stringify(catalog);
    const hash = sha256(text);
    const name = hash.slice(0, 32) + ".json";
    const target = NodePath.join(root, name);
    // Old catalogs from earlier cache refreshes. Every start refreshes the
    // timestamp of the catalog it uses, so only ones unused for a day go.
    for (const entry of NodeFS.readdirSync(root)) {
      const path = NodePath.join(root, entry);
      const stat = NodeFS.lstatSync(path, { throwIfNoEntry: false });
      if (entry !== name && stat && now - stat.mtimeMs > STALE_CATALOG_MS)
        NodeFS.rmSync(path, { force: true, recursive: stat.isDirectory() });
    }
    const file = {
      path: target,
      sha256: hash,
      models: catalog.models.map((model) => String(model.slug)),
    };
    if (catalogMatches(file)) {
      // Reuse counts as use: another review's cleanup must not take it.
      NodeFS.utimesSync(target, now / 1000, now / 1000);
      return file;
    }
    const temporary = target + "." + NodeCrypto.randomBytes(8).toString("hex") + ".tmp";
    NodeFS.writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    NodeFS.renameSync(temporary, target);
    return file;
  } catch {
    return undefined;
  }
}

/** The Codex home a session reads its cached catalog from, as Codex resolves it. */
export function codexHomeFor(homePath: string | undefined, environment: NodeJS.ProcessEnv): string {
  const configured = homePath || environment.CODEX_HOME;
  return configured ? expandHomePath(configured) : NodePath.join(NodeOS.homedir(), ".codex");
}
