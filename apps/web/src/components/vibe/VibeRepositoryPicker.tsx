import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import type { EnvironmentId } from "@t3tools/contracts";
import { FolderOpenIcon, GitBranchIcon } from "lucide-react";
import { useId, useState } from "react";

import { CodeExternalFolderDialog } from "../code/CodeExternalFolderDialog";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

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
  readonly onSelect: (path: string | null) => Promise<string | null>;
}) {
  const id = useId();
  const [draft, setDraft] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const select = async (path: string | null) => {
    setError(null);
    const failure = await onSelect(path);
    if (failure) setError(failure);
    else setDraft("");
  };

  return (
    <section
      aria-labelledby={`${id}-label`}
      className="min-w-0 rounded-2xl border border-border/75 bg-muted/25 p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <label
            id={`${id}-label`}
            htmlFor={id}
            className="flex items-center gap-1.5 text-sm font-semibold"
          >
            <GitBranchIcon aria-hidden="true" className="size-4 shrink-0" />
            Git repository / path
          </label>
          <div
            id={`${id}-status`}
            role="status"
            className="space-y-1 text-xs text-muted-foreground"
          >
            {repositoryRoot ? (
              <>
                <p>
                  {gitRepoPath === null ? "Detected from project folder" : "Linked repository"}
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
              <p>{reason ?? "Select a Git repository to enable worktree releases."}</p>
            )}
          </div>
        </div>
        {gitRepoPath !== null ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            className="max-sm:min-h-11 pointer-coarse:min-h-11"
            onClick={() => void select(null)}
          >
            Use project default
          </Button>
        ) : null}
      </div>
      <form
        className="mt-3 flex flex-wrap items-center gap-2 sm:flex-nowrap"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft.trim() && !busy) void select(draft.trim());
        }}
      >
        <Input
          id={id}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(null);
          }}
          aria-describedby={`${id}-status${error ? ` ${id}-error` : ""}`}
          aria-invalid={error ? true : undefined}
          placeholder={
            gitRepoPath ? redactSensitiveTextInline(gitRepoPath) : "e.g. ./app or ~/projects/app"
          }
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={4096}
          disabled={busy}
          className="min-h-10 min-w-0 basis-full font-mono text-base sm:flex-1 sm:text-xs"
        />
        {projectRoot ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            className="max-sm:min-h-11 pointer-coarse:min-h-11"
            onClick={() => setBrowsing(true)}
          >
            <FolderOpenIcon aria-hidden="true" className="size-4" />
            Browse…
          </Button>
        ) : null}
        <Button
          type="submit"
          size="sm"
          disabled={busy || !draft.trim()}
          className="max-sm:min-h-11 pointer-coarse:min-h-11"
        >
          {busy ? "Checking…" : "Use repository"}
        </Button>
      </form>
      {error ? (
        <p
          id={`${id}-error`}
          role="alert"
          className="mt-2 text-xs text-destructive [overflow-wrap:anywhere]"
        >
          <RedactedInlineText text={error} />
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
                  disabled={busy}
                  onClick={() => void select(path)}
                  className="h-auto max-w-full min-h-11 whitespace-normal py-1.5 text-left font-mono text-xs leading-snug [overflow-wrap:anywhere] sm:h-auto sm:min-h-7 sm:text-xs pointer-coarse:min-h-11"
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
          purpose="git-repository"
          onOpenChange={setBrowsing}
          onSelectFolder={(path) => void select(path ?? projectRoot)}
        />
      ) : null}
    </section>
  );
}
