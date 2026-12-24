"use client";

import { ACCOUNT_PROVIDER_LABELS } from "@t3tools/client-runtime/preview/account-summary";
import type { PreviewAccountPrompt, PreviewAccountPromptAnswer } from "@t3tools/contracts";
import { KeyRoundIcon, UserRoundCheckIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useProjects } from "~/state/entities";

import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";

function answer(id: string, value: PreviewAccountPromptAnswer): void {
  void window.desktopBridge?.preview?.accounts.answerPrompt(id, value).catch((error: unknown) => {
    console.error("Could not answer the sign-in question.", error);
  });
}

function PromptBar(props: {
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly detail?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="pointer-events-auto flex w-full max-w-md flex-col gap-2 rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-lg">
      <div className="flex min-w-0 items-start gap-2">
        <span className="mt-0.5 shrink-0 text-muted-foreground [&>svg]:size-4">{props.icon}</span>
        <div className="min-w-0 flex-1">
          <div className="break-words text-xs font-medium text-foreground">{props.title}</div>
          {props.detail ? (
            <p className="truncate text-caption text-muted-foreground">{props.detail}</p>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap justify-end gap-1.5">{props.children}</div>
    </div>
  );
}

const compact = "h-7 px-2 text-xs";

function siteOf(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}

function RedactedLoginIdentity(props: { readonly value: string; readonly label?: string }) {
  return (
    <RedactedSensitiveText
      value={props.value}
      ariaLabel={props.label ?? "Account username"}
      revealTooltip="Click to reveal account identity"
      hideTooltip="Click to hide account identity"
      confirmationMessage="Reveal this account identity? Make sure nobody else can see your screen."
      className="text-xs font-medium text-foreground"
    />
  );
}

function RememberPrompt(props: { readonly prompt: PreviewAccountPrompt & { kind: "remember" } }) {
  const { id, origin, update, username } = props.prompt;
  if (update) {
    return (
      <PromptBar
        icon={<KeyRoundIcon />}
        title={
          <>
            Update the saved password for <RedactedLoginIdentity value={username} />?
          </>
        }
        detail={siteOf(origin)}
      >
        <Button size="sm" variant="ghost" className={compact} onClick={() => answer(id, "dismiss")}>
          Not now
        </Button>
        <Button size="sm" className={compact} onClick={() => answer(id, "accept")}>
          Update
        </Button>
      </PromptBar>
    );
  }
  return (
    <PromptBar
      icon={<KeyRoundIcon />}
      title={
        <>
          Remember <RedactedLoginIdentity value={username} /> on this computer?
        </>
      }
      detail={siteOf(origin)}
    >
      <Button
        size="sm"
        variant="ghost"
        className={compact}
        onClick={() => answer(id, "never-for-site")}
      >
        Never for this site
      </Button>
      <Button size="sm" variant="outline" className={compact} onClick={() => answer(id, "dismiss")}>
        Just this once
      </Button>
      <Button size="sm" className={compact} onClick={() => answer(id, "accept")}>
        Remember
      </Button>
    </PromptBar>
  );
}

function UseAccountPrompt(props: {
  readonly prompt: PreviewAccountPrompt & { kind: "use-account" };
}) {
  const { fromOwner, id, identity, provider } = props.prompt;
  const projects = useProjects();
  const project = projects.find(
    (candidate) =>
      candidate.environmentId === fromOwner.environmentId && candidate.id === fromOwner.ownerId,
  );
  return (
    <PromptBar
      icon={<UserRoundCheckIcon />}
      title={
        <>
          Use{" "}
          {identity ? (
            <RedactedLoginIdentity value={identity} label="Account identity" />
          ) : (
            `your ${ACCOUNT_PROVIDER_LABELS[provider]} account`
          )}
          {project ? ` from ${project.title}` : ""}?
        </>
      }
      detail="Signs this project in too, and keeps both signed in."
    >
      <Button size="sm" variant="ghost" className={compact} onClick={() => answer(id, "dismiss")}>
        Not now
      </Button>
      <Button size="sm" className={compact} onClick={() => answer(id, "accept")}>
        Use account
      </Button>
    </PromptBar>
  );
}

/** Sign-in questions on a browser tab: never a dialog, so the page stays usable behind them. */
export function PreviewAccountPrompts(props: {
  readonly prompts: ReadonlyArray<PreviewAccountPrompt> | undefined;
}) {
  const prompts = props.prompts ?? [];
  if (prompts.length === 0) return null;
  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-0 z-50 flex flex-col items-center gap-2 p-2"
      data-preview-account-prompts="true"
    >
      {prompts.slice(0, 2).map((prompt) => {
        switch (prompt.kind) {
          case "remember":
            return <RememberPrompt key={prompt.id} prompt={prompt} />;
          case "use-account":
            return <UseAccountPrompt key={prompt.id} prompt={prompt} />;
          case "fill-saved":
            if (prompt.choices && prompt.choices.length > 1) {
              return (
                <PromptBar
                  key={prompt.id}
                  icon={<KeyRoundIcon />}
                  title="Choose a saved login to fill"
                  detail={siteOf(prompt.origin)}
                >
                  <div className="flex w-full flex-col gap-1">
                    {prompt.choices.map((choice) => {
                      const host = siteOf(prompt.origin).toLowerCase();
                      const label = choice.label?.trim() ?? "";
                      const showLabel =
                        label.length > 0 &&
                        label.toLowerCase() !== host &&
                        label.toLowerCase() !== choice.username.trim().toLowerCase();
                      return (
                        <div
                          key={choice.promptId}
                          className="flex min-h-8 w-full items-center justify-between gap-2 rounded-md border border-border/80 bg-background/70 px-2 py-1 text-xs"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                            {showLabel ? (
                              <span className="truncate font-medium text-foreground">{label}</span>
                            ) : null}
                            {showLabel && choice.username ? (
                              <span aria-hidden className="shrink-0 text-muted-foreground">
                                ·
                              </span>
                            ) : null}
                            {choice.username ? (
                              <RedactedLoginIdentity
                                value={choice.username}
                                label={showLabel ? `${label} account username` : "Account username"}
                              />
                            ) : !showLabel ? (
                              <span className="truncate text-foreground">
                                {label || "Saved login"}
                              </span>
                            ) : null}
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-6 shrink-0 px-2 text-xs sm:text-xs text-primary"
                            aria-label={showLabel ? `Fill ${label}` : "Fill saved login"}
                            onClick={() => answer(choice.promptId, "accept")}
                          >
                            Fill
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    className={compact}
                    onClick={() => answer(prompt.id, "dismiss")}
                  >
                    Not now
                  </Button>
                </PromptBar>
              );
            }
            return (
              <PromptBar
                key={prompt.id}
                icon={<KeyRoundIcon />}
                title={
                  prompt.username ? (
                    <>
                      Fill the saved password for <RedactedLoginIdentity value={prompt.username} />?
                    </>
                  ) : (
                    "Fill the saved password?"
                  )
                }
                detail={siteOf(prompt.origin)}
              >
                <Button
                  size="sm"
                  variant="ghost"
                  className={compact}
                  onClick={() => answer(prompt.id, "dismiss")}
                >
                  Not now
                </Button>
                <Button size="sm" className={compact} onClick={() => answer(prompt.id, "accept")}>
                  Fill
                </Button>
              </PromptBar>
            );
        }
      })}
    </div>
  );
}
