// @effect-diagnostics nodeBuiltinImport:off - Exercises the plugin files on a real temporary directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { ensureSollaSkillsPlugin, resolveBundledSkillsDir, SOLLA_SKILLS } from "./sollaSkills.ts";

describe("ensureSollaSkillsPlugin", () => {
  it("writes a Claude Code plugin with one SKILL.md per skill and prunes old ones", async () => {
    const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-skills-"));
    try {
      const stale = NodePath.join(stateDir, "claude-plugins", "solla", "skills", "retired");
      await NodeFSP.mkdir(stale, { recursive: true });
      const dir = await ensureSollaSkillsPlugin(stateDir, "1.2.3");
      const manifest = JSON.parse(
        await NodeFSP.readFile(NodePath.join(dir, ".claude-plugin", "plugin.json"), "utf8"),
      );
      expect(manifest).toMatchObject({ name: "solla", version: "1.2.3" });
      expect((await NodeFSP.readdir(NodePath.join(dir, "skills"))).toSorted()).toEqual(
        SOLLA_SKILLS.map((skill) => skill.name).toSorted(),
      );
      const skill = await NodeFSP.readFile(
        NodePath.join(dir, "skills", "verify-before-done", "SKILL.md"),
        "utf8",
      );
      expect(skill.startsWith("---\nname: verify-before-done\ndescription: ")).toBe(true);
      const before = await NodeFSP.stat(NodePath.join(dir, "skills", "plan-first", "SKILL.md"));
      await ensureSollaSkillsPlugin(stateDir, "1.2.3");
      const after = await NodeFSP.stat(NodePath.join(dir, "skills", "plan-first", "SKILL.md"));
      expect(after.mtimeMs).toBe(before.mtimeMs);
    } finally {
      await NodeFSP.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("keeps each description short enough to sit in every session", () => {
    for (const skill of SOLLA_SKILLS) expect(skill.description.length).toBeLessThan(260);
  });

  it("copies the bundled Anthropic skills, licenses and reference files included", async () => {
    const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-skills-"));
    try {
      const bundledDir = await resolveBundledSkillsDir();
      expect(bundledDir).toBeDefined();
      const dir = await ensureSollaSkillsPlugin(stateDir, "1.2.3", bundledDir);
      const skills = await NodeFSP.readdir(NodePath.join(dir, "skills"));
      expect(skills).toEqual(expect.arrayContaining(["frontend-design", "mcp-builder"]));
      expect(skills).not.toContain("README.md");
      for (const name of ["frontend-design", "mcp-builder"]) {
        const skill = await NodeFSP.readFile(
          NodePath.join(dir, "skills", name, "SKILL.md"),
          "utf8",
        );
        expect(skill.startsWith(`---\nname: ${name}\n`)).toBe(true);
        await NodeFSP.access(NodePath.join(dir, "skills", name, "LICENSE.txt"));
      }
      await NodeFSP.access(
        NodePath.join(dir, "skills", "mcp-builder", "reference", "mcp_best_practices.md"),
      );
      // unslop: CC BY 4.0, its license beside it, and binary reference images copied intact.
      const unslop = await NodeFSP.readFile(
        NodePath.join(dir, "skills", "unslop", "SKILL.md"),
        "utf8",
      );
      expect(unslop.startsWith("---\nname: unslop\n")).toBe(true);
      expect(unslop).toContain("Damir Sokolovsky");
      await NodeFSP.access(NodePath.join(dir, "skills", "unslop", "LICENSE"));
      const image = "references/refs/unslop-hero-after.webp";
      expect(
        (await NodeFSP.readFile(NodePath.join(dir, "skills", "unslop", image))).equals(
          await NodeFSP.readFile(NodePath.join(bundledDir!, "unslop", image)),
        ),
      ).toBe(true);
      // A second session start keeps the bundled skills instead of pruning them.
      await ensureSollaSkillsPlugin(stateDir, "1.2.3", bundledDir);
      expect(await NodeFSP.readdir(NodePath.join(dir, "skills"))).toEqual(
        expect.arrayContaining(["frontend-design", "mcp-builder"]),
      );
    } finally {
      await NodeFSP.rm(stateDir, { recursive: true, force: true });
    }
  });
});
