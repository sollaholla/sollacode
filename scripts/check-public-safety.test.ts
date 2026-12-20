// @effect-diagnostics nodeBuiltinImport:off - Exercises the Git hook in a real temporary repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { PNG } from "pngjs";
import { describe, expect, it } from "vite-plus/test";

import { addedLines, findProblem, hashTerm, termCandidates } from "./check-public-safety.ts";
import { pngProblem } from "./png-metadata.ts";

const rules = {
  termHashes: new Set([hashTerm("Harbor Light"), hashTerm("zephyrine"), hashTerm("10.9.8.7")]),
  localTerms: new Set(["quillfeather"]),
  checkNewTextPatterns: true,
};

describe("termCandidates", () => {
  it("finds a term however it is written", () => {
    for (const written of [
      "Harbor Light",
      "harbor-light",
      "HarborLight",
      "harborLightTests",
      "agent_harbor_light",
    ]) {
      expect(termCandidates(written).has("harborlight"), written).toBe(true);
    }
  });
});

describe("findProblem", () => {
  it("catches names on the private list in every spelling, without storing them", () => {
    expect(findProblem("Open the Harbor Light project", rules)).toContain("private list");
    expect(findProblem('label: "Zephyrine\'s Laptop"', rules)).toContain("private list");
    expect(findProblem("D:\\ZEPHYRINE\\Temp", rules)).toContain("private list");
    expect(findProblem("http://10.9.8.7:3773", rules)).toContain("private list");
  });

  it("catches a project on this computer that no list has heard of", () => {
    expect(findProblem("/Users/me/Desktop/QuillFeather/render.png", rules)).toContain(
      "this computer",
    );
  });

  it("catches a real tailnet address but not a made-up one", () => {
    expect(findProblem(`https://mac${".tail"}0a1b2c.ts.net/`, rules)).toContain("tailnet");
    expect(findProblem("https://studio-macbook.example.ts.net/", rules)).toBeNull();
  });

  it("catches real email addresses but not examples or package versions", () => {
    expect(findProblem(`from ${"person"}@${"company.io"}`, rules)).toContain("email");
    expect(findProblem("work@example.com", rules)).toBeNull();
    expect(findProblem("Co-Authored-By: Claude <noreply@anthropic.com>", rules)).toBeNull();
    expect(findProblem("pnpm@10.24.0 and @t3tools/contracts", rules)).toBeNull();
    for (const line of [
      "git@bitbucket.org:team/repo.git",
      "ssh://git@gitlab.example.test/group/project.git",
      "https://user:secret@fcm.googleapis.com/a",
      "patches/@effect__vitest@4.0.0-beta.102.patch",
      "email me@host.com/x.png",
    ]) {
      expect(findProblem(line, rules), line).toBeNull();
    }
  });

  it("allows upstream npm deprecation notices in pnpm-lock.yaml while still catching credentials and real emails elsewhere", () => {
    const deprecation = `    deprecated: Please update or contact ${"maintainer"}@${"pkg-registry.io"}`;
    expect(findProblem(deprecation, rules, "pnpm-lock.yaml")).toBeNull();
    expect(findProblem(deprecation, rules, "apps/web/src/app.ts")).toContain("email");
    expect(
      findProblem(`    note: contact ${"person"}@${"company.io"}`, rules, "pnpm-lock.yaml"),
    ).toContain("email");
    expect(
      findProblem(`    deprecated: leaked ${"ghp_"}${"a".repeat(24)}`, rules, "pnpm-lock.yaml"),
    ).toContain("GitHub");
  });

  it("catches credentials in new text", () => {
    expect(findProblem(`token: ${"ghp_"}${"a".repeat(24)}`, rules)).toContain("GitHub");
    expect(findProblem(`key: ${"sk-ant-"}${"a".repeat(24)}`, rules)).toContain("API key");
    expect(findProblem(`${"-----BEGIN "}PRIVATE KEY-----`, rules)).toContain("private key");
  });

  it("leaves ordinary code alone", () => {
    for (const line of [
      "const harbor = beacon;",
      "Scout (Studio Mac)",
      "/Users/me/report.pdf",
      "Fix the login bug",
    ]) {
      expect(findProblem(line, rules), line).toBeNull();
    }
  });

  it("does not hold old fixtures to the rules for new text", () => {
    expect(
      findProblem(`from ${"person"}@${"company.io"}`, { ...rules, checkNewTextPatterns: false }),
    ).toBeNull();
  });
});

describe("addedLines", () => {
  it("reads added lines and new paths, and skips removed ones", () => {
    const diff = ["+++ b/src/new-name.ts", "@@ -1 +1 @@", "-old line", "+new line"].join("\n");
    expect(addedLines(diff)).toEqual([
      { file: "src/new-name.ts", text: "src/new-name.ts" },
      { file: "src/new-name.ts", text: "new line" },
    ]);
  });
});

