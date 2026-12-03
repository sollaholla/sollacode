/**
 * Warnings about video and audio in a web artifact, returned with a publish.
 *
 * Agents rarely watch their own page on a phone, so media that only fails
 * there ships looking finished. These checks catch the common ways a clip
 * ends up unplayable or unreachable, and say so in the publish result while
 * the agent still has the files open. They warn rather than refuse: each one
 * has legitimate exceptions, and the page still works on most screens.
 */
import { normalizeArtifactPath, type ArtifactBundleFile } from "./assetReferences.ts";

const MEDIA_EXTENSION = /\.(mp4|m4v|mov|webm|mp3|m4a|wav|ogg)$/iu;
const ISO_VIDEO_EXTENSION = /\.(mp4|m4v|mov)$/iu;
const TEXT_EXTENSION = /\.(html?|css|m?js|json|svg)$/iu;

const FIX_ENCODE =
  "Re-encode with `ffmpeg -i in.mp4 -c:v libx264 -pix_fmt yuv420p -movflags +faststart out.mp4`, which plays everywhere.";

interface Box {
  readonly type: string;
  /** Offset of the payload, after the size and type. */
  readonly start: number;
  readonly end: number;
}

function readBoxes(bytes: Uint8Array, from: number, to: number): Box[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: Box[] = [];
  let offset = from;
  while (offset + 8 <= to && boxes.length < 512) {
    let size = view.getUint32(offset);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    let header = 8;
    if (size === 1) {
      if (offset + 16 > to) break;
      const large = view.getBigUint64(offset + 8);
      if (large > BigInt(to - offset)) break;
      size = Number(large);
      header = 16;
    } else if (size === 0) {
      size = to - offset;
    }
    if (size < header || offset + size > to) break;
    boxes.push({ type, start: offset + header, end: offset + size });
    offset += size;
  }
  return boxes;
}

function child(bytes: Uint8Array, parent: Box, type: string): Box | undefined {
  return readBoxes(bytes, parent.start, parent.end).find((box) => box.type === type);
}

interface VideoTrack {
  readonly codec: string;
  /** H.264 `AVCProfileIndication`, when the track is H.264. */
  readonly avcProfile?: number;
}

/** The video tracks of an MP4 or QuickTime file, read from `moov` alone. */
export function readIsoVideoTracks(bytes: Uint8Array): VideoTrack[] {
  const moov = readBoxes(bytes, 0, bytes.byteLength).find((box) => box.type === "moov");
  if (!moov) return [];
  const tracks: VideoTrack[] = [];
  for (const trak of readBoxes(bytes, moov.start, moov.end)) {
    if (trak.type !== "trak") continue;
    const mdia = child(bytes, trak, "mdia");
    const hdlr = mdia && child(bytes, mdia, "hdlr");
    // hdlr: version/flags (4), pre_defined (4), handler_type (4).
    if (!hdlr || hdlr.start + 12 > hdlr.end) continue;
    const handler = String.fromCharCode(...bytes.subarray(hdlr.start + 8, hdlr.start + 12));
    if (handler !== "vide") continue;
    const minf = child(bytes, mdia, "minf");
    const stbl = minf && child(bytes, minf, "stbl");
    const stsd = stbl && child(bytes, stbl, "stsd");
    // stsd: version/flags (4), entry_count (4), then sample entries as boxes.
    if (!stsd || stsd.start + 8 > stsd.end) continue;
    const entry = readBoxes(bytes, stsd.start + 8, stsd.end)[0];
    if (!entry) continue;
    // A visual sample entry carries 78 bytes of fields before its child boxes.
    const avcC =
      entry.type === "avc1" || entry.type === "avc3"
        ? readBoxes(bytes, entry.start + 78, entry.end).find((box) => box.type === "avcC")
        : undefined;
    const avcProfile = avcC && avcC.start + 2 <= avcC.end ? bytes[avcC.start + 1] : undefined;
    tracks.push(
      avcProfile === undefined ? { codec: entry.type } : { codec: entry.type, avcProfile },
    );
  }
  return tracks;
}

