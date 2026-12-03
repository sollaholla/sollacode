import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { HEIC_FIXTURE_BASE64 } from "../modelImageCompatibility.test-fixture.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { storeSparkPhotos } from "./SparkRoutes.ts";

describe("Spark photos", () => {
  it.effect("stores a phone's photo for the chat the way the composer's are stored", () => {
    const bytes = Buffer.from(HEIC_FIXTURE_BASE64, "base64");
    const testLayer = Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-spark-photos-test-" }),
      WorkspacePaths.layer,
    ).pipe(Layer.provideMerge(NodeServices.layer));
    return Effect.gen(function* () {
      const [stored, ...rest] = yield* storeSparkPhotos("thread-photo", [
        {
          type: "image",
          name: "photo-1.heic",
          mimeType: "image/heic",
          sizeBytes: bytes.byteLength,
          dataUrl: `data:image/heic;base64,${HEIC_FIXTURE_BASE64}`,
        },
      ]);
      expect(rest).toEqual([]);
      expect(stored?.type).toBe("image");
      if (stored?.type !== "image") throw new Error("Expected a stored image");
      expect(stored.mimeType).toBe("image/jpeg");
      const { attachmentsDir } = yield* ServerConfig;
      const path = resolveAttachmentPath({ attachmentsDir, attachment: stored });
      expect(path).not.toBeNull();
      const written = yield* (yield* FileSystem.FileSystem).readFile(path!);
      expect(written.byteLength).toBe(stored.sizeBytes);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("refuses something that is not an image", () => {
    const testLayer = Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-spark-photos-test-" }),
      WorkspacePaths.layer,
    ).pipe(Layer.provideMerge(NodeServices.layer));
    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        storeSparkPhotos("thread-photo", [
          {
            type: "image",
            name: "nope.png",
            mimeType: "image/png",
            sizeBytes: 5,
            dataUrl: "data:text/plain;base64,aGVsbG8=",
          },
        ]),
      );
      expect(error._tag).toBe("SparkError");
    }).pipe(Effect.provide(testLayer));
  });
});
