/**
 * Pure DOM `DataTransfer` file extraction helpers shared by the chat composer
 * and Vibe dialogs/panels for both paste and drag-and-drop events.
 */
import { isSupportedImageFile } from "./heicImage";

function readFileKindItems(data: Pick<DataTransfer, "items">): DataTransferItem[] {
  try {
    return Array.from(data.items ?? []).filter((item) => item.kind === "file");
  } catch {
    return [];
  }
}

function hydrateImageTypeFromItem(file: File, item: DataTransferItem | undefined): File {
  if (file.type.toLowerCase().startsWith("image/")) return file;
  const declaredType = item?.type.toLowerCase() ?? "";
  if (!declaredType.startsWith("image/")) return file;
  return new File([file], file.name || "clipboard-image", {
    type: declaredType,
    lastModified: file.lastModified,
  });
}

/**
 * Reads native file entries from a paste or drop event without assuming
 * Chromium put them in `DataTransfer.files`. On macOS and Windows clipboard
 * files may be exposed only as file-kind `items`, even though a normal file
 * drop or screenshot populates both collections (sometimes with distinct
 * `File.lastModified` timestamps).
 *
 * Preserve native File objects whenever possible. Electron's
 * `webUtils.getPathForFile` can resolve a disk-backed File, but a reconstructed
 * copy no longer carries that backing path.
 */
export function readClipboardFiles(clipboardData: Pick<DataTransfer, "files" | "items">): File[] {
  let files: File[] = [];
  try {
    files = Array.from(clipboardData.files ?? []);
  } catch {
    // Some synthetic and restricted clipboard objects throw while enumerating.
  }
  if (files.length > 0) {
    if (files.every((file) => file.type !== "")) return files;
    const fileItems = readFileKindItems(clipboardData);
    return files.map((file, index) =>
      file.type === "" ? hydrateImageTypeFromItem(file, fileItems[index]) : file,
    );
  }

  return readFileKindItems(clipboardData).flatMap((item) => {
    try {
      const file = item.getAsFile();
      if (!file) return [];
      return [hydrateImageTypeFromItem(file, item)];
    } catch {
      return [];
    }
  });
}

/**
 * Extracts image files from a paste or drop `DataTransfer`, reusing
 * `readClipboardFiles` so single images exposed in both `files` and `items`
 * are never duplicated.
 */
export function extractTransferImages(
  data: Pick<DataTransfer, "files" | "items"> | null,
): ReadonlyArray<File> {
  if (!data) return [];
  return readClipboardFiles(data).filter((file) => isSupportedImageFile(file));
}
