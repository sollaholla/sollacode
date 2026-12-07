import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { fileViewDirectoryResponse } from "./fileViewRoutes.ts";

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