describe("PNG metadata", () => {
  const clean = PNG.sync.write(new PNG({ width: 1, height: 1 }));
  const chunk = (type: string, data: Buffer) => {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length);
    bytes.write(type, 4);
    data.copy(bytes, 8);
    bytes.writeUInt32BE(NodeZlib.crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const image = (...chunks: Buffer[]) =>
    Buffer.concat([clean.subarray(0, -12), ...chunks, clean.subarray(-12)]);
  const check = (data: Buffer) => pngProblem(data, (line) => findProblem(line, rules));
  const path = Buffer.from("/Users/me/private.png");
  const leak = image(chunk("tEXt", Buffer.concat([Buffer.from("File\0"), path])));
  it("checks plain and compressed fields without disclosing values", () => {
    expect(check(clean)).toBeNull();
    expect(check(image(chunk("tEXt", Buffer.from("Title\0Studio"))))).toBeNull();
    expect(check(leak)).toBe("local path in PNG metadata");
    for (const [type, header] of [
      ["zTXt", "File\0\0"],
      ["iTXt", "File\0\x01\0en\0\0"],
    ] as const) {
      expect(
        check(image(chunk(type, Buffer.concat([Buffer.from(header), NodeZlib.deflateSync(path)])))),
      ).toBe("local path in PNG metadata");
    }
    expect(check(image(chunk("iTXt", Buffer.from("File\0\0\0\0quillfeather\0ok"))))).toContain(
      "name from this computer",
    );
  });
  it("rejects bad lengths, checksums, compression and cumulative expansion", () => {
    const badLength = Buffer.from(clean);
    badLength.writeUInt32BE(0xffffffff, 8);
    const corrupt = Buffer.from(leak);
    corrupt.writeUInt32BE(0, corrupt.length - 16);
    const large = chunk(
      "zTXt",
      Buffer.concat([Buffer.from("Key\0\0"), NodeZlib.deflateSync(Buffer.alloc(35000, 97))]),
    );
    for (const bad of [
      clean.subarray(0, -1),
      badLength,
      corrupt,
      image(chunk("zTXt", Buffer.from("File\0\0bad"))),
      image(large, large),
    ]) {
      expect(check(bad)).toContain("invalid or oversized");
    }
  });
  it("checks exact index and historical blobs even after renames and removal", () => {
    const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "png-check-"));
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
      CI: "1",
      GIT_CONFIG_GLOBAL: NodeOS.devNull,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
    const run = (mode: string, input = "") =>
      NodeChildProcess.spawnSync(
        process.execPath,
        [NodePath.join(import.meta.dirname, "check-public-safety.ts"), mode, "origin"],
        { cwd, env, input, encoding: "utf8" },
      );
    try {
      git("init", "-q");
      git("config", "user.name", "Example");
      git("config", "user.email", "dev@example.com");
      NodeFS.writeFileSync(NodePath.join(cwd, "image.bin"), leak);
      git("add", "image.bin");
      expect(run("--tree").stderr).toContain("local path in PNG metadata");
      NodeFS.writeFileSync(NodePath.join(cwd, "image.bin"), clean);
      expect(run("--tree").status).toBe(0);
      expect(run("--staged").stderr).toContain("local path in PNG metadata");
      git("add", "image.bin");
      expect(run("--staged").status).toBe(0);
      NodeFS.writeFileSync(NodePath.join(cwd, "image.bin"), leak);
      git("add", "image.bin");
      git("commit", "-qm", "Initial art");
      git("restore", "image.bin");
      git("mv", "image.bin", "logo.png");
      git("commit", "-qm", "Move art");
      NodeFS.writeFileSync(NodePath.join(cwd, "logo.png"), clean);
      git("commit", "-qam", "Clean art");
      git("update-ref", "refs/remotes/private/main", "HEAD");
      const oid = git("rev-parse", "HEAD");
      const push = (base: string) =>
        run("--pre-push", `refs/heads/main ${oid} refs/heads/main ${base}\n`);
      const result = push("0".repeat(40));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("local path in PNG metadata");
      expect(result.stderr).not.toContain(path.toString());
      expect(push(git("rev-parse", "HEAD^")).status).toBe(0);
      const tagPush = (object: string, old = "0".repeat(40)) =>
        run("--pre-push", `refs/tags/art ${object} refs/tags/art ${old}\n`);
      for (const [name, target] of [
        ["blob", "HEAD~2:image.bin"],
        ["tree", "HEAD~2^{tree}"],
      ] as const) {
        git("tag", "-a", name, "-m", "Artwork", target);
        for (const ref of [target, name]) {
          const rejected = tagPush(git("rev-parse", ref));
          expect(rejected.status).toBe(1);
          expect(rejected.stderr).toContain("non-commit push target");
          expect(rejected.stderr).not.toContain(path.toString());
        }
      }
      git("tag", "-a", "release", "-m", "Release", "HEAD");
      expect(tagPush(git("rev-parse", "release"), git("rev-parse", "HEAD^")).status).toBe(0);
      expect(tagPush("0".repeat(40), oid).status).toBe(0);
    } finally {
      NodeFS.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
