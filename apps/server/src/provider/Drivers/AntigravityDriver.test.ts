// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import { layerTest } from "../../config.ts";
import { layerTest as serverSettingsLayerTest } from "../../serverSettings.ts";
import { AntigravityDriver, AntigravityProbeTimeout } from "./AntigravityDriver.ts";

/**
 * The driver now forks a periodic probe, so it needs the same demand gate and
 * settings source every other managed driver has. The stub always answers "no
 * demand", which keeps these tests to the single explicit probe they assert on
 * rather than racing a background refresh.
 */
const antigravityDriverTestLayers = Layer.mergeAll(
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({
    shouldRunScopeWork: () => Effect.succeed(false),
  } as never),
  serverSettingsLayerTest(),
);

it.live.each([
  { mode: "ready", installed: true, status: "ready", version: "1.2.3", models: 1 },
  { mode: "models-fail", installed: true, status: "error", version: "1.2.3", models: 0 },
  { mode: "version-fail", installed: true, status: "error", version: null, models: 1 },
  { mode: "missing", installed: false, status: "error", version: null, models: 0 },
])("reports the Antigravity CLI's $mode state without inferring authentication", (scenario) =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-probe-"))),
      (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
    );
    const binaryPath = NodePath.join(dir, "agy");
    if (scenario.mode !== "missing") {
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          binaryPath,
          `#!/usr/bin/env node
const version = process.argv[2] === '--version';
const failed = '${scenario.mode}' === (version ? 'version-fail' : 'models-fail');
// Output alone is not success: even a failed command can print plausible data.
console.log(version ? 'agy 1.2.3' : 'model-one\\tModel One');
process.exit(failed ? 4 : 0);
`,
          { mode: 0o755 },
        ),
      );
    }
    const instance = yield* AntigravityDriver.create({
      instanceId: ProviderInstanceId.make("antigravity-probe"),
      displayName: undefined,
      environment: [],
      enabled: true,
      config: { ...AntigravityDriver.defaultConfig(), binaryPath },
    }).pipe(
      Effect.provide(
        Layer.merge(
          antigravityDriverTestLayers,
          layerTest(dir, { prefix: "solla-agy-probe-home-" }),
        ),
      ),
    );
    const snapshot = yield* instance.snapshot.getSnapshot;
    expect(snapshot).toMatchObject({
      installed: scenario.installed,
      status: scenario.status,
      version: scenario.version,
      auth: { status: "unknown" },
    });
    expect(snapshot.models).toHaveLength(scenario.models);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("works the uninstall plan out again each time the CLI is checked", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-uninstall-")).then((path) =>
          NodeFSP.realpath(path),
        ),
      ),
      (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
    );
    // Where Google's install script puts it, so the plan is the one file.
    const binaryPath = NodePath.join(dir, ".local", "bin", "agy");
    const install = Effect.promise(async () => {
      await NodeFSP.mkdir(NodePath.dirname(binaryPath), { recursive: true });
      await NodeFSP.writeFile(
        binaryPath,
        `#!/usr/bin/env node
console.log(process.argv[2] === '--version' ? 'agy 1.2.3' : 'model-one\\tModel One');
`,
        { mode: 0o755 },
      );
    });
    // Created before the CLI exists: an instance resolves its capabilities
    // once, and what it resolved then must not be what it reports forever.
    const instance = yield* AntigravityDriver.create({
      instanceId: ProviderInstanceId.make("antigravity-uninstall"),
      displayName: undefined,
      environment: [],
      enabled: true,
      config: { ...AntigravityDriver.defaultConfig(), binaryPath },
    }).pipe(
      Effect.provide(
        Layer.merge(
          antigravityDriverTestLayers,
          layerTest(dir, { prefix: "solla-agy-uninstall-home-" }),
        ),
      ),
    );
    const plan = Effect.map(instance.snapshot.refresh, (snapshot) => ({
      installed: snapshot.installed,
      uninstall: snapshot.versionAdvisory?.uninstall ?? null,
    }));
    const hostPlan = Effect.map(
      instance.snapshot.maintenanceCapabilities.refresh ?? Effect.die("no refresh"),
      (capabilities) => capabilities.uninstall,
    );

    expect(yield* plan).toEqual({ installed: false, uninstall: null });
    expect(yield* hostPlan).toBeNull();

    yield* install;
    const files = { kind: "files", command: null, paths: [binaryPath] };
    expect(yield* plan).toEqual({ installed: true, uninstall: files });
    expect(yield* hostPlan).toMatchObject({ kind: "files" });

    // Removed: nothing left to uninstall, and nothing claims there is.
    yield* Effect.promise(() => NodeFSP.rm(binaryPath));
    expect(yield* plan).toEqual({ installed: false, uninstall: null });
    expect(yield* hostPlan).toBeNull();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each([0, 4])(
  "checks native authentication exit status %s and groups effort variants",
  (exitCode) =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-auth-probe-")),
        ),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const binaryPath = NodePath.join(dir, "agy");
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          binaryPath,
          `#!/usr/bin/env node
const arg = process.argv[2];
if (arg === '--version') console.log('agy 1.1.28');
else if (arg === 'models') console.log('gemini-flash-high\\tGemini Flash (High)\\ngemini-flash-low\\tGemini Flash (Low)');
else {
 require('node:fs').writeFileSync(process.argv[process.argv.indexOf('--log-file')+1], 'OAuth: authenticated successfully as fixture@example.com\\n');
 console.log('Gemini Models\\tWeekly Limit Remaining\\t0%\\t2026-09-11T18:30:48Z\\nClaude and GPT models\\tWeekly Limit Remaining\\t100%\\t2026-09-17T14:30:07Z'); process.exit(${exitCode});
}
`,
          { mode: 0o755 },
        ),
      );
      const instance = yield* AntigravityDriver.create({
        instanceId: ProviderInstanceId.make("agy-probe"),
        displayName: undefined,
        environment: [],
        enabled: true,
        config: {
          ...AntigravityDriver.defaultConfig(),
          binaryPath,
          customModels: ["gemini-flash", "gemini-flash-low"],
        },
      }).pipe(
        Effect.provide(
          Layer.merge(
            antigravityDriverTestLayers,
            layerTest(dir, { prefix: "solla-agy-auth-probe-home-" }),
          ),
        ),
      );
      const snapshot = yield* instance.snapshot.getSnapshot;
      expect(snapshot.auth.status).toBe(exitCode === 0 ? "authenticated" : "unknown");
      expect(snapshot.auth.email).toBe(exitCode === 0 ? "fixture@example.com" : undefined);
      expect(snapshot.accountUsage).toEqual(
        exitCode === 0
          ? {
              windows: [
                expect.objectContaining({
                  key: "gemini",
                  usedPercent: 100,
                  remainingPercent: 0,
                }),
                expect.objectContaining({
                  key: "claude-gpt",
                  usedPercent: 0,
                  remainingPercent: 100,
                }),
              ],
            }
          : undefined,
      );
      expect(snapshot.accountUsageReportedAt).toEqual(
        exitCode === 0 ? expect.any(String) : undefined,
      );
      expect(snapshot.models).toHaveLength(1);
      expect(snapshot.models[0]?.slug).toBe("gemini-flash");
      expect(snapshot.runtimeCapabilities?.textGeneration).toBe(true);
      expect(snapshot.runtimeCapabilities?.sharedBackend).toBe(true);
      expect(instance.adapter.capabilities.textGeneration).toBe(true);
      expect(instance.accountAuth).toHaveProperty("switchAccount");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "treats --version and models timeouts as transient warnings rather than reporting Antigravity uninstalled",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-timeout-"))),
        (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
      );
      const binaryPath = NodePath.join(dir, "agy");
      const modeFile = NodePath.join(dir, "mode.txt");
      yield* Effect.promise(() => NodeFSP.writeFile(modeFile, "ready"));
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          binaryPath,
          `#!/usr/bin/env node
const fs = require('node:fs');
const mode = fs.readFileSync('${modeFile.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}', 'utf8').trim();
const arg = process.argv[2];
if (mode === 'hang-version' && arg === '--version') {
  setTimeout(() => {}, 60000);
  return;
}
if (mode === 'hang-models' && arg === 'models') {
  setTimeout(() => {}, 60000);
  return;
}
if (arg === '--version') {
  console.log('agy 1.5.14');
} else if (arg === 'models') {
  console.log('gemini-4-neon-high\\tGemini 4 Neon (High)');
} else {
  const logIdx = process.argv.indexOf('--log-file');
  if (logIdx >= 0 && process.argv[logIdx + 1]) {
    fs.writeFileSync(process.argv[logIdx + 1], 'OAuth: authenticated successfully as fixture@example.com\\n');
  }
  console.log('Gemini Models\\tWeekly Limit Remaining\\t80%\\t2026-09-11T18:30:48Z');
}
`,
          { mode: 0o755 },
        ),
      );

      const instance = yield* AntigravityDriver.create({
        instanceId: ProviderInstanceId.make("antigravity-timeout"),
        displayName: undefined,
        environment: [],
        enabled: true,
        config: { ...AntigravityDriver.defaultConfig(), binaryPath },
      }).pipe(
        Effect.provideService(AntigravityProbeTimeout, "1 second"),
        Effect.provide(
          Layer.merge(
            antigravityDriverTestLayers,
            layerTest(dir, { prefix: "solla-agy-timeout-home-" }),
          ),
        ),
      );

      const initial = yield* instance.snapshot.getSnapshot;
      expect(initial.status).toBe("ready");
      expect(initial.installed).toBe(true);
      expect(initial.auth.status).toBe("authenticated");
      expect(initial.models).toHaveLength(1);

      // Simulate a busy machine timing out `agy --version`: must NOT claim uninstalled.
      yield* Effect.promise(() => NodeFSP.writeFile(modeFile, "hang-version"));
      const afterVersionTimeout = yield* instance.snapshot.refresh;
      expect(afterVersionTimeout.installed).toBe(true);
      expect(afterVersionTimeout.status).toBe("warning");
      expect(afterVersionTimeout.auth.status).toBe("authenticated");
      expect(afterVersionTimeout.models).toHaveLength(1);
      expect(afterVersionTimeout.message).not.toContain("Install Antigravity");
      expect(afterVersionTimeout.message).toMatch(/Reconnecting to Antigravity|timed out/i);

      // Simulate `agy models` timing out while `--version` succeeds: stays warning & retains models.
      yield* Effect.promise(() => NodeFSP.writeFile(modeFile, "hang-models"));
      const afterModelsTimeout = yield* instance.snapshot.refresh;
      expect(afterModelsTimeout.installed).toBe(true);
      expect(afterModelsTimeout.status).toBe("warning");
      expect(afterModelsTimeout.models).toHaveLength(1);
      expect(afterModelsTimeout.message).not.toContain("Install Antigravity");
      expect(afterModelsTimeout.message).toMatch(/timed out|Reconnecting to Antigravity/i);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "retains auth and account usage across transient /usage failures, retries once, and clears on explicit sign-out",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-usage-"))),
        (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
      );
      const binaryPath = NodePath.join(dir, "agy");
      const modeFile = NodePath.join(dir, "mode.txt");
      const attemptsFile = NodePath.join(dir, "attempts.txt");
      yield* Effect.promise(() => NodeFSP.writeFile(modeFile, "ok"));
      yield* Effect.promise(() => NodeFSP.writeFile(attemptsFile, "0"));
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          binaryPath,
          `#!/usr/bin/env node
const fs = require('node:fs');
const mode = fs.readFileSync('${modeFile.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}', 'utf8').trim();
const attemptsPath = '${attemptsFile.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}';
const arg = process.argv[2];
if (arg === '--version') {
  console.log('agy 1.5.14');
  process.exit(0);
}
if (arg === 'models') {
  console.log('gemini-4-neon-high\\tGemini 4 Neon (High)');
  process.exit(0);
}
const count = Number(fs.readFileSync(attemptsPath, 'utf8').trim() || '0') + 1;
fs.writeFileSync(attemptsPath, String(count));
const logIdx = process.argv.indexOf('--log-file');
const writeIdentity = (email) => {
  if (logIdx >= 0 && process.argv[logIdx + 1]) {
    fs.writeFileSync(process.argv[logIdx + 1], 'OAuth: authenticated successfully as ' + email + '\\n');
  }
};
if (mode === 'ok') {
  writeIdentity('fixture@example.com');
  console.log('Gemini Models\\tWeekly Limit Remaining\\t75%\\t2026-11-30T18:30:48Z');
  process.exit(0);
}
if (mode === 'fail-usage') {
  console.error('transient RPC timeout');
  process.exit(1);
}
if (mode === 'flaky-once') {
  if (count === 1) {
    console.error('transient hiccup');
    process.exit(1);
  }
  // Omit the log line to verify lastKnownAuth email is preserved across warm calls.
  console.log('Gemini Models\\tWeekly Limit Remaining\\t60%\\t2026-11-30T18:30:48Z');
  process.exit(0);
}
if (mode === 'signed-out') {
  console.error('Authentication required: not signed in');
  process.exit(1);
}
`,
          { mode: 0o755 },
        ),
      );

      const instance = yield* AntigravityDriver.create({
        instanceId: ProviderInstanceId.make("antigravity-usage-stability"),
        displayName: undefined,
        environment: [],
        enabled: true,
        config: { ...AntigravityDriver.defaultConfig(), binaryPath },
      }).pipe(
        Effect.provideService(AntigravityProbeTimeout, "2 seconds"),
        Effect.provide(
          Layer.merge(
            antigravityDriverTestLayers,
            layerTest(dir, { prefix: "solla-agy-usage-home-" }),
          ),
        ),
      );

      const initial = yield* instance.snapshot.getSnapshot;
      expect(initial.status).toBe("ready");
      expect(initial.auth).toEqual({
        status: "authenticated",
        type: "Google account",
        email: "fixture@example.com",
      });
      expect(initial.accountUsageStatus).toEqual({ state: "available" });
      expect(initial.accountUsage).toMatchObject({
        windows: [expect.objectContaining({ key: "gemini", usedPercent: 25 })],
      });

      // Transient /usage failure must NOT wipe auth or usage to Unavailable.
      yield* Effect.promise(() => NodeFSP.writeFile(modeFile, "fail-usage"));
      const afterTransient = yield* instance.snapshot.refresh;
      expect(afterTransient.status).toBe("ready");
      expect(afterTransient.auth).toEqual(initial.auth);
      expect(afterTransient.accountUsage).toEqual(initial.accountUsage);
      expect(afterTransient.accountUsageReportedAt).toBe(initial.accountUsageReportedAt);
      expect(afterTransient.accountUsageStatus?.state).toBe("error");

      // A flaky first attempt succeeds automatically on the built-in single retry
      // and keeps the known email even if diagnostics omitted the OAuth log line.
      yield* Effect.promise(() => NodeFSP.writeFile(attemptsFile, "0"));
      yield* Effect.promise(() => NodeFSP.writeFile(modeFile, "flaky-once"));
      const afterFlaky = yield* instance.snapshot.refresh;
      expect(afterFlaky.auth).toEqual(initial.auth);
      expect(afterFlaky.accountUsageStatus).toEqual({ state: "available" });
      expect(afterFlaky.accountUsage).toMatchObject({
        windows: [expect.objectContaining({ key: "gemini", usedPercent: 40 })],
      });

      // Explicit sign-out clears both auth and retained usage immediately.
      yield* Effect.promise(() => NodeFSP.writeFile(modeFile, "signed-out"));
      const afterLogout = yield* instance.snapshot.refresh;
      expect(afterLogout.auth).toEqual({ status: "unauthenticated" });
      expect(afterLogout.accountUsage).toBeUndefined();
      expect(afterLogout.accountUsageReportedAt).toBeUndefined();
      expect(afterLogout.accountUsageStatus?.state).toBe("unavailable");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "clears stale usage and updates auth immediately when an external login changes the signed-in account",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-ext-switch-")),
        ),
        (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
      );
      const binaryPath = NodePath.join(dir, "agy");
      const accountFile = NodePath.join(dir, "account.txt");
      yield* Effect.promise(() => NodeFSP.writeFile(accountFile, "former@example.com|0"));
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          binaryPath,
          `#!/usr/bin/env node
const fs = require('node:fs');
const arg = process.argv[2];
if (arg === '--version') {
  console.log('agy 1.5.25');
  process.exit(0);
}
if (arg === 'models') {
  console.log('gemini-4-neon-high\\tGemini 4 Neon (High)');
  process.exit(0);
}
const [email, remaining] = fs.readFileSync('${accountFile.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}', 'utf8').trim().split('|');
const logIdx = process.argv.indexOf('--log-file');
if (logIdx >= 0 && process.argv[logIdx + 1]) {
  fs.writeFileSync(process.argv[logIdx + 1], 'OAuth: authenticated successfully as ' + email + '\\n');
}
console.log('Gemini Models\\tWeekly Limit Remaining\\t' + remaining + '%\\t2026-12-10T18:30:48Z');
`,
          { mode: 0o755 },
        ),
      );

      const instance = yield* AntigravityDriver.create({
        instanceId: ProviderInstanceId.make("antigravity-ext-switch"),
        displayName: undefined,
        environment: [],
        enabled: true,
        config: { ...AntigravityDriver.defaultConfig(), binaryPath },
      }).pipe(
        Effect.provideService(AntigravityProbeTimeout, "2 seconds"),
        Effect.provide(
          Layer.merge(
            antigravityDriverTestLayers,
            layerTest(dir, { prefix: "solla-agy-ext-switch-home-" }),
          ),
        ),
      );

      const before = yield* instance.snapshot.getSnapshot;
      expect(before.auth).toEqual({
        status: "authenticated",
        type: "Google account",
        email: "former@example.com",
      });
      expect(before.accountUsage).toMatchObject({
        windows: [expect.objectContaining({ key: "gemini", usedPercent: 100 })],
      });

      yield* Effect.promise(() => NodeFSP.writeFile(accountFile, "selected@example.com|95"));
      const after = yield* instance.snapshot.refresh;
      expect(after.auth).toEqual({
        status: "authenticated",
        type: "Google account",
        email: "selected@example.com",
      });
      expect(after.accountUsage).toMatchObject({
        windows: [expect.objectContaining({ key: "gemini", usedPercent: 5 })],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);
