import {
  NonNegativeInt,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  VIBE_MAX_ITEM_ATTACHMENTS,
  type EnvironmentId,
  type UploadChatImageAttachment,
  type VibeDefaultTag,
  type VibeItem,
  type VibeItemPriority,
  type VibeItemType,
  type VibeTag,
  type VibeTagColor,
  type VibeTagStylesMap,
} from "@t3tools/contracts";
import { resolveVibeAllowedTags } from "@t3tools/shared/vibe";

import { extractTransferImages } from "../../lib/clipboardFiles";
import {
  convertHeicImageFile,
  isHeicImageFile,
  isSupportedImageFile,
  type HeicConversionResult,
} from "../../lib/heicImage";

export const VIBE_TAG_COLOR_PALETTE: Record<
  VibeTagColor,
  {
    readonly label: string;
    readonly badgeClassName: string;
    readonly swatchClassName: string;
  }
> = {
  rose: {
    label: "Rose",
    badgeClassName:
      "border-rose-500/35 bg-rose-500/14 text-rose-700 dark:border-rose-400/35 dark:bg-rose-500/18 dark:text-rose-300",
    swatchClassName: "bg-rose-500",
  },
  orange: {
    label: "Orange",
    badgeClassName:
      "border-orange-500/35 bg-orange-500/14 text-orange-700 dark:border-orange-400/35 dark:bg-orange-500/18 dark:text-orange-300",
    swatchClassName: "bg-orange-500",
  },
  amber: {
    label: "Amber",
    badgeClassName:
      "border-amber-500/35 bg-amber-500/15 text-amber-800 dark:border-amber-400/35 dark:bg-amber-500/18 dark:text-amber-300",
    swatchClassName: "bg-amber-500",
  },
  emerald: {
    label: "Emerald",
    badgeClassName:
      "border-emerald-500/35 bg-emerald-500/14 text-emerald-700 dark:border-emerald-400/35 dark:bg-emerald-500/18 dark:text-emerald-300",
    swatchClassName: "bg-emerald-500",
  },
  teal: {
    label: "Teal",
    badgeClassName:
      "border-teal-500/35 bg-teal-500/14 text-teal-700 dark:border-teal-400/35 dark:bg-teal-500/18 dark:text-teal-300",
    swatchClassName: "bg-teal-500",
  },
  sky: {
    label: "Sky",
    badgeClassName:
      "border-sky-500/35 bg-sky-500/14 text-sky-700 dark:border-sky-400/35 dark:bg-sky-500/18 dark:text-sky-300",
    swatchClassName: "bg-sky-500",
  },
  blue: {
    label: "Blue",
    badgeClassName:
      "border-blue-500/35 bg-blue-500/14 text-blue-700 dark:border-blue-400/35 dark:bg-blue-500/18 dark:text-blue-300",
    swatchClassName: "bg-blue-500",
  },
  indigo: {
    label: "Indigo",
    badgeClassName:
      "border-indigo-500/35 bg-indigo-500/14 text-indigo-700 dark:border-indigo-400/35 dark:bg-indigo-500/18 dark:text-indigo-300",
    swatchClassName: "bg-indigo-500",
  },
  violet: {
    label: "Violet",
    badgeClassName:
      "border-violet-500/35 bg-violet-500/14 text-violet-700 dark:border-violet-400/35 dark:bg-violet-500/18 dark:text-violet-300",
    swatchClassName: "bg-violet-500",
  },
  fuchsia: {
    label: "Fuchsia",
    badgeClassName:
      "border-fuchsia-500/35 bg-fuchsia-500/14 text-fuchsia-700 dark:border-fuchsia-400/35 dark:bg-fuchsia-500/18 dark:text-fuchsia-300",
    swatchClassName: "bg-fuchsia-500",
  },
  slate: {
    label: "Slate",
    badgeClassName:
      "border-slate-500/35 bg-slate-500/14 text-slate-700 dark:border-slate-400/35 dark:bg-slate-500/18 dark:text-slate-300",
    swatchClassName: "bg-slate-500",
  },
};

export const VIBE_ITEM_TYPE_META: Record<
  VibeItemType,
  { readonly label: string; readonly defaultColor: VibeTagColor; readonly badgeClassName: string }
