import { useCallback, useEffect, useRef, useState } from "react";
import type {
  EnvironmentId,
  DurableJobInput,
  DurableJobSnapshot,
  VibeItem,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useAtomCommand } from "../../state/use-atom-command";
import { vibeEnvironment } from "../../state/vibe";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { VIBE_TEXTAREA_CLASS } from "./vibeFieldStyles";
import { randomUUID } from "~/lib/utils";

type Request = DurableJobInput["request"];

export function DurableJobs({
  environmentId,
  item,
}: {
  environmentId: EnvironmentId;
  item: VibeItem;
}) {
  const send = useAtomCommand(vibeEnvironment.durableJobs, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<DurableJobSnapshot>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inflight = useRef(false);
  const [command, setCommand] = useState("");
  const [jobId, setJobId] = useState("");
  const [confirmCancel, setConfirmCancel] = useState<string>();
  // Consecutive failed loads; polling slows down instead of stopping.
  const [failures, setFailures] = useState(0);
  const run = useCallback(
    async (request: Request) => {
      if (inflight.current) return;
      inflight.current = true;
      setBusy(true);
      setError("");
      try {
        const result = await send({ environmentId, input: { itemId: item.itemId, request } });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        setSnapshot(result.value);
        setFailures(0);
        if (request.action === "cancel") setConfirmCancel(undefined);
        if (request.action === "launch") {
          setCommand("");
          setJobId("");
        }
      } catch (cause) {
        if (request.action === "list") setFailures((count) => count + 1);
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not load durable verification jobs. Check terminal access.",
        );
      } finally {
        inflight.current = false;
        setBusy(false);
      }
    },
    [environmentId, item.itemId, send],
  );
  const active = snapshot?.jobs.some((job) =>
    ["starting", "running", "paused"].includes(job.status),
  );
  useEffect(() => {
    // Keep polling while jobs run or a builder's request waits for a decision.
    if (!open || !(active || snapshot?.requests.length) || busy) return;
    const delay = failures
      ? Math.min(60000, 5000 * 2 ** failures)
      : snapshot?.jobs.some((job) => job.pending)
        ? 1000
        : 5000;
    const timer = window.setTimeout(() => {
      void run({ action: "list" });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [open, active, busy, failures, snapshot, run]);
  function launch() {
    try {
      const argv: unknown = JSON.parse(command);
      if (
        !Array.isArray(argv) ||
        !argv.length ||
        !argv.every((arg): arg is string => typeof arg === "string")
      )
        throw Error();
      void run({ action: "launch", jobId, argv });
    } catch {
      setError("Enter a JSON array of strings, starting with the absolute executable path.");
    }
  }
  return (
    <details
      className="min-w-0 rounded-lg border border-border p-3 text-xs"
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        if (event.currentTarget.open) void run({ action: "list" });
      }}
    >
      <summary className="cursor-pointer font-medium">Durable verification jobs</summary>
      <div className="mt-3 flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span role="status">
            {snapshot
              ? snapshot.enabled
                ? "On for this project"
                : "Off for this project"
              : busy
                ? "Loading jobs…"
                : "Jobs unavailable"}
          </span>
          {snapshot && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void run({ action: snapshot.enabled ? "disable" : "enable" })}
            >
              {snapshot.enabled ? "Disable" : "Enable"}
            </Button>
          )}
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => void run({ action: "list" })}
          >
            Refresh
          </Button>
        </div>
        <p className="text-muted-foreground">
          Jobs continue through updates. Disabling blocks new jobs. Cancel existing jobs separately.
        </p>
        {error && (
          <p role="alert" className="wrap-anywhere text-destructive">
            <RedactedInlineText text={error} />
          </p>
        )}
        {snapshot?.enabled &&
          (item.status === "working" ? (
            <div className="flex min-w-0 flex-col gap-2">
              <label>
                Command as JSON
                <textarea
                  className={`mt-1 block w-full rounded-lg border border-input bg-background px-2.5 py-2 font-mono text-xs text-foreground placeholder:text-muted-foreground/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${VIBE_TEXTAREA_CLASS}`}
                  value={command}
                  maxLength={8192}
                  rows={3}
                  placeholder={'["/usr/bin/make","test"]'}
                  onChange={(event) => {
                    setCommand(event.target.value);
                    setJobId(randomUUID());
                  }}
                />
              </label>
              <p className="text-muted-foreground">
                Runs directly in this item’s checkout with your host account. Commands and output
                are stored. Omit secrets.
              </p>
              <Button
                type="button"
                className="self-start"
                size="xs"
                disabled={!command.trim() || busy}
                onClick={launch}
              >
                Start job
              </Button>
            </div>
          ) : (
            <p>Start the item to launch a job.</p>
          ))}
        {snapshot?.requests.map((request) => (
          <div key={request.id} className="min-w-0 space-y-2 border-t pt-2">
            <strong role="status">Builder asks to start a job</strong>
            <p className="wrap-anywhere text-muted-foreground">
              {new Date(request.requested).toLocaleString()} · {request.id}
            </p>
            <code className="block wrap-anywhere">
              <RedactedInlineText text={request.command} />
            </code>
            <p className="text-muted-foreground">
              Approving runs exactly this command in the item’s checkout with your host account.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="xs"
                disabled={busy || item.status !== "working"}
                onClick={() =>
                  void run({ action: "approve", jobId: request.id, command: request.command })
                }
              >
                Approve and start
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void run({ action: "dismiss", jobId: request.id })}
              >
                Dismiss
              </Button>
            </div>
          </div>
        ))}
        {snapshot?.jobs.length === 0 && (
          <p className="text-muted-foreground">No durable verification jobs for this item.</p>
        )}
        {snapshot?.jobs.map((job) => (
          <div key={job.id} className="min-w-0 space-y-2 border-t pt-2">
            <div className="flex flex-wrap items-center gap-2">
              <strong role="status" className="capitalize">
                {job.status}
                {job.pending && " · " + job.pending + " requested"}
                {job.exitCode !== null && " · exit " + job.exitCode}
              </strong>
              {!job.pending && (job.status === "running" || job.status === "paused") && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void run({
                      action: job.status === "running" ? "pause" : "resume",
                      jobId: job.id,
                    })
                  }
                >
                  {job.status === "running" ? "Pause" : "Resume"}
                </Button>
              )}
              {job.pending !== "cancel" &&
                ["running", "paused", "starting"].includes(job.status) &&
                (confirmCancel === job.id ? (
                  <>
                    <span>Stop this job and everything it started?</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="destructive"
                      disabled={busy}
                      onClick={() => void run({ action: "cancel", jobId: job.id })}
                    >
                      Cancel job
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => setConfirmCancel(undefined)}
                    >
                      Keep running
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive-outline"
                    disabled={busy}
                    onClick={() => setConfirmCancel(job.id)}
                  >
                    Cancel job…
                  </Button>
                ))}
            </div>
            <p className="wrap-anywhere text-muted-foreground">
              {new Date(job.started).toLocaleString()} · {job.id}
            </p>
            <code className="block wrap-anywhere">
              <RedactedInlineText text={job.command} />
            </code>
            {job.output && (
              <pre className="max-h-36 overflow-auto whitespace-pre-wrap wrap-anywhere rounded bg-muted p-2">
                <RedactedInlineText text={job.output} />
              </pre>
            )}
          </div>
        ))}
      </div>
    </details>
  );
}
