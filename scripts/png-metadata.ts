// @effect-diagnostics nodeBuiltinImport:off
import * as NodeZlib from "node:zlib";

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maxTextBytes = 64 * 1024;
const maxChunks = 8192;
export const maxImageBytes = 64 * 1024 * 1024;

export function isPng(data: Buffer): boolean {
  return data.subarray(0, signature.length).equals(signature);
}

// PNG text is Latin-1 except for the translated keyword and body of iTXt.
// Never decode image data. Limit both the input and total expanded metadata.
function decodeText(type: string, data: Buffer, budget: number): string {
  const end = data.indexOf(0);
  if (end < 1 || end > 79 || data.length > maxTextBytes) throw new Error();
  let text = data.toString("latin1", 0, end) + "\n";
  let body = data.subarray(end + 1);
  let compressed = type === "zTXt";
  if (type === "iTXt") {
    if ((body[0] !== 0 && body[0] !== 1) || body[1] !== 0) throw new Error();
    compressed = body[0] === 1;
    const language = body.indexOf(0, 2);
    const translation = body.indexOf(0, language + 1);
    if (language < 0 || translation < 0) throw new Error();
    text += body.toString("latin1", 2, language) + "\n";
    text +=
      new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(language + 1, translation)) +
      "\n";
    body = body.subarray(translation + 1);
  } else if (compressed) {
    if (body[0] !== 0) throw new Error();
    body = body.subarray(1);
  }
  if (compressed) body = NodeZlib.inflateSync(body, { maxOutputLength: budget });
  if (body.includes(0)) throw new Error();
  return (
    text +
    (type === "iTXt"
      ? new TextDecoder("utf-8", { fatal: true }).decode(body)
      : body.toString("latin1"))
  );
}

export function pngProblem(data: Buffer, check: (line: string) => string | null): string | null {
  if (!isPng(data)) return null;
  const invalid = "invalid or oversized PNG metadata";
  if (data.length > maxImageBytes) return invalid;
  let budget = maxTextBytes;
  let offset = signature.length;
  let image = false;
  for (let count = 0; count < maxChunks && offset + 12 <= data.length; count++) {
    const length = data.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (
      end + 4 > data.length ||
      NodeZlib.crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)
    )
      return invalid;
    const type = data.toString("latin1", offset + 4, offset + 8);
    if (count === 0 && (type !== "IHDR" || length !== 13)) return invalid;
    if (type === "IDAT") image = true;
    if (type === "IEND") return image && length === 0 && end + 4 === data.length ? null : invalid;
    if (type === "tEXt" || type === "zTXt" || type === "iTXt" || type === "eXIf") {
      const payload = data.subarray(offset + 8, end);
      if (budget <= 0 || length > maxTextBytes) return invalid;
      let text: string;
      try {
        text =
          type === "eXIf"
            ? payload.toString("latin1").replaceAll("\0", "")
            : decodeText(type, payload, budget);
      } catch {
        return invalid;
      }
      budget -= Math.max(length, Buffer.byteLength(text));
      if (budget < 0) return invalid;
      for (const line of text.split(/[\r\n]/u)) {
        if (/(?:[a-z]:)?[\\/](?:users|home)[\\/][^\\/\s]+/iu.test(line))
          return "local path in PNG metadata";
        const problem = check(line);
        if (problem) return "PNG metadata contains " + problem;
      }
    }
    offset = end + 4;
  }
  return invalid;
}
