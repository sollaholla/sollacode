// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Offline Git recovery tool.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { outgoingRules, redactMessageBody } from "./check-public-safety.ts";

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

function repair(args: string[]) {
  const keep = args[0] === "--keep";
  const [pin, ...targets] = keep ? args.slice(1) : args;
  const requested = new Set(targets);
  if (
    !pin ||
    !oid.test(pin) ||
    !targets.length ||
    targets.length > 100 ||
    requested.size !== targets.length ||
    targets.some((id) => !oid.test(id) || id.length !== pin.length)
  ) {
    throw new Error("Expected [--keep] <full commit ID> <full message commit ID>...");
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
  };
  if (env.GIT_OBJECT_DIRECTORY || env.GIT_ALTERNATE_OBJECT_DIRECTORIES || env.GIT_GRAFT_FILE)
    throw new Error("Use a normal checkout without object or graft overrides.");
  const git = (args: string[], input?: string) => {
    const result = NodeChildProcess.spawnSync("git", args, {
      env,
      input,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (result.status !== 0 || result.error) throw new Error("Git failed during " + args[0]);
    if (result.stdout.includes(0) || !Buffer.from(result.stdout.toString()).equals(result.stdout))
      throw new Error("Invalid or non-UTF-8 Git data.");
    return result.stdout.toString();
  };
  if (
    NodeFS.existsSync(git(["rev-parse", "--git-path", "info/grafts"]).trimEnd()) ||
    git(["rev-parse", "--is-shallow-repository"]).trim() !== "false" ||
    git(["cat-file", "-t", pin]).trim() !== "commit"
  )
    throw new Error("A full checkout without grafts and a pinned commit are required.");
  const boundary = () => git(["for-each-ref", "--format=%(objectname)", "refs/remotes/origin/"]);
  const before = boundary();
  if (!before) throw new Error("Missing origin tracking refs.");
  const outgoing = (tip: string) =>
    git(["rev-list", "--reverse", "--topo-order", "--parents", tip, "--not", "--remotes=origin"])
      .trim()
      .split("\n");
  const graph = outgoing(pin);
  if (graph.length > 20000) throw new Error("Outgoing history exceeds the recovery limit.");
  // Ask Git for the whole block, including custom keys and folded values. The
  // scanner's email exceptions cover only a subset of valid contributor credits.
  const trailers = (id: string) =>
    git([
      "log",
      "-1",
      "--no-notes",
      "--no-show-signature",
      "--pretty=format:%(trailers)",
      id,
      "--",
    ]);
  const rules = outgoingRules();
  const mapped = new Map<string, string>();
  const objects = git(["rev-parse", "--path-format=absolute", "--git-path", "objects"]).trimEnd();
  if (objects.includes(NodePath.delimiter)) throw new Error("Unsupported object directory.");
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "public-history-"));
  let retained = false;
  try {
    // The source object store is read-only to the writer. No ref or index is created.
    env.GIT_OBJECT_DIRECTORY = scratch;
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects;
    let bytes = 0;
    for (const row of graph) {
      const [id, ...parents] = row.split(" ");
      if (!id || !oid.test(id)) throw new Error("Invalid or empty outgoing history.");
      const edit = requested.delete(id);
      if (!edit && !parents.some((parent) => mapped.has(parent))) continue;
      const raw = git(["cat-file", "commit", id]);
      bytes += Buffer.byteLength(raw);
      if (bytes > 64 * 1024 * 1024) throw new Error("Commit data exceeds the recovery limit.");
      const split = raw.indexOf("\n\n");
      const headers = raw.slice(0, split).split("\n");
      if (
        split < 0 ||
        headers.some((line) => !/^(?:tree|parent|author|committer) /u.test(line)) ||
        headers.filter((line) => line.startsWith("parent ")).join("\n") !==
          parents.map((p) => "parent " + p).join("\n")
      )
        throw new Error("Refusing signed, grafted or unsupported commit " + id);
      const message = raw.slice(split + 2);
      const block = edit ? trailers(id) : "";
      const start = block ? message.lastIndexOf(block) : message.length;
      if (start < 0 || (start > 0 && block && message[start - 1] !== "\n"))
        throw new Error("Cannot locate original trailer block in " + id);
      const next = edit
        ? redactMessageBody(message.slice(0, start), rules) + message.slice(start)
        : message;
      if (edit && next === message) throw new Error("No flagged message lines in " + id);
      const rewritten =
        headers
          .map((line) =>
            line.startsWith("parent ")
              ? "parent " + (mapped.get(line.slice(7)) ?? line.slice(7))
              : line,
          )
          .join("\n") +
        "\n\n" +
        next;
      const replacement = git(["hash-object", "-t", "commit", "-w", "--stdin"], rewritten).trim();
      if (!oid.test(replacement)) throw new Error("Invalid replacement ID.");
      if (edit && trailers(replacement) !== block)
        throw new Error("Repair would change commit trailers in " + id);
      mapped.set(id, replacement);
    }
    const candidate = mapped.get(pin);
    if (!candidate || requested.size)
      throw new Error("Every selected commit must be outgoing and reachable.");
    // Identical messages can collapse two otherwise identical siblings into one commit.
    const expected = new Set(
      graph.map((row) =>
        row
          .split(" ")
          .map((id) => mapped.get(id) ?? id)
          .join(" "),
      ),
    );
    const actual = outgoing(candidate);
    if (
      actual.length !== graph.length ||
      actual.some((row) => !expected.delete(row)) ||
      expected.size
    )
      throw new Error("Repair would change the outgoing graph.");
    const scan = NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(import.meta.dirname, "check-public-safety.ts"), "--pre-push", "origin"],
      {
        env,
        input: "HEAD " + candidate + " refs/heads/candidate " + "0".repeat(pin.length) + "\n",
        stdio: ["pipe", "ignore", "ignore"],
      },
    );
    if (scan.status !== 0 || scan.error || before !== boundary())
      throw new Error("Outgoing safety check failed or origin changed. No candidate retained.");
    if (keep) {
      NodeFS.writeFileSync(
        NodePath.join(scratch, "mapping.json"),
        JSON.stringify({ pin, candidate, commits: Object.fromEntries(mapped) }),
        { flag: "wx", mode: 0o600 },
      );
      retained = true;
    }
    console.log(
      JSON.stringify({
        pin,
        candidate,
        checked: graph.length,
        rewritten: mapped.size,
        objectDirectory: keep ? scratch : null,
      }),
    );
  } finally {
    if (!retained) NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

try {
  repair(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "History repair failed.");
  process.exitCode = 1;
}
