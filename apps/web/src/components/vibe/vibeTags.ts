import {
  NonNegativeInt,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  VIBE_MAX_ITEM_ATTACHMENTS,
  type UploadChatImageAttachment,
  type VibeItemPriority,
  type VibeItemType,
} from "@t3tools/contracts";

export const VIBE_ITEM_TYPE_META: Record<
  VibeItemType,
  { readonly label: string; readonly badgeClassName: string }
> = {
  bug: {
    label: "Bug",
    badgeClassName:
      "border-rose-500/30 bg-rose-500/12 text-rose-700 dark:border-rose-400/30 dark:bg-rose-500/15 dark:text-rose-300",
  },
  feature: {
    label: "Feature",
    badgeClassName:
      "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-500/15 dark:text-emerald-300",
  },
  perf: {
    label: "Perf",
    badgeClassName:
      "border-violet-500/30 bg-violet-500/12 text-violet-700 dark:border-violet-400/30 dark:bg-violet-500/15 dark:text-violet-300",
  },
  refactor: {
    label: "Refactor",
    badgeClassName:
      "border-sky-500/30 bg-sky-500/12 text-sky-700 dark:border-sky-400/30 dark:bg-sky-500/15 dark:text-sky-300",
  },
  chore: {
    label: "Chore",
    badgeClassName:
      "border-zinc-500/30 bg-zinc-500/12 text-zinc-700 dark:border-zinc-400/30 dark:bg-zinc-500/15 dark:text-zinc-300",
  },
  docs: {
    label: "Docs",
    badgeClassName:
      "border-cyan-500/30 bg-cyan-500/12 text-cyan-700 dark:border-cyan-400/30 dark:bg-cyan-500/15 dark:text-cyan-300",
  },
};

export const VIBE_PRIORITY_META: Record<
  VibeItemPriority,
  { readonly label: string; readonly badgeClassName: string }
> = {
  blocker: {
    label: "Blocker",
    badgeClassName:
      "border-red-500/40 bg-red-500/18 text-red-700 dark:border-red-400/40 dark:bg-red-500/20 dark:text-red-300",
  },
  high: {
    label: "High",
    badgeClassName:
      "border-amber-500/35 bg-amber-500/15 text-amber-800 dark:border-amber-400/35 dark:bg-amber-500/18 dark:text-amber-300",
  },
  medium: {
    label: "Medium",
    badgeClassName:
      "border-blue-500/30 bg-blue-500/12 text-blue-700 dark:border-blue-400/30 dark:bg-blue-500/15 dark:text-blue-300",
  },
  low: {
    label: "Low",
    badgeClassName:
      "border-slate-500/30 bg-slate-500/12 text-slate-700 dark:border-slate-400/30 dark:bg-slate-500/15 dark:text-slate-300",
  },
};

const CUSTOM_TAG_PALETTE = [
  "border-indigo-500/30 bg-indigo-500/12 text-indigo-700 dark:border-indigo-400/30 dark:bg-indigo-500/15 dark:text-indigo-300",
  "border-fuchsia-500/30 bg-fuchsia-500/12 text-fuchsia-700 dark:border-fuchsia-400/30 dark:bg-fuchsia-500/15 dark:text-fuchsia-300",
  "border-teal-500/30 bg-teal-500/12 text-teal-700 dark:border-teal-400/30 dark:bg-teal-500/15 dark:text-teal-300",
  "border-orange-500/30 bg-orange-500/12 text-orange-700 dark:border-orange-400/30 dark:bg-orange-500/15 dark:text-orange-300",
  "border-lime-500/30 bg-lime-500/12 text-lime-800 dark:border-lime-400/30 dark:bg-lime-500/15 dark:text-lime-300",
  "border-pink-500/30 bg-pink-500/12 text-pink-700 dark:border-pink-400/30 dark:bg-pink-500/15 dark:text-pink-300",
] as const;

export function vibeCustomTagClassName(tag: string): string {
  let hash = 0;
  const normalized = tag.trim().toLowerCase();
  for (let index = 0; index < normalized.length; index += 1) {
    hash = (hash * 31 + normalized.charCodeAt(index)) >>> 0;
  }
  return CUSTOM_TAG_PALETTE[hash % CUSTOM_TAG_PALETTE.length]!;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener(
      "load",
      () => {
        if (typeof reader.result === "string") resolve(reader.result);
        else reject(new Error("Could not read image file."));
      },
      { once: true },
    );
    reader.addEventListener(
      "error",
      () => reject(reader.error ?? new Error("Could not read image file.")),
      { once: true },
    );
    reader.readAsDataURL(file);
  });
}

export function extractClipboardImages(data: DataTransfer | null): ReadonlyArray<File> {
  if (!data) return [];
  const files: Array<File> = [];
  const seen = new Set<string>();
  const pushIfImage = (file: File | null) => {
    if (!file || !file.type.startsWith("image/")) return;
    const key = `${file.name}:${file.size}:${file.type}:${file.lastModified}`;
    if (seen.has(key)) return;
    seen.add(key);
    files.push(file);
  };
  for (const file of Array.from(data.files ?? [])) {
    pushIfImage(file);
  }
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      pushIfImage(item.getAsFile());
    }
  }
  return files;
}

export async function readImageFilesToUploads(
  files: ReadonlyArray<File>,
  remainingSlots = VIBE_MAX_ITEM_ATTACHMENTS,
): Promise<{
  readonly uploads: ReadonlyArray<UploadChatImageAttachment>;
  readonly rejectedReason: string | null;
}> {
  const uploads: Array<UploadChatImageAttachment> = [];
  let rejectedReason: string | null = null;
  for (const file of files) {
    if (uploads.length >= remainingSlots) {
      rejectedReason = `At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments per item.`;
      break;
    }
    if (!file.type.startsWith("image/")) {
      rejectedReason = "Only image attachments are supported right now.";
      continue;
    }
    if (file.size === 0 || file.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
      rejectedReason = "Each image must be smaller than 2 MB.";
      continue;
    }
    const dataUrl = await readFileAsDataUrl(file);
    const name = file.name.trim() || `image-${uploads.length + 1}.png`;
    uploads.push({
      type: "image",
      name: name as UploadChatImageAttachment["name"],
      mimeType: file.type as UploadChatImageAttachment["mimeType"],
      sizeBytes: NonNegativeInt.make(file.size),
      dataUrl: dataUrl as UploadChatImageAttachment["dataUrl"],
    });
  }
  return { uploads, rejectedReason };
}
