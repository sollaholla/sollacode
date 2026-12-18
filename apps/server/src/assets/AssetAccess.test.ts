import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  MessageId,
  ThreadArtifactId,
  ThreadId,
  type OrchestrationMessage,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { PROJECT_FAVICON_FALLBACK_MARKER } from "@t3tools/shared/projectFavicon";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { HEIC_FIXTURE_BASE64 } from "../modelImageCompatibility.test-fixture.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { encodeArtifactManifest } from "../artifacts/ArtifactManifest.ts";
import {
  ASSET_ROUTE_PREFIX,
  WORKSPACE_RASTER_IMAGE_MAX_BYTES,
  detectWorkspaceRasterMimeType,
  ensureUtf8Charset,
  issueArtifactAssetUrl,
  issueAssetUrl,
  resolveAsset,
} from "./AssetAccess.ts";
import {
  activityAuthorizesExternalImagePath,
  messageAuthorizesExternalImagePath,
} from "./ThreadAssetAuthorization.ts";

const configLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-asset-access-test-",
});
const testLayer = Layer.mergeAll(
  configLayer,
  WorkspacePaths.layer,
  ProjectFaviconResolver.layer.pipe(
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(T3ProjectFileLoader.layer),
  ),
  ServerSecretStore.layer.pipe(Layer.provide(configLayer)),
).pipe(Layer.provideMerge(NodeServices.layer));

describe("ensureUtf8Charset", () => {
  it("declares utf-8 on textual media types and leaves the rest alone", () => {
    expect(ensureUtf8Charset("text/markdown")).toBe("text/markdown; charset=utf-8");
    expect(ensureUtf8Charset("application/json")).toBe("application/json; charset=utf-8");
    expect(ensureUtf8Charset("image/svg+xml")).toBe("image/svg+xml; charset=utf-8");
    expect(ensureUtf8Charset("text/html; charset=iso-8859-1")).toBe(
      "text/html; charset=iso-8859-1",
    );
    expect(ensureUtf8Charset("image/png")).toBe("image/png");
    expect(ensureUtf8Charset("application/pdf")).toBe("application/pdf");
  });
});

