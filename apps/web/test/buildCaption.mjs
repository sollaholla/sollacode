import * as NodePath from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";

export async function buildCaption(outDir) {
  await build({
    root: NodePath.resolve(import.meta.dirname, ".."),
    configFile: false,
    publicDir: false,
    base: "./",
    plugins: [tailwindcss()],
    resolve: { alias: { "~": NodePath.resolve(import.meta.dirname, "../src") } },
    build: {
      outDir,
      emptyOutDir: false,
      rollupOptions: { input: NodePath.join(import.meta.dirname, "caption.html") },
    },
  });
}
