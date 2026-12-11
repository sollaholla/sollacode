import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { useEffect, useId, useRef, useState } from "react";

import {
  DEFAULT_GIT_INIT_INSTRUCTIONS,
  buildGitInitPrompt,
  canRunAssistedGitInit,
  canRunPlainGitInit,
} from "../gitInitPrompt";
import { getCustomModelOptionsByInstance, resolveAppModelSelectionState } from "../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../providerInstances";
import { useEnvironmentSettings, usePrimarySettings } from "../hooks/useSettings";
import { usePrimaryEnvironmentId } from "../state/environments";
import { primaryServerProvidersAtom, serverEnvironment } from "../state/server";
import { ProviderModelPicker } from "./chat/ProviderModelPicker";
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
import { Textarea } from "~/components/ui/textarea";

export interface GitInitDialogAssistedInput {
  readonly prompt: string;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
}

const EMPTY_PROVIDERS: ReadonlyArray<ServerProvider> = [];

function GitInitDialogForPrimary(props: Parameters<typeof GitInitDialog>[0]) {
  const settings = usePrimarySettings();
  const serverProviders = useAtomValue(primaryServerProvidersAtom);
  return (
    <GitInitDialogContent
      {...props}
      effectiveEnvironmentId={undefined}
      settings={settings}
      serverProviders={serverProviders}
    />
  );
}

function GitInitDialogForEnvironment(
  props: Parameters<typeof GitInitDialog>[0] & { readonly environmentId: EnvironmentId },
) {
  const settings = useEnvironmentSettings(props.environmentId);
  const serverProviders =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? EMPTY_PROVIDERS;
  return (
    <GitInitDialogContent
      {...props}
      effectiveEnvironmentId={props.environmentId}
      settings={settings}
      serverProviders={serverProviders}
    />
  );
}

/**
 * Choice of how to create the repository.
 *
 * The two actions sit side by side rather than behind a mode toggle because
 * they differ in cost, not just in configuration: one writes a `.git`
 * directory, the other spends a provider turn reading the whole project.
 */
export function GitInitDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId?: EnvironmentId | null;
  readonly cwd: string | null;
  readonly busy: boolean;
  readonly canUseProvider: boolean;
  readonly onPlainInit: () => void;
  readonly onAssistedInit: (input: GitInitDialogAssistedInput) => void;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const effectiveEnvironmentId = props.environmentId ?? primaryEnvironmentId ?? undefined;
  if (effectiveEnvironmentId !== undefined) {
    return <GitInitDialogForEnvironment {...props} environmentId={effectiveEnvironmentId} />;
  }
  return <GitInitDialogForPrimary {...props} />;
}

function GitInitDialogContent(
  props: Parameters<typeof GitInitDialog>[0] & {
    readonly effectiveEnvironmentId: EnvironmentId | undefined;
    readonly settings: UnifiedSettings;
    readonly serverProviders: ReadonlyArray<ServerProvider>;
  },
) {
  const { effectiveEnvironmentId, settings, serverProviders } = props;
  const promptInputId = useId();
  const [instructions, setInstructions] = useState(DEFAULT_GIT_INIT_INSTRUCTIONS);
  const userEditedSelectionRef = useRef(false);

  const defaultSelection = resolveAppModelSelectionState(settings, serverProviders);
  const [selection, setSelection] = useState<{
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
  }>({ instanceId: defaultSelection.instanceId, model: defaultSelection.model });

  // Reopening or switching environments resets the draft; late provider
  // hydration re-seeds the picker only if the user hasn't picked a model yet.
  useEffect(() => {
    if (!props.open) return;
    userEditedSelectionRef.current = false;
    setInstructions(DEFAULT_GIT_INIT_INSTRUCTIONS);
    setSelection({ instanceId: defaultSelection.instanceId, model: defaultSelection.model });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open, effectiveEnvironmentId]);

  useEffect(() => {
    if (!props.open || userEditedSelectionRef.current || serverProviders.length === 0) return;
    setSelection({ instanceId: defaultSelection.instanceId, model: defaultSelection.model });
  }, [defaultSelection.instanceId, defaultSelection.model, props.open, serverProviders.length]);

  const instanceEntries = sortProviderInstanceEntries(
    applyProviderInstanceSettings(deriveProviderInstanceEntries(serverProviders), settings),
  );
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    serverProviders,
    selection.instanceId,
    selection.model,
  );

  const assistedEnabled =
    props.canUseProvider &&
    canRunAssistedGitInit({ cwd: props.cwd, instructions, busy: props.busy });
  const plainEnabled = canRunPlainGitInit({ cwd: props.cwd, busy: props.busy });

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Initialize Git</DialogTitle>
          <DialogDescription>
            Have a provider read this project and set the repository up to match it — or just create
            an empty one.
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-medium text-muted-foreground" htmlFor={promptInputId}>
              Instructions
            </label>
            <Textarea
              id={promptInputId}
              value={instructions}
              rows={10}
              spellCheck={false}
              onChange={(event) => setInstructions(event.target.value)}
              placeholder={DEFAULT_GIT_INIT_INSTRUCTIONS}
            />
            <p className="text-xs text-muted-foreground">
              {props.cwd
                ? `Runs against ${props.cwd} and every folder inside it.`
                : "No project directory is selected."}
            </p>
          </div>

          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-medium text-muted-foreground">Provider</span>
            <ProviderModelPicker
              environmentId={effectiveEnvironmentId}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              lockedProvider={null}
              instanceEntries={instanceEntries}
              modelOptionsByInstance={modelOptionsByInstance}
              disabled={props.busy || !props.canUseProvider}
              triggerVariant="outline"
              triggerAriaLabel="Provider that initializes the repository"
              onInstanceModelChange={(instanceId, model) => {
                userEditedSelectionRef.current = true;
                setSelection({ instanceId, model });
              }}
            />
          </div>

          {props.canUseProvider ? null : (
            <p className="text-xs text-muted-foreground">
              Open a thread in this project to let a provider set the repository up for you.
            </p>
          )}
        </DialogPanel>

        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            disabled={!plainEnabled}
            onClick={() => props.onPlainInit()}
          >
            Just initialize Git
          </Button>
          <Button
            size="sm"
            disabled={!assistedEnabled}
            onClick={() => {
              if (props.cwd === null) return;
              props.onAssistedInit({
                prompt: buildGitInitPrompt({
                  cwd: props.cwd,
                  instructions,
                  // The repository is created first so the provider's very first
                  // command is not a `git init` race against ours.
                  alreadyInitialized: true,
                }),
                instanceId: selection.instanceId,
                model: selection.model,
              });
            }}
          >
            {props.busy ? "Initializing..." : "Initialize with AI"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
