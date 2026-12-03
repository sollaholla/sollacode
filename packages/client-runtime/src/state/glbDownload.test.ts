import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  clearGlbDownloadCache,
  downloadGlbAsset,
  formatGlbByteSize,
  GlbDownloadError,
} from "./glbDownload.ts";

afterEach(() => {
  clearGlbDownloadCache();
});

describe("downloadGlbAsset", () => {
  it("streams progress, caches completed payloads, and avoids duplicate remote downloads", async () => {
    const payload = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 12, 0, 0, 0]);
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload.subarray(0, 6));
          controller.enqueue(payload.subarray(6));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Length": String(payload.byteLength),
          "Accept-Ranges": "bytes",
          ETag: 'W/"c-1"',
        },
      });
    });

    const progressUpdates: number[] = [];
    const first = await downloadGlbAsset({
      url: "https://remote.example/api/assets/tok/model.glb",
      fetchImpl: fetchMock,
      onProgress: (p) => progressUpdates.push(p.loadedBytes),
    });

    expect(first.fromCache).toBe(false);
    expect(first.bytes).toEqual(payload);
    expect(progressUpdates).toEqual([0, 6, 12]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const second = await downloadGlbAsset({
      url: "https://remote.example/api/assets/tok/model.glb",
      fetchImpl: fetchMock,
    });
    expect(second.fromCache).toBe(true);
    expect(second.bytes).toEqual(payload);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("resumes an interrupted remote transfer using Range + If-Range headers", async () => {
    const full = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    let calls = 0;
    const seenHeaders: Array<Record<string, string>> = [];

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      calls += 1;
      seenHeaders.push((init?.headers as Record<string, string>) ?? {});
      if (calls === 1) {
        // Deliver the first 4 bytes on the first read, then drop the connection on the next pull.
        let pulled = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled === 0) {
              pulled += 1;
              controller.enqueue(full.subarray(0, 4));
            } else {
              controller.error(new Error("socket hang up"));
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Length": String(full.byteLength),
            "Accept-Ranges": "bytes",
            ETag: 'W/"a-1"',
          },
        });
      }
      // Second attempt honors Range: bytes=4-
      return new Response(full.subarray(4), {
        status: 206,
        headers: {
          "Content-Range": `bytes 4-9/${full.byteLength}`,
          "Accept-Ranges": "bytes",
          ETag: 'W/"a-1"',
        },
      });
    });

    const result = await downloadGlbAsset({
      url: "https://remote.example/api/assets/tok/resumable.glb",
      fetchImpl: fetchMock,
      retryBaseDelayMs: 0,
      maxAttempts: 3,
    });

    expect(calls).toBe(2);
    expect(seenHeaders[1]?.Range).toBe("bytes=4-");
    expect(seenHeaders[1]?.["If-Range"]).toBe('W/"a-1"');
    expect(result.bytes).toEqual(full);
  });

  it("enforces auto-load confirmation above the soft byte budget and cancels stream immediately", async () => {
    let cancelled = false;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Length": String(150 * 1024 * 1024) },
      });
    });

    try {
      await downloadGlbAsset({
        url: "https://remote.example/api/assets/tok/huge.glb",
        fetchImpl: fetchMock,
        autoLoadMaxBytes: 100 * 1024 * 1024,
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(GlbDownloadError);
      expect((error as GlbDownloadError).code).toBe("needs_confirmation");
      expect((error as GlbDownloadError).totalBytes).toBe(150 * 1024 * 1024);
      expect(cancelled).toBe(true);
    }
  });

  it("does not retry permanent 404 errors and formats byte sizes cleanly", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("missing", { status: 404 }));
    await expect(
      downloadGlbAsset({
        url: "https://remote.example/api/assets/tok/gone.glb",
        fetchImpl: fetchMock,
        retryBaseDelayMs: 0,
      }),
    ).rejects.toMatchObject({ code: "not_found", retryable: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(formatGlbByteSize(512)).toBe("512 B");
    expect(formatGlbByteSize(2_621_440)).toBe("2.5 MB");
  });
});
