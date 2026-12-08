import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { assert, it } from "@effect/vitest";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect } from "vite-plus/test";

import { messageAuthorizesExternalFilePath } from "../assets/ThreadAssetAuthorization.ts";
import {
  readSparkImage,
  readSparkPdf,
  resolveSparkPdfFile,
  sparkMessageImagePaths,
  sparkMessageLinks,
  sparkMessagePdfPaths,
  SPARK_MESSAGE_IMAGE_LIMIT,
} from "./sparkImages.ts";

const HOME = "/Users/me";
const paths = (text: string) => sparkMessageImagePaths(text, HOME);

describe("sparkMessageImagePaths", () => {
  it("finds pictures linked, in code and in plain text, in order, once each", () => {
    expect(
      paths(
        "Before and after:\n\n![Bark](/tmp/terrain/bark.png)\n\nSheet at `~/lab/sheet.jpg`, and " +
          "/tmp/terrain/grass.webp. Also ![again](/tmp/terrain/bark.png)",
      ),
    ).toEqual(["/tmp/terrain/bark.png", "~/lab/sheet.jpg", "/tmp/terrain/grass.webp"]);
  });

  it("reads a link with a space or a file:// address", () => {
    expect(paths("[shot](</tmp/My Shots/a b.png>) and ![x](file:///tmp/c.gif)")).toEqual([
      "/tmp/My Shots/a b.png",
      "/tmp/c.gif",
    ]);
  });

  it("drops a line number after a linked path", () => {
    expect(paths("See `/tmp/a.png:12`")).toEqual(["/tmp/a.png"]);
  });

  it("ignores relative names, web addresses, other file types and fenced code", () => {
    expect(
      paths(
        "The strip is `progression.png` and ![r](shots/a.png). " +
          "Served at http://127.0.0.1:5847/runtime.png and //cdn/x.png. " +
          "Notes in /tmp/notes.md and /tmp/icon.svg.\n" +
          "```\nwrote /tmp/out/frame.png\n```\n",
      ),
    ).toEqual([]);
  });

  it("does not count the end of a longer word as a path", () => {
    expect(paths("api/tmp/a.png and x/tmp/b.png")).toEqual([]);
  });

  it("stops at the limit", () => {
    const text = Array.from({ length: 6 }, (_, n) => `/tmp/p${n}.png`).join(" ");
    expect(paths(text)).toHaveLength(SPARK_MESSAGE_IMAGE_LIMIT);
  });

  it("only returns paths the message itself would let a desktop client open", () => {
    const text =
      "![a](/tmp/a.png) `~/b.jpg` C:\\shots\\c.png /tmp/d.jpeg [e](<file:///tmp/e f.png>)";
    const found = paths(text);
    expect(found.length).toBeGreaterThan(3);
    for (const path of found) {
      expect(messageAuthorizesExternalFilePath({ role: "assistant", text }, path, HOME)).toBe(true);
    }
  });
});

