import type { PreviewAnnotationPayload } from "@t3tools/contracts";
import { Frame, MousePointerClick, Paintbrush, PenLine, X } from "lucide-react";
import type { ReactNode } from "react";

import type { ComposerImageAttachment } from "~/composerDraftStore";
import { resolveWorkspaceRelativeFilePath } from "~/filePathDisplay";
import {
  formatElementContextLabel,
  formatElementContextSourceLabel,
  normalizeElementContextSelection,
} from "~/lib/elementContext";
import { cn } from "~/lib/utils";

interface ComposerPreviewAnnotationCardsProps {
  annotations: ReadonlyArray<PreviewAnnotationPayload>;
  images: ReadonlyArray<ComposerImageAttachment>;
  onRemove: (annotationId: string) => void;
  onExpandImage: (imageId: string) => void;
  workspaceRoot?: string | null | undefined;
  onOpenSourceFile?: ((relativePath: string, line?: number) => void) | undefined;
  className?: string;
}

function TargetStat(props: { icon: ReactNode; count: number; label: string }) {
  return (
    <span
      className="inline-flex items-center gap-1 text-[10px] font-medium text-muted-foreground"
      title={`${props.count} ${props.label}${props.count === 1 ? "" : "s"}`}
    >
      {props.icon}
      {props.count}
    </span>
  );
}

export function ComposerPreviewAnnotationCards({
  annotations,
  images,
  onRemove,
  onExpandImage,
  workspaceRoot,
  onOpenSourceFile,
  className,
}: ComposerPreviewAnnotationCardsProps) {
  if (annotations.length === 0) return null;
  const imagesById = new Map(images.map((image) => [image.id, image]));

  return (
    <div className={cn("flex flex-wrap gap-1.5", className)}>
      {annotations.map((annotation) => {
        const image = imagesById.get(annotation.id);
        const elementLabels = annotation.elements.flatMap((target) => {
          const context = normalizeElementContextSelection(target.element);
          if (!context) return [];
          const resolvedSource =
            context.source?.fileName && workspaceRoot && onOpenSourceFile
              ? resolveWorkspaceRelativeFilePath(context.source.fileName, workspaceRoot)
              : null;
          const lineNumber = context.source?.lineNumber ?? resolvedSource?.line ?? null;
          const sourceLabel = formatElementContextSourceLabel(context);
          return [
            {
              id: target.id,
              label: formatElementContextLabel(context),
              sourceLabel,
              openTarget: resolvedSource
                ? { relativePath: resolvedSource.relativePath, line: lineNumber ?? undefined }
                : null,
            },
          ];
        });
        return (
          <section
            key={annotation.id}
            className="group/preview-annotation relative flex min-w-0 max-w-full items-center overflow-hidden rounded-lg border border-border/80 bg-background/72"
          >
            {image?.previewUrl ? (
              <button
                type="button"
                aria-label={`Preview ${image.name}`}
                className="size-14 shrink-0 cursor-zoom-in overflow-hidden border-r border-border/70 bg-muted"
                onClick={() => onExpandImage(image.id)}
              >
                <img
                  src={image.previewUrl}
                  alt="Annotated preview crop"
                  className="size-full object-cover transition duration-200 group-hover/preview-annotation:scale-[1.03]"
                />
              </button>
            ) : (
              <span className="grid size-10 shrink-0 place-items-center border-r border-border/70 text-blue-500">
                <MousePointerClick className="size-3.5" />
              </span>
            )}
            <div className="min-w-0 px-2.5 py-2 pr-8">
              {annotation.comment.trim() ? (
                <p className="max-w-80 truncate text-xs font-medium text-foreground/90">
                  {annotation.comment.trim()}
                </p>
              ) : null}
              <div
                className={cn(
                  "flex min-w-0 items-center gap-2",
                  annotation.comment.trim() && "mt-1",
                )}
              >
                {elementLabels.length > 0 ? (
                  <div className="flex min-w-0 items-center gap-1">
                    {elementLabels.slice(0, 2).map(({ id, label, sourceLabel, openTarget }) =>
                      openTarget && onOpenSourceFile ? (
                        <button
                          key={id}
                          type="button"
                          data-open-element-source={openTarget.relativePath}
                          title={`Open ${openTarget.relativePath}${openTarget.line ? `:${openTarget.line}` : ""}`}
                          className="max-w-44 cursor-pointer truncate font-mono text-[10px] text-foreground/75 underline-offset-2 hover:text-foreground hover:underline"
                          onClick={(event) => {
                            event.stopPropagation();
                            onOpenSourceFile(openTarget.relativePath, openTarget.line);
                          }}
                        >
                          {sourceLabel ? `${label} (${sourceLabel})` : label}
                        </button>
                      ) : (
                        <span
                          key={id}
                          className="max-w-40 truncate font-mono text-[10px] text-foreground/65"
                        >
                          {label}
                        </span>
                      ),
                    )}
                    {elementLabels.length > 2 ? (
                      <span className="text-[10px] text-muted-foreground">
                        +{elementLabels.length - 2}
                      </span>
                    ) : null}
                  </div>
                ) : null}
                <div className="flex shrink-0 items-center gap-2">
                  {annotation.elements.length > 0 ? (
                    <TargetStat
                      icon={<MousePointerClick className="size-3" />}
                      count={annotation.elements.length}
                      label="element"
                    />
                  ) : null}
                  {annotation.regions.length > 0 ? (
                    <TargetStat
                      icon={<Frame className="size-3" />}
                      count={annotation.regions.length}
                      label="region"
                    />
                  ) : null}
                  {annotation.strokes.length > 0 ? (
                    <TargetStat
                      icon={<PenLine className="size-3" />}
                      count={annotation.strokes.length}
                      label="drawing"
                    />
                  ) : null}
                  {annotation.styleChanges.length > 0 ? (
                    <TargetStat
                      icon={<Paintbrush className="size-3" />}
                      count={annotation.styleChanges.length}
                      label="style change"
                    />
                  ) : null}
                </div>
              </div>
            </div>
            <button
              type="button"
              aria-label="Remove preview annotation"
              className="absolute right-1.5 top-1.5 grid size-6 place-items-center rounded text-muted-foreground/60 transition pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onRemove(annotation.id)}
            >
              <X className="size-3" aria-hidden />
            </button>
          </section>
        );
      })}
    </div>
  );
}
