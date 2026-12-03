import type { PreviewRemoteSavedLogin } from "@t3tools/contracts";
import { KeyRoundIcon } from "lucide-react";
import { Button } from "../ui/button";

export function RemoteSavedLoginPrompt(props: {
  readonly logins: readonly PreviewRemoteSavedLogin[];
  readonly onFill: (promptId: string) => void;
}) {
  const onlyLogin = props.logins.length === 1 ? props.logins[0] : undefined;
  return (
    <section
      aria-label="Saved logins for this site"
      className="mx-auto w-full max-w-xs rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-lg"
    >
      <div className="flex items-center gap-2">
        <KeyRoundIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">
            {onlyLogin ? "Saved password available" : "Choose a saved password"}
          </p>
          {onlyLogin?.accountHint ? (
            <p className="truncate text-xs text-muted-foreground">{onlyLogin.accountHint}</p>
          ) : null}
        </div>
        {onlyLogin ? (
          <Button size="sm" onClick={() => props.onFill(onlyLogin.promptId)}>
            Fill
          </Button>
        ) : null}
      </div>
      {onlyLogin ? null : (
        <div className="mt-2 grid max-h-40 gap-1 overflow-y-auto">
          {props.logins.map(({ promptId, accountHint }) => (
            <Button
              key={promptId}
              size="sm"
              variant="outline"
              className="justify-between"
              onClick={() => props.onFill(promptId)}
            >
              <span className="truncate">{accountHint}</span>
              <span className="shrink-0">Fill</span>
            </Button>
          ))}
        </div>
      )}
    </section>
  );
}
