// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import JpegJs from "jpeg-js";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import {
  ImageThumbnails,
  THUMBNAIL_MAX_SOURCE_BYTES,
  imagePixelSize,
  isThumbnailSourcePath,
  layer,
  planThumbnailCachePrune,
  pruneThumbnailCacheDir,
} from "./ImageThumbnails.ts";

/** A noisy RGB PNG, so it compresses poorly and is well over the thumbnail threshold. */
function noisyPng(width: number, height: number): Buffer {
  // Each row: filter byte 0, then random RGB, which deflate cannot shrink.
  const rows = Array.from({ length: height }, () =>
    Buffer.concat([Buffer.alloc(1), NodeCrypto.randomBytes(width * 3)]),
  );
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A flat RGB PNG, so even high-resolution images compress well below 96 KB. */
function solidPng(width: number, height: number): Buffer {
  const row = Buffer.alloc(1 + width * 3);
  row.fill(0x28, 1);
  const rows = Array.from({ length: height }, () => row);
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("image thumbnails", () => {
  it("reads a picture's size from its first bytes", () => {
    expect(imagePixelSize(noisyPng(30, 20))).toEqual({ width: 30, height: 20 });
    const jpeg = JpegJs.encode(
      { data: NodeCrypto.randomBytes(40 * 24 * 4), width: 40, height: 24 },
      50,
    ).data;
    expect(imagePixelSize(jpeg)).toEqual({ width: 40, height: 24 });
    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0x01, 0x08, 0x00]);
    expect(imagePixelSize(gif)).toEqual({ width: 272, height: 8 });
    expect(
      imagePixelSize(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toBeNull();
    expect(imagePixelSize(NodeCrypto.randomBytes(64).fill(0, 0, 4))).toBeNull();

    // JPEG with repeated 0xff fill bytes and a standalone TEM/RST0 marker before SOF0.
    const jpegWithPadding = Buffer.from([
      0xff,
      0xd8, // SOI
      0xff,
      0xff,
      0x01, // fill byte + standalone TEM (no length field)
      0xff,
      0xd0, // standalone RST0 (no length field)
      0xff,
      0xff,
      0xc0,
      0x00,
      0x0b,
      0x08,
      0x01,
      0x90,
      0x03,
      0x20,
      0x01,
      0x01,
      0x11,
      0x00, // SOF0: 800x400
      0xff,
      0xd9, // EOI
    ]);
    expect(imagePixelSize(jpegWithPadding)).toEqual({ width: 800, height: 400 });

    // Truncated SOF0 segment declaring length < 7 must return null instead of reading past segment end.
    const truncatedSof = Buffer.from([
      0xff,
      0xd8, // SOI
      0xff,
      0xc0,
      0x00,
      0x04, // length = 4 (< 7)
      0x08,
      0x01,
      0xff,
      0xd9, // trailing bytes beyond declared SOF length
      0x03,
      0x20,
    ]);
    expect(imagePixelSize(truncatedSof)).toBeNull();

    // ISOBMFF (AVIF/HEIC) with an embedded thumbnail `ispe` and a full-resolution primary `ispe`.
    const box = (type: string, body: Buffer) => {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(8 + body.length, 0);
      header.write(type, 4, 4, "ascii");
      return Buffer.concat([header, body]);
    };
    const ispe = (w: number, h: number) => {
      const body = Buffer.alloc(12);
      body.writeUInt32BE(w, 4);
      body.writeUInt32BE(h, 8);
      return box("ispe", body);
    };
    const ftyp = box("ftyp", Buffer.from("avif\0\0\0\0avifmif1", "latin1"));
    const ipco = box("ipco", Buffer.concat([ispe(160, 120), ispe(1440, 1080)]));
    const iprp = box("iprp", ipco);
    const meta = box("meta", Buffer.concat([Buffer.alloc(4), iprp]));
    expect(imagePixelSize(Buffer.concat([ftyp, meta]))).toEqual({ width: 1440, height: 1080 });
  });

  it("only resizes formats sips reads", () => {
    expect(isThumbnailSourcePath("/tmp/shot.PNG")).toBe(true);
    expect(isThumbnailSourcePath("/tmp/photo.heic")).toBe(true);
    expect(isThumbnailSourcePath("/tmp/anim.gif")).toBe(false);
    expect(isThumbnailSourcePath("/tmp/icon.svg")).toBe(false);
    expect(isThumbnailSourcePath("/tmp/favicon.ico")).toBe(false);
    expect(isThumbnailSourcePath("/tmp/no-extension")).toBe(false);
  });

  it.effect("sends a small cached JPEG for a large image and the original for a small one", () =>
    Effect.gen(function* () {
      // `sips` ships with macOS only; elsewhere the original is always sent.
      if ((yield* HostProcessPlatform) !== "darwin") return;
      const baseDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-thumbnails-")),
      );
      const large = NodePath.join(baseDir, "large.png");
      const small = NodePath.join(baseDir, "small.png");
      yield* Effect.promise(() => NodeFSP.writeFile(large, noisyPng(400, 300)));
      yield* Effect.promise(() => NodeFSP.writeFile(small, noisyPng(8, 8)));
      expect((yield* Effect.promise(() => NodeFSP.stat(large))).size).toBeGreaterThan(300_000);

      const thumbnails = yield* ImageThumbnails.pipe(
        Effect.provide(
          layer.pipe(
            Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      const first = yield* thumbnails.thumbnail(large);
      expect(first).not.toBeNull();
      // A JPEG, and far smaller than the 360 KB original.
      expect([...first!.subarray(0, 2)]).toEqual([0xff, 0xd8]);
      expect(first!.byteLength).toBeLessThan(100_000);
      // The second request is served from the cache, byte for byte.
      expect(yield* thumbnails.thumbnail(large)).toEqual(first);
      expect(yield* thumbnails.thumbnail(small)).toBeNull();
      expect(yield* thumbnails.thumbnail(NodePath.join(baseDir, "missing.png"))).toBeNull();
      // A size beyond the picture's own keeps the picture's size: `sips` alone
      // would enlarge it.
      const screen = yield* thumbnails.thumbnail(large, 2048);
      expect(screen).not.toBeNull();
      expect(jpegSize(screen!)).toEqual({ width: 400, height: 300 });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("makes a 64-pixel PNG of a large favicon and leaves a small one alone", () =>
    Effect.gen(function* () {
      if ((yield* HostProcessPlatform) !== "darwin") return;
      const baseDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-favicons-")),
      );
      const large = NodePath.join(baseDir, "icon-180.png");
      const small = NodePath.join(baseDir, "icon-16.png");
      yield* Effect.promise(() => NodeFSP.writeFile(large, noisyPng(180, 180)));
      yield* Effect.promise(() => NodeFSP.writeFile(small, noisyPng(16, 16)));

      const thumbnails = yield* ImageThumbnails.pipe(
        Effect.provide(
          layer.pipe(
            Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      const copy = yield* thumbnails.favicon(large);
      expect(copy).not.toBeNull();
      // Still a PNG (transparency survives), 64 pixels wide, far smaller.
      expect([...copy!.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      expect(Buffer.from(copy!).readUInt32BE(16)).toBe(64);
      expect(copy!.byteLength).toBeLessThan(20_000);
      expect(yield* thumbnails.favicon(large)).toEqual(copy);
      expect(yield* thumbnails.favicon(small)).toBeNull();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Windows and Linux have no `sips`: the server resizes PNG and JPEG itself.
  it.effect("resizes a PNG and a misnamed JPEG without any system tool", () =>
    Effect.gen(function* () {
      const baseDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-thumbnails-")),
      );
      const large = NodePath.join(baseDir, "render.png");
      yield* Effect.promise(() => NodeFSP.writeFile(large, noisyPng(640, 360)));

      const thumbnails = yield* ImageThumbnails.pipe(
        Effect.provide(
          layer.pipe(
            Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
            Layer.provide(NodeServices.layer),
          ),
        ),
        Effect.provideService(HostProcessPlatform, "win32"),
      );
      const first = yield* thumbnails.thumbnail(large);
      expect(first).not.toBeNull();
      expect([...first!.subarray(0, 2)]).toEqual([0xff, 0xd8]);
      expect(first!.byteLength).toBeLessThan(100_000);
      // 640x360 fits 320 on its longest side.
      expect(jpegSize(first!)).toEqual({ width: 320, height: 180 });
      // Served from the cache the second time, byte for byte.
      expect(yield* thumbnails.thumbnail(large)).toEqual(first);
      // A larger size is its own copy; this resizer never enlarges a picture.
      const wide = yield* thumbnails.thumbnail(large, 1024);
      expect(wide).not.toBeNull();
      expect(jpegSize(wide!)).toEqual({ width: 640, height: 360 });

      // An agent's JPEG saved under a .png name is read by its bytes. Padding
      // after the end marker takes it over the size that is sent as it is.
      const misnamed = NodePath.join(baseDir, "sheet.png");
      yield* Effect.promise(() =>
        NodeFSP.writeFile(misnamed, Buffer.concat([Buffer.from(first!), Buffer.alloc(120_000)])),
      );
      const again = yield* thumbnails.thumbnail(misnamed);
      expect(again).not.toBeNull();
      expect(jpegSize(again!)).toEqual({ width: 320, height: 180 });

      // Not an image at all: the original is sent.
      const junk = NodePath.join(baseDir, "junk.png");
      yield* Effect.promise(() => NodeFSP.writeFile(junk, NodeCrypto.randomBytes(200_000)));
      expect(yield* thumbnails.thumbnail(junk)).toBeNull();

      // A low-quality JPEG re-encoded at full size only grows: the original is
      // sent, and the empty copy left behind answers the next request.
      const coarse = NodePath.join(baseDir, "coarse.jpg");
      const noise = { data: NodeCrypto.randomBytes(600 * 400 * 4), width: 600, height: 400 };
      yield* Effect.promise(() => NodeFSP.writeFile(coarse, JpegJs.encode(noise, 30).data));
      expect((yield* Effect.promise(() => NodeFSP.stat(coarse))).size).toBeGreaterThan(96 * 1024);
      expect(yield* thumbnails.thumbnail(coarse, 1024)).toBeNull();
      const cachedSizes = yield* Effect.promise(async () => {
        const names = await NodeFSP.readdir(baseDir, { recursive: true });
        const files = names.filter((name) => name.endsWith(".jpg") && !name.includes("coarse"));
        return Promise.all(
          files.map(async (name) => (await NodeFSP.stat(NodePath.join(baseDir, name))).size),
        );
      });
      expect(cachedSizes).toContain(0);
      expect(yield* thumbnails.thumbnail(coarse, 1024)).toBeNull();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips oversized sources above THUMBNAIL_MAX_SOURCE_BYTES and leaves no orphaned temp files",
    () =>
      Effect.gen(function* () {
        const baseDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-thumbnails-bounds-")),
        );
        const oversized = NodePath.join(baseDir, "huge.png");
        const corrupt = NodePath.join(baseDir, "corrupt.png");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(oversized, noisyPng(16, 16));
          await NodeFSP.truncate(oversized, THUMBNAIL_MAX_SOURCE_BYTES + 1);
          await NodeFSP.writeFile(
            corrupt,
            Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), NodeCrypto.randomBytes(120_000)]),
          );
        });

        try {
          const thumbnails = yield* ImageThumbnails.pipe(
            Effect.provide(
              layer.pipe(
                Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
                Layer.provide(NodeServices.layer),
              ),
            ),
          );
          expect(yield* thumbnails.thumbnail(oversized)).toBeNull();
          expect(yield* thumbnails.thumbnail(corrupt)).toBeNull();
          const thumbDir = NodePath.join(baseDir, "thumbnails");
          const entries = yield* Effect.promise(() => NodeFSP.readdir(thumbDir).catch(() => []));
          expect(entries.filter((name) => name.includes(".tmp."))).toEqual([]);
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(baseDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "downscales high-resolution images under THUMBNAIL_MIN_SOURCE_BYTES when pixels exceed maxPx",
    () =>
      Effect.gen(function* () {
        const baseDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-thumbnails-small-highres-")),
        );
        const wideFlat = NodePath.join(baseDir, "wide-flat.png");
        const bytes = solidPng(1200, 600);
        expect(bytes.byteLength).toBeLessThan(96 * 1024);
        yield* Effect.promise(() => NodeFSP.writeFile(wideFlat, bytes));

        try {
          const workerThumbnails = yield* ImageThumbnails.pipe(
            Effect.provide(
              layer.pipe(
                Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
                Layer.provide(NodeServices.layer),
              ),
            ),
            Effect.provideService(HostProcessPlatform, "win32"),
          );
          const tile = yield* workerThumbnails.thumbnail(wideFlat, 320);
          expect(tile).not.toBeNull();
          expect(jpegSize(tile!)).toEqual({ width: 320, height: 160 });
          // Already fits within 2048px and is under 96 KB -> skip resizing.
          expect(yield* workerThumbnails.thumbnail(wideFlat, 2048)).toBeNull();

          // JPEG with 0xff fill bytes and a malformed EXIF APP1 (out-of-bounds IFD offset)
          // must not crash the worker's jpegOrientation parser.
          const encoded = JpegJs.encode(
            { data: NodeCrypto.randomBytes(640 * 360 * 4), width: 640, height: 360 },
            70,
          ).data;
          const malformedExif = Buffer.from([
            0xff,
            0xff, // fill byte
            0xe1, // APP1
            0x00,
            0x10, // size = 16 (2 length + 6 Exif\0\0 + 8 TIFF header)
            0x45,
            0x78,
            0x69,
            0x66,
            0x00,
            0x00, // "Exif\0\0"
            0x49,
            0x49, // little-endian TIFF
            0x2a,
            0x00, // TIFF magic
            0xff,
            0xff,
            0x00,
            0x00, // out-of-bounds IFD offset (65535)
          ]);
          const paddedJpeg = NodePath.join(baseDir, "malformed-exif.jpg");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              paddedJpeg,
              Buffer.concat([Buffer.from([0xff, 0xd8]), malformedExif, encoded.subarray(2)]),
            ),
          );
          const exifThumb = yield* workerThumbnails.thumbnail(paddedJpeg, 320);
          expect(exifThumb).not.toBeNull();
          expect(jpegSize(exifThumb!)).toEqual({ width: 320, height: 180 });

          if ((yield* HostProcessPlatform) === "darwin") {
            const darwinThumbnails = yield* ImageThumbnails.pipe(
              Effect.provide(
                layer.pipe(
                  Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
                  Layer.provide(NodeServices.layer),
                ),
              ),
            );
            const bubble = yield* darwinThumbnails.thumbnail(wideFlat, 640);
            expect(bubble).not.toBeNull();
            expect(jpegSize(bubble!)).toEqual({ width: 640, height: 320 });
          }
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(baseDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("prunes stale temp files, expired thumbnails, and oldest entries over byte budget", () => {
    const nowMs = 100 * 24 * 60 * 60 * 1000;
    const minute = 60 * 1000;
    const day = 24 * 60 * minute;
    const doomed = planThumbnailCachePrune(
      [
        { file: "stale.tmp.jpg", size: 100, modifiedMs: nowMs - 15 * minute },
        { file: "fresh.tmp.jpg", size: 100, modifiedMs: nowMs - 2 * minute },
        { file: "expired.jpg", size: 100, modifiedMs: nowMs - 40 * day },
        { file: "oldest.jpg", size: 300, modifiedMs: nowMs - 10 * day },
        { file: "middle.jpg", size: 300, modifiedMs: nowMs - 5 * day },
        { file: "newest.jpg", size: 300, modifiedMs: nowMs - 1 * day },
      ],
      { nowMs, maxBytes: 500 },
    );
    expect(new Set(doomed)).toEqual(
      new Set(["stale.tmp.jpg", "expired.jpg", "oldest.jpg", "middle.jpg"]),
    );
  });

  it.live(
    "sweeps orphaned thumbnails whose source attachment was deleted while keeping active ones",
    () =>
      Effect.gen(function* () {
        const baseDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-thumb-orphans-")),
        );
        try {
          const keepSource = NodePath.join(baseDir, "keep.png");
          const orphanSource = NodePath.join(baseDir, "orphan.png");
          yield* Effect.promise(() => NodeFSP.writeFile(keepSource, noisyPng(400, 300)));
          yield* Effect.promise(() => NodeFSP.writeFile(orphanSource, noisyPng(400, 300)));

          const configLayer = ServerConfig.layerTest(baseDir, baseDir);
          const { thumbnails, stateDir } = yield* Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            const service = yield* ImageThumbnails;
            return { thumbnails: service, stateDir: config.stateDir };
          }).pipe(
            Effect.provide(
              Layer.merge(
                configLayer,
                layer.pipe(Layer.provide(configLayer), Layer.provide(NodeServices.layer)),
              ),
            ),
          );

          const keepThumb = yield* thumbnails.thumbnail(keepSource, 320);
          const orphanThumb = yield* thumbnails.thumbnail(orphanSource, 320);
          expect(keepThumb).not.toBeNull();
          expect(orphanThumb).not.toBeNull();

          const thumbDir = NodePath.join(stateDir, "thumbnails");
          const beforeFiles = yield* Effect.promise(() => NodeFSP.readdir(thumbDir));
          expect(beforeFiles.filter((name) => name.endsWith(".jpg")).length).toBe(2);
          expect(beforeFiles.filter((name) => name.endsWith(".src")).length).toBe(2);

          // Delete one source image; pruning must evict only its orphaned thumbnail + sidecar.
          yield* Effect.promise(() => NodeFSP.rm(orphanSource, { force: true }));
          const pruned = yield* Effect.promise(() =>
            pruneThumbnailCacheDir({ directory: thumbDir }),
          );
          expect(pruned.removedOrphans).toBe(1);
          expect(pruned.reclaimedBytes).toBeGreaterThan(0);

          const afterFiles = yield* Effect.promise(() => NodeFSP.readdir(thumbDir));
          expect(afterFiles.filter((name) => name.endsWith(".jpg")).length).toBe(1);
          expect(afterFiles.filter((name) => name.endsWith(".src")).length).toBe(1);
          expect(yield* thumbnails.thumbnail(keepSource, 320)).toEqual(keepThumb);
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(baseDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

/** Width and height from a baseline JPEG's frame header. */
function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  const view = Buffer.from(bytes);
  let at = 2;
  while (at + 9 < view.length && view[at] === 0xff) {
    const marker = view[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xc2) {
      return { height: view.readUInt16BE(at + 5), width: view.readUInt16BE(at + 7) };
    }
    at += 2 + view.readUInt16BE(at + 2);
  }
  return null;
}