> = {
  bug: {
    label: "Bug",
    defaultColor: "rose",
    badgeClassName: VIBE_TAG_COLOR_PALETTE.rose.badgeClassName,
  },
  feature: {
    label: "Feature",
    defaultColor: "emerald",
    badgeClassName: VIBE_TAG_COLOR_PALETTE.emerald.badgeClassName,
  },
  perf: {
    label: "Perf",
    defaultColor: "violet",
    badgeClassName: VIBE_TAG_COLOR_PALETTE.violet.badgeClassName,
  },
  refactor: {
    label: "Refactor",
    defaultColor: "sky",
    badgeClassName: VIBE_TAG_COLOR_PALETTE.sky.badgeClassName,
  },
  chore: {
    label: "Chore",
    defaultColor: "slate",
    badgeClassName: VIBE_TAG_COLOR_PALETTE.slate.badgeClassName,
  },
  docs: {
    label: "Docs",
    defaultColor: "teal",
    badgeClassName: VIBE_TAG_COLOR_PALETTE.teal.badgeClassName,
  },
};

export const VIBE_PRIORITY_META: Record<
  VibeItemPriority,
  { readonly label: string; readonly defaultColor: VibeTagColor; readonly badgeClassName: string }
> = {
  blocker: {
    label: "Blocker",
    defaultColor: "rose",
    badgeClassName:
      "border-red-500/40 bg-red-500/18 text-red-700 dark:border-red-400/40 dark:bg-red-500/20 dark:text-red-300",
  },
  high: {
    label: "High",
    defaultColor: "amber",
    badgeClassName: VIBE_TAG_COLOR_PALETTE.amber.badgeClassName,
  },
  medium: {
    label: "Medium",
    defaultColor: "blue",
    badgeClassName: VIBE_TAG_COLOR_PALETTE.blue.badgeClassName,
  },
  low: {
    label: "Low",
    defaultColor: "slate",
    badgeClassName: VIBE_TAG_COLOR_PALETTE.slate.badgeClassName,
  },
};

export const VIBE_DEFAULT_TAG_COLORS: Readonly<Record<VibeDefaultTag, VibeTagColor>> = {
  ui: "indigo",
  ux: "fuchsia",
  mobile: "sky",
  backend: "blue",
  api: "teal",
  auth: "amber",
  data: "emerald",
  infra: "slate",
  testing: "violet",
  security: "rose",
};

const CUSTOM_TAG_DEFAULT_COLORS: ReadonlyArray<VibeTagColor> = [
  "indigo",
  "fuchsia",
  "teal",
  "orange",
  "emerald",
  "rose",
  "sky",
  "violet",
];

export function defaultColorForCustomTag(tag: string): VibeTagColor {
  const normalized = tag.trim().toLowerCase();
  if (Object.hasOwn(VIBE_DEFAULT_TAG_COLORS, normalized)) {
    return VIBE_DEFAULT_TAG_COLORS[normalized as VibeDefaultTag];
  }
  let hash = 0;
  for (let index = 0; index < normalized.length; index += 1) {
    hash = (hash * 31 + normalized.charCodeAt(index)) >>> 0;
  }
  return CUSTOM_TAG_DEFAULT_COLORS[hash % CUSTOM_TAG_DEFAULT_COLORS.length]!;
}

export interface VibeLegacyTagEntry {
  readonly lower: string;
  readonly display: VibeTag;
  readonly count: number;
}

/** Collects tags currently present on board items that fall outside the board's curated allowed list. */
export function collectBoardLegacyTags(
  items: ReadonlyArray<Pick<VibeItem, "tags">>,
  allowedTags: ReadonlyArray<string> | null | undefined,
): ReadonlyArray<VibeLegacyTagEntry> {
  const allowedSet = new Set(resolveVibeAllowedTags(allowedTags).map((tag) => tag.toLowerCase()));
  const counts = new Map<string, { readonly display: VibeTag; count: number }>();
  for (const item of items) {
    for (const tag of item.tags ?? []) {
      const lower = tag.trim().toLowerCase();
      if (!lower || allowedSet.has(lower)) continue;
      const existing = counts.get(lower);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(lower, { display: tag, count: 1 });
      }
    }
  }
  return [...counts.entries()]
    .toSorted((left, right) => {
      if (right[1].count !== left[1].count) return right[1].count - left[1].count;
      return left[0].localeCompare(right[0]);
    })
    .map(([lower, entry]) => ({ lower, display: entry.display, count: entry.count }));
}

export function resolvePriorityPresentation(
  priority: VibeItemPriority,
  tagStyles?: VibeTagStylesMap | undefined,
): { readonly label: string; readonly color: VibeTagColor; readonly badgeClassName: string } {
  const custom = tagStyles?.[`priority:${priority}`];
  const meta = VIBE_PRIORITY_META[priority];
  const color = custom?.color ?? meta.defaultColor;
  return {
    label: custom?.label ?? meta.label,
    color,
    badgeClassName: custom?.color
      ? VIBE_TAG_COLOR_PALETTE[custom.color].badgeClassName
      : meta.badgeClassName,
  };
}

