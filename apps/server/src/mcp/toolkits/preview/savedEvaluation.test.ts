// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, realpath: vi.fn(actual.realpath) };
});

import {
  evaluationFileContents,
  realRoots,
  resolveSaveTarget,
  resolveUploadSource,
  writeEvaluatedFile,
} from "./savedEvaluation.ts";

const tempDir = (prefix: string) =>
  NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));

describe("evaluation results saved to a file", () => {
  it("writes a base64 data URL as the picture's bytes", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const file = evaluationFileContents(`data:image/png;base64,${png.toString("base64")}`);
    expect(file.contentType).toBe("image/png");
    expect(file.bytes.equals(png)).toBe(true);
  });

  it("writes a percent-encoded data URL, plain text, and JSON as they read", () => {
    const svg = evaluationFileContents("data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E");
    expect(svg.contentType).toBe("image/svg+xml");
    expect(svg.bytes.toString("utf8")).toBe("<svg/>");

    const text = evaluationFileContents("a, b, data:x,y");
    expect(text.contentType).toBe("text/plain");
    expect(text.bytes.toString("utf8")).toBe("a, b, data:x,y");

    const json = evaluationFileContents({ width: 640, height: 480 });
    expect(json.contentType).toBe("application/json");
    expect(JSON.parse(json.bytes.toString("utf8"))).toEqual({ width: 640, height: 480 });
  });

  it("saves inside an allowed folder, creating the folders on the way", async () => {
    const root = tempDir("save-root-");
    const target = await resolveSaveTarget(NodePath.join(root, "renders", "front.png"), [root]);
    expect(target).toBe(NodePath.join(root, "renders", "front.png"));
  });

  it("refuses a relative path, another folder, a sibling sharing the prefix, a link out, and a folder", async () => {
    const parent = tempDir("save-parent-");
    const root = NodePath.join(parent, "project");
    NodeFS.mkdirSync(root);
    NodeFS.mkdirSync(NodePath.join(parent, "project-other"));
    NodeFS.mkdirSync(NodePath.join(root, "shots.png"));
    const elsewhere = tempDir("save-elsewhere-");
    NodeFS.symlinkSync(elsewhere, NodePath.join(root, "escape"));
    NodeFS.symlinkSync(NodePath.join(elsewhere, "x.png"), NodePath.join(root, "pointer.png"));
    NodeFS.symlinkSync(
      NodePath.join(elsewhere, "missing-dir"),
      NodePath.join(root, "dangling-dir"),
    );
    const roots = await realRoots([root]);

    const refusal = async (path: string) => {
      try {
        await resolveSaveTarget(path, roots);
        return null;
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(await refusal("renders/front.png")).toMatch(/absolute path/);
    expect(await refusal(NodePath.join(elsewhere, "front.png"))).toMatch(/outside the folders/);
    expect(await refusal(NodePath.join(parent, "project-other", "front.png"))).toMatch(
      /outside the folders/,
    );
    expect(await refusal(NodePath.join(root, "escape", "front.png"))).toMatch(
      /outside the folders/,
    );
    expect(await refusal(NodePath.join(root, "pointer.png"))).toMatch(/link to nothing|outside/);
    expect(await refusal(NodePath.join(root, "dangling-dir", "child.png"))).toMatch(
      /link to nothing/,
    );
    expect(await refusal(NodePath.join(root, "shots.png"))).toMatch(/other than a file/);
    expect(await refusal(NodePath.join(root, ".git", "hooks", "pre-commit"))).toMatch(
      /repository metadata/,
    );
    expect(await refusal(NodePath.join(root, ".git.", "config"))).toMatch(/repository metadata/);
    expect(await refusal(NodePath.join(root, ".git::$DATA", "config"))).toMatch(
      /repository metadata/,
    );
    expect(await refusal(NodePath.join(root, ".t3", "settings.json"))).toMatch(
      /repository metadata/,
    );
    expect(await refusal(NodePath.join(root, "t3.json"))).toMatch(/repository metadata/);
    expect(await refusal(NodePath.join(root, "fine.png"))).toBeNull();
  });

  it("blocks sensitive host paths and re-verifies symlinks before writing", async () => {
    const parent = tempDir("save-sensitive-");
    const homeDir = NodePath.join(parent, "home");
    const baseDir = NodePath.join(homeDir, ".solla-code");
    const stateDir = NodePath.join(baseDir, "userdata");
    const sshDir = NodePath.join(homeDir, ".ssh");
    const workspaceDir = NodePath.join(homeDir, "acme");
    const outsideDir = tempDir("save-toctou-outside-");
    for (const dir of [stateDir, sshDir, workspaceDir]) {
      NodeFS.mkdirSync(dir, { recursive: true });
    }
    const roots = await realRoots([homeDir]);
    const options = {
      sensitiveHostOptions: { homeDir, baseDir, stateDir },
      caseInsensitive: true,
    };

    await expect(
      resolveSaveTarget(NodePath.join(sshDir, "authorized_keys"), roots, options),
    ).rejects.toThrow(/sensitive system or credential paths/);
    await expect(
      resolveSaveTarget(NodePath.join(stateDir, "state.sqlite"), roots, options),
    ).rejects.toThrow(/sensitive system or credential paths/);

    // Case-insensitive match accepts mixed-case root on case-insensitive platforms.
    const upperWorkspaceRoot = workspaceDir.toUpperCase();
    const okPath = NodePath.join(workspaceDir, "renders", "ok.png");
    const written = await writeEvaluatedFile(
      okPath,
      [upperWorkspaceRoot],
      Buffer.from("png-bytes"),
      options,
    );
    expect(NodeFS.readFileSync(written, "utf8")).toBe("png-bytes");

    // A symlink swapped to point outside after initial validation is refused on write.
    const swappedLink = NodePath.join(workspaceDir, "renders", "swapped.png");
    NodeFS.symlinkSync(NodePath.join(outsideDir, "pwn.txt"), swappedLink);
    await expect(
      writeEvaluatedFile(
        swappedLink,
        await realRoots([workspaceDir]),
        Buffer.from("nope"),
        options,
      ),
    ).rejects.toThrow(/link to nothing|outside/);
  });

  it("allows workspace and browser download uploads while blocking sensitive files and escapes", async () => {
    const parent = tempDir("upload-parent-");
    const homeDir = NodePath.join(parent, "home");
    const baseDir = NodePath.join(homeDir, ".solla-code");
    const stateDir = NodePath.join(baseDir, "userdata");
    const downloadsDir = NodePath.join(stateDir, "browser-artifacts", "downloads");
    const workspaceDir = NodePath.join(homeDir, "acme");
    const sshDir = NodePath.join(homeDir, ".ssh");
    const secretsDir = NodePath.join(stateDir, "secrets");
    const outsideDir = tempDir("upload-outside-");

    for (const dir of [downloadsDir, workspaceDir, sshDir, secretsDir]) {
      NodeFS.mkdirSync(dir, { recursive: true });
    }
    const workspaceFile = NodePath.join(workspaceDir, "logo.png");
    const downloadedFile = NodePath.join(downloadsDir, "invoice.pdf");
    const sshKey = NodePath.join(sshDir, "id_ed25519");
    const secretFile = NodePath.join(secretsDir, "token.json");
    const outsideFile = NodePath.join(outsideDir, "notes.txt");
    NodeFS.writeFileSync(workspaceFile, "png");
    NodeFS.writeFileSync(downloadedFile, "pdf");
    NodeFS.writeFileSync(sshKey, "key");
    NodeFS.writeFileSync(secretFile, "secret");
    NodeFS.writeFileSync(outsideFile, "outside");

    const linkToSsh = NodePath.join(workspaceDir, "link-ssh.txt");
    const linkOutside = NodePath.join(workspaceDir, "link-out.txt");
    const gitConfig = NodePath.join(workspaceDir, ".git", "config");
    const downloadsGitConfig = NodePath.join(downloadsDir, ".git", "config");
    const linkToGitConfig = NodePath.join(workspaceDir, "link-git.txt");
    NodeFS.mkdirSync(NodePath.dirname(gitConfig), { recursive: true });
    NodeFS.mkdirSync(NodePath.dirname(downloadsGitConfig), { recursive: true });
    NodeFS.writeFileSync(gitConfig, '[remote "origin"]\n');
    NodeFS.writeFileSync(downloadsGitConfig, "[core]\n");
    NodeFS.symlinkSync(sshKey, linkToSsh);
    NodeFS.symlinkSync(outsideFile, linkOutside);
    NodeFS.symlinkSync(gitConfig, linkToGitConfig);

    const roots = await realRoots([workspaceDir, downloadsDir]);
    const options = {
      sensitiveHostOptions: { homeDir, baseDir, stateDir },
      browserDownloadsDir: (await realRoots([downloadsDir]))[0],
    };

    expect(await resolveUploadSource(workspaceFile, roots, options)).toBe(workspaceFile);
    expect(await resolveUploadSource(downloadedFile, roots, options)).toBe(downloadedFile);

    const refusal = async (candidate: string) => {
      try {
        await resolveUploadSource(candidate, roots, options);
        return null;
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(await refusal("logo.png")).toMatch(/absolute path/);
    expect(await refusal(sshKey)).toMatch(/sensitive system or credential files/);
    expect(await refusal(secretFile)).toMatch(/sensitive system or credential files/);
    expect(await refusal(linkToSsh)).toMatch(/sensitive system or credential files/);
    expect(await refusal(gitConfig)).toMatch(/repository metadata/);
    expect(await refusal(downloadsGitConfig)).toMatch(/repository metadata/);
    expect(await refusal(linkToGitConfig)).toMatch(/repository metadata/);
    expect(await refusal(outsideFile)).toMatch(/outside the folders/);
    expect(await refusal(linkOutside)).toMatch(/outside the folders/);
    expect(await refusal(workspaceDir)).toMatch(/not a regular file/);
    for (const uncPath of [
      "\\\\attacker.example\\share\\file.png",
      "//attacker.example/share/file.png",
      "\\/attacker.example\\share\\file.png",
      "/\\attacker.example/share/file.png",
    ]) {
      expect(await refusal(uncPath)).toMatch(/network share paths/);
      await expect(resolveSaveTarget(uncPath, roots, options)).rejects.toThrow(
        /network share paths/,
      );
    }
    expect(
      await realRoots(["\\\\attacker.example\\share\\dir", "//attacker.example/share"]),
    ).toEqual([]);
    vi.mocked(NodeFSP.realpath).mockResolvedValueOnce("\\\\attacker.example\\share\\redirected");
    expect(await realRoots(["/tmp/link-to-unc"])).toEqual([]);
  });
});