const AVC_PROFILE_PROBLEMS: Record<number, string> = {
  110: "10-bit (High 10)",
  122: "4:2:2 colour (High 4:2:2)",
  244: "4:4:4 colour (High 4:4:4), which ffmpeg picks for RGB frames unless told `-pix_fmt yuv420p`",
};

function videoCodecWarning(file: ArtifactBundleFile): string | null {
  const tracks = readIsoVideoTracks(file.bytes);
  const track = tracks[0];
  if (!track) return null;
  if (track.codec === "avc1" || track.codec === "avc3") {
    const problem =
      track.avcProfile === undefined ? undefined : AVC_PROFILE_PROBLEMS[track.avcProfile];
    return problem
      ? `${file.path} is H.264 in ${problem}. iPhones, Safari and most hardware decoders refuse it, so it sits at 0:00. ${FIX_ENCODE}`
      : null;
  }
  const name =
    track.codec === "hvc1" || track.codec === "hev1"
      ? "HEVC"
      : track.codec === "av01"
        ? "AV1"
        : track.codec === "mp4v"
          ? "MPEG-4 Part 2"
          : `'${track.codec}'`;
  return `${file.path} is ${name} video, which does not play in every browser or on every phone. ${FIX_ENCODE}`;
}

function isScannableText(file: ArtifactBundleFile): boolean {
  const contentType = file.contentType.toLowerCase();
  return (
    contentType.startsWith("text/") ||
    /javascript|json|svg/u.test(contentType) ||
    TEXT_EXTENSION.test(file.path)
  );
}

const VIDEO_TAG = /<video\b[^>]*>/giu;

/** Up to `limit` warnings about the bundle's media, most serious first. */
export function findArtifactMediaWarnings(
  files: readonly ArtifactBundleFile[],
  limit = 8,
): string[] {
  const media = files.filter((file) => MEDIA_EXTENSION.test(file.path));
  if (media.length === 0) return [];
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const texts = files.filter(isScannableText).map((file) => decoder.decode(file.bytes));
  const warnings: string[] = [];

  for (const file of media) {
    if (!ISO_VIDEO_EXTENSION.test(file.path)) continue;
    const warning = videoCodecWarning(file);
    if (warning) warnings.push(warning);
  }

  for (const file of media) {
    const name = normalizeArtifactPath(file.path).split("/").pop() ?? "";
    const stem = name.replace(MEDIA_EXTENSION, "");
    // Pages often build the path at runtime ("img/" + id + ".mp4"), so the
    // bare stem counts as a mention too.
    const mentioned = texts.some(
      (text) => text.includes(name) || (stem.length > 2 && text.includes(stem)),
    );
    if (!mentioned) {
      warnings.push(
        `${file.path} is published but nothing in the page names it, so nobody can reach it. Link it from the page, or drop it.`,
      );
    }
  }

  const tags = texts.flatMap((text) => [...text.matchAll(VIDEO_TAG)].map((match) => match[0]));
  if (tags.some((tag) => /\bautoplay\b/iu.test(tag) && !/\bmuted\b/iu.test(tag))) {
    warnings.push(
      "A <video autoplay> is not muted. Phones and most browsers block autoplay with sound, so it sits still; add `muted`, or drop autoplay and let people press play.",
    );
  }
  if (tags.some((tag) => !/\bplaysinline\b/iu.test(tag))) {
    warnings.push(
      "A <video> has no `playsinline`. On an iPhone it then plays only in a full-screen takeover; add `playsinline` to keep it in the page.",
    );
  }
  if (media.some((file) => /\.webm$/iu.test(file.path))) {
    warnings.push(
      "WebM does not play on older iPhones. Publish clips as MP4 with H.264 video for one file that plays everywhere.",
    );
  }

  return warnings.slice(0, limit);
}

export function describeArtifactMediaWarnings(warnings: readonly string[]): string {
  return `${warnings.length === 1 ? "1 media warning" : `${warnings.length} media warnings`}: read \`warnings\` and republish with fixes before telling the person the videos are ready.`;
}