export function resolveItemTypePresentation(
  itemType: VibeItemType,
  tagStyles?: VibeTagStylesMap | undefined,
): { readonly label: string; readonly color: VibeTagColor; readonly badgeClassName: string } {
  const custom = tagStyles?.[`type:${itemType}`];
  const meta = VIBE_ITEM_TYPE_META[itemType];
  const color = custom?.color ?? meta.defaultColor;
  return {
    label: custom?.label ?? meta.label,
    color,
    badgeClassName: custom?.color
      ? VIBE_TAG_COLOR_PALETTE[custom.color].badgeClassName
      : meta.badgeClassName,
  };
}

export function resolveCustomTagPresentation(
  tag: string,
  tagStyles?: VibeTagStylesMap | undefined,
): { readonly label: string; readonly color: VibeTagColor; readonly badgeClassName: string } {
  const styleKey = `tag:${tag.trim().toLowerCase()}`;
  const custom = tagStyles && Object.hasOwn(tagStyles, styleKey) ? tagStyles[styleKey] : undefined;
  const color = custom?.color ?? defaultColorForCustomTag(tag);
  return {
    label: tag,
    color,
    badgeClassName: VIBE_TAG_COLOR_PALETTE[color].badgeClassName,
  };
}

export function vibeCustomTagClassName(
  tag: string,
  tagStyles?: VibeTagStylesMap | undefined,
): string {
  return resolveCustomTagPresentation(tag, tagStyles).badgeClassName;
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

export const extractClipboardImages = extractTransferImages;

export interface VibeReadImageDraftEntry {
  readonly upload: UploadChatImageAttachment;
  readonly file: File;
}

export async function readImageFilesToDraftUploads(
  files: ReadonlyArray<File>,
  remainingSlots = VIBE_MAX_ITEM_ATTACHMENTS,
  options?: {
    readonly environmentId?: EnvironmentId | null | undefined;
    readonly convertHeic?: ((file: File) => Promise<HeicConversionResult>) | undefined;
    readonly limitMessage?: string | undefined;
  },
): Promise<{
  readonly entries: ReadonlyArray<VibeReadImageDraftEntry>;
  readonly rejectedReason: string | null;
}> {
  const entries: Array<VibeReadImageDraftEntry> = [];
  let rejectedReason: string | null = null;
  const limitMessage =
    options?.limitMessage ?? `At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments per item.`;
  for (const rawFile of files) {
    if (entries.length >= remainingSlots) {
      rejectedReason = limitMessage;
      break;
    }
    if (!isSupportedImageFile(rawFile)) {
      rejectedReason = "Only image attachments are supported right now.";
      continue;
    }
    let file = rawFile;
    if (isHeicImageFile(rawFile)) {
      const convert =
        options?.convertHeic ??
        ((source: File) => convertHeicImageFile(source, { environmentId: options?.environmentId }));
      const converted = await convert(rawFile);
      if (!converted.ok) {
        rejectedReason =
          converted.reason === "input-too-large"
            ? "Each image must be smaller than 25 MiB."
            : converted.reason === "too-large"
              ? "Each image must be smaller than 2 MB."
              : `Image '${rawFile.name.trim() || "image"}' could not be read or decoded.`;
        continue;
      }
      file = converted.file;
    }
    if (file.size === 0 || file.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
      rejectedReason = "Each image must be smaller than 2 MB.";
      continue;
    }
    const dataUrl = await readFileAsDataUrl(file);
    const name = file.name.trim() || `image-${entries.length + 1}.png`;
    entries.push({
      file,
      upload: {
        type: "image",
        name: name as UploadChatImageAttachment["name"],
        mimeType: (file.type.toLowerCase() ||
          "image/jpeg") as UploadChatImageAttachment["mimeType"],
        sizeBytes: NonNegativeInt.make(file.size),
        dataUrl: dataUrl as UploadChatImageAttachment["dataUrl"],
      },
    });
  }
  return { entries, rejectedReason };
}

export async function readImageFilesToUploads(
  files: ReadonlyArray<File>,
  remainingSlots = VIBE_MAX_ITEM_ATTACHMENTS,
  options?: {
    readonly environmentId?: EnvironmentId | null | undefined;
    readonly convertHeic?: ((file: File) => Promise<HeicConversionResult>) | undefined;
  },
): Promise<{
  readonly uploads: ReadonlyArray<UploadChatImageAttachment>;
  readonly rejectedReason: string | null;
}> {
  const { entries, rejectedReason } = await readImageFilesToDraftUploads(
    files,
    remainingSlots,
    options,
  );
  return {
    uploads: entries.map((entry) => entry.upload),
    rejectedReason,
  };
}
