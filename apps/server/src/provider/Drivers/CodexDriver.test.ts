// @effect-diagnostics nodeBuiltinImport:off
import { expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";

import { resolveProviderMaintenanceCapabilitiesEffect } from "../providerMaintenance.ts";
import { CodexProviderMaintenance } from "./CodexDriver.ts";

it.layer(NodeServices.layer)("CodexDriver", (it) => {
  it.effect("uses Codex self-update for a standalone installation reached through a symlink", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-codex-standalone-"));
      const releaseBinDir = NodePath.join(
        root,
        ".codex",
        "packages",
        "standalone",
        "releases",
        "0.146.0-aarch64-apple-darwin",
        "bin",
      );
      const localBinDir = NodePath.join(root, ".local", "bin");
      NodeFS.mkdirSync(releaseBinDir, { recursive: true });
      NodeFS.mkdirSync(localBinDir, { recursive: true });
      const releaseBinary = NodePath.join(releaseBinDir, "codex");
      NodeFS.writeFileSync(releaseBinary, "#!/bin/sh\n");
      NodeFS.chmodSync(releaseBinary, 0o755);
      NodeFS.symlinkSync(releaseBinary, NodePath.join(localBinDir, "codex"));

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
        CodexProviderMaintenance,
        {
          binaryPath: "codex",
          env: { PATH: localBinDir },
        },
      ).pipe(Effect.provideService(HostProcessPlatform, "darwin"));

      expect(capabilities.update).toEqual({
        command: "codex update",
        executable: "codex",
        args: ["update"],
        lockKey: "codex-standalone",
      });
      // Uninstalling takes the launcher and the installer's own folder, and
      // nothing beside it: sign-in and sessions live in `.codex` itself.
      const standalone = NodeFS.realpathSync(
        NodePath.join(root, ".codex", "packages", "standalone"),
      );
      expect(capabilities.uninstall).toEqual({
        kind: "files",
        lockKey: `standalone:${NodeFS.realpathSync(releaseBinary)}`,
        entries: [
          { path: NodePath.join(localBinDir, "codex"), type: "file" },
          { path: standalone, type: "directory" },
        ],
      });
    }),
  );

  it("does not treat a Codex binary anywhere else as a standalone install", () => {
    for (const realCommandPath of [
      "/Users/me/src/codex/target/release/codex",
      "/Users/me/.codex/packages/standalone/releases/0.1.0/bin/other",
      "/Users/me/.codex/packages/standalone/codex",
    ]) {
      expect(
        CodexProviderMaintenance.resolve({
          binaryPath: realCommandPath,
          resolvedCommandPath: realCommandPath,
          realCommandPath,
        }).uninstall,
      ).toEqual({ kind: "manual", path: realCommandPath });
    }
  });
});