describe("readSparkImage", () => {
  /** A scratch folder removed afterwards, and the tools to fill it. */
  const inTempDir = <A, E>(
    body: (tools: {
      readonly fs: FileSystem.FileSystem;
      readonly at: (name: string) => string;
    }) => Effect.Effect<A, E, FileSystem.FileSystem>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "spark-images-" });
        return yield* body({ fs, at: (name) => path.join(dir, name) });
      }),
    ).pipe(Effect.provide(NodeServices.layer));

  it.effect("serves a picture by its bytes, whatever its name says", () =>
    inTempDir(({ fs, at }) =>
      Effect.gen(function* () {
        const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
        yield* fs.writeFile(at("shot.jpg"), png);
        const image = yield* readSparkImage(at("shot.jpg"));
        assert.strictEqual(Option.getOrThrow(image).contentType, "image/png");
      }),
    ),
  );

  it.effect("refuses text named like a picture, a folder and a missing file", () =>
    inTempDir(({ fs, at }) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(at("fake.png"), "<script>alert(1)</script>");
        yield* fs.makeDirectory(at("folder.png"));
        assert.isTrue(Option.isNone(yield* readSparkImage(at("fake.png"))));
        assert.isTrue(Option.isNone(yield* readSparkImage(at("folder.png"))));
        assert.isTrue(Option.isNone(yield* readSparkImage(at("gone.png"))));
      }),
    ),
  );

  it("extracts PDF paths and web links from assistant replies while ignoring fenced code", () => {
    const text = [
      "Attached [Quarterly Report](/tmp/reports/q4.pdf), `~/docs/summary.pdf`,",
      "and see [Release Notes](https://example.com/releases) plus https://docs.example.org/pdf.",
      "```",
      "/tmp/ignored.pdf https://ignored.example.com",
      "```",
    ].join("\n");
    expect(sparkMessagePdfPaths(text, HOME)).toEqual(["/tmp/reports/q4.pdf", "~/docs/summary.pdf"]);
    expect(
      sparkMessagePdfPaths(
        "Here it is: [Acme-Summary-2026-11-20.pdf](file:///Users/me/reports/Acme-Summary-2026-11-20.pdf).\n\nAGENT_STOP",
        HOME,
      ),
    ).toEqual(["/Users/me/reports/Acme-Summary-2026-11-20.pdf"]);
    expect(sparkMessageLinks(text)).toEqual([
      {
        url: "https://example.com/releases",
        host: "example.com",
        label: "Release Notes",
      },
      {
        url: "https://docs.example.org/pdf",
        host: "docs.example.org",
      },
    ]);
  });

  it.effect("serves a real PDF and refuses non-PDF bytes named .pdf", () =>
    inTempDir(({ fs, at }) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(at("valid.pdf"), "%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF");
        yield* fs.writeFileString(at("fake.pdf"), "<html>not a pdf</html>");
        const valid = yield* readSparkPdf(at("valid.pdf"));
        assert.strictEqual(Option.getOrThrow(valid).contentType, "application/pdf");
        const meta = yield* resolveSparkPdfFile(at("valid.pdf"));
        assert.strictEqual(Option.getOrThrow(meta).contentType, "application/pdf");
        assert.isTrue(Option.getOrThrow(meta).size > 0);
        assert.isTrue(Option.isNone(yield* readSparkPdf(at("fake.pdf"))));
        assert.isTrue(Option.isNone(yield* resolveSparkPdfFile(at("fake.pdf"))));
      }),
    ),
  );

  it.effect("refuses sensitive host paths for both Spark images and PDFs", () =>
    inTempDir(({ fs, at }) =>
      Effect.gen(function* () {
        const fakeHome = at("home");
        const sshDir = `${fakeHome}/.ssh`;
        yield* fs.makeDirectory(sshDir, { recursive: true });
        const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
        yield* fs.writeFile(`${sshDir}/secret.png`, png);
        yield* fs.writeFileString(`${sshDir}/secret.pdf`, "%PDF-1.4\n%%EOF");

        assert.isTrue(
          Option.isNone(yield* readSparkImage(`${sshDir}/secret.png`, { homeDirectory: fakeHome })),
        );
        assert.isTrue(
          Option.isNone(yield* readSparkPdf(`${sshDir}/secret.pdf`, { homeDirectory: fakeHome })),
        );
        assert.isTrue(
          Option.isNone(
            yield* resolveSparkPdfFile(`${sshDir}/secret.pdf`, { homeDirectory: fakeHome }),
          ),
        );

        const repoDir = at("repo");
        const gitDir = `${repoDir}/.git`;
        yield* fs.makeDirectory(gitDir, { recursive: true });
        yield* fs.writeFile(`${repoDir}/ok.png`, png);
        yield* fs.writeFileString(`${repoDir}/ok.pdf`, "%PDF-1.4\n%%EOF");
        yield* fs.writeFile(`${gitDir}/img.png`, png);
        yield* fs.writeFileString(`${gitDir}/doc.pdf`, "%PDF-1.4\n%%EOF");
        yield* fs.symlink(`${repoDir}/ok.png`, `${gitDir}/link.png`);
        yield* fs.symlink(`${repoDir}/ok.pdf`, `${gitDir}/link.pdf`);

        for (const gitImg of [`${gitDir}/img.png`, `${gitDir}/link.png`]) {
          assert.isTrue(Option.isNone(yield* readSparkImage(gitImg, { homeDirectory: fakeHome })));
        }
        for (const gitPdf of [`${gitDir}/doc.pdf`, `${gitDir}/link.pdf`]) {
          assert.isTrue(
            Option.isNone(yield* resolveSparkPdfFile(gitPdf, { homeDirectory: fakeHome })),
          );
        }
      }),
    ),
  );
});
