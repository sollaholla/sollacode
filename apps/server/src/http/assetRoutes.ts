import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";

import { isHtmlContentType, withArtifactBaseStyle } from "../artifacts/artifactHtml.ts";
import { ASSET_ROUTE_PREFIX, resolveAsset } from "../assets/AssetAccess.ts";
import * as ServerConfig from "../config.ts";
import * as ImageThumbnails from "../assets/ImageThumbnails.ts";
import { FILE_VIEW_PAGE_HEADERS, resolveByteRange } from "../fileView.ts";
import { resolvePublicRequestOrigin } from "../httpSecurity.ts";
import { resolveCanonicalSensitiveHostOptions } from "../sensitiveHostOptions.ts";
import {
  artifactResponseHeaders,
  assetFileEtag,
  assetResponseHeaders,
  assetThumbnailEtag,
  assetThumbnailSize,
  heldAssetEtag,
  wantsAssetThumbnail,
} from "./assetHeaders.ts";
import { fileViewDirectoryResponse, fileViewFileResponse } from "./fileViewRoutes.ts";

export const assetRouteLayer = HttpRouter.add(
  "GET",
  `${ASSET_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }
    const publicOrigin = resolvePublicRequestOrigin(request, url.value);

    const suffix = url.value.pathname.slice(`${ASSET_ROUTE_PREFIX}/`.length);
    const separatorIndex = suffix.indexOf("/");
    if (separatorIndex <= 0) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const asset = yield* resolveAsset(
      suffix.slice(0, separatorIndex),
      suffix.slice(separatorIndex + 1),
    );
    if (!asset) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    if (asset.kind === "directory" && asset.fileViewer) {
      const normalizedRoot = asset.rootPath.replaceAll("\\", "/").replace(/\/+$/u, "");
      const linkForPath = (absolutePath: string): string | null => {
        const normalized = absolutePath.replaceAll("\\", "/").replace(/\/+$/u, "");
        if (normalized === normalizedRoot) return asset.tokenPrefix;
        if (!normalized.startsWith(`${normalizedRoot}/`)) return null;
        const relative = normalized.slice(normalizedRoot.length + 1);
        const encoded = relative
          .split("/")
          .filter((segment) => segment.length > 0)
          .map((segment) => encodeURIComponent(segment))
          .join("/");
        return encoded.length > 0 ? `${asset.tokenPrefix}/${encoded}` : asset.tokenPrefix;
      };
      const configOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const sensitiveOptions = yield* resolveCanonicalSensitiveHostOptions(
        Option.isSome(configOption)
          ? { stateDir: configOption.value.stateDir, baseDir: configOption.value.baseDir }
          : {},
      );
      return yield* fileViewDirectoryResponse({
        targetPath: asset.path,
        linkForPath,
        allowedRoots: [asset.rootPath],
        sensitiveOptions,
      });
    }
    if (asset.kind === "file" && asset.fileViewer) {
      const fileSystem = yield* FileSystem.FileSystem;
      const info = yield* fileSystem.stat(asset.path).pipe(Effect.orElseSucceed(() => null));
      if (info === null) {
        return HttpServerResponse.text("Not Found", {
          status: 404,
          headers: FILE_VIEW_PAGE_HEADERS,
        });
      }
      // Honour thumbnail requests and revisioned caching for thread-file raster
      // images instead of falling straight through to fileViewFileResponse,
      // which otherwise served unresized multi-MB PNGs with `no-store` for
      // mobile tiles and gallery preloads.
      const thumbnailSize = wantsAssetThumbnail(url.value, asset)
        ? assetThumbnailSize(url.value)
        : null;
      if (thumbnailSize !== null) {
        const fileEtag = assetFileEtag(info);
        const thumbnailEtag = assetThumbnailEtag(fileEtag, thumbnailSize);
        if (request.headers.range === undefined) {
          const held = heldAssetEtag(request.headers["if-none-match"], [thumbnailEtag, fileEtag]);
          if (held !== null) {
            return HttpServerResponse.empty({
              status: 304,
              headers: {
                ...assetResponseHeaders({ url: url.value, contentType: "image/jpeg" }),
                "Access-Control-Allow-Origin": "*",
                etag: held,
              },
            });
          }
        }
        const thumbnails = yield* ImageThumbnails.ImageThumbnails;
        const thumbnail = yield* thumbnails.thumbnail(asset.path, thumbnailSize);
        if (thumbnail !== null) {
          return HttpServerResponse.uint8Array(thumbnail, {
            status: 200,
            headers: {
              ...assetResponseHeaders({ url: url.value, contentType: "image/jpeg" }),
              "Access-Control-Allow-Origin": "*",
              etag: thumbnailEtag,
            },
            contentType: "image/jpeg",
          });
        }
      }
      return yield* fileViewFileResponse({
        request,
        targetPath: asset.path,
        size: Number(info.size),
        mode: info.mode,
        allowCrossOrigin: true,
      });
    }
    const fileSystem = yield* FileSystem.FileSystem;
    // A client that already holds this picture asks whether it changed. Saying
    // "no" is a few hundred bytes; the whole file used to be sent again.
    const fileEtag =
      asset.kind === "file" && asset.artifact !== true
        ? yield* fileSystem.stat(asset.path).pipe(
            Effect.map(assetFileEtag),
            Effect.orElseSucceed(() => null),
          )
        : null;
    const thumbnailSize = wantsAssetThumbnail(url.value, asset)
      ? assetThumbnailSize(url.value)
      : null;
    const thumbnailEtag =
      fileEtag !== null && thumbnailSize !== null
        ? assetThumbnailEtag(fileEtag, thumbnailSize)
        : null;
    // Content that never changes under its link (a chat attachment) is kept by
    // the browser for the link's lifetime, in every form it is sent.
    const immutable =
      asset.kind === "file"
        ? asset.revisioned === true || asset.immutable === true
        : asset.immutable === true;
    if (fileEtag !== null && request.headers.range === undefined) {
      const held = heldAssetEtag(
        request.headers["if-none-match"],
        // A thumbnail link serves the file itself where no thumbnail can be made.
        thumbnailEtag === null ? [fileEtag] : [thumbnailEtag, fileEtag],
      );
      if (held !== null) {
        return HttpServerResponse.empty({
          status: 304,
          headers: {
            ...assetResponseHeaders({
              url: url.value,
              publicOrigin,
              ...(asset.kind === "file" ? { path: asset.path } : {}),
              ...(immutable ? { revisioned: true } : {}),
            }),
            etag: held,
          },
        });
      }
    }
    if (asset.kind === "file" && asset.revisioned) {
      const thumbnails = yield* ImageThumbnails.ImageThumbnails;
      const favicon = yield* thumbnails.favicon(asset.path);
      if (favicon !== null) {
        return HttpServerResponse.uint8Array(favicon, {
          status: 200,
          headers: {
            ...assetResponseHeaders({ url: url.value, contentType: "image/png", revisioned: true }),
            ...(fileEtag === null ? {} : { etag: fileEtag }),
          },
          contentType: "image/png",
        });
      }
    }
    if (thumbnailSize !== null && wantsAssetThumbnail(url.value, asset)) {
      const thumbnails = yield* ImageThumbnails.ImageThumbnails;
      const thumbnail = yield* thumbnails.thumbnail(asset.path, thumbnailSize);
      if (thumbnail !== null) {
        return HttpServerResponse.uint8Array(thumbnail, {
          status: 200,
          headers: {
            ...assetResponseHeaders({
              url: url.value,
              contentType: "image/jpeg",
              ...(immutable ? { revisioned: true } : {}),
            }),
            ...(thumbnailEtag === null ? {} : { etag: thumbnailEtag }),
          },
          contentType: "image/jpeg",
        });
      }
    }
    const responseOptions = {
      status: 200,
      headers:
        asset.kind === "file" && asset.artifact
          ? artifactResponseHeaders(url.value, publicOrigin)
          : assetResponseHeaders({
              url: url.value,
              publicOrigin,
              ...(asset.kind === "bytes"
                ? { contentType: asset.contentType }
                : {
                    path: asset.path,
                    ...(asset.contentType ? { contentType: asset.contentType } : {}),
                  }),
              ...(immutable ? { revisioned: true } : {}),
            }),
    } as const;
    if (asset.kind === "bytes") {
      return HttpServerResponse.uint8Array(asset.bytes, {
        ...responseOptions,
        contentType: asset.contentType,
      });
    }
    // A web artifact's pages get Solla's small base style (see artifactHtml.ts).
    // Pages are small and never ranged, so they are read and sent whole.
    if (asset.artifact && isHtmlContentType(asset.contentType)) {
      const page = yield* fileSystem.readFileString(asset.path).pipe(Effect.option);
      if (Option.isSome(page)) {
        const contentType = asset.contentType ?? "text/html; charset=utf-8";
        return HttpServerResponse.uint8Array(
          new TextEncoder().encode(withArtifactBaseStyle(page.value)),
          {
            ...responseOptions,
            headers: { ...responseOptions.headers, "content-type": contentType },
            contentType,
          },
        );
      }
    }

    // Advertise range support on every file asset, then honour the request.
    // A media element checks for `Accept-Ranges` before it will seek at all, so
    // the header has to be present even on the initial 200.
    const assetSize = yield* fileSystem.stat(asset.path).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => Number.NaN),
    );
    const range = Number.isSafeInteger(assetSize)
      ? resolveByteRange(request.headers.range, assetSize)
      : null;

    if (range === "unsatisfiable") {
      return HttpServerResponse.text("Range Not Satisfiable", {
        status: 416,
        headers: { "Accept-Ranges": "bytes", "Content-Range": `bytes */${assetSize}` },
      });
    }

    const rangedOptions = range
      ? {
          ...responseOptions,
          status: 206,
          headers: {
            ...responseOptions.headers,
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${range.offset}-${range.offset + range.bytesToRead - 1}/${assetSize}`,
          },
          offset: range.offset,
          bytesToRead: range.bytesToRead,
        }
      : {
          ...responseOptions,
          headers: { ...responseOptions.headers, "Accept-Ranges": "bytes" },
        };

    return yield* HttpServerResponse.file(asset.path, rangedOptions).pipe(
      Effect.map((response) =>
        asset.contentType
          ? HttpServerResponse.setHeader(response, "content-type", asset.contentType)
          : response,
      ),
      Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
    );
  }),
);
