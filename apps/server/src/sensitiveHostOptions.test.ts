// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { isHardDeniedSensitiveHostPath, renderFileViewDirectoryPage } from "./fileView.ts";
import { resolveCanonicalSensitiveHostOptions } from "./sensitiveHostOptions.ts";

describe("resolveCanonicalSensitiveHostOptions", () => {
  it.effect(
    "canonicalizes symlinked stateDir, baseDir, and homeDir so hard-deny matches realpath targets",
    () =>
      Effect.gen(function* () {
        const tempRoot = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-sensitive-roots-")),
        );
        try {
          const realHome = NodePath.join(tempRoot, "real-home");
          const realBase = NodePath.join(realHome, "solla-base");
          const realState = NodePath.join(realBase, "userdata");
          const secretFile = NodePath.join(realState, "secrets", "tokens.json");
          const sshKey = NodePath.join(realHome, ".ssh", "id_ed25519");
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(NodePath.dirname(secretFile), { recursive: true });
            await NodeFSP.mkdir(NodePath.dirname(sshKey), { recursive: true });
            await NodeFSP.writeFile(secretFile, "{}", "utf8");
            await NodeFSP.writeFile(sshKey, "PRIVATE", "utf8");
          });

          const symlinkHome = NodePath.join(tempRoot, "link-home");
          yield* Effect.promise(() => NodeFSP.symlink(realHome, symlinkHome));
          const symlinkBase = NodePath.join(symlinkHome, "solla-base");
          const symlinkState = NodePath.join(symlinkBase, "userdata");
          const uncreatedChildState = NodePath.join(symlinkBase, "future-userdata");

          const options = yield* resolveCanonicalSensitiveHostOptions({
            homeDir: symlinkHome,
            baseDir: symlinkBase,
            stateDir: symlinkState,
          });
          const canonicalSecret = yield* Effect.promise(() => NodeFSP.realpath(secretFile));
          const canonicalSsh = yield* Effect.promise(() => NodeFSP.realpath(sshKey));

          expect(isHardDeniedSensitiveHostPath(canonicalSecret, options)).toBe(true);
          expect(isHardDeniedSensitiveHostPath(canonicalSsh, options)).toBe(true);

          const futureOptions = yield* resolveCanonicalSensitiveHostOptions({
            homeDir: symlinkHome,
            baseDir: symlinkBase,
            stateDir: uncreatedChildState,
          });
          const canonicalRealBase = yield* Effect.promise(() => NodeFSP.realpath(realBase));
          expect(futureOptions.stateDir).toBe(NodePath.join(canonicalRealBase, "future-userdata"));
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(tempRoot, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("renders a truncation banner when directory entries are capped", () => {
    const html = renderFileViewDirectoryPage({
      path: "/workspace/big-dir",
      entries: [{ name: "a.txt", kind: "file", size: 12 }],
      truncatedCount: 42,
    });
    expect(html).toContain("Showing the first 1 of 43 entries (42 omitted).");
  });
});
