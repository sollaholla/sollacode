import {
  GlbParseError,
  type RawGltfBuffer,
  type RawGltfJson,
  type ValidatedGlbContainer,
} from "./types.ts";

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_TYPE_JSON = 0x4e4f534a; // "JSON"
const CHUNK_TYPE_BIN = 0x004e4942; // "BIN\0"

const SUPPORTED_REQUIRED_EXTENSIONS = new Set([
  "KHR_mesh_quantization",
  "KHR_materials_unlit",
  "KHR_materials_emissive_strength",
  "KHR_texture_transform",
]);

export function decodeBase64DataUri(
  uri: string,
): { readonly mimeType: string; readonly bytes: Uint8Array } | null {
  if (!uri.startsWith("data:")) return null;
  const commaIndex = uri.indexOf(",");
  if (commaIndex < 0) return null;
  const meta = uri.slice(5, commaIndex);
  const payload = uri.slice(commaIndex + 1);
  const mimeType = meta.split(";")[0]?.trim() || "application/octet-stream";
  const isBase64 = meta.toLowerCase().includes(";base64");
  if (!isBase64) {
    try {
      return { mimeType, bytes: new TextEncoder().encode(decodeURIComponent(payload)) };
    } catch {
      return null;
    }
  }
  const clean = payload.replace(/\s+/gu, "");
  if (typeof atob === "function") {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { mimeType, bytes };
  }
  // Node / test fallback when global `atob` is unavailable.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = alphabet.indexOf(clean[i] ?? "A");
    const c1 = alphabet.indexOf(clean[i + 1] ?? "A");
    const c2 = clean[i + 2] === "=" ? -1 : alphabet.indexOf(clean[i + 2] ?? "A");
    const c3 = clean[i + 3] === "=" ? -1 : alphabet.indexOf(clean[i + 3] ?? "A");
    if (c0 < 0 || c1 < 0) return null;
    out.push((c0 << 2) | (c1 >> 4));
    if (c2 >= 0) out.push(((c1 & 0x0f) << 4) | (c2 >> 2));
    if (c3 >= 0) out.push(((c2 & 0x03) << 6) | c3);
  }
  return { mimeType, bytes: new Uint8Array(out) };
}

export function sniffImageMimeType(bytes: Uint8Array): string {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return "application/octet-stream";
}

export function readValidatedGlbContainer(input: ArrayBuffer | Uint8Array): ValidatedGlbContainer {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 12) {
    throw new GlbParseError("invalid_header", "This file is too small to be a valid GLB model.");
  }

  const headerView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = headerView.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new GlbParseError(
      "invalid_header",
      "This file does not have a valid GLB (glTF binary) header.",
    );
  }

  const version = headerView.getUint32(4, true);
  if (version !== 2) {
    throw new GlbParseError(
      "unsupported_version",
      `Unsupported glTF binary version ${version}. Only glTF 2.0 (.glb) is supported.`,
    );
  }

  const declaredLength = headerView.getUint32(8, true);
  if (declaredLength < 12 || declaredLength > bytes.byteLength) {
    throw new GlbParseError(
      "truncated",
      "This GLB file appears truncated or incomplete.",
      `Expected ${declaredLength.toLocaleString()} bytes, received ${bytes.byteLength.toLocaleString()} bytes.`,
    );
  }

  let jsonChunkBytes: Uint8Array | null = null;
  let binChunkBytes: Uint8Array | null = null;
  let offset = 12;

  while (offset + 8 <= declaredLength) {
    const chunkLength = headerView.getUint32(offset, true);
    const chunkType = headerView.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkLength;
    if (chunkEnd > declaredLength) {
      throw new GlbParseError("truncated", "A GLB chunk extends past the end of the file.");
    }
    if (chunkType === CHUNK_TYPE_JSON && jsonChunkBytes === null) {
      jsonChunkBytes = bytes.subarray(chunkStart, chunkEnd);
    } else if (chunkType === CHUNK_TYPE_BIN && binChunkBytes === null) {
      binChunkBytes = bytes.subarray(chunkStart, chunkEnd);
    }
    offset = chunkEnd;
  }

  if (jsonChunkBytes === null) {
    throw new GlbParseError("invalid_json", "GLB is missing its required JSON scene chunk.");
  }

  let gltf: RawGltfJson;
  try {
    gltf = JSON.parse(new TextDecoder("utf-8").decode(jsonChunkBytes)) as RawGltfJson;
  } catch (cause) {
    throw new GlbParseError(
      "invalid_json",
      "Could not parse the glTF JSON metadata inside this GLB.",
      cause instanceof Error ? cause.message : undefined,
    );
  }

  const requiredExtensions = gltf.extensionsRequired ?? [];
  const unsupportedRequired = requiredExtensions.filter(
    (ext) => !SUPPORTED_REQUIRED_EXTENSIONS.has(ext),
  );
  if (unsupportedRequired.length > 0) {
    throw new GlbParseError(
      "unsupported_extension",
      `This GLB requires ${unsupportedRequired.join(", ")}, which isn't supported by the lightweight built-in viewer yet.`,
      unsupportedRequired.join(", "),
    );
  }

  return { bytes, gltf, binChunkBytes };
}

/**
 * Lightweight header + JSON metadata check for GLB 2.0 containers. Validates
 * magic, version, chunk bounds, JSON parseability, and required extensions
 * without decoding geometry or allocating vertex buffers.
 */
export function validateGlbHeader(input: ArrayBuffer | Uint8Array): void {
  readValidatedGlbContainer(input);
}

export function extractGlbBuffers(
  rawBuffers: ReadonlyArray<RawGltfBuffer>,
  binChunkBytes: Uint8Array | null,
): Uint8Array[] {
  const buffers: Uint8Array[] = rawBuffers.map((buf, index) => {
    if (!buf.uri) {
      if (index === 0 && binChunkBytes !== null) return binChunkBytes;
      throw new GlbParseError("truncated", `GLB buffer ${index} is missing binary data.`);
    }
    const decoded = decodeBase64DataUri(buf.uri);
    if (!decoded) {
      throw new GlbParseError(
        "unsupported_extension",
        "External file URIs inside GLB buffers cannot be loaded.",
      );
    }
    return decoded.bytes;
  });
  if (buffers.length === 0 && binChunkBytes !== null) {
    buffers.push(binChunkBytes);
  }
  return buffers;
}
