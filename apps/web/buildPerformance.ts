/**
 * Build steps that make the web app quicker to load over a slow link, such as
 * a phone on a cellular network.
 *
 * Measured on a throttled 3G link (2026-11): preloading or prefetching the
 * chat view from the page made a slow-3G load worse. It competed with the
 * main bundle and the app's first requests (a 1 KB sign-in check took six
 * seconds), so the chat view is left to load when the router asks for it.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import * as NodeUtil from "node:util";

import type { Plugin } from "vite-plus";

const brotliCompress = NodeUtil.promisify(NodeZlib.brotliCompress);

const COMPRESSIBLE_EXTENSIONS = new Set([".js", ".mjs", ".css", ".svg", ".json", ".html", ".wasm"]);
const MIN_BYTES = 1024;
/** Keep a copy only when it saves at least this share of the file. */
const MIN_SAVING = 0.1;
const CONCURRENCY = 8;

/**
 * Writes a Brotli copy (`<file>.br`) beside each compressible hashed asset.
 *
 * The server sends that copy to browsers that accept `br`, so a cold load
 * costs about 20% fewer bytes than its on-the-fly gzip, with no compression
 * work per request. Only `assets/` is covered: those files are content-hashed
 * and never rewritten after the build (branding only touches icons and the
 * page shell), so a copy cannot go stale.
 */
export function precompressAssets(): Plugin {
  let outDir = "dist";
  return {
    name: "solla:precompress-assets",
    apply: "build",
    configResolved(config) {
      outDir = NodePath.resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      const assetsDir = NodePath.join(outDir, "assets");
      const entries = await NodeFSP.readdir(assetsDir, { recursive: true }).catch(() => []);
      const files = entries
        .map((entry) => NodePath.join(assetsDir, entry))
        .filter((file) => COMPRESSIBLE_EXTENSIONS.has(NodePath.extname(file)));
      let next = 0;
      const worker = async () => {
        while (next < files.length) {
          const file = files[next++]!;
          const data = await NodeFSP.readFile(file);
          if (data.length < MIN_BYTES) continue;
          const compressed = await brotliCompress(data, {
            params: {
              [NodeZlib.constants.BROTLI_PARAM_QUALITY]: 11,
              [NodeZlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length,
            },
          });
          if (compressed.length > data.length * (1 - MIN_SAVING)) continue;
          await NodeFSP.writeFile(`${file}.br`, compressed);
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    },
  };
}
