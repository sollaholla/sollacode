import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import type { EnvironmentId } from "@t3tools/contracts";
import { FolderOpenIcon, GitBranchIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { CodeExternalFolderDialog } from "../code/CodeExternalFolderDialog";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { VIBE_COMPACT_INPUT_CLASS, VIBE_COMPACT_INPUT_INNER_CLASS } from "./vibeFieldStyles";

export function VibeRepositoryPicker({
  environmentId,
  projectRoot,
  projectTitle,
  gitRepoPath,
  repositoryRoot,
  baseBranch,
  reason,
  suggestions,
  stagedElsewhere,
  busy,
  onSelect,
  purpose = "git-repository",
}: {
  readonly environmentId: EnvironmentId;
  readonly projectRoot: string | undefined;
  readonly projectTitle: string;
  readonly gitRepoPath: string | null;
  readonly repositoryRoot: string | null;
  readonly baseBranch: string | null;
  readonly reason: string | null;
  readonly suggestions: ReadonlyArray<string>;
  readonly stagedElsewhere: number;
  readonly busy: boolean;
  readonly purpose?: "git-repository" | "deploy-workspace";
  readonly onSelect: (path: string | null) => Promise<string | null>;
}) {
  const id = useId();
  const pathRef = useRef<HTMLInputElement>(null);
  const browseRef = useRef<HTMLButtonElement>(null);
  const deploy = purpose === "deploy-workspace";
  const [draft, setDraft] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [error, setError] = useState<{ text: string; field: boolean } | null>(null);

  const select = async (path: string | null, field: boolean) => {
    setError(null);
    const failure = await onSelect(path);
    if (failure) setError({ text: failure, field });
    else {
      pathRef.current?.focus();
      setDraft("");
    }
    return failure;
  };

  return (
    <section
      aria-labelledby={`${id}-label`}
      className="min-w-0 rounded-2xl border border-border/75 bg-muted/25 p-3.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <label
            id={`${id}-label`}
            htmlFor={id}
            className="flex items-center gap-1.5 text-xs font-semibold text-foreground"
          >
            {deploy ? (
              <FolderOpenIcon
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            ) : (
              <GitBranchIcon
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            )}
            {deploy ? "Deployment directory" : "Git repository / path"}
          </label>
          <div
            id={`${id}-status`}
            role="status"
            className="space-y-1 text-xs text-muted-foreground"
          >
            {repositoryRoot ? (
              <>
                <p>
                  {deploy
                    ? gitRepoPath === null
                      ? "Follows Release repository or project folder"
                      : "Selected deployment folder"
                    : gitRepoPath === null
                      ? "Detected from project folder"
                      : "Linked repository"}
                  {baseBranch ? (
                    <>
                      {" "}
                      · <RedactedInlineText text={baseBranch} />
                    </>
                  ) : null}
                </p>
                <p className="font-mono [overflow-wrap:anywhere]">
                  <RedactedInlineText text={repositoryRoot} />
                </p>
              </>
            ) : (
              <p>
                <RedactedInlineText
                  text={reason ?? "Select a Git repository to enable worktree releases."}
                />
              </p>
            )}
          </div>
        </div>
        {gitRepoPath !== null ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-disabled={busy}
            aria-describedby={error && !error.field ? `${id}-error` : undefined}
            onClick={() => {
              if (!busy) void select(null, false);
            }}
          >
            {deploy ? "Use Release default" : "Use project default"}
          </Button>
        ) : null}
      </div>
      <p className="mt-2 text-caption leading-relaxed text-muted-foreground">
        {deploy
          ? "Each directory keeps its own deploy mode, instructions, and model."
          : "Each repository keeps its merge target and deploy settings. A new repository starts with defaults."}
      </p>
      <form
        className="mt-3 flex flex-wrap items-center gap-2 sm:flex-nowrap"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft.trim() && !busy) void select(draft.trim(), true);
        }}
      >
        <Input
          id={id}
          ref={pathRef}
          size="sm"
          type={redactSensitiveTextInline(draft) === draft ? "text" : "password"}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(null);
          }}
          aria-describedby={`${id}-status${error?.field ? ` ${id}-error` : ""}`}
          aria-invalid={error?.field || undefined}
          placeholder={deploy ? "e.g. ./deploy or ~/projects/site" : "e.g. ./app or ~/projects/app"}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={4096}
          readOnly={busy}
          className={`${VIBE_COMPACT_INPUT_CLASS} min-w-0 basis-full font-mono sm:flex-1`}
          inputClassName={`${VIBE_COMPACT_INPUT_INNER_CLASS} font-mono`}
        />
        {projectRoot ? (
          <Button
            type="button"
            ref={browseRef}
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => setBrowsing(true)}
          >
            <FolderOpenIcon aria-hidden="true" className="size-4" />
            Browse…
          </Button>
        ) : null}
        <Button type="submit" size="sm" disabled={busy || !draft.trim()}>
          {busy ? "Checking…" : deploy ? "Use directory" : "Use repository"}
        </Button>
      </form>
      {error ? (
        <p
          id={`${id}-error`}
          role="alert"
          className="mt-2 text-xs text-destructive [overflow-wrap:anywhere]"
        >
          <RedactedInlineText text={error.text} />
        </p>
      ) : null}
      {stagedElsewhere > 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">
          {stagedElsewhere} {stagedElsewhere === 1 ? "item is" : "items are"} staged in other
          repositories. Select the original repository to ship those items.
        </p>
      ) : null}
      {suggestions.length > 0 ? (
        <div className="mt-3 space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">Suggested repositories</p>
          <ul className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto p-0.5">
            {suggestions.map((path) => (
              <li key={path} className="min-w-0 max-w-full">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-disabled={busy}
                  onClick={() => {
                    if (!busy) void select(path, false);
                  }}
                  className="h-auto max-w-full min-h-7 whitespace-normal py-1 text-left font-mono text-xs sm:text-xs leading-snug [overflow-wrap:anywhere]"
                >
                  {redactSensitiveTextInline(path)}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {browsing && projectRoot ? (
        <CodeExternalFolderDialog
          open={browsing}
          environmentId={environmentId}
          projectCwd={projectRoot}
          projectName={projectTitle}
          activeCwd={repositoryRoot ?? projectRoot}
          isExternalRoot={false}
          recentFolders={[]}
          purpose={purpose}
          onOpenChange={(next) => {
            setBrowsing(next);
            if (!next) requestAnimationFrame(() => browseRef.current?.focus());
          }}
          onSelectFolder={(path) => onSelect(path ?? projectRoot)}
        />
      ) : null}
    </section>
  );
}
