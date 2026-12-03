import {
  THREAD_ARTIFACT_PRESETS,
  matchThreadArtifactPreset,
  type ThreadArtifactPreset,
  type ThreadArtifactPresetIcon,
} from "@t3tools/client-runtime/state/thread-artifact-presets";
import type { ScopedThreadRef, ThreadArtifact, ThreadArtifactDetail } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import {
  ActivityIcon,
  BarChart3Icon,
  CalendarIcon,
  Columns3Icon,
  GitBranchIcon,
  Table2Icon,
} from "lucide-react";
import { useEffect, useId, useState } from "react";

import { cn, isMacPlatform } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import { threadArtifactEnvironment } from "~/state/threadArtifacts";
import { useAtomCommand } from "~/state/use-atom-command";

function commandErrorMessage(cause: Cause.Cause<unknown>, fallback: string): string {
  const failure = Cause.squash(cause);
  return failure instanceof Error && failure.message.trim().length > 0 ? failure.message : fallback;
}

function PresetIcon({ icon }: { readonly icon: ThreadArtifactPresetIcon }) {
  switch (icon) {
    case "activity":
      return <ActivityIcon className="size-3.5 shrink-0" aria-hidden="true" />;
    case "kanban":
      return <Columns3Icon className="size-3.5 shrink-0" aria-hidden="true" />;
    case "calendar":
      return <CalendarIcon className="size-3.5 shrink-0" aria-hidden="true" />;
    case "chart":
      return <BarChart3Icon className="size-3.5 shrink-0" aria-hidden="true" />;
    case "diagram":
      return <GitBranchIcon className="size-3.5 shrink-0" aria-hidden="true" />;
    case "table":
      return <Table2Icon className="size-3.5 shrink-0" aria-hidden="true" />;
  }
}

export type ThreadArtifactRequestDialogProps =
  | {
      readonly mode: "create";
      readonly threadRef: ScopedThreadRef;
      readonly open: boolean;
      readonly onOpenChange: (open: boolean) => void;
      readonly onRequested: (detail: ThreadArtifactDetail) => void;
    }
  | {
      readonly mode: "revise";
      readonly threadRef: ScopedThreadRef;
      readonly artifact: Pick<ThreadArtifact, "artifactId" | "title" | "currentRevision">;
      readonly open: boolean;
      readonly onOpenChange: (open: boolean) => void;
      readonly onRequested?: (detail: ThreadArtifactDetail) => void;
    };

/**
 * Modal form for requesting a brand-new artifact or a revision to an existing
 * artifact. Submits an atomic host request that creates/marks the artifact
 * work-in-progress state and starts the chat turn instructing the agent.
 */
