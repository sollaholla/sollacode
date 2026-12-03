import { ChevronRightIcon, EyeIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  NO_SLOP_ROLE_SUGGESTIONS,
  noSlopRequestMessage,
  normalizeNoSlopTarget,
  parseNoSlopFields,
  toggleNoSlopRoleField,
} from "@t3tools/shared/noSlop";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";

type NoSlopTargetMode = "context" | "specific";

export interface NoSlopDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialRole?: string;
  readonly sendBlockedReason?: string | null;
  readonly onSubmit: (prompt: string) => void;
}

export function NoSlopDialog(props: NoSlopDialogProps) {
  const { open, onOpenChange, initialRole = "", sendBlockedReason = null, onSubmit } = props;
  const roleInputId = useId();
  const targetInputId = useId();
  const roleInputRef = useRef<HTMLInputElement>(null);
  const targetInputRef = useRef<HTMLTextAreaElement>(null);
  const contextRadioRef = useRef<HTMLButtonElement>(null);
  const specificRadioRef = useRef<HTMLButtonElement>(null);

  const [role, setRole] = useState(initialRole);
  const [targetMode, setTargetMode] = useState<NoSlopTargetMode>("context");
  const [customTarget, setCustomTarget] = useState("");
  const [showPreview, setShowPreview] = useState(false);

  useEffect(() => {
    if (!open) return;
    setRole(initialRole);
    setTargetMode("context");
    setCustomTarget("");
    setShowPreview(false);
    const frame = window.requestAnimationFrame(() => {
      roleInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, initialRole]);

  const parsedFields = useMemo(() => parseNoSlopFields(role), [role]);
  const selectedFieldKeys = useMemo(
    () => new Set(parsedFields.map((field) => field.toLowerCase())),
    [parsedFields],
  );
  const normalizedTarget = targetMode === "specific" ? normalizeNoSlopTarget(customTarget) : "";
  const effectiveTarget = targetMode === "specific" ? normalizedTarget : undefined;
  const promptPreview = useMemo(
    () =>
      noSlopRequestMessage({
        role,
        target: effectiveTarget,
      }),
    [role, effectiveTarget],
  );

  const missingRole = parsedFields.length === 0;
  const missingSpecificTarget = targetMode === "specific" && normalizedTarget.length === 0;
  const canSubmit = !missingRole && !missingSpecificTarget && !sendBlockedReason;

  const handleSubmit = () => {
    if (!canSubmit) return;
    onSubmit(promptPreview);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        className="max-w-md"
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.stopPropagation();
            handleSubmit();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-lg">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-muted/60 text-foreground">
              <EyeIcon className="size-3.5" />
            </span>
            <span>No-slop audit</span>
          </DialogTitle>
          <DialogDescription>
            Launch a fresh perfectionist reviewer sub-agent to audit and iterate until grade A.
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="space-y-5">
          <div className="space-y-2.5">
            <div className="flex items-baseline justify-between gap-2">
              <Label htmlFor={roleInputId}>Reviewer role</Label>
              <span className="text-muted-foreground text-xs">Comma-separated</span>
            </div>
            <Input
              id={roleInputId}
              ref={roleInputRef}
              value={role}
              onChange={(event) => setRole(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (targetMode === "specific" && missingSpecificTarget) {
                    targetInputRef.current?.focus();
                    return;
                  }
                  handleSubmit();
                }
              }}
              placeholder="e.g., UI/UX design, programming"
              autoComplete="off"
            />
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Suggested roles">
              {NO_SLOP_ROLE_SUGGESTIONS.map((suggestion) => {
                const selected = selectedFieldKeys.has(suggestion.toLowerCase());
                return (
                  <button
                    key={suggestion}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setRole((current) => toggleNoSlopRoleField(current, suggestion))}
                    className={cn(
                      "rounded-md border px-2 py-1 text-xs font-medium transition-colors",
                      selected
                        ? "border-foreground/30 bg-foreground/10 text-foreground"
                        : "border-border/70 bg-transparent text-muted-foreground hover:border-border hover:text-foreground",
                    )}
                  >
                    {suggestion}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2.5">
            <Label htmlFor={targetMode === "specific" ? targetInputId : undefined}>
              Review target
            </Label>
            <div
              role="radiogroup"
              aria-label="Review target mode"
              onKeyDown={(event) => {
                if (
                  event.key === "ArrowLeft" ||
                  event.key === "ArrowRight" ||
                  event.key === "ArrowUp" ||
                  event.key === "ArrowDown"
                ) {
                  event.preventDefault();
                  const nextMode: NoSlopTargetMode =
                    targetMode === "context" ? "specific" : "context";
                  setTargetMode(nextMode);
                  window.requestAnimationFrame(() => {
                    if (nextMode === "context") {
                      contextRadioRef.current?.focus();
                    } else {
                      specificRadioRef.current?.focus();
                    }
                  });
                }
              }}
              className="grid grid-cols-2 gap-1 rounded-lg border border-border/70 bg-muted/40 p-1"
            >
              <button
                ref={contextRadioRef}
                type="button"
                role="radio"
                tabIndex={targetMode === "context" ? 0 : -1}
                aria-checked={targetMode === "context"}
                onClick={() => setTargetMode("context")}
                className={cn(
                  "rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                  targetMode === "context"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Use context clues
              </button>
              <button
                ref={specificRadioRef}
                type="button"
                role="radio"
                tabIndex={targetMode === "specific" ? 0 : -1}
                aria-checked={targetMode === "specific"}
                onClick={() => {
                  setTargetMode("specific");
                  window.requestAnimationFrame(() => {
                    targetInputRef.current?.focus();
                  });
                }}
                className={cn(
                  "rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                  targetMode === "specific"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Specific target
              </button>
            </div>

            {targetMode === "context" ? (
              <p className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2.5 text-muted-foreground text-xs leading-relaxed">
                Uses conversation context clues and recent work in this thread to determine what to
                audit.
              </p>
            ) : (
              <div className="space-y-1.5">
                <Textarea
                  id={targetInputId}
                  ref={targetInputRef}
                  rows={3}
                  value={customTarget}
                  onChange={(event) => setCustomTarget(event.target.value)}
                  placeholder="Describe what to review — e.g., Settings → Connections pairing flow, a specific screen, or recent diff"
                />
                {missingSpecificTarget ? (
                  <p className="text-muted-foreground text-xs">
                    Specify a target or switch back to Use context clues.
                  </p>
                ) : null}
              </div>
            )}
          </div>

          <div className="space-y-2 border-t border-border/60 pt-3">
            <button
              type="button"
              aria-expanded={showPreview}
              onClick={() => setShowPreview((current) => !current)}
              className="flex items-center gap-1.5 text-muted-foreground text-xs font-medium transition-colors hover:text-foreground"
            >
              <ChevronRightIcon
                className={cn(
                  "size-3.5 transition-transform duration-150",
                  showPreview && "rotate-90",
                )}
              />
              <span>Preview prompt</span>
            </button>
            {showPreview ? (
              <pre className="max-h-44 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border/70 bg-muted/30 p-3 font-mono text-[11px] leading-relaxed text-muted-foreground">
                {promptPreview}
              </pre>
            ) : null}
          </div>

          {sendBlockedReason ? (
            <p className="text-destructive text-xs" role="alert">
              {sendBlockedReason}
            </p>
          ) : null}
        </DialogPanel>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={!canSubmit} onClick={handleSubmit}>
            Start audit
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
