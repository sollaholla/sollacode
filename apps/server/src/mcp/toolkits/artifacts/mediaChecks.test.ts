import { describe, expect, it } from "vite-plus/test";

import { findArtifactMediaWarnings, readIsoVideoTracks } from "./mediaChecks.ts";

const encoder = new TextEncoder();

function box(type: string, ...payloads: Uint8Array[]): Uint8Array {
  const size = 8 + payloads.reduce((total, payload) => total + payload.byteLength, 0);
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, size);
  out.set(encoder.encode(type), 4);
  let offset = 8;
  for (const payload of payloads) {
    out.set(payload, offset);
    offset += payload.byteLength;
  }
  return out;
}

/** A minimal MP4 whose one video track uses `codec`, with an avcC for H.264. */
function mp4(codec: string, avcProfile = 100): Uint8Array {
  const hdlr = box("hdlr", new Uint8Array(8), encoder.encode("vide"), new Uint8Array(12));
  const avcC = box("avcC", new Uint8Array([1, avcProfile, 0, 31]));
  const entry = box(codec, new Uint8Array(78), ...(codec.startsWith("avc") ? [avcC] : []));
  const stsd = box("stsd", new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), entry);
  const moov = box("moov", box("trak", box("mdia", hdlr, box("minf", box("stbl", stsd)))));
  return new Uint8Array([...box("ftyp", encoder.encode("isom")), ...moov, ...box("mdat")]);
}

const page = (source: string) => ({
  path: "index.html",
  contentType: "text/html",
  bytes: encoder.encode(source),
});
const clip = (path: string, bytes: Uint8Array) => ({ path, contentType: "video/mp4", bytes });
const GOOD_TAG = '<video src="img/drive.mp4" controls playsinline muted></video>';

describe("readIsoVideoTracks", () => {
  it("reads the codec and H.264 profile from moov", () => {
    expect(readIsoVideoTracks(mp4("avc1", 244))).toEqual([{ codec: "avc1", avcProfile: 244 }]);
    expect(readIsoVideoTracks(mp4("hvc1"))).toEqual([{ codec: "hvc1" }]);
  });

  it("returns nothing for bytes that are not an MP4", () => {
    expect(readIsoVideoTracks(new Uint8Array([0, 0, 0, 3, 1, 2, 3]))).toEqual([]);
    expect(readIsoVideoTracks(encoder.encode("not a video at all"))).toEqual([]);
  });
});

describe("findArtifactMediaWarnings", () => {
  it("stays quiet for a 4:2:0 H.264 clip the page plays", () => {
    expect(findArtifactMediaWarnings([page(GOOD_TAG), clip("img/drive.mp4", mp4("avc1"))])).toEqual(
      [],
    );
  });

  it("names a 4:4:4 H.264 clip and the encode that fixes it", () => {
    const [warning] = findArtifactMediaWarnings([
      page(GOOD_TAG),
      clip("img/drive.mp4", mp4("avc1", 244)),
    ]);
    expect(warning).toContain("img/drive.mp4 is H.264 in 4:4:4");
    expect(warning).toContain("-pix_fmt yuv420p");
  });

  it("flags codecs that do not play everywhere", () => {
    expect(
      findArtifactMediaWarnings([page(GOOD_TAG), clip("img/drive.mp4", mp4("hvc1"))])[0],
    ).toContain("is HEVC video");
  });

  it("flags a clip nothing in the page names, but not one built from its stem", () => {
    const built = page(
      '<script>v.src = "img/" + id + ".mp4"; var ids = ["drive"];</script><video playsinline></video>',
    );
    expect(findArtifactMediaWarnings([built, clip("img/drive.mp4", mp4("avc1"))])).toEqual([]);
    expect(
      findArtifactMediaWarnings([page(GOOD_TAG), clip("img/orphan.mp4", mp4("avc1"))]).some(
        (warning) => warning.startsWith("img/orphan.mp4 is published but nothing"),
      ),
    ).toBe(true);
  });

  it("flags autoplay with sound and a missing playsinline", () => {
    const warnings = findArtifactMediaWarnings([
      page('<video src="img/drive.mp4" autoplay controls></video>'),
      clip("img/drive.mp4", mp4("avc1")),
    ]);
    expect(warnings.some((warning) => warning.includes("not muted"))).toBe(true);
    expect(warnings.some((warning) => warning.includes("playsinline"))).toBe(true);
  });

  it("says nothing about bundles without media", () => {
    expect(findArtifactMediaWarnings([page("<p>hi</p>")])).toEqual([]);
  });
});
