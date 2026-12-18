import { describe, expect, it } from "vite-plus/test";

import {
  fileViewContentDisposition,
  fileViewContentType,
  fileViewParentPath,
  fileViewResponseHeaders,
  renderFileViewDirectoryPage,
  sortFileViewEntries,
} from "./fileView.ts";

describe("fileViewContentType", () => {
  it("serves source files as plain text even when the MIME table disagrees", () => {
    expect(
      fileViewContentType({ fileName: "index.ts", mimeType: "video/mp2t", looksBinary: false }),
    ).toBe("text/plain; charset=utf-8");
    expect(
      fileViewContentType({ fileName: "page.html", mimeType: "text/html", looksBinary: false }),
    ).toBe("text/plain; charset=utf-8");
    expect(
      fileViewContentType({ fileName: "logo.svg", mimeType: "image/svg+xml", looksBinary: false }),
    ).toBe("text/plain; charset=utf-8");
    expect(fileViewContentType({ fileName: ".zshrc", mimeType: null, looksBinary: false })).toBe(
      "text/plain; charset=utf-8",
    );
  });

  it("keeps media types so the browser renders them inline", () => {
    expect(
      fileViewContentType({ fileName: "clip.mp4", mimeType: "video/mp4", looksBinary: true }),
    ).toBe("video/mp4");
    expect(
      fileViewContentType({ fileName: "a.pdf", mimeType: "application/pdf", looksBinary: true }),
    ).toBe("application/pdf");
    expect(
      fileViewContentType({ fileName: "shot.png", mimeType: "image/png", looksBinary: true }),
    ).toBe("image/png");
  });

  it("falls back on the NUL sniff for unknown names", () => {
    expect(fileViewContentType({ fileName: "Makefile", mimeType: null, looksBinary: false })).toBe(
      "text/plain; charset=utf-8",
    );
    expect(fileViewContentType({ fileName: "blob.bin", mimeType: null, looksBinary: true })).toBe(
      "application/octet-stream",
    );
  });
});

describe("fileViewContentDisposition", () => {
  it("offers an ASCII fallback and the UTF-8 name", () => {
    expect(fileViewContentDisposition('naïve "x".md')).toBe(
      `inline; filename="na_ve 'x'.md"; filename*=UTF-8''na%C3%AFve%20%22x%22.md`,
    );
    expect(fileViewContentDisposition("dir\\report\\.txt")).toBe(
      `inline; filename="dir_report_.txt"; filename*=UTF-8''dir%5Creport%5C.txt`,
    );
  });
});

describe("fileViewParentPath", () => {
  it("walks up to the root and stops there", () => {
    expect(fileViewParentPath("/Users/me/a")).toBe("/Users/me");
    expect(fileViewParentPath("/Users")).toBe("/");
    expect(fileViewParentPath("/")).toBeNull();
    expect(fileViewParentPath("C:/Users")).toBe("C:/");
    expect(fileViewParentPath("C:/")).toBeNull();
  });
});

describe("renderFileViewDirectoryPage", () => {
  it("lists folders first, links every entry into the viewer, and escapes names", () => {
    const html = renderFileViewDirectoryPage({
      path: "/Users/me/My Docs",
      entries: [
        { name: "zeta.txt", kind: "file", size: 2048 },
        { name: "<b>evil</b>", kind: "file", size: 3 },
        { name: "alpha", kind: "directory", size: null },
      ],
    });
    expect(html).toContain('<a href="/api/view/Users/me">me</a>');
    expect(html).toContain('<a href="/api/view/Users/me"><span class="name">..</span>');
    const alpha = html.indexOf('href="/api/view/Users/me/My%20Docs/alpha"');
    const zeta = html.indexOf('href="/api/view/Users/me/My%20Docs/zeta.txt"');
    const evil = html.indexOf("&lt;b&gt;evil&lt;/b&gt;");
    expect(alpha).toBeGreaterThan(0);
    expect(alpha).toBeLessThan(evil);
    expect(evil).toBeLessThan(zeta);
    expect(html).not.toContain("<b>evil</b>");
    expect(html).toContain('<span class="size">2.0 KB</span>');
  });

  it("says so when the folder is empty and offers no parent at the root", () => {
    const html = renderFileViewDirectoryPage({ path: "/", entries: [] });
    expect(html).toContain("This folder is empty.");
    expect(html).not.toContain('<span class="name">..</span>');
  });

  it("supports scoped capability links and omits unreachable ancestors", () => {
    const html = renderFileViewDirectoryPage({
      path: "/tmp/exports/sub",
      entries: [{ name: "clip.mp4", kind: "file", size: 1024 }],
      linkForPath: (target) => {
        if (target === "/tmp/exports") return "/api/assets/tok/exports";
        if (target === "/tmp/exports/sub") return "/api/assets/tok/exports/sub";
        if (target === "/tmp/exports/sub/clip.mp4") return "/api/assets/tok/exports/sub/clip.mp4";
        return null;
      },
    });
    expect(html).toContain('<a href="/api/assets/tok/exports">exports</a>');
    expect(html).toContain('<a href="/api/assets/tok/exports"><span class="name">..</span>');
    expect(html).toContain('href="/api/assets/tok/exports/sub/clip.mp4"');
    expect(html).not.toContain('href="/api/view/');
  });
});

describe("fileViewResponseHeaders", () => {
  it("allows browser media playback for video and audio while blocking scripts and external origins", () => {
    const videoHeaders = fileViewResponseHeaders("video/mp4", { allowCrossOrigin: true });
    expect(videoHeaders["Content-Security-Policy"]).toBe(
      "default-src 'none'; media-src 'self' blob: data:; style-src 'unsafe-inline'; sandbox",
    );
    expect(videoHeaders["Access-Control-Allow-Origin"]).toBe("*");

    const audioHeaders = fileViewResponseHeaders("audio/mpeg");
    expect(audioHeaders["Content-Security-Policy"]).toBe(
      "default-src 'none'; media-src 'self' blob: data:; style-src 'unsafe-inline'; sandbox",
    );
    expect(audioHeaders["Access-Control-Allow-Origin"]).toBeUndefined();

    const imageHeaders = fileViewResponseHeaders("image/png");
    expect(imageHeaders["Content-Security-Policy"]).toBe(
      "default-src 'none'; img-src 'self' blob: data:; style-src 'unsafe-inline'; sandbox",
    );

    const pdfHeaders = fileViewResponseHeaders("application/pdf");
    expect(pdfHeaders["Content-Security-Policy"]).toBe(
      "default-src 'none'; object-src 'self' blob: data:; style-src 'unsafe-inline'",
    );
  });

  it("keeps text and binary files strictly locked to default-src none with sandbox", () => {
    expect(fileViewResponseHeaders("text/plain; charset=utf-8")["Content-Security-Policy"]).toBe(
      "default-src 'none'; sandbox",
    );
    expect(fileViewResponseHeaders("application/octet-stream")["Content-Security-Policy"]).toBe(
      "default-src 'none'; sandbox",
    );
  });
});

describe("sortFileViewEntries", () => {
  it("orders folders before files and names numerically", () => {
    expect(
      sortFileViewEntries([
        { name: "file10.txt", kind: "file", size: 1 },
        { name: "file2.txt", kind: "file", size: 1 },
        { name: "b", kind: "directory", size: null },
      ]).map((entry) => entry.name),
    ).toEqual(["b", "file2.txt", "file10.txt"]);
  });
});
