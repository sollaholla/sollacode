import * as NodeOS from "node:os";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpRouter, HttpServerRequest } from "effect/unstable/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { fileViewDirectoryResponse, fileViewRouteLayer } from "./fileViewRoutes.ts";

describe("fileViewDirectoryResponse", () => {
  it.effect(
    "does not reveal type or byte size of symlinks pointing outside the allowed workspace root",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "solla-fileview-dir-" });
        const workspace = path.join(sandbox, "workspace");
        const outside = path.join(sandbox, "outside");
        yield* fs.makeDirectory(workspace, { recursive: true });
        yield* fs.makeDirectory(outside, { recursive: true });

        const normalFile = path.join(workspace, "readme.txt");
        const insideTarget = path.join(workspace, "inside.txt");
        const outsideSecret = path.join(outside, "secret.txt");
        yield* fs.writeFileString(normalFile, "hello");
        yield* fs.writeFileString(insideTarget, "0123456789");
        yield* fs.writeFileString(outsideSecret, "x".repeat(12_345));
        yield* fs.symlink(insideTarget, path.join(workspace, "link-inside.txt"));
        yield* fs.symlink(outsideSecret, path.join(workspace, "link-outside.txt"));
        yield* fs.symlink(
          path.join(outside, "does-not-exist"),
          path.join(workspace, "link-dangling.txt"),
        );

        const canonicalWorkspace = yield* fs.realPath(workspace);
        const nestedStateDir = path.join(canonicalWorkspace, ".solla-code", "userdata");
        yield* fs.makeDirectory(nestedStateDir, { recursive: true });
        yield* fs.writeFileString(path.join(nestedStateDir, "secrets.json"), "secret");

        const response = yield* fileViewDirectoryResponse({
          targetPath: canonicalWorkspace,
          allowedRoots: [canonicalWorkspace],
          sensitiveOptions: { stateDir: nestedStateDir },
        });
        expect(response.status).toBe(200);
        const body =
          response.body._tag === "Uint8Array" ? new TextDecoder().decode(response.body.body) : "";
        expect(body).toContain("readme.txt");
        expect(body).toContain("link-inside.txt");
        expect(body).toContain("10 B");
        // Outside symlink must NOT reveal the 12.1 KB target size or file metadata.
        expect(body).toContain("link-outside.txt");
        expect(body).not.toContain("12.1 KB");

        const nestedParent = yield* fileViewDirectoryResponse({
          targetPath: path.join(canonicalWorkspace, ".solla-code"),
          allowedRoots: [canonicalWorkspace],
          sensitiveOptions: { stateDir: nestedStateDir },
        });
        const nestedBody =
          nestedParent.body._tag === "Uint8Array"
            ? new TextDecoder().decode(nestedParent.body.body)
            : "";
        expect(nestedBody).not.toContain("userdata");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("fileViewRouteLayer workspace authorization", () => {
  it.effect(
    "excludes forbidden persisted roots ($HOME, /) and caches dynamic roots per snapshotSequence",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "solla-fileview-auth-" });
          const workspace = path.join(sandbox, "workspace");
          const outside = path.join(sandbox, "outside");
          yield* fs.makeDirectory(workspace, { recursive: true });
          yield* fs.makeDirectory(outside, { recursive: true });
          const insideFile = path.join(workspace, "note.txt");
          const outsideFile = path.join(outside, "other.txt");
          yield* fs.writeFileString(insideFile, "inside-ok");
          yield* fs.writeFileString(outsideFile, "outside-denied");

          let listRootsCalls = 0;
          const depsLayer = Layer.mergeAll(
            Layer.mock(EnvironmentAuth.EnvironmentAuth)({
              authenticateHttpRequest: () =>
                Effect.succeed({
                  sessionId: "sess-1",
                  subject: "local",
                  role: "client" as const,
                  scopes: [AuthOrchestrationReadScope],
                  issuedAt: "2026-12-06T00:00:00.000Z",
                  expiresAt: "2026-12-07T00:00:00.000Z",
                } as never),
            }),
            ServerConfig.ServerConfig.layerTest(workspace, {
              prefix: "solla-fileview-config-",
            }).pipe(Layer.provide(NodeServices.layer)),
            Layer.succeed(ProjectionSnapshotQuery.ProjectionSnapshotQuery, {
              getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 7 }),
              listAuthorizedWorkspaceRoots: () =>
                Effect.sync(() => {
                  listRootsCalls += 1;
                  return {
                    snapshotSequence: 7,
                    roots: [NodeOS.homedir(), "/", workspace],
                  };
                }),
              listAnyAssistantMessagesMentioning: () => Effect.succeed([]),
              listAnyFileToolActivitiesMentioning: () => Effect.succeed([]),
            } as never),
            NodeHttpPlatform.layer,
            NodeServices.layer,
          );

          const handler = yield* HttpRouter.toHttpEffect(fileViewRouteLayer).pipe(
            Effect.provide(depsLayer),
          );

          // Outside file must be forbidden even though `$HOME` and `/` were persisted.
          const outsideResponse = yield* handler.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(new Request(`http://example.test/api/view${outsideFile}`)),
            ),
            Effect.provide(depsLayer),
          );
          expect(outsideResponse.status).toBe(403);

          // Workspace file is served cleanly and reuses the cached dynamic roots.
          const insideResponse = yield* handler.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(new Request(`http://example.test/api/view${insideFile}`)),
            ),
            Effect.provide(depsLayer),
          );
          expect(insideResponse.status).toBe(200);
          expect(listRootsCalls).toBe(1);

          // `.git` metadata inside an authorized workspace must be hidden in directory
          // listings and forbidden for direct, NTFS-aliased, or symlinked reads.
          const gitDir = path.join(workspace, ".git");
          const gitConfig = path.join(gitDir, "config");
          const symlinkToGitConfig = path.join(workspace, "leaked-config.txt");
          yield* fs.makeDirectory(gitDir, { recursive: true });
          yield* fs.writeFileString(
            gitConfig,
            '[remote "origin"]\nurl = https://u:tok@example.com/r.git\n',
          );
          yield* fs.symlink(gitConfig, symlinkToGitConfig);

          const dirListing = yield* fileViewDirectoryResponse({
            targetPath: yield* fs.realPath(workspace),
            allowedRoots: [yield* fs.realPath(workspace)],
          });
          const dirHtml =
            dirListing.body._tag === "Uint8Array"
              ? new TextDecoder().decode(dirListing.body.body)
              : "";
          expect(dirHtml).not.toContain(".git");

          // When omitHiddenEnv is enabled (used for thread-dir-tree listings), `.env*`
          // files and symlinks to `.env*` must be omitted from the HTML directory page.
          yield* fs.writeFileString(path.join(workspace, ".env"), "SECRET=1");
          yield* fs.writeFileString(path.join(workspace, ".env.local"), "SECRET=2");
          const envDirListing = yield* fileViewDirectoryResponse({
            targetPath: yield* fs.realPath(workspace),
            allowedRoots: [yield* fs.realPath(workspace)],
            omitHiddenEnv: true,
          });
          const envDirHtml =
            envDirListing.body._tag === "Uint8Array"
              ? new TextDecoder().decode(envDirListing.body.body)
              : "";
          expect(envDirHtml).not.toContain(".env");
          expect(envDirHtml).toContain("note.txt");

          for (const forbiddenGitTarget of [
            gitDir,
            gitConfig,
            path.join(workspace, ".git.", "config"),
            symlinkToGitConfig,
          ]) {
            const gitResponse = yield* handler.pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(
                  new Request(`http://example.test/api/view${forbiddenGitTarget}`),
                ),
              ),
              Effect.provide(depsLayer),
            );
            expect(gitResponse.status).toBe(403);
          }

          // Encoded UNC paths (double-slash and mixed-slash) must fail closed before filesystem access.
          for (const encodedUncSuffix of [
            "//attacker.example/share/secret.txt",
            "%5C%5Cattacker.example%5Cshare%5Csecret.txt",
            "%5C/attacker.example/share/secret.txt",
            "/%5Cattacker.example/share/secret.txt",
          ]) {
            const uncResponse = yield* handler.pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(
                  new Request(`http://example.test/api/view/${encodedUncSuffix}`),
                ),
              ),
              Effect.provide(depsLayer),
            );
            expect([400, 403]).toContain(uncResponse.status);
          }

          // A file whose realPath resolves to a UNC share must be rejected with 403.
          const uncRedirectLayer = Layer.mergeAll(
            depsLayer,
            Layer.succeed(FileSystem.FileSystem, {
              ...fs,
              realPath: (target) =>
                target === insideFile
                  ? Effect.succeed("\\\\attacker.example\\share\\note.txt")
                  : fs.realPath(target),
            }),
          );
          const uncRedirectHandler = yield* HttpRouter.toHttpEffect(fileViewRouteLayer).pipe(
            Effect.provide(uncRedirectLayer),
          );
          const uncRedirectResponse = yield* uncRedirectHandler.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(new Request(`http://example.test/api/view${insideFile}`)),
            ),
            Effect.provide(uncRedirectLayer),
          );
          expect(uncRedirectResponse.status).toBe(403);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
