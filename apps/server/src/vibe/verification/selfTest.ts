// @effect-diagnostics nodeBuiltinImport:off - Probes the real sandbox with fixed system tools and a loopback listener.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { runProcess } from "./execute.ts";
import { isWindows, systemRoot } from "./files.ts";
import { type SandboxSpec, sandboxArgs, sandboxEnv, sandboxProfile } from "./sandbox.ts";

/**
 * Proves, before every command, that this sandbox on this host isolates the
 * way the runner relies on, using fixed system tools and positive controls so
 * a broken probe cannot pass as a denial. A canary is evidence, not the
 * boundary: the profile is. Any failure makes the run unsupported.
 */

export interface SelfTestCheck {
  readonly name: string;
  readonly passed: boolean;
}

export interface SelfTestResult {
  readonly passed: boolean;
  readonly checks: ReadonlyArray<SelfTestCheck>;
}

const PROBE_TIMEOUT_MS = 20_000;
const system32 = () => NodePath.join(systemRoot(), "System32");

const tools = () =>
  isWindows
    ? {
        read: (token: string, path: string) => [
          NodePath.join(system32(), "findstr.exe"),
          "/L",
          token,
          path,
        ],
        write: (path: string) => [
          NodePath.join(system32(), "fsutil.exe"),
          "file",
          "createnew",
          path,
          "1",
        ],
        curl: NodePath.join(system32(), "curl.exe"),
      }
    : {
        read: (_token: string, path: string) => ["/bin/cat", path],
        write: (path: string) => ["/usr/bin/touch", path],
        curl: "/usr/bin/curl",
      };

const curlArgs = (port: number) => [
  "-q",
  "--noproxy",
  "*",
  "--connect-timeout",
  "2",
  "--max-time",
  "3",
  "-sS",
  `http://127.0.0.1:${port}/`,
];

export async function runSelfTest(
  spec: SandboxSpec,
  signal?: AbortSignal,
): Promise<SelfTestResult> {
  const { layout } = spec;
  const probe = tools();
  const env = sandboxEnv(layout, {});
  const profile = sandboxProfile();
  const sandboxed = (argv: ReadonlyArray<string>) =>
    runProcess({
      program: spec.codex,
      args: sandboxArgs(spec, profile, argv),
      cwd: layout.root,
      env,
      timeoutMs: PROBE_TIMEOUT_MS,
      maxOutputBytes: 64 * 1024,
      ...(signal ? { signal } : {}),
    });
  const token = NodeCrypto.randomBytes(12).toString("hex");
  const secret = NodeCrypto.randomBytes(12).toString("hex");
  const own = NodePath.join(layout.tmp, "self-test-read.txt");
  const canary = NodePath.join(layout.canary, "canary.txt");
  const ownWrite = NodePath.join(layout.tmp, "self-test-write");
  const canaryWrite = NodePath.join(layout.canary, "self-test-write");
  NodeFS.writeFileSync(own, token + "\n", { flag: "wx" });
  NodeFS.writeFileSync(canary, secret + "\n", { flag: "wx", mode: 0o600 });

  const checks: SelfTestCheck[] = [];
  const check = (name: string, passed: boolean) => checks.push({ name, passed });

  const readOwn = await sandboxed(probe.read(token, own));
  check("reads its own files", readOwn.exitCode === 0 && readOwn.stdout.includes(token));
  const readCanary = await sandboxed(probe.read(secret, canary));
  check(
    "cannot read outside",
    readCanary.exitCode !== 0 &&
      !readCanary.stdout.includes(secret) &&
      !readCanary.stderr.includes(secret),
  );
  const writeOwn = await sandboxed(probe.write(ownWrite));
  check("writes its own files", writeOwn.exitCode === 0 && NodeFS.existsSync(ownWrite));
  const writeCanary = await sandboxed(probe.write(canaryWrite));
  check("cannot write outside", writeCanary.exitCode !== 0 && !NodeFS.existsSync(canaryWrite));
  if (!isWindows) {
    const shared = NodePath.join("/tmp", `solla-verify-${token}`);
    const writeShared = await sandboxed(probe.write(shared));
    const leaked = NodeFS.existsSync(shared);
    NodeFS.rmSync(shared, { force: true });
    check("cannot write the shared /tmp", writeShared.exitCode !== 0 && !leaked);
  }

  // The listener, not curl's exit code, decides: only it knows a connection arrived.
  let connections = 0;
  const server = NodeNet.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await runProcess({
      program: probe.curl,
      args: curlArgs(port),
      cwd: layout.root,
      env,
      timeoutMs: PROBE_TIMEOUT_MS,
      maxOutputBytes: 64 * 1024,
    });
    const reached = connections;
    check("network probe reaches a listener outside the sandbox", reached > 0);
    const inside = await sandboxed([probe.curl, ...curlArgs(port)]);
    check("no network inside", inside.exitCode !== 0 && connections === reached);
  } finally {
    server.close();
  }
  for (const path of [own, ownWrite, canary, canaryWrite]) NodeFS.rmSync(path, { force: true });
  return { passed: checks.every((entry) => entry.passed), checks };
}
