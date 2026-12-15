// @effect-diagnostics nodeBuiltinImport:off - Tests standalone CI helper with real archives and files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  installPinnedCodex,
  sha256File,
  validatePinnedSpec,
  verifyChecksumOrRemove,
} from "./install-pinned-codex.ts";

const isWindows = NodePath.sep === "\\";

describe("install-pinned-codex", () => {
  it("refuses unpinned tags, bad asset names, bad binary paths, and invalid SHA-256 digests", () => {
    const valid = {
      tag: "rust-v0.177.4",
      asset: "codex-package-x86_64-unknown-linux-musl.tar.gz",
      sha256: "a".repeat(64),
      binaryRelpath: "bin/codex",
    };
    expect(validatePinnedSpec(valid)).toEqual({
      ...valid,
      version: "0.177.4",
      url: "https://github.com/openai/codex/releases/download/rust-v0.177.4/codex-package-x86_64-unknown-linux-musl.tar.gz",
    });

    expect(() => validatePinnedSpec({ ...valid, tag: "latest" })).toThrow(/unpinned/iu);
    expect(() => validatePinnedSpec({ ...valid, tag: "v0.177.4" })).toThrow(/unpinned/iu);
    expect(() => validatePinnedSpec({ ...valid, asset: "../escape.tar.gz" })).toThrow(/invalid/iu);
    expect(() => validatePinnedSpec({ ...valid, sha256: "deadbeef" })).toThrow(/SHA-256/iu);
    expect(() => validatePinnedSpec({ ...valid, binaryRelpath: "codex" })).toThrow(/binary/iu);
  });

  it("removes the archive and fails on a SHA-256 mismatch before extraction", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pinned-codex-mismatch-"));
    try {
      const archive = NodePath.join(root, "codex-package-test.tar.gz");
      NodeFS.writeFileSync(archive, "not-a-valid-release");
      await expect(verifyChecksumOrRemove(archive, "0".repeat(64))).rejects.toThrow(
        /SHA-256 mismatch/u,
      );
      expect(NodeFS.existsSync(archive)).toBe(false);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("verifies a pinned tarball, extracts the binary, removes the archive, and writes GITHUB_ENV", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pinned-codex-install-"));
    try {
      const stage = NodePath.join(root, "stage");
      const binDir = NodePath.join(stage, "bin");
      NodeFS.mkdirSync(binDir, { recursive: true });
      const relBinary = isWindows ? "bin/codex.exe" : "bin/codex";
      const binaryPathInStage = NodePath.join(stage, ...relBinary.split("/"));
      NodeFS.writeFileSync(binaryPathInStage, "#!/bin/sh\necho 'codex-cli 0.177.4'\n", {
        mode: 0o755,
      });

      const archive = NodePath.join(root, "codex-package-test.tar.gz");
      const tarBin = isWindows
        ? NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
        : "tar";
      const packed = NodeChildProcess.spawnSync(tarBin, ["-czf", archive, "-C", stage, relBinary], {
        encoding: "utf8",
      });
      expect(packed.status).toBe(0);
      const digest = await sha256File(archive);

      const dest = NodePath.join(root, "out");
      const githubEnv = NodePath.join(root, "github.env");
      const installed = await installPinnedCodex({
        tag: "rust-v0.177.4",
        asset: "codex-package-aarch64-apple-darwin.tar.gz",
        sha256: digest,
        binaryRelpath: relBinary,
        dest,
        githubEnvPath: githubEnv,
        sourceFile: archive,
        skipVersionCheck: isWindows,
      });

      expect(installed.version).toBe("0.177.4");
      expect(installed.sha256).toBe(digest);
      expect(NodeFS.existsSync(installed.binaryPath)).toBe(true);
      expect(
        NodeFS.existsSync(
          NodePath.join(dest, "codex-package-aarch64-apple-darwin.tar.gz.download"),
        ),
      ).toBe(false);
      expect(NodeFS.readFileSync(githubEnv, "utf8")).toBe(
        `T3_TEST_CODEX_BINARY=${installed.binaryPath}\n`,
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("pins Codex version and per-host SHA-256 checksums for macOS, Linux, and Windows in the CI workflow", () => {
    const workflowPath = NodePath.resolve(
      import.meta.dirname,
      "../.github/workflows/vibe-verification-sandbox.yml",
    );
    const yaml = NodeFS.readFileSync(workflowPath, "utf8");

    const tagMatch = /CODEX_RELEASE_TAG:\s*(rust-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/u.exec(yaml);
    expect(tagMatch?.[1]).toBeDefined();
    const tag = tagMatch![1]!;

    const hostPattern =
      /os:\s*(macos-[^\s]+|ubuntu-[^\s]+|windows-[^\s]+)\s+codex_asset:\s*([^\s]+)\s+codex_sha256:\s*([0-9a-f]{64})\s+codex_binary:\s*([^\s]+)/gu;
    const hosts = [...yaml.matchAll(hostPattern)];
    expect(hosts.length).toBe(3);

    const seenOsFamilies = new Set<string>();
    for (const match of hosts) {
      const os = match[1]!;
      const asset = match[2]!;
      const sha256 = match[3]!;
      const binaryRelpath = match[4]!;
      seenOsFamilies.add(os.split("-")[0]!);
      expect(() => validatePinnedSpec({ tag, asset, sha256, binaryRelpath })).not.toThrow();
    }
    expect([...seenOsFamilies].toSorted()).toEqual(["macos", "ubuntu", "windows"]);
    expect(yaml).toContain("apps/server/src/vibe/verification/runner.integration.test.ts");
    expect(yaml).toContain(
      "apps/server/src/vibe/verification/VibeVerification.integration.test.ts",
    );
    expect(yaml).toContain("T3_TEST_CODEX_BINARY");
    expect(yaml).toContain("(LINUX|HOST)_SANDBOX_SELF_TEST_REASON:");
    expect(yaml).not.toMatch(/releases\/latest/u);
    const summaryRedirectIndex = yaml.indexOf('} >> "${GITHUB_STEP_SUMMARY}"');
    const errorAnnotationIndex = yaml.indexOf('echo "::error title=');
    expect(summaryRedirectIndex).toBeGreaterThan(-1);
    expect(errorAnnotationIndex).toBeGreaterThan(summaryRedirectIndex);
  });
});
