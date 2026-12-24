import { LoaderIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import type { getProviderUninstallPresentation } from "./providerStatus";

/**
 * The way back from "Install": takes a provider's CLI off its host.
 *
 * The server decides what that means from where the CLI really is, and this
 * shows exactly that (the command it will run, or the files it will remove)
 * before anything happens. Where the server cannot tell how the CLI was
 * installed it will not remove it, and this says where it is instead.
 */
export function ProviderUninstallSection({
  displayName,
  cliName,
  sharedAccountCount = 1,
  hostLabel,
  plan,
  outcome,
  isUninstalling,
  onRunUninstall,
}: {
  readonly displayName: string;
  /** Provider CLI name (e.g. "Claude"), used instead of an individual account label. */
  readonly cliName?: string | undefined;
  /** Total accounts on this host that share the same CLI. */
  readonly sharedAccountCount?: number | undefined;
  /** The computer the CLI is on, when it has a name. */
  readonly hostLabel: string | null;
  readonly plan: NonNullable<ReturnType<typeof getProviderUninstallPresentation>>;
  readonly outcome: { readonly tone: "error" | "neutral"; readonly text: string } | null;
  readonly isUninstalling: boolean;
  readonly onRunUninstall: () => void;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const host = hostLabel ?? "this computer";
  const removable = plan.kind !== "manual";
  const cliLabel = cliName?.trim() || displayName;
  const sharedAcrossAccounts = sharedAccountCount > 1;

  return (
    <div>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs font-medium text-foreground">Uninstall {cliLabel} CLI</div>
          <p className="mt-1 text-xs text-muted-foreground">
            {removable ? (
              sharedAcrossAccounts ? (
                <>
                  Removes the shared {cliLabel} CLI from {host}. All {sharedAccountCount} {cliLabel}{" "}
                  accounts on this computer use it and will stop working until it is reinstalled.
                  Sign-ins, settings and chats are kept.
                </>
              ) : (
                <>
                  Removes the {cliLabel} CLI from {host}. Sign-ins, settings and chats are kept.
                </>
              )
            ) : (
              <>
                Solla Code can&apos;t tell how this CLI was installed, so it won&apos;t remove it.
                Remove it the way you installed it. It is at{" "}
                <code className="break-all text-foreground">{plan.paths[0]}</code>.
              </>
            )}
          </p>
        </div>
        {removable ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="shrink-0"
            disabled={isUninstalling}
            onClick={() => setConfirmOpen(true)}
          >
            {isUninstalling ? <LoaderIcon className="animate-spin" /> : null}
            {isUninstalling ? "Uninstalling" : "Uninstall CLI…"}
          </Button>
        ) : null}
      </div>
      {outcome ? (
        <p
          role={outcome.tone === "error" ? "alert" : "status"}
          className={cn(
            "mt-2 rounded-md px-2 py-1.5 text-xs leading-snug",
            outcome.tone === "error"
              ? "border border-destructive/30 bg-destructive/5 text-destructive"
              : "bg-muted/60 text-muted-foreground",
          )}
        >
          {outcome.text}
        </p>
      ) : null}

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Uninstall {cliLabel} CLI?</AlertDialogTitle>
            <AlertDialogDescription>
              {sharedAcrossAccounts ? (
                <>
                  This removes the shared {cliLabel} CLI from {host}. All {sharedAccountCount}{" "}
                  {cliLabel} accounts on this computer use it, so every one of them will stop
                  working until it is installed again. Sign-ins, settings and chats are kept.
                </>
              ) : (
                <>
                  This removes the {cliLabel} CLI from {host}. Every {cliLabel} login here uses it,
                  so they stop working until it is installed again. Sign-ins, settings and chats are
                  kept.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="grid gap-1.5 px-6 pb-2">
            <p className="text-xs font-medium text-foreground">
              {plan.kind === "command" ? "Solla Code will run" : "Solla Code will remove"}
            </p>
            <div className="max-h-40 overflow-auto rounded-md border border-border/70 bg-muted/40 px-2 py-1.5">
              {(plan.kind === "command" ? [plan.command ?? ""] : plan.paths).map((line) => (
                <code key={line} className="block break-all font-mono text-caption text-foreground">
                  {line}
                </code>
              ))}
            </div>
          </div>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirmOpen(false);
                onRunUninstall();
              }}
            >
              Uninstall CLI
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
