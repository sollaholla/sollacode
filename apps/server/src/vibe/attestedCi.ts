// @effect-diagnostics nodeBuiltinImport:off - Verify ownership and inode on the open descriptor with O_NOFOLLOW.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { DateTime, Schema } from "effect";
import type { VibeReviewEvidence } from "@t3tools/contracts";

const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u));
const count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000_000 }));
const hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const time = Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u));
const Trust = Schema.Struct({
  enabled: Schema.Literal(true),
  project: id,
  attester: id,
  publicKey: Schema.String,
});
const Envelope = Schema.Struct({
  payload: Schema.Struct({
    attester: id,
    project: id,
    revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{24}$/u)),
    commit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u)),
    criterion: Schema.String.check(Schema.isPattern(/^C[1-9][0-9]{0,2}$/u)),
    suite: id,
    host: id,
    tools: Schema.Array(Schema.Struct({ name: id, version: id })).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(16),
    ),
    started: time,
    ended: time,
    exit: Schema.Int.check(Schema.isBetween({ minimum: -2147483648, maximum: 4294967295 })),
    passed: count,
    failed: count,
    skipped: count,
    artifacts: Schema.Array(Schema.Struct({ name: id, sha256: hash })).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(32),
    ),
  }),
  signature: Schema.String,
});
type Context = { project: string; commit: string | null; revision: string };
type Attestation = NonNullable<VibeReviewEvidence["attestations"]>[number];
type Receipt = Attestation & { digest: string; blocker: string | null };
export type CiReport = { error: string } | { receipts: readonly Receipt[] };
const sha = (data: string | Buffer) => NodeCrypto.createHash("sha256").update(data).digest("hex");
const unsupported = "unsupported: attested CI disabled or attester unconfigured";

// Fixed system location, independent of HOME, dotenv, Solla home and repository settings.
// The administrator publishes complete files by atomic rename.
function readSystemFile(name: string, limit: number) {
  const platform = HostProcessPlatform.defaultValue();
  const parent = platform === "darwin" ? "/private/etc" : "/etc";
  const root = NodePath.join(parent, "solla-vibe-ci");
  for (const path of [parent, root]) {
    const stat = NodeFS.lstatSync(path);
    if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022) !== 0)
      throw new Error(unsupported);
  }
  const path = NodePath.join(root, name);
  const before = NodeFS.lstatSync(path);
  if (!before.isFile() || before.nlink !== 1) throw new Error(unsupported);
  const fd = NodeFS.openSync(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const stat = NodeFS.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino ||
      stat.nlink !== 1 ||
      stat.uid !== 0 ||
      (stat.mode & 0o022) !== 0
    )
      throw new Error(unsupported);
    if (stat.size > limit) return null;
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size <= limit) {
      const n = NodeFS.readSync(fd, bytes, size, bytes.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size > limit) return null;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, size),
    );
  } finally {
    NodeFS.closeSync(fd);
  }
}

// Compact round-trip rejects repeated keys, escaped aliases and ambiguous numbers.
// Reject excessive nesting before JSON.parse or recursive serialization.
function parse(text: string) {
  let depth = 0;
  let quoted = false;
  for (const c of text) {
    if (c === "\\") throw new Error("escapes are not supported");
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === "{" || c === "[") depth++;
    if (c === "}" || c === "]") depth--;
    if (depth < 0 || depth > 6) throw new Error("malformed");
  }
  const value: unknown = JSON.parse(text);
  if (JSON.stringify(value) !== text) throw new Error("malformed");
  return value;
}
function decode64(value: string, length: number) {
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== length || bytes.toString("base64") !== value)
    throw new Error("invalid base64");
  return bytes;
}
const decodeTrust = Schema.decodeUnknownSync(Trust);
const decodeEnvelope = Schema.decodeUnknownSync(Envelope);
const strict = { onExcessProperty: "error" } as const;
const unique = (entries: readonly { name: string }[]) =>
  new Set(entries.map((e) => e.name)).size === entries.length;