describe("AssetAccess", () => {
  it("detects supported raster signatures without trusting extensions", () => {
    expect(
      detectWorkspaceRasterMimeType(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
    ).toBe("image/png");
    expect(detectWorkspaceRasterMimeType(new Uint8Array([0xff, 0xd8, 0xff]))).toBe("image/jpeg");
    expect(detectWorkspaceRasterMimeType(new TextEncoder().encode("not an image"))).toBeNull();
  });

  it.effect("issues workspace URLs that resolve the entry file and sibling assets", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-workspace-",
      });
      const htmlPath = path.join(root, "report.html");
      const cssPath = path.join(root, "report.css");
      yield* fileSystem.writeFileString(htmlPath, '<link rel="stylesheet" href="report.css">');
      yield* fileSystem.writeFileString(cssPath, "body { color: red; }");
      yield* fileSystem.writeFileString(path.join(root, ".env"), "SECRET=value");
      const canonicalHtmlPath = yield* fileSystem.realPath(htmlPath);
      const canonicalCssPath = yield* fileSystem.realPath(cssPath);

      const result = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: htmlPath,
        },
        workspaceRoot: root,
      });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separatorIndex = suffix.indexOf("/");
      const token = suffix.slice(0, separatorIndex);

      expect(yield* resolveAsset(token, "report.html")).toEqual({
        kind: "file",
        path: canonicalHtmlPath,
      });
      expect(yield* resolveAsset(token, "report.css")).toEqual({
        kind: "file",
        path: canonicalCssPath,
      });
      expect(yield* resolveAsset(token, "../secret.txt")).toBeNull();
      expect(yield* resolveAsset(token, ".env")).toBeNull();
      expect(yield* resolveAsset(`${token}tampered`, "report.html")).toBeNull();
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("serves only manifest-listed relative files through one signed artifact revision", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const artifactId = ThreadArtifactId.make("artifact-signed-relative-bundle");
      const revisionRoot = path.join(config.artifactsDir, artifactId, "revisions", "1");
      const siteRoot = path.join(revisionRoot, "site");
      const indexPath = path.join(siteRoot, "index.html");
      const cssPath = path.join(siteRoot, "styles", "app.css");
      const jsPath = path.join(siteRoot, "scripts", "app.js");
      const sharedPath = path.join(revisionRoot, "shared", "base.css");
      const privatePath = path.join(siteRoot, "private.txt");
      const iconPath = path.join(revisionRoot, "icon.svg");
      yield* fileSystem.makeDirectory(path.dirname(cssPath), { recursive: true });
      yield* fileSystem.makeDirectory(path.dirname(jsPath), { recursive: true });
      yield* fileSystem.makeDirectory(path.dirname(sharedPath), { recursive: true });
      yield* fileSystem.writeFileString(
        indexPath,
        '<link rel="stylesheet" href="styles/app.css"><link rel="stylesheet" href="../shared/base.css"><script src="scripts/app.js"></script>',
      );
      yield* fileSystem.writeFileString(cssPath, "body { color: purple; }");
      yield* fileSystem.writeFileString(jsPath, "document.body.dataset.ready = 'true';");
      yield* fileSystem.writeFileString(sharedPath, "html { color-scheme: light; }");
      yield* fileSystem.writeFileString(privatePath, "must not be served");
      yield* fileSystem.writeFileString(
        iconPath,
        '<svg viewBox="0 0 1 1"><circle cx="0.5" cy="0.5" r="0.5"></circle></svg>',
      );
      yield* fileSystem.writeFileString(
        path.join(revisionRoot, ".manifest.json"),
        encodeArtifactManifest({
          version: 1,
          entryPath: "site/index.html",
          files: [
            { path: "site/index.html", contentType: "text/html", byteLength: 86 },
            { path: "site/styles/app.css", contentType: "text/css", byteLength: 23 },
            {
              path: "site/scripts/app.js",
              contentType: "text/javascript",
              byteLength: 41,
            },
            { path: "shared/base.css", contentType: "text/css", byteLength: 29 },
          ],
        }),
      );

      const result = yield* issueAssetUrl({
        resource: {
          _tag: "artifact-revision",
          threadId: ThreadId.make("thread-signed-relative-bundle"),
          artifactId,
          revision: 1,
          path: "site/index.html",
        },
      });
      expect(result.relativeUrl.startsWith(`${ASSET_ROUTE_PREFIX}/`)).toBe(true);
      expect(result.relativeUrl).not.toContain("localhost");
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separatorIndex = suffix.indexOf("/");
      const token = suffix.slice(0, separatorIndex);
      expect(result.relativeUrl.endsWith("/site/index.html")).toBe(true);

      expect(yield* resolveAsset(token, "site/index.html")).toEqual({
        kind: "file",
        path: yield* fileSystem.realPath(indexPath),
        artifact: true,
        contentType: "text/html; charset=utf-8",
      });
      expect(yield* resolveAsset(token, "site/styles/app.css")).toEqual({
        kind: "file",
        path: yield* fileSystem.realPath(cssPath),
        artifact: true,
        contentType: "text/css; charset=utf-8",
      });
      expect(yield* resolveAsset(token, "site/scripts/app.js")).toEqual({
        kind: "file",
        path: yield* fileSystem.realPath(jsPath),
        artifact: true,
        contentType: "text/javascript; charset=utf-8",
      });
      const parentRelativeUrl = new URL(`https://remote.test${result.relativeUrl}`);
      const resolvedParentRelativeUrl = new URL("../shared/base.css", parentRelativeUrl);
      const capabilityPrefix = `${ASSET_ROUTE_PREFIX}/${token}/`;
      const resolvedParentRelativePath = decodeURIComponent(
        resolvedParentRelativeUrl.pathname.slice(capabilityPrefix.length),
      );
      expect(resolvedParentRelativePath).toBe("shared/base.css");
      expect(yield* resolveAsset(token, resolvedParentRelativePath)).toEqual({
        kind: "file",
        path: yield* fileSystem.realPath(sharedPath),
        artifact: true,
        contentType: "text/css; charset=utf-8",
      });
      expect(yield* resolveAsset(token, "site/private.txt")).toBeNull();
      expect(yield* resolveAsset(token, "../.manifest.json")).toBeNull();
      expect(yield* resolveAsset(`${token}tampered`, "site/index.html")).toBeNull();

      const iconResult = yield* issueAssetUrl({
        resource: {
          _tag: "artifact-icon",
          threadId: ThreadId.make("thread-signed-relative-bundle"),
          artifactId,
          revision: 1,
        },
      });
      const iconSuffix = iconResult.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const iconToken = iconSuffix.slice(0, iconSuffix.indexOf("/"));
      expect(yield* resolveAsset(iconToken, "icon.svg")).toEqual({
        kind: "file",
        path: yield* fileSystem.realPath(iconPath),
        artifact: true,
        contentType: "image/svg+xml; charset=utf-8",
      });
      expect(yield* resolveAsset(iconToken, "index.html")).toBeNull();
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("issues and resolves workspace audio without granting paths outside its root", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-audio-asset-" });
      yield* fs.writeFileString(path.join(root, "sample.wav"), "RIFF test fixture");
      const result = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: "sample.wav",
        },
        workspaceRoot: root,
      });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const token = suffix.slice(0, suffix.indexOf("/"));
      expect(yield* resolveAsset(token, "sample.wav")).toEqual({
        kind: "file",
        path: yield* fs.realPath(path.join(root, "sample.wav")),
        contentType: "audio/wav",
      });
      expect(yield* resolveAsset(token, "../sample.wav")).toBeNull();
      const rejected = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: "../outside.wav",
        },
        workspaceRoot: root,
      }).pipe(Effect.flip);
      expect(rejected._tag).toBe("AssetWorkspacePathValidationError");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("issues exact workspace URLs for GLB 3D models without exposing siblings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-glb-asset-" });
      const modelsDir = path.join(root, "models");
      yield* fs.makeDirectory(modelsDir, { recursive: true });
      const glbPath = path.join(modelsDir, "chair.glb");
      const siblingPath = path.join(modelsDir, "other.glb");
      // Minimal 12-byte GLB header fixture
      const glbHeader = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 12, 0, 0, 0]);
      yield* fs.writeFile(glbPath, glbHeader);
      yield* fs.writeFile(siblingPath, glbHeader);

      const result = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: "models/chair.glb",
        },
        workspaceRoot: root,
      });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const token = suffix.slice(0, suffix.indexOf("/"));

      expect(yield* resolveAsset(token, "chair.glb")).toEqual({
        kind: "file",
        path: yield* fs.realPath(glbPath),
        contentType: "model/gltf-binary",
      });
      expect(yield* resolveAsset(token, "other.glb")).toBeNull();
      expect(yield* resolveAsset(token, "../models/chair.glb")).toBeNull();

      const rejected = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: "../outside.glb",
        },
        workspaceRoot: root,
      }).pipe(Effect.flip);
      expect(rejected._tag).toBe("AssetWorkspacePathValidationError");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("rejects workspace files outside the authorized root", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-root-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-outside-",
      });
      const htmlPath = path.join(outside, "report.html");
      yield* fileSystem.writeFileString(htmlPath, "<p>outside</p>");

      const error = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: htmlPath,
        },
        workspaceRoot: root,
      }).pipe(Effect.flip);
      expect(error.message).toBe("Workspace file path must be relative to the project root.");
      expect(error).toMatchObject({
        _tag: "AssetWorkspacePathValidationError",
        resource: {
          _tag: "workspace-file",
          threadId: "thread-1",
          path: htmlPath,
        },
      });
      expect(error.cause).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("preserves non-missing canonical path failures when issuing asset URLs", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-permission-root-",
      });
      const htmlPath = path.join(root, "report.html");
      yield* fileSystem.writeFileString(htmlPath, "<p>report</p>");
      const cause = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "realPath",
        pathOrDescriptor: htmlPath,
      });
      const failingFileSystem = FileSystem.FileSystem.of({
        ...fileSystem,
        realPath: () => Effect.fail(cause),
      });

      const error = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: htmlPath,
        },
        workspaceRoot: root,
      }).pipe(Effect.provideService(FileSystem.FileSystem, failingFileSystem), Effect.flip);

      expect(error.message).toBe("Failed to inspect the workspace asset.");
      expect(error).toMatchObject({
        _tag: "AssetWorkspaceAssetInspectionError",
        resource: {
          _tag: "workspace-file",
          threadId: "thread-1",
          path: htmlPath,
        },
      });
      expect(error.cause).toBe(cause);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("issues exact workspace URLs for image previews", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-image-workspace-",
      });
      const assetsDirectory = path.join(root, "assets");
      const imagePath = path.join(assetsDirectory, "icon.png");
      const siblingPath = path.join(assetsDirectory, "other.png");
      yield* fileSystem.makeDirectory(assetsDirectory, { recursive: true });
      const pngSignature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      yield* fileSystem.writeFile(imagePath, pngSignature);
      yield* fileSystem.writeFile(siblingPath, pngSignature);
      const canonicalImagePath = yield* fileSystem.realPath(imagePath);

      const result = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: imagePath,
        },
        workspaceRoot: root,
      });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separatorIndex = suffix.indexOf("/");
      const token = suffix.slice(0, separatorIndex);

      expect(yield* resolveAsset(token, "icon.png")).toEqual({
        kind: "file",
        path: canonicalImagePath,
        contentType: "image/png",
      });
      expect(yield* resolveAsset(token, "other.png")).toBeNull();
      expect(yield* resolveAsset(token, "../icon.png")).toBeNull();
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("issues exact capabilities for activity-authorized external raster images", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-external-image-root-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-external-image-file-",
      });
      const imagePath = path.join(outside, "preview.png");
      const siblingPath = path.join(outside, "other.png");
      const pngSignature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      yield* fileSystem.writeFile(imagePath, pngSignature);
      yield* fileSystem.writeFile(siblingPath, pngSignature);
      const canonicalImagePath = yield* fileSystem.realPath(imagePath);

      const result = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: imagePath,
          sourceActivityId: EventId.make("activity-image-view"),
        },
        workspaceRoot: root,
        allowExternalExactImage: true,
      });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separatorIndex = suffix.indexOf("/");
      const token = suffix.slice(0, separatorIndex);

      expect(yield* resolveAsset(token, "preview.png")).toEqual({
        kind: "file",
        path: canonicalImagePath,
        contentType: "image/png",
      });
      expect(yield* resolveAsset(token, "other.png")).toBeNull();

      yield* fileSystem.writeFileString(imagePath, "no longer a png");
      expect(yield* resolveAsset(token, "preview.png")).toBeNull();
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("signs one named file outside the workspace, briefly and exactly", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-thread-file-",
      });
      const filePath = path.join(outside, "report.html");
      yield* fileSystem.writeFileString(filePath, "<script>alert(1)</script>");
      const canonicalFile = yield* fileSystem.realPath(filePath);
      const resource = {
        _tag: "thread-file",
        threadId: ThreadId.make("thread-1"),
        path: filePath,
      } as const;

      const issuedAt = yield* Clock.currentTimeMillis;
      const result = yield* issueAssetUrl({ resource, threadNamesFile: true });
      expect(result.expiresAt - issuedAt).toBe(15 * 60 * 1000);
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const token = suffix.slice(0, suffix.indexOf("/"));

      expect(yield* resolveAsset(token, "report.html")).toEqual({
        kind: "file",
        path: canonicalFile,
        fileViewer: true,
      });
      expect(yield* resolveAsset(token, "other.html")).toBeNull();

      yield* TestClock.adjust("16 minutes");
      expect(yield* resolveAsset(token, "report.html")).toBeNull();
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("signs a named folder outside the workspace for read-only directory browsing", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-thread-dir-",
      });
      const subDir = path.join(outside, "sub");
      yield* fileSystem.makeDirectory(subDir, { recursive: true });
      const childFile = path.join(subDir, "clip.mp4");
      yield* fileSystem.writeFileString(childFile, "mp4data");
      const canonicalOutside = yield* fileSystem.realPath(outside);
      const canonicalSubDir = yield* fileSystem.realPath(subDir);
      const canonicalChildFile = yield* fileSystem.realPath(childFile);

      const resource = {
        _tag: "thread-file",
        threadId: ThreadId.make("thread-1"),
        path: outside,
      } as const;
      const result = yield* issueAssetUrl({ resource, threadNamesFile: true });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separatorIndex = suffix.indexOf("/");
      const token = suffix.slice(0, separatorIndex);
      const rootSegment = suffix.slice(separatorIndex + 1);

      expect(yield* resolveAsset(token, rootSegment)).toEqual({
        kind: "directory",
        path: canonicalOutside,
        rootPath: canonicalOutside,
        tokenPrefix: `${ASSET_ROUTE_PREFIX}/${token}/${rootSegment}`,
        fileViewer: true,
      });
      expect(yield* resolveAsset(token, `${rootSegment}/sub`)).toEqual({
        kind: "directory",
        path: canonicalSubDir,
        rootPath: canonicalOutside,
        tokenPrefix: `${ASSET_ROUTE_PREFIX}/${token}/${rootSegment}`,
        fileViewer: true,
      });
      expect(yield* resolveAsset(token, `${rootSegment}/sub/clip.mp4`)).toEqual({
        kind: "file",
        path: canonicalChildFile,
        fileViewer: true,
      });
      expect(yield* resolveAsset(token, `${rootSegment}/../outside.txt`)).toBeNull();
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a file no message names, and a missing or relative path", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-thread-file-refused-",
      });
      const filePath = path.join(outside, "report.pdf");
      yield* fileSystem.writeFileString(filePath, "pdf");
      const issue = (target: string, threadNamesFile: boolean) =>
        issueAssetUrl({
          resource: { _tag: "thread-file", threadId: ThreadId.make("thread-1"), path: target },
          threadNamesFile,
        }).pipe(Effect.flip);

      expect(yield* issue(filePath, false)).toMatchObject({
        _tag: "AssetThreadFileRefusedError",
        reason: "not-named",
      });
      expect((yield* issue(path.join(outside, "gone.pdf"), true))._tag).toBe(
        "AssetWorkspaceAssetNotFoundError",
      );
      expect((yield* issue("report.pdf", true))._tag).toBe("AssetWorkspacePathValidationError");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses sensitive host paths via thread-file and thread-dir-tree traversal", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-thread-sensitive-",
      });
      const userdataDir = path.join(outside, ".t3", "userdata");
      yield* fileSystem.makeDirectory(userdataDir, { recursive: true });
      const secretFile = path.join(userdataDir, "secrets");
      yield* fileSystem.writeFileString(secretFile, "super-secret");
      const okFile = path.join(outside, "notes.txt");
      yield* fileSystem.writeFileString(okFile, "hello");

      const directErr = yield* issueAssetUrl({
        resource: { _tag: "thread-file", threadId: ThreadId.make("thread-1"), path: secretFile },
        threadNamesFile: true,
      }).pipe(Effect.flip);
      expect(directErr).toMatchObject({
        _tag: "AssetThreadFileRefusedError",
        reason: "sensitive-path",
      });

      const treeIssued = yield* issueAssetUrl({
        resource: { _tag: "thread-file", threadId: ThreadId.make("thread-1"), path: outside },
        threadNamesFile: true,
      });
      const suffix = treeIssued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const sep = suffix.indexOf("/");
      const token = suffix.slice(0, sep);
      const rootSegment = suffix.slice(sep + 1);
      expect(yield* resolveAsset(token, `${rootSegment}/notes.txt`)).toMatchObject({
        kind: "file",
        fileViewer: true,
      });
      expect(yield* resolveAsset(token, `${rootSegment}/.t3/userdata/secrets`)).toBeNull();
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("serves valid image bytes for an exact dynamic Read path under the OS temp root", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hostPlatform = yield* HostProcessPlatform;
      const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-read-workspace-",
      });
      const tempRoot = hostPlatform === "win32" ? NodeOS.tmpdir() : "/tmp";
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        directory: tempRoot,
        prefix: "solla-read-image-",
      });
      const imagePath = path.join(outside, "wood_maps.png");
      const siblingPath = path.join(outside, "private.png");
      const pngBytes = new Uint8Array([
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
      ]);
      yield* fileSystem.writeFile(imagePath, pngBytes);
      yield* fileSystem.writeFile(siblingPath, pngBytes);

      const sourceActivityId = EventId.make("activity-dynamic-read-temp-image");
      const activity: OrchestrationThreadActivity = {
        id: sourceActivityId,
        tone: "tool",
        kind: "tool.completed",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          data: {
            kind: "read",
            input: { file_path: imagePath },
          },
        },
        turnId: null,
        createdAt: "2026-07-30T12:00:00.000Z",
      };
      const allowExternalExactImage = activityAuthorizesExternalImagePath(activity, imagePath);
      expect(allowExternalExactImage).toBe(true);

      const result = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-temp-read"),
          path: imagePath,
          sourceActivityId,
        },
        workspaceRoot,
        allowExternalExactImage,
      });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separatorIndex = suffix.indexOf("/");
      const token = suffix.slice(0, separatorIndex);
      const resolved = yield* resolveAsset(token, "wood_maps.png");
      expect(resolved).not.toBeNull();
      if (!resolved || resolved.kind !== "file") {
        return;
      }
      expect(Array.from(yield* fileSystem.readFile(resolved.path))).toEqual(Array.from(pngBytes));
      expect(yield* resolveAsset(token, "private.png")).toBeNull();

      const sourceMessageId = MessageId.make("assistant-temp-image-link");
      const sourceMessage: OrchestrationMessage = {
        id: sourceMessageId,
        role: "assistant",
        text: `[wood_maps.png](${imagePath})`,
        turnId: null,
        streaming: false,
        createdAt: "2026-07-30T12:00:01.000Z",
        updatedAt: "2026-07-30T12:00:01.000Z",
      };
      const allowLinkedExternalImage = messageAuthorizesExternalImagePath(sourceMessage, imagePath);
      expect(allowLinkedExternalImage).toBe(true);
      const linkedResult = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-temp-link"),
          path: imagePath,
          sourceMessageId,
        },
        workspaceRoot,
        allowExternalExactImage: allowLinkedExternalImage,
      });
      const linkedSuffix = linkedResult.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const linkedSeparatorIndex = linkedSuffix.indexOf("/");
      const linkedToken = linkedSuffix.slice(0, linkedSeparatorIndex);
      expect(yield* resolveAsset(linkedToken, "wood_maps.png")).toEqual(resolved);
      expect(yield* resolveAsset(linkedToken, "private.png")).toBeNull();
    }).pipe(Effect.provide(testLayer)),
  );

  // 2026-09-17: `sips --out shot.jpg` keeps the PNG format, so an agent's whole
  // screenshot set was refused for having the "wrong" extension. Real raster
  // bytes are an image whatever the name; the response says which format.
  it.effect("serves a misnamed raster with its sniffed content type", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-misnamed-image-workspace-",
      });
      const misnamedPath = path.join(root, "shot.jpg");
      const pngBytes = new Uint8Array(64);
      pngBytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
      yield* fileSystem.writeFile(misnamedPath, pngBytes);

      const issued = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: misnamedPath,
        },
        workspaceRoot: root,
      });
      const suffix = issued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const token = suffix.slice(0, suffix.indexOf("/"));
      const canonicalMisnamedPath = yield* fileSystem.realPath(misnamedPath);
      expect(yield* resolveAsset(token, "shot.jpg")).toEqual({
        kind: "file",
        path: canonicalMisnamedPath,
        contentType: "image/png",
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("rejects mismatched and oversized raster workspace assets", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-invalid-image-workspace-",
      });
      const mismatchedPath = path.join(root, "mismatched.png");
      yield* fileSystem.writeFileString(mismatchedPath, "not a png");

      const mismatched = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: mismatchedPath,
        },
        workspaceRoot: root,
      }).pipe(Effect.flip);
      expect(mismatched._tag).toBe("AssetPreviewMimeTypeValidationError");

      const oversizedPath = path.join(root, "oversized.png");
      const oversizedBytes = new Uint8Array(WORKSPACE_RASTER_IMAGE_MAX_BYTES + 1);
      oversizedBytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
      yield* fileSystem.writeFile(oversizedPath, oversizedBytes);
      const oversized = yield* issueAssetUrl({
        resource: {
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: oversizedPath,
        },
        workspaceRoot: root,
      }).pipe(Effect.flip);
      expect(oversized).toMatchObject({
        _tag: "AssetPreviewFileTooLargeError",
        byteLength: WORKSPACE_RASTER_IMAGE_MAX_BYTES + 1,
        maxByteLength: WORKSPACE_RASTER_IMAGE_MAX_BYTES,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("issues exact attachment capabilities by attachment id", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachmentId = "thread-1-00000000-0000-4000-8000-000000000001";
      const attachmentPath = path.join(config.attachmentsDir, `${attachmentId}.png`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFile(attachmentPath, new Uint8Array([1, 2, 3]));

      const result = yield* issueAssetUrl({
        resource: { _tag: "attachment", attachmentId },
      });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separatorIndex = suffix.indexOf("/");
      const token = suffix.slice(0, separatorIndex);

      expect(yield* resolveAsset(token, "ignored.png")).toEqual({
        kind: "file",
        path: attachmentPath,
        immutable: true,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("serves a signed voice-note attachment with a playable audio type", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachmentId = "thread-1-00000000-0000-4000-8000-000000000003";
      const attachmentPath = path.join(config.attachmentsDir, `${attachmentId}.wav`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFile(attachmentPath, new Uint8Array([82, 73, 70, 70]));
      const result = yield* issueAssetUrl({ resource: { _tag: "attachment", attachmentId } });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const token = suffix.slice(0, suffix.indexOf("/"));
      expect(yield* resolveAsset(token, "recording.wav")).toEqual({
        kind: "file",
        path: attachmentPath,
        contentType: "audio/wav",
        immutable: true,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("serves legacy HEIC attachments as browser-compatible JPEG bytes", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachmentId = "thread-1-00000000-0000-4000-8000-000000000002";
      const attachmentPath = path.join(config.attachmentsDir, `${attachmentId}.heic`);
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFile(attachmentPath, Buffer.from(HEIC_FIXTURE_BASE64, "base64"));

      const result = yield* issueAssetUrl({
        resource: { _tag: "attachment", attachmentId },
      });
      const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const separatorIndex = suffix.indexOf("/");
      const token = suffix.slice(0, separatorIndex);
      const resolved = yield* resolveAsset(token, "ignored.heic");

      expect(resolved?.kind).toBe("bytes");
      if (resolved?.kind !== "bytes") return;
      expect(resolved.contentType).toBe("image/jpeg");
      expect(Array.from(resolved.bytes.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("issues project favicon capabilities with a signed fallback", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-favicon-",
      });
      const faviconPath = path.join(root, "favicon.svg");
      const initialFavicon = "<svg>a</svg>";
      const updatedFavicon = "<svg>b</svg>";
      expect(updatedFavicon).toHaveLength(initialFavicon.length);
      yield* fileSystem.writeFileString(faviconPath, initialFavicon);
      const canonicalFaviconPath = yield* fileSystem.realPath(faviconPath);

      const faviconResult = yield* issueAssetUrl({
        resource: { _tag: "project-favicon", cwd: root },
      });
      expect(faviconResult.relativeUrl).toMatch(/\/v[0-9a-f]{64}-favicon\.svg$/);
      expect(
        yield* issueAssetUrl({
          resource: { _tag: "project-favicon", cwd: root },
        }),
      ).toEqual(faviconResult);
      const faviconSuffix = faviconResult.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const faviconSeparatorIndex = faviconSuffix.indexOf("/");
      expect(
        yield* resolveAsset(
          faviconSuffix.slice(0, faviconSeparatorIndex),
          faviconSuffix.slice(faviconSeparatorIndex + 1),
        ),
      ).toEqual({ kind: "file", path: canonicalFaviconPath, revisioned: true });

      yield* fileSystem.writeFileString(faviconPath, updatedFavicon);
      const updatedFaviconResult = yield* issueAssetUrl({
        resource: { _tag: "project-favicon", cwd: root },
      });
      expect(
        updatedFaviconResult.relativeUrl.slice(updatedFaviconResult.relativeUrl.lastIndexOf("/")),
      ).not.toBe(faviconResult.relativeUrl.slice(faviconResult.relativeUrl.lastIndexOf("/")));

      yield* fileSystem.remove(faviconPath);
      const fallbackResult = yield* issueAssetUrl({
        resource: { _tag: "project-favicon", cwd: root },
      });
      expect(fallbackResult.relativeUrl.endsWith(`/${PROJECT_FAVICON_FALLBACK_MARKER}`)).toBe(true);
      const fallbackSuffix = fallbackResult.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const fallbackSeparatorIndex = fallbackSuffix.indexOf("/");
      expect(
        yield* resolveAsset(
          fallbackSuffix.slice(0, fallbackSeparatorIndex),
          fallbackSuffix.slice(fallbackSeparatorIndex + 1),
        ),
      ).toBeNull();
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("buckets project favicon expiry after content hashing", () =>
    Effect.gen(function* () {
      const crypto = yield* Crypto.Crypto;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-favicon-expiry-",
      });
      yield* fileSystem.writeFileString(path.join(root, "favicon.svg"), "<svg />");

      const bucketMs = 30 * 60 * 1000;
      yield* TestClock.setTime(bucketMs - 1);
      const crossingCrypto = Crypto.make({
        randomBytes: (size) => new Uint8Array(size),
        digest: (algorithm, data) =>
          TestClock.adjust("2 millis").pipe(Effect.andThen(crypto.digest(algorithm, data))),
      });
      const result = yield* issueAssetUrl({
        resource: { _tag: "project-favicon", cwd: root },
      }).pipe(Effect.provideService(Crypto.Crypto, crossingCrypto));

      expect(result.expiresAt).toBe(3 * bucketMs);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("preserves structured project favicon resolution causes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-favicon-error-",
      });
      const platformCause = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "stat",
      });
      const resolutionCause = new ProjectFaviconResolver.ProjectFaviconResolutionError({
        operation: "stat-candidate",
        workspaceRoot: root,
        relativePath: "favicon.svg",
        cause: platformCause,
      });
      const resolver = ProjectFaviconResolver.ProjectFaviconResolver.of({
        resolvePath: () => Effect.fail(resolutionCause),
      });

      const error = yield* issueAssetUrl({
        resource: { _tag: "project-favicon", cwd: root },
      }).pipe(
        Effect.provideService(ProjectFaviconResolver.ProjectFaviconResolver, resolver),
        Effect.flip,
      );

      expect(error.message).toBe("Failed to resolve project favicon.");
      expect(error._tag).toBe("AssetProjectFaviconResolutionError");
      expect(error.cause).toBe(resolutionCause);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "sniffs raster image headers via bounded prefix reads instead of reading the whole file",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-asset-prefix-sniff-",
        });
        const imagePath = path.join(root, "large.png");
        const pngHeader = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
        yield* fileSystem.writeFile(imagePath, pngHeader);

        let readFileCalls = 0;
        const instrumentedFs = FileSystem.make({
          ...fileSystem,
          readFile: (target) => {
            if (target.endsWith("large.png")) {
              readFileCalls += 1;
            }
            return fileSystem.readFile(target);
          },
        });

        const issued = yield* issueAssetUrl({
          resource: {
            _tag: "workspace-file",
            threadId: ThreadId.make("thread-prefix"),
            path: "large.png",
          },
          workspaceRoot: root,
        }).pipe(Effect.provideService(FileSystem.FileSystem, instrumentedFs));

        const suffix = issued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
        const sep = suffix.indexOf("/");
        const resolved = yield* resolveAsset(suffix.slice(0, sep), suffix.slice(sep + 1)).pipe(
          Effect.provideService(FileSystem.FileSystem, instrumentedFs),
        );

        expect(resolved).not.toBeNull();
        expect(readFileCalls).toBe(0);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("re-resolves symlinks at serve time and rejects TOCTOU swaps to sensitive files", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const dir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-toctou-",
      });
      const filePath = path.join(dir, "report.txt");
      yield* fileSystem.writeFileString(filePath, "harmless");

      const issued = yield* issueAssetUrl({
        resource: {
          _tag: "thread-file",
          threadId: ThreadId.make("thread-toctou"),
          path: filePath,
        },
        threadNamesFile: true,
      });

      // Swap the previously harmless file for a symlink to a Solla state file.
      const secretPath = path.join(config.stateDir, "settings.json");
      yield* fileSystem.makeDirectory(config.stateDir, { recursive: true });
      yield* fileSystem.writeFileString(secretPath, '{"secret":true}');
      yield* fileSystem.remove(filePath);
      yield* fileSystem.symlink(secretPath, filePath);

      const suffix = issued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const sep = suffix.indexOf("/");
      const resolved = yield* resolveAsset(suffix.slice(0, sep), suffix.slice(sep + 1));

      expect(resolved).toBeNull();
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("blocks .git metadata in thread-file issuance and thread-dir-tree traversal", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-asset-git-block-",
      });
      const gitDir = path.join(repoDir, ".git");
      const gitConfig = path.join(gitDir, "config");
      const symlinkToGitConfig = path.join(repoDir, "alias.txt");
      yield* fileSystem.makeDirectory(gitDir, { recursive: true });
      yield* fileSystem.writeFileString(gitConfig, "[core]\n\trepositoryformatversion = 0\n");
      yield* fileSystem.symlink(gitConfig, symlinkToGitConfig);

      // Direct issuance of `.git/config` or symlink to `.git/config` must be refused.
      for (const target of [gitDir, gitConfig, symlinkToGitConfig]) {
        const err = yield* issueAssetUrl({
          resource: {
            _tag: "thread-file",
            threadId: ThreadId.make("thread-git"),
            path: target,
          },
          threadNamesFile: true,
        }).pipe(Effect.flip);
        expect(err._tag).toBe("AssetThreadFileRefusedError");
      }

      // Directory tree capability issued for repoDir must block `.git` traversal and symlinks.
      const dirIssued = yield* issueAssetUrl({
        resource: {
          _tag: "thread-file",
          threadId: ThreadId.make("thread-git"),
          path: repoDir,
        },
        threadNamesFile: true,
      });
      const suffix = dirIssued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
      const sep = suffix.indexOf("/");
      const token = suffix.slice(0, sep);
      const rootName = decodeURIComponent(suffix.slice(sep + 1));

      for (const forbiddenSubpath of [
        `${rootName}/.git`,
        `${rootName}/.git/config`,
        `${rootName}/.git./config`,
        `${rootName}/alias.txt`,
      ]) {
        expect(yield* resolveAsset(token, forbiddenSubpath)).toBeNull();
      }
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "refuses forbidden host roots ($HOME, /, /etc, /tmp) for thread-dir-tree issuance and blocks .env files and root symlink swaps",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const hostPlatform = yield* HostProcessPlatform;
        const forbiddenDirs =
          hostPlatform === "win32"
            ? [NodeOS.homedir(), process.env.SystemRoot ?? "C:\\Windows"]
            : [NodeOS.homedir(), "/", "/etc", "/tmp"];

        for (const forbiddenDir of forbiddenDirs) {
          const err = yield* issueAssetUrl({
            resource: {
              _tag: "thread-file",
              threadId: ThreadId.make("thread-forbidden-root"),
              path: forbiddenDir,
            },
            threadNamesFile: true,
          }).pipe(Effect.flip);
          expect(err).toMatchObject({
            _tag: "AssetThreadFileRefusedError",
            reason: "sensitive-path",
          });
        }

        const sandbox = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-asset-dir-tree-env-",
        });
        const allowedDir = path.join(sandbox, "project");
        const outsideDir = path.join(sandbox, "other");
        yield* fileSystem.makeDirectory(allowedDir, { recursive: true });
        yield* fileSystem.makeDirectory(outsideDir, { recursive: true });
        yield* fileSystem.writeFileString(path.join(allowedDir, "readme.txt"), "ok");
        yield* fileSystem.writeFileString(path.join(allowedDir, ".env"), "SECRET=1");
        yield* fileSystem.writeFileString(path.join(allowedDir, ".env.local"), "SECRET=2");
        yield* fileSystem.writeFileString(path.join(outsideDir, "readme.txt"), "swapped");

        const issued = yield* issueAssetUrl({
          resource: {
            _tag: "thread-file",
            threadId: ThreadId.make("thread-dir-env"),
            path: allowedDir,
          },
          threadNamesFile: true,
        });
        const suffix = issued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
        const sep = suffix.indexOf("/");
        const token = suffix.slice(0, sep);
        const rootName = decodeURIComponent(suffix.slice(sep + 1));

        expect(yield* resolveAsset(token, `${rootName}/readme.txt`)).toMatchObject({
          kind: "file",
          fileViewer: true,
        });
        expect(yield* resolveAsset(token, `${rootName}/.env`)).toBeNull();
        expect(yield* resolveAsset(token, `${rootName}/.env.local`)).toBeNull();

        // Swapping the signed directory root with a symlink must fail closed.
        yield* fileSystem.remove(allowedDir, { recursive: true });
        yield* fileSystem.symlink(outsideDir, allowedDir);
        expect(yield* resolveAsset(token, `${rootName}/readme.txt`)).toBeNull();
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "rejects symlink swaps on exact-file tokens, fails closed on non-raster external images, and enforces workspace sensitive-path + dot-prefix rules",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sandbox = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-asset-exact-swap-",
        });
        const workspace = path.join(sandbox, "workspace");
        const outside = path.join(sandbox, "outside");
        yield* fileSystem.makeDirectory(workspace, { recursive: true });
        yield* fileSystem.makeDirectory(outside, { recursive: true });

        const pngBytes = new Uint8Array(64);
        pngBytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
        const externalPng = path.join(outside, "photo.png");
        const externalEnv = path.join(outside, "app.env");
        yield* fileSystem.writeFile(externalPng, pngBytes);
        yield* fileSystem.writeFileString(externalEnv, "API_KEY=secret\n");

        // Issue signed external-image-exact token for photo.png, then swap with symlink to app.env.
        const issuedImage = yield* issueAssetUrl({
          resource: {
            _tag: "workspace-file",
            threadId: ThreadId.make("thread-swap"),
            path: externalPng,
          },
          workspaceRoot: workspace,
          allowExternalExactImage: true,
        });
        const imgSuffix = issuedImage.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
        const imgSep = imgSuffix.indexOf("/");
        const imgToken = imgSuffix.slice(0, imgSep);

        // Trailing `.junk` segment in signed token must be rejected.
        expect(yield* resolveAsset(`${imgToken}.junk`, "photo.png")).toBeNull();

        yield* fileSystem.remove(externalPng);
        yield* fileSystem.symlink(externalEnv, externalPng);
        expect(yield* resolveAsset(imgToken, "photo.png")).toBeNull();

        // Issue signed thread-file-exact token, then swap with symlink to another non-hard-denied file.
        const threadDoc = path.join(outside, "report.txt");
        yield* fileSystem.writeFileString(threadDoc, "public report\n");
        const issuedDoc = yield* issueAssetUrl({
          resource: {
            _tag: "thread-file",
            threadId: ThreadId.make("thread-swap"),
            path: threadDoc,
          },
          threadNamesFile: true,
        });
        const docSuffix = issuedDoc.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
        const docSep = docSuffix.indexOf("/");
        const docToken = docSuffix.slice(0, docSep);

        yield* fileSystem.remove(threadDoc);
        yield* fileSystem.symlink(externalEnv, threadDoc);
        expect(yield* resolveAsset(docToken, "report.txt")).toBeNull();

        // Workspace asset resolution allows legitimate `..notes.png` filenames,
        // while blocking nested `.solla-code/userdata/secrets` paths.
        const dotDotPng = path.join(workspace, "..notes.png");
        yield* fileSystem.writeFile(dotDotPng, pngBytes);
        const dotDotIssued = yield* issueAssetUrl({
          resource: {
            _tag: "workspace-file",
            threadId: ThreadId.make("thread-swap"),
            path: "..notes.png",
          },
          workspaceRoot: workspace,
        });
        const ddSuffix = dotDotIssued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
        const ddSep = ddSuffix.indexOf("/");
        expect(
          yield* resolveAsset(ddSuffix.slice(0, ddSep), ddSuffix.slice(ddSep + 1)),
        ).not.toBeNull();

        const nestedSecretPng = path.join(
          workspace,
          ".solla-code",
          "userdata",
          "secrets",
          "leak.png",
        );
        yield* fileSystem.makeDirectory(path.dirname(nestedSecretPng), { recursive: true });
        yield* fileSystem.writeFile(nestedSecretPng, pngBytes);
        const sensitiveErr = yield* issueAssetUrl({
          resource: {
            _tag: "workspace-file",
            threadId: ThreadId.make("thread-swap"),
            path: ".solla-code/userdata/secrets/leak.png",
          },
          workspaceRoot: workspace,
        }).pipe(Effect.flip);
        expect(sensitiveErr._tag).toBe("AssetWorkspaceAssetNotFoundError");

        // Unsafe artifactId path traversal must be rejected at issuance time.
        const badArtifactErr = yield* issueArtifactAssetUrl({
          _tag: "artifact-icon",
          threadId: ThreadId.make("thread-swap"),
          artifactId: ThreadArtifactId.make("../escape"),
          revision: 1,
        }).pipe(Effect.flip);
        expect(badArtifactErr._tag).toBe("AssetPreviewTypeValidationError");

        // External exact-image issuance must refuse images stored inside `.git` metadata.
        const externalGitDir = path.join(outside, ".git");
        const externalGitPng = path.join(externalGitDir, "hook.png");
        yield* fileSystem.makeDirectory(externalGitDir, { recursive: true });
        yield* fileSystem.writeFile(externalGitPng, pngBytes);
        const externalGitErr = yield* issueAssetUrl({
          resource: {
            _tag: "workspace-file",
            threadId: ThreadId.make("thread-swap"),
            path: externalGitPng,
          },
          workspaceRoot: workspace,
          allowExternalExactImage: true,
        }).pipe(Effect.flip);
        expect(externalGitErr).toMatchObject({
          _tag: "AssetThreadFileRefusedError",
          reason: "sensitive-path",
        });

        // UNC paths (including mixed-slash forms) must be refused before calling realPath.
        const uncRealPathCalls: Array<string> = [];
        const uncInputs = [
          "\\\\attacker.example\\share\\report.png",
          "//attacker.example/share/report.png",
          "\\/attacker.example\\share\\report.png",
          "/\\attacker.example/share/report.png",
        ];
        const spyFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...fileSystem,
          realPath: (target) => {
            if (uncInputs.includes(target)) {
              uncRealPathCalls.push(target);
            }
            return fileSystem.realPath(target);
          },
        });
        for (const uncPath of uncInputs) {
          const threadFileUncErr = yield* issueAssetUrl({
            resource: {
              _tag: "thread-file",
              threadId: ThreadId.make("thread-unc"),
              path: uncPath,
            },
            threadNamesFile: true,
          }).pipe(Effect.provide(spyFsLayer), Effect.flip);
          expect(threadFileUncErr).toMatchObject({
            _tag: "AssetThreadFileRefusedError",
            reason: "sensitive-path",
          });

          const externalUncErr = yield* issueAssetUrl({
            resource: {
              _tag: "workspace-file",
              threadId: ThreadId.make("thread-unc"),
              path: uncPath,
            },
            workspaceRoot: workspace,
            allowExternalExactImage: true,
          }).pipe(Effect.provide(spyFsLayer), Effect.flip);
          expect(externalUncErr).toMatchObject({
            _tag: "AssetThreadFileRefusedError",
            reason: "sensitive-path",
          });
        }
        expect(uncRealPathCalls).toEqual([]);

        // Local path whose canonical realPath resolves to a UNC share must also be refused.
        const localBridgePath = path.join(outside, "bridge.png");
        yield* fileSystem.writeFile(localBridgePath, pngBytes);
        const uncRedirectFsLayer = Layer.succeed(FileSystem.FileSystem, {
          ...fileSystem,
          realPath: (target) =>
            target === localBridgePath
              ? Effect.succeed("\\\\attacker.example\\share\\bridge.png")
              : fileSystem.realPath(target),
        });
        const redirectedErr = yield* issueAssetUrl({
          resource: {
            _tag: "thread-file",
            threadId: ThreadId.make("thread-unc"),
            path: localBridgePath,
          },
          threadNamesFile: true,
        }).pipe(Effect.provide(uncRedirectFsLayer), Effect.flip);
        expect(redirectedErr).toMatchObject({
          _tag: "AssetThreadFileRefusedError",
          reason: "sensitive-path",
        });

        // Passing `<repo>/.git` as workspaceRoot must never issue a workspace asset capability.
        const gitRootAssetErr = yield* issueAssetUrl({
          resource: {
            _tag: "workspace-file",
            threadId: ThreadId.make("thread-git-root"),
            path: "hook.png",
          },
          workspaceRoot: externalGitDir,
        }).pipe(Effect.flip);
        expect(gitRootAssetErr._tag).toBe("AssetWorkspaceAssetNotFoundError");
      }).pipe(Effect.provide(testLayer)),
  );
});
