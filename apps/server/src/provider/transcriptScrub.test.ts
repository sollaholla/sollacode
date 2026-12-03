// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  findTranscriptMatches,
  scrubTranscripts,
  transcriptNeedles,
  transcriptRoots,
} from "./transcriptScrub.ts";

const SECRET_REPLY = 'The user replied:\nhunter2-"quoted"\n\nFollow that.';

describe("transcriptNeedles", () => {
  it("matches the text as it sits inside a JSON string", () => {
    const [needle] = transcriptNeedles([SECRET_REPLY]);
    expect(needle?.toString("utf8")).toBe(JSON.stringify(SECRET_REPLY).slice(1, -1));
  });

  it("skips text too short to be told apart", () => {
    expect(transcriptNeedles(["ok", "   "])).toEqual([]);
  });
});

describe("findTranscriptMatches", () => {
  it("skips a match that starts inside an escape sequence", () => {
    const needles = transcriptNeedles(["nope-secret"]);
    const content = Buffer.from(String.raw`{"a":"\nope-secret","b":"nope-secret"}`);
    const matches = findTranscriptMatches(content, needles);
    expect(matches).toHaveLength(1);
    expect(content.subarray(matches[0]!.offset - 1, matches[0]!.offset).toString()).toBe('"');
  });
});

describe("scrubTranscripts", () => {
  const made: string[] = [];
  afterEach(async () => {
    await Promise.all(
      made.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
    );
  });

  const tempRoot = async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "transcript-scrub-"));
    made.push(dir);
    return dir;
  };

  it("masks the text in place, keeping every line valid JSON of the same size", async () => {
    const root = await tempRoot();
    const project = NodePath.join(root, "-Users-me-project");
    await NodeFSP.mkdir(project, { recursive: true });
    const file = NodePath.join(project, "session.jsonl");
    const lines = [
      JSON.stringify({ type: "user", message: { content: SECRET_REPLY } }),
      JSON.stringify({ type: "assistant", message: { content: "Unrelated reply" } }),
    ];
    await NodeFSP.writeFile(file, `${lines.join("\n")}\n`);
    const before = (await NodeFSP.stat(file)).size;

    const result = await scrubTranscripts({ roots: [root], texts: [SECRET_REPLY], sinceMs: 0 });

    expect(result).toEqual({ filesChanged: 1, matches: 1 });
    const after = await NodeFSP.readFile(file, "utf8");
    expect(Buffer.byteLength(after)).toBe(before);
    expect(after).not.toContain("hunter2");
    const parsed = after
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { message: { content: string } });
    expect(parsed[0]?.message.content).toMatch(/^\*+$/u);
    expect(parsed[1]?.message.content).toBe("Unrelated reply");
  });

  it("finds a match that straddles two read chunks", async () => {
    const root = await tempRoot();
    const file = NodePath.join(root, "big.jsonl");
    const secret = "straddling-secret-value";
    // The secret starts a few bytes before the 4 MiB chunk boundary.
    const padding = "x".repeat(4 * 1024 * 1024 - 20);
    await NodeFSP.writeFile(file, `${JSON.stringify({ pad: padding, text: secret })}\n`);
    const before = (await NodeFSP.stat(file)).size;

    const result = await scrubTranscripts({ roots: [root], texts: [secret], sinceMs: 0 });

    expect(result).toEqual({ filesChanged: 1, matches: 1 });
    const after = await NodeFSP.readFile(file, "utf8");
    expect(Buffer.byteLength(after)).toBe(before);
    expect(after).not.toContain(secret);
    expect((JSON.parse(after) as { text: string }).text).toMatch(/^\*+$/u);
  });

  it("leaves files last written before the message alone", async () => {
    const root = await tempRoot();
    const file = NodePath.join(root, "old.jsonl");
    await NodeFSP.writeFile(file, `${JSON.stringify({ text: SECRET_REPLY })}\n`);
    const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await NodeFSP.utimes(file, old, old);

    const result = await scrubTranscripts({
      roots: [root],
      texts: [SECRET_REPLY],
      sinceMs: Date.now(),
    });

    expect(result.filesChanged).toBe(0);
    expect(await NodeFSP.readFile(file, "utf8")).toContain("hunter2");
  });

  it("finds Claude and Codex homes, configured ones included", () => {
    const roots = transcriptRoots({ CLAUDE_CONFIG_DIR: "/srv/claude", CODEX_HOME: "/srv/codex" });
    expect(roots).toContain(NodePath.resolve("/srv/claude/projects"));
    expect(roots).toContain(NodePath.resolve("/srv/codex/sessions"));
    expect(roots).toContain(NodePath.resolve(NodeOS.homedir(), ".claude", "projects"));
  });
});
