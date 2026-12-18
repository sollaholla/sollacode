// @effect-diagnostics nodeBuiltinImport:off - Written once per session start by the Claude adapter.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

/**
 * Skills Solla gives every Claude chat, as a local Claude Code plugin: its own
 * (below) and the Anthropic skills bundled with the server. Only a
 * skill's name and description sit in context until the model opens it, so
 * they cost little until they are used. Turned off with the `sollaSkills`
 * setting.
 */
export interface SollaSkill {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}

export const SOLLA_SKILLS: ReadonlyArray<SollaSkill> = [
  {
    name: "verify-before-done",
    description:
      "Use before telling the user a code change is finished, fixed, or working. Finds the project's own test, typecheck, and lint commands and runs the narrowest ones that cover the change.",
    body: `# Verify before done

1. Find the project's commands, in this order: its agent instructions (AGENTS.md, CLAUDE.md), then its manifests (package.json scripts, Makefile, pyproject.toml, Cargo.toml, justfile), then CI config (.github/workflows). Prefer what the instructions name; they may forbid repo-wide runs.
2. Run the smallest set that covers what you changed: the tests for the touched files, and typecheck and lint for the touched package. Run the full suite only when the change is broad or the instructions ask for it.
3. Read the output. If something fails, fix it and run it again. If a failure was there before your change, show that by running the same command on the unchanged code, and say so.
4. Report what you ran and what happened, failures included. Never write "should work" in place of a run. If you could not run something, say what and why.`,
  },
  {
    name: "fresh-eyes-review",
    description:
      "Use after finishing a change that touches several files or risky logic (concurrency, persistence, security, money), before reporting it done. Reviews the diff as a stranger would.",
    body: `# Fresh-eyes review

1. Collect the whole change: \`git diff\`, untracked files, and a two-line statement of what the task asked for.
2. For a small change, review it yourself as a stranger: read the diff top to bottom, then every changed function in full.
3. For a larger or risky change, start one read-only reviewer subagent. Give it the task statement and the diff, not your reasoning, and ask for correctness bugs, each with a concrete input that fails. Use one reviewer, not several.
4. Check every finding against the code before acting on it. Fix the real ones and verify again; drop the rest with a one-line reason.

Look for: unhandled errors and empty states; boundary and off-by-one cases; a path you changed whose sibling you did not (other callers, other platforms, the reverse operation); stale caches or state; races; and tests that pass for the wrong reason.`,
  },
  {
    name: "plan-first",
    description:
      "Use before a change that spans several files, lands in an unfamiliar codebase, or has an unclear design. Explore read-only, write a short plan, then implement.",
    body: `# Plan first

1. Explore before editing: find the entry points, how the codebase already does this kind of change, and the tests that cover the area.
2. Write a plan of at most ten lines: which files change and why, the approach, what could break, and how you will verify it.
3. If a decision only the user can make blocks the plan, ask once and briefly. Otherwise take the conventional option and say so.
4. Implement in small steps and verify as you go. When the code proves the plan wrong, fix the plan before continuing.

Skip this for a one-file fix you could describe in a sentence.`,
  },
];

export interface SollaSkillsStoreShape {
  readonly setEnabled: (threadId: string, enabled: boolean) => void;
  readonly isEnabled: (threadId: string) => boolean;
}

export function createSollaSkillsStore(): SollaSkillsStoreShape {
  const enabledThreads = new Set<string>();
  return {
    setEnabled: (threadId, enabled) => {
      if (enabled) enabledThreads.add(threadId);
      else enabledThreads.delete(threadId);
    },
    isEnabled: (threadId) => enabledThreads.has(threadId),
  };
}

export class SollaSkillsStore extends Context.Service<SollaSkillsStore, SollaSkillsStoreShape>()(
  "t3/provider/sollaSkills/SollaSkillsStore",
) {}

export const SollaSkillsStoreLive = Layer.sync(SollaSkillsStore, createSollaSkillsStore);

function skillFile(skill: SollaSkill): string {
  return `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}\n`;
}

/** Path of the plugin directory below Solla's state directory. */
export function sollaSkillsPluginDir(stateDir: string): string {
  return NodePath.join(stateDir, "claude-plugins", "solla");
}

/**
 * Third-party skills shipped with the server (`apps/server/resources/claude-skills`,
 * copied to `dist/claude-skills` by the build). The bundled server runs from
 * `dist`; in development this module runs from `src/provider`.
 */
export async function resolveBundledSkillsDir(): Promise<string | undefined> {
  for (const candidate of [
    NodePath.join(import.meta.dirname, "claude-skills"),
    NodePath.join(import.meta.dirname, "..", "..", "resources", "claude-skills"),
  ]) {
    const stat = await NodeFSP.stat(candidate).catch(() => undefined);
    if (stat?.isDirectory()) return candidate;
  }
  return undefined;
}

async function listFiles(root: string, relative = ""): Promise<ReadonlyArray<string>> {
  const entries = await NodeFSP.readdir(NodePath.join(root, relative), { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = NodePath.join(relative, entry.name);
      if (entry.isDirectory()) return listFiles(root, path);
      return Promise.resolve(entry.isFile() ? [path] : []);
    }),
  );
  return nested.flat();
}

async function bundledSkillNames(bundledDir: string | undefined): Promise<ReadonlyArray<string>> {
  if (!bundledDir) return [];
  const entries = await NodeFSP.readdir(bundledDir, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

async function writeIfChanged(file: string, contents: string | Buffer): Promise<void> {
  const current = await NodeFSP.readFile(file).catch(() => undefined);
  if (current?.equals(Buffer.isBuffer(contents) ? contents : Buffer.from(contents))) return;
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
  await NodeFSP.writeFile(file, contents);
}

/** Writes the plugin where it differs from this build's skills; returns its directory. */
export async function ensureSollaSkillsPlugin(
  stateDir: string,
  version: string,
  bundledDir?: string,
): Promise<string> {
  const dir = sollaSkillsPluginDir(stateDir);
  const bundled = await bundledSkillNames(bundledDir);
  await writeIfChanged(
    NodePath.join(dir, ".claude-plugin", "plugin.json"),
    `${JSON.stringify(
      { name: "solla", description: "Skills Solla Code gives every Claude chat.", version },
      null,
      2,
    )}\n`,
  );
  const names = new Set([...SOLLA_SKILLS.map((skill) => skill.name), ...bundled]);
  const existing = await NodeFSP.readdir(NodePath.join(dir, "skills")).catch(() => []);
  await Promise.all(
    existing
      .filter((name) => !names.has(name))
      .map((name) =>
        NodeFSP.rm(NodePath.join(dir, "skills", name), { recursive: true, force: true }),
      ),
  );
  await Promise.all(
    SOLLA_SKILLS.map((skill) =>
      writeIfChanged(NodePath.join(dir, "skills", skill.name, "SKILL.md"), skillFile(skill)),
    ),
  );
  for (const name of bundled) {
    const source = NodePath.join(bundledDir ?? "", name);
    for (const file of await listFiles(source)) {
      await writeIfChanged(
        NodePath.join(dir, "skills", name, file),
        await NodeFSP.readFile(NodePath.join(source, file)),
      );
    }
  }
  return dir;
}
