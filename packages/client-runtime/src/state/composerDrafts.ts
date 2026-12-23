/**
 * Stable content-based deduplication key for composer image attachments across
 * live paste/pick and persisted hydration (independent of File.lastModified).
 */
export function composerImageDedupKey(image: {
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly name: string;
}): string {
  return `${image.mimeType}\u0000${image.sizeBytes}\u0000${image.name}`;
}