export function ThreadArtifactRequestDialog(props: ThreadArtifactRequestDialogProps) {
  const descriptionId = useId();
  const titleId = useId();
  const [description, setDescription] = useState("");
  const [title, setTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitShortcutHint =
    typeof navigator !== "undefined" && isMacPlatform(navigator.platform) ? "⌘Enter" : "Ctrl+Enter";

  const requestArtifact = useAtomCommand(threadArtifactEnvironment.request, {
    reportFailure: false,
  });
  const requestRevision = useAtomCommand(threadArtifactEnvironment.requestRevision, {
    reportFailure: false,
  });

  useEffect(() => {
    if (!props.open) {
      setDescription("");
      setTitle("");
      setError(null);
      setSubmitting(false);
    }
  }, [props.open]);

  const trimmedDescription = description.trim();
  const canSubmit = trimmedDescription.length > 0 && !submitting;
  const isRevise = props.mode === "revise";
  const targetTitle = isRevise ? props.artifact.title : null;
  const activePreset = isRevise ? null : matchThreadArtifactPreset({ description, title });

  const handleSelectPreset = (preset: ThreadArtifactPreset) => {
    if (activePreset?.id === preset.id) {
      setDescription("");
      setTitle("");
    } else {
      setDescription(preset.description);
      setTitle(preset.title);
    }
    if (error !== null) setError(null);
  };

  const submit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    const trimmedTitle = title.trim();
    const outcome =
      props.mode === "create"
        ? await requestArtifact({
            environmentId: props.threadRef.environmentId,
            input: {
              threadId: props.threadRef.threadId,
              description: trimmedDescription,
              ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
            },
          })
        : await requestRevision({
            environmentId: props.threadRef.environmentId,
            input: {
              threadId: props.threadRef.threadId,
              artifactId: props.artifact.artifactId,
              description: trimmedDescription,
              ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
            },
          });
    setSubmitting(false);
    if (outcome._tag === "Failure") {
      setError(
        commandErrorMessage(
          outcome.cause,
          isRevise
            ? "Could not request a revision for this artifact."
            : "Could not request this artifact.",
        ),
      );
      return;
    }
    props.onOpenChange(false);
    props.onRequested?.(outcome.value);
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (submitting) return;
        props.onOpenChange(open);
      }}
    >
      <DialogPopup className="w-full max-w-lg" showCloseButton={!submitting}>
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{isRevise ? "Request artifact revision" : "New artifact"}</DialogTitle>
            <DialogDescription>
              {isRevise
                ? `Describe how the agent should update “${targetTitle}”. Any unfinished work will be completed first, then the updated revision will publish here.`
                : "Describe what you want the agent to build, or start from a preset. It will finish any needed work first and render the artifact here once ready."}
            </DialogDescription>
          </DialogHeader>

          <DialogPanel>
            <div className="flex flex-col gap-3">
              {!isRevise ? (
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">Presets</span>
                  <div
                    className="flex flex-wrap gap-1.5"
                    role="group"
                    aria-label="Artifact presets"
                  >
                    {THREAD_ARTIFACT_PRESETS.map((preset) => {
                      const selected = activePreset?.id === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          disabled={submitting}
                          aria-pressed={selected}
                          onClick={() => handleSelectPreset(preset)}
                          className={cn(
                            "inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-50",
                            selected
                              ? "border-primary/60 bg-primary/15 text-foreground"
                              : "border-border/80 bg-muted/40 text-muted-foreground hover:border-border hover:bg-accent/60 hover:text-foreground",
                          )}
                        >
                          <PresetIcon icon={preset.icon} />
                          <span>{preset.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div className="flex flex-col gap-1.5">
                <Label htmlFor={descriptionId}>
                  {isRevise ? "What should change?" : "Description"}
                  <span className="ml-1 text-destructive" aria-hidden="true">
                    *
                  </span>
                </Label>
                <Textarea
                  id={descriptionId}
                  required
                  autoFocus
                  rows={4}
                  maxLength={4_000}
                  disabled={submitting}
                  value={description}
                  onChange={(event) => {
                    setDescription(event.target.value);
                    if (error !== null) setError(null);
                  }}
                  onKeyDown={(event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                      event.preventDefault();
                      void submit();
                    }
                  }}
                  placeholder={
                    isRevise
                      ? "e.g., Add a 30-day filter, highlight outliers, and switch to a stacked bar chart"
                      : "e.g., A graph of the most recent emails containing quarterly revenue updates"
                  }
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor={titleId}>
                  {isRevise ? "New title (optional)" : "Title (optional)"}
                </Label>
                <Input
                  id={titleId}
                  type="text"
                  maxLength={160}
                  disabled={submitting}
                  value={title}
                  onChange={(event) => {
                    setTitle(event.target.value);
                    if (error !== null) setError(null);
                  }}
                  placeholder={
                    isRevise
                      ? (targetTitle ?? "Keep current title")
                      : "Leave blank for the agent to name it"
                  }
                />
              </div>

              {error ? (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          </DialogPanel>

          <DialogFooter className="items-center">
            <span className="mr-auto hidden text-xs text-muted-foreground sm:inline">
              {submitShortcutHint} to submit
            </span>
            <Button
              type="button"
              variant="ghost"
              disabled={submitting}
              onClick={() => props.onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {submitting
                ? isRevise
                  ? "Requesting…"
                  : "Creating…"
                : isRevise
                  ? "Request revision"
                  : "Create artifact"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
