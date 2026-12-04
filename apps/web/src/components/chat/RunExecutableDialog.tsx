import { useId, useRef, useState } from "react";
import type { EnvironmentId, ExecutableInspection } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";

export function RunExecutableDialog({
  executable,
  environmentId,
  remote,
  onClose,
}: {
  executable: Exclude<ExecutableInspection, { kind: "ordinary" }>;
  environmentId: EnvironmentId;
  remote: boolean;
  onClose: () => void;
}) {
  const run = useAtomCommand(shellEnvironment.runExecutable, { reportFailure: false });
  const inputId = useId();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const submitted = useRef(false);
  const runnable = executable.kind === "runnable";
  const title = !runnable
    ? "Executable unavailable"
    : remote
      ? "Run on host machine?"
      : "Run executable?";

  async function submit() {
    if (executable.kind !== "runnable" || name !== executable.fileName || submitted.current) return;
    submitted.current = true;
    setRunning(true);
    setError(null);
    try {
      const result = await run({
        environmentId,
        input: { confirmationId: executable.confirmationId, fileName: name },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The host could not launch the file.");
      setRunning(false);
      submitted.current = false;
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !running) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="mt-1">
          {runnable
            ? "Type or paste the exact filename to launch it."
            : "The host could not find a runnable file for its operating system at this path."}
        </DialogDescription>
        <p className="my-3 wrap-anywhere rounded-md bg-muted px-3 py-2 font-mono text-sm select-text [-webkit-user-select:text] [-webkit-touch-callout:default]">
          {executable.fileName}
        </p>
        {runnable && (
          <div className="grid gap-1.5">
            <label htmlFor={inputId} className="text-sm font-medium">
              Executable filename
            </label>
            <Input
              nativeInput
              id={inputId}
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              disabled={running}
            />
          </div>
        )}
        {error && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter className="mt-4">
          <Button variant="outline" onClick={onClose} disabled={running}>
            {runnable ? "Cancel" : "Close"}
          </Button>
          {runnable && (
            <Button
              disabled={running || name !== executable.fileName}
              onClick={() => void submit()}
            >
              {running ? "Launching…" : remote ? "Run on host" : "Run"}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