function resultBlocker(payload: typeof Envelope.Type.payload, ageMs: number) {
  if (ageMs > 86_400_000) return "stale CI receipt";
  if (payload.exit !== 0) return "CI exit " + payload.exit;
  if (payload.failed) return "CI tests failed";
  if (payload.skipped) return "CI tests skipped";
  if (!payload.passed) return "no CI tests passed";
  return null;
}

export function readCi(context: Context, now = DateTime.nowUnsafe().epochMilliseconds): CiReport {
  if (HostProcessPlatform.defaultValue() === "win32")
    return { error: "unsupported: cannot verify Windows ACLs" };
  if (!context.commit) return { error: "unsupported: no reviewed Git commit" };
  if (!/^[a-f0-9]{24}$/u.test(context.revision)) return { error: "invalid CI review revision" };
  const projectHash = sha(context.project);
  let trust, key, keySha256;
  try {
    const config = readSystemFile(projectHash + ".json", 1024);
    if (!config || Buffer.byteLength(config) > 1024) return { error: unsupported };
    trust = decodeTrust(parse(config), strict);
    if (trust.project !== context.project) return { error: unsupported };
    const raw = decode64(trust.publicKey, 32);
    keySha256 = sha(raw);
    key = NodeCrypto.createPublicKey({
      format: "der",
      type: "spki",
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]),
    });
  } catch {
    return { error: unsupported };
  }
  let text;
  try {
    text = readSystemFile(projectHash + "-" + context.revision + ".json", 49152);
  } catch {
    return { error: "missing or unreadable CI receipt bundle (check UTF-8)" };
  }
  if (text === null || Buffer.byteLength(text) > 49152)
    return { error: "oversized CI receipt bundle" };
  try {
    const values = parse(text);
    if (!Array.isArray(values) || !values.length || values.length > 32)
      return { error: "invalid CI receipt count" };
    const receipts: Receipt[] = [];
    for (const value of values) {
      const envelope = JSON.stringify(value);
      if (Buffer.byteLength(envelope) > 8192) return { error: "oversized CI receipt" };
      const { payload: p, signature } = decodeEnvelope(value, strict);
      if (JSON.stringify({ payload: p, signature }) !== envelope)
        return { error: "noncanonical CI receipt" };
      if (p.attester !== trust.attester) return { error: "unsupported: unknown CI attester" };
      const message = Buffer.from("solla-vibe-ci-v1\n" + JSON.stringify(p));
      if (!NodeCrypto.verify(null, message, key, decode64(signature, 64)))
        return { error: "invalid CI signature or tampered receipt (including artifact hashes)" };
      if (p.project !== context.project) return { error: "wrong CI project" };
      if (p.commit !== context.commit) return { error: "different CI commit" };
      if (p.revision !== context.revision) return { error: "stale CI review revision" };
      if (
        !unique(p.tools) ||
        !unique(p.artifacts) ||
        receipts.some((r) => r.criterion === p.criterion)
      )
        return { error: "duplicate CI criterion, tool or artifact" };
      const start = Date.parse(p.started),
        end = Date.parse(p.ended);
      if (
        DateTime.formatIso(DateTime.makeUnsafe(start)) !== p.started ||
        DateTime.formatIso(DateTime.makeUnsafe(end)) !== p.ended ||
        start > end ||
        end > now
      )
        return { error: "invalid CI time range" };
      receipts.push({
        criterion: p.criterion,
        keySha256,
        envelope,
        digest: sha(envelope),
        blocker: resultBlocker(p, now - end),
      });
    }
    return { receipts };
  } catch {
    return { error: "malformed CI receipt or encoding" };
  }
}

export function describeCi(report: CiReport, criterion?: string) {
  if ("error" in report) return report.error;
  if (!criterion)
    return JSON.stringify(
      report.receipts.map(({ criterion, digest, blocker }) => ({ criterion, digest, blocker })),
    );
  const receipt = report.receipts.find((r) => r.criterion === criterion);
  return receipt ? JSON.stringify(receipt) : "No verified receipt for this criterion.";
}
