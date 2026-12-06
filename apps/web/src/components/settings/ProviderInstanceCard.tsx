"use client";

import { isProviderDriverKind } from "@t3tools/shared/providerDriver";
import {
  ArrowUpCircleIcon,
  ChevronDownIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  LoaderIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceId,
  type ProviderDriverKind,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";

import { cn } from "../../lib/utils";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { normalizeProviderAccentColor } from "../../providerInstances";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import { DraftInput } from "../ui/draft-input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ScrollArea } from "../ui/scroll-area";
import { Switch } from "../ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { DriverOption } from "./providerDriverMeta";
import { ProviderSettingsForm } from "./ProviderSettingsForm";
import { ProviderModelsSection } from "./ProviderModelsSection";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderAccentColorPicker } from "./ProviderAccentColorPicker";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import {
  describeProviderStatus,
  describeProviderUpdateOutcome,
  getProviderInstallPresentation,
  getProviderUninstallPresentation,
  getProviderVersionAdvisoryPresentation,
  PROVIDER_STATUS_STYLES,
  getProviderSummary,
  getProviderVersionLabel,
  type ProviderStatusKey,
} from "./providerStatus";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { ProviderSettingsSignIn } from "./ProviderSettingsSignIn";
import { ProviderUninstallSection } from "./ProviderUninstallSection";

const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const isInvalidEnvironmentVariableName = (name: string): boolean => {
  const trimmed = name.trim();
  return trimmed.length > 0 && !ENVIRONMENT_VARIABLE_NAME_PATTERN.test(trimmed);
};

const environmentFingerprint = (
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): string =>
  JSON.stringify(
    environment.map((variable) => [
      variable.name,
      variable.value,
      variable.sensitive,
      variable.valueRedacted ?? null,
    ]),
  );

let environmentVariableDraftId = 0;
const nextEnvironmentVariableDraftId = () => `provider-env-${environmentVariableDraftId++}`;

type EnvironmentDraftRow = {
  readonly id: string;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  readonly valueRedacted?: boolean;
};

function makeEnvironmentDraftRow(
  variable: ProviderInstanceEnvironmentVariable,
  index: number,
): EnvironmentDraftRow {
  return {
    id: `${index}:${variable.name}`,
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    ...(variable.valueRedacted !== undefined ? { valueRedacted: variable.valueRedacted } : {}),
  };
}

/**
 * Read a string[] at `key` from the opaque config blob, filtering out
 * non-string entries. Used for `customModels`, which is always typed as
 * `string[]` by the concrete driver schemas but arrives here as
 * `Schema.Unknown`.
 */
function readConfigStringArray(config: unknown, key: string): ReadonlyArray<string> {
  if (config === null || typeof config !== "object") return [];
  const value = (config as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * Set `key` to an arbitrary value on the opaque config blob. Unlike
 * provider settings field updates, does not drop empty-looking values — the
 * caller is responsible for deciding whether an empty array / empty
 * object should be stored explicitly (e.g. `customModels: []` is a
 * meaningful "user cleared their custom list" state distinct from
 * "driver default").
 */
function nextConfigBlobWithValue(
  config: unknown,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    config !== null && typeof config === "object" ? { ...(config as Record<string, unknown>) } : {};
  base[key] = value;
  return base;
}

export function deriveProviderModelsForDisplay(input: {
  readonly liveModels: ReadonlyArray<ServerProviderModel> | undefined;
  readonly customModels: ReadonlyArray<string>;
}): ReadonlyArray<ServerProviderModel> {
  const liveCustomModelsBySlug = new Map(
    Arr.filterMap(input.liveModels ?? [], (model) =>
      model.isCustom ? Result.succeed([model.slug, model] as const) : Result.failVoid,
    ),
  );
  const serverModels = input.liveModels?.filter((model) => !model.isCustom) ?? [];
  const customModels = input.customModels.map(
    (slug) =>
      liveCustomModelsBySlug.get(slug) ?? {
        slug,
        name: slug,
        isCustom: true,
        capabilities: null,
      },
  );
  return [...serverModels, ...customModels];
}

function ProviderAuthEmail(props: {
  readonly email: string | undefined;
  readonly prefix?: string;
  readonly separator?: boolean;
}) {
  const trimmed = props.email?.trim();
  if (!trimmed) return null;

  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {props.separator ? <span aria-hidden>·</span> : null}
      {props.prefix ? <span className="text-muted-foreground">{props.prefix}</span> : null}
      <RedactedSensitiveText
        value={trimmed}
        ariaLabel="Toggle account email visibility"
        revealTooltip="Click to reveal email"
        hideTooltip="Click to hide email"
      />
    </span>
  );
}

function ProviderEnvironmentSection(props: {
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
  readonly onChange: (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => void;
}) {
  const [rows, setRows] = useState<ReadonlyArray<EnvironmentDraftRow>>(() =>
    props.environment.map(makeEnvironmentDraftRow),
  );
  // What this table last handed to the parent. The parent echoes it back as
  // `environment`, and that echo must not reset the draft — but a value that
  // arrived from anywhere else (reset to defaults, another client) must, or
  // the table keeps showing rows the settings no longer contain.
  const publishedFingerprintRef = useRef(environmentFingerprint(props.environment));
  const incomingFingerprint = environmentFingerprint(props.environment);
  useEffect(() => {
    if (incomingFingerprint === publishedFingerprintRef.current) return;
    publishedFingerprintRef.current = incomingFingerprint;
    setRows(props.environment.map(makeEnvironmentDraftRow));
  }, [incomingFingerprint, props.environment]);

  const publishRows = (nextRows: ReadonlyArray<EnvironmentDraftRow>) => {
    // A row whose name is not a valid variable name is flagged inline and
    // left out of what is saved. Bailing out entirely, as this used to,
    // silently stopped persisting every other row's edits for as long as one
    // name was mid-edit — with nothing on screen to say so.
    const published: ProviderInstanceEnvironmentVariable[] = [];
    for (const row of nextRows) {
      const name = row.name.trim();
      if (!ENVIRONMENT_VARIABLE_NAME_PATTERN.test(name)) continue;
      const { id: _id, ...rest } = row;
      published.push({ ...rest, name });
    }
    publishedFingerprintRef.current = environmentFingerprint(published);
    props.onChange(published);
  };

  const updateVariable = (id: string, patch: Partial<Omit<EnvironmentDraftRow, "id">>) => {
    const nextRows = rows.map((row) =>
      row.id === id
        ? {
            ...row,
            ...patch,
            ...(patch.value !== undefined ? { valueRedacted: false } : {}),
          }
        : row,
    );
    setRows(nextRows);
    publishRows(nextRows);
  };

  const removeVariable = (id: string) => {
    const nextRows = rows.filter((row) => row.id !== id);
    setRows(nextRows);
    publishRows(nextRows);
  };

  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs font-medium text-foreground">Environment variables</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 gap-1.5 px-2 text-xs"
          onClick={() =>
            setRows([
              ...rows,
              {
                id: nextEnvironmentVariableDraftId(),
                name: "",
                value: "",
                sensitive: true,
              },
            ])
          }
        >
          <PlusIcon className="size-3" />
          Add
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          Add variables to pass API keys, base URLs, or other per-instance CLI settings.
        </p>
      ) : (
        <div className="overflow-hidden rounded-md border border-border/70">
          <Table>
            <TableHeader className="bg-muted/25 text-[11px] text-muted-foreground">
              <TableRow className="hover:bg-transparent">
                <TableHead>Variable</TableHead>
                <TableHead>Value</TableHead>
                <TableHead className="w-20">Sensitive</TableHead>
                <TableHead className="w-12 text-right">
                  <span className="sr-only">Options</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((variable, index) => (
                <TableRow
                  key={variable.id}
                  className="border-border/60 odd:bg-muted/20 even:bg-background/20"
                >
                  <TableCell>
                    <DraftInput
                      value={variable.name}
                      onCommit={(name) => updateVariable(variable.id, { name: name.trim() })}
                      placeholder="VARIABLE_NAME"
                      spellCheck={false}
                      aria-label={`Environment variable name ${index + 1}`}
                      aria-invalid={isInvalidEnvironmentVariableName(variable.name) || undefined}
                    />
                    {isInvalidEnvironmentVariableName(variable.name) ? (
                      <span
                        role="alert"
                        className="mt-1 block text-[11px] leading-snug text-destructive"
                      >
                        Not saved: use letters, digits, and underscores, and do not start with a
                        digit.
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    <DraftInput
                      value={variable.valueRedacted ? "" : variable.value}
                      onCommit={(value) => updateVariable(variable.id, { value })}
                      type={variable.sensitive ? "password" : undefined}
                      autoComplete="off"
                      placeholder={
                        variable.valueRedacted
                          ? "Stored secret - enter a new value to replace"
                          : "Value"
                      }
                      spellCheck={false}
                      aria-label={`Environment variable value ${index + 1}`}
                    />
                  </TableCell>
                  <TableCell className="w-20">
                    <div className="flex h-8 items-center justify-center">
                      <Checkbox
                        checked={variable.sensitive}
                        onCheckedChange={(checked) => {
                          const sensitive = Boolean(checked);
                          updateVariable(variable.id, {
                            sensitive,
                            ...(sensitive && variable.valueRedacted === undefined
                              ? {}
                              : { valueRedacted: sensitive ? variable.valueRedacted : false }),
                          });
                        }}
                        aria-label={`Mark environment variable ${variable.name || index + 1} as sensitive`}
                      />
                    </div>
                  </TableCell>
                  <TableCell className="w-12">
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        className="size-8 text-muted-foreground hover:text-destructive"
                        onClick={() => removeVariable(variable.id)}
                        aria-label={`Remove environment variable ${variable.name || index + 1}`}
                      >
                        <XIcon className="size-3.5" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <span className="text-xs text-muted-foreground">
        Sensitive values are stored separately and are not returned to the app after saving.
      </span>
    </div>
  );
}

interface ProviderInstanceCardProps {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly driverOption: DriverOption | undefined;
  readonly liveProvider: ServerProvider | undefined;
  readonly isExpanded: boolean;
  readonly onExpandedChange: (open: boolean) => void;
  readonly onUpdate: (nextInstance: ProviderInstanceConfig) => void;
  /**
   * Pass `undefined` to hide the delete button entirely. Built-in default
   * instance slots use `undefined` — they can't be deleted without losing
   * the slot, and their "reset to defaults" affordance lives on an outer
   * reset button instead. Explicit `| undefined` in the type accommodates
   * `exactOptionalPropertyTypes: true`, where an absent key and
   * `{ onDelete: undefined }` are treated as distinct shapes.
   */
  readonly onDelete?: (() => void) | undefined;
  /**
   * Optional outer reset button rendered next to the driver icon. Built-in
   * default slots supply a reset-to-factory control here; custom instances
   * omit it.
   */
  readonly headerAction?: ReactNode | undefined;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
  readonly onHiddenModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onFavoriteModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onModelOrderChange: (next: ReadonlyArray<string>) => void;
  readonly onRunUpdate?: (() => void) | undefined;
  readonly isUpdating?: boolean | undefined;
  readonly onRunInstall?: (() => void) | undefined;
  readonly isInstalling?: boolean | undefined;
  /** Runs the uninstall the server planned; omitted where it cannot be offered. */
  readonly onRunUninstall?: (() => void) | undefined;
  readonly isUninstalling?: boolean | undefined;
  /** The computer this provider's CLI is on, for the uninstall confirmation. */
  readonly hostLabel?: string | null | undefined;
  /** True when another account of this same provider driver already reports the CLI installed. */
  readonly driverInstalled?: boolean | undefined;
  /** Total configured accounts sharing this provider driver on this host. */
  readonly sharedAccountCount?: number | undefined;
  /** Account-scoped usage details, revealed by the Usage toggle. */
  readonly usage?: ReactNode | undefined;
  /** Compact usage figure shown in the header row next to the Usage toggle. */
  readonly usageBadge?: ReactNode | undefined;
  readonly apiKeyAccounts?: ReactNode | undefined;
}

/**
 * A single configured provider-instance row in the Providers settings
 * section. Used for every row — both the built-in default instance for a
 * driver (rendered with `onDelete` omitted) and user-authored custom
 * instances (`onDelete` supplied). The only UI difference between the two
 * is whether the trash button is visible; every other field (display
 * name, config fields, models) behaves identically.
 *
 * Behavior notes:
 *   - `liveProvider` is matched by the caller via `instanceId`; when no
 *     match is available (e.g. the server hasn't probed yet, or the
 *     driver is not shipped by the current build) the card still renders
 *     with a neutral "checking" summary.
 *   - Unknown drivers (`driverOption === undefined`) get a read-only
 *     notice instead of editable fields, so fork instances round-trip
 *     without accidentally destroying their config.
 *   - The enabled Switch writes to the envelope's `instance.enabled`
 *     field; the server's registry consults this at `entry.enabled ?? true`
 *     before materializing the instance, and the probe also checks its
 *     driver-specific `config.enabled`. We treat the envelope flag as the
 *     single source of truth from the UI — built-in cards used to write
 *     the inner flag, but on the promotion-to-instance path every edit
 *     flows through the envelope.
 */
export function ProviderInstanceCard({
  instanceId,
  instance,
  driverOption,
  liveProvider,
  isExpanded,
  onExpandedChange,
  onUpdate,
  onDelete,
  headerAction,
  hiddenModels,
  favoriteModels,
  modelOrder,
  onHiddenModelsChange,
  onFavoriteModelsChange,
  onModelOrderChange,
  onRunUpdate,
  isUpdating = false,
  onRunInstall,
  isInstalling = false,
  onRunUninstall,
  isUninstalling = false,
  hostLabel,
  driverInstalled = false,
  sharedAccountCount = 1,
  usage,
  usageBadge,
  apiKeyAccounts,
}: ProviderInstanceCardProps) {
  const enabled = instance.enabled ?? true;
  // The server-reported status wins when present; otherwise fall back to
  // "disabled"/"warning" based on the local `enabled` flag so the dot
  // reflects the persisted intent even before the first probe completes.
  const statusKey: ProviderStatusKey =
    (liveProvider?.status as ProviderStatusKey | undefined) ?? (enabled ? "warning" : "disabled");
  const statusStyle = PROVIDER_STATUS_STYLES[statusKey];
  const statusLabel = describeProviderStatus(statusKey);
  // A provider that is off is never probed, so "waiting for the server" would
  // never resolve; say it is off instead.
  const rawSummary =
    !liveProvider && !enabled
      ? { headline: "Off", detail: "Turn it on to check this provider." }
      : getProviderSummary(liveProvider);
  const authEmail = liveProvider?.auth.email;
  const hasAuthenticatedEmail =
    liveProvider?.auth.status === "authenticated" && Boolean(authEmail?.trim());
  const rawAuthLabel =
    liveProvider?.auth.status === "authenticated" ? liveProvider.auth.label?.trim() || null : null;
  const sensitiveAuthLabel =
    rawAuthLabel && rawAuthLabel !== authEmail?.trim() ? rawAuthLabel : null;
  const authenticatedDetail = liveProvider?.auth.type ?? null;
  // Shown whether or not the provider is signed in: the same command switches
  // accounts, and hiding it once authenticated left no way to change which
  // account a provider uses from this screen.
  const signInCommand = liveProvider?.auth.signInCommand?.trim() || null;
  // Rendered as a link rather than pasted into the message: a bare URL in
  // prose wraps across three lines on a phone and cannot be tapped.
  const modelAccessUrl = liveProvider?.modelAccess?.url?.trim() || null;
  const modelAccessLinkLabel =
    liveProvider?.modelAccess?.state === "no-plan" ? "View plans" : "Open";
  const isSignedIn = liveProvider?.auth.status === "authenticated";
  const summary = sensitiveAuthLabel ? { ...rawSummary, headline: "Authenticated" } : rawSummary;
  const versionLabel = getProviderVersionLabel(liveProvider?.version);
  const versionAdvisory = getProviderVersionAdvisoryPresentation(liveProvider?.versionAdvisory);
  const runtimeCapabilities = liveProvider?.runtimeCapabilities;
  const capabilityEntries: ReadonlyArray<readonly [string, boolean]> = runtimeCapabilities
    ? [
        ["Turn stop", runtimeCapabilities.taskStop],
        ["Text generation", runtimeCapabilities.textGeneration],
        ["Rollback", runtimeCapabilities.threadRollback],
        ["Fork", runtimeCapabilities.threadFork],
      ]
    : [];
  const supportedCapabilities = capabilityEntries
    .filter(([, supported]) => supported)
    .map(([label]) => label);
  const unsupportedCapabilities = capabilityEntries
    .filter(([, supported]) => !supported)
    .map(([label]) => label);
  const updateOutcome = describeProviderUpdateOutcome(liveProvider?.updateState);
  const updateCommand = versionAdvisory?.updateCommand ?? null;
  const installOffer = getProviderInstallPresentation(liveProvider, { driverInstalled });
  const installOutcome = describeProviderUpdateOutcome(liveProvider?.installState);
  const uninstallPlan = getProviderUninstallPresentation(liveProvider);
  const uninstallOutcome = describeProviderUpdateOutcome(liveProvider?.uninstallState);
  const detailsId = `provider-instance-${instanceId}-details`;
  const usageId = `${detailsId}-usage`;
  // Usage starts folded: the header badge carries the headline number.
  const [usageOpen, setUsageOpen] = useState(false);
  const [removeAccountConfirmOpen, setRemoveAccountConfirmOpen] = useState(false);
  const FallbackIconComponent = driverOption?.icon;
  const displayName =
    instance.displayName?.trim() ||
    liveProvider?.displayName?.trim() ||
    driverOption?.label ||
    String(instance.driver);
  const cliName =
    driverOption?.label || liveProvider?.displayName?.trim() || String(instance.driver);
  const accentColor = normalizeProviderAccentColor(instance.accentColor);
  const { copyToClipboard } = useCopyToClipboard<{ providerName: string }>({
    onCopy: ({ providerName }) => {
      toastManager.add({
        type: "success",
        title: `${providerName} update command copied`,
        description: "Run it in a terminal when you are ready to update.",
      });
    },
    onError: (error, { providerName }) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: `Could not copy ${providerName} update command`,
          description: error.message,
        }),
      );
    },
  });

  // Narrow `instance.driver` for callers that key on the closed
  // `ProviderDriverKind` union (e.g. `normalizeModelSlug`'s alias table). Custom
  // fork drivers pass through as `null` and those callers fall back to
  // verbatim behaviour.
  const driverKind: ProviderDriverKind | null = isProviderDriverKind(instance.driver)
    ? instance.driver
    : null;

  const customModels = readConfigStringArray(instance.config, "customModels");
  // Server-returned models may lag behind settings writes. Treat probe
  // models as the source for built-ins only; custom rows come directly
  // from the current instance config so add/remove reflects immediately.
  const modelsForDisplay = deriveProviderModelsForDisplay({
    liveModels: liveProvider?.models,
    customModels,
  });

  const updateDisplayName = (value: string) => {
    const trimmed = value.trim();
    const { displayName: _omit, ...rest } = instance;
    onUpdate(
      trimmed.length > 0
        ? ({ ...rest, displayName: trimmed } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateEnabled = (value: boolean) => {
    onUpdate({ ...instance, enabled: value });
  };

  const updateAccentColor = (value: string) => {
    const normalized = normalizeProviderAccentColor(value);
    const { accentColor: _omit, ...rest } = instance;
    onUpdate(
      normalized
        ? ({ ...rest, accentColor: normalized } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateConfig = (nextConfig: Record<string, unknown> | undefined) => {
    const { config: _omit, ...rest } = instance;
    onUpdate(
      nextConfig !== undefined
        ? ({ ...rest, config: nextConfig } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateCustomModels = (next: ReadonlyArray<string>) => {
    const nextConfig = nextConfigBlobWithValue(instance.config, "customModels", [...next]);
    const { config: _omit, ...rest } = instance;
    onUpdate({ ...rest, config: nextConfig } as ProviderInstanceConfig);
  };

  const updateEnvironment = (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => {
    const cleaned = environment.filter((variable) => variable.name.trim().length > 0);
    const { environment: _omit, ...rest } = instance;
    onUpdate(
      cleaned.length > 0
        ? ({ ...rest, environment: cleaned } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const titleIconNode = driverKind ? (
    <ProviderInstanceIcon
      driverKind={driverKind}
      displayName={displayName}
      accentColor={accentColor}
      showBadge={Boolean(accentColor)}
      statusDotClassName={statusStyle.dot}
      indicatorBackground="var(--card)"
      className="size-5"
      iconClassName="size-4 text-foreground/80"
      badgeClassName="right-[-0.125rem] bottom-[-0.125rem] h-3 min-w-3 px-0.5 text-[7px]"
    />
  ) : FallbackIconComponent ? (
    <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
      <FallbackIconComponent className="size-4 text-foreground/80" aria-hidden />
      <span
        className={cn(
          "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-card",
          statusStyle.dot,
        )}
        aria-hidden
      />
    </span>
  ) : (
    <span className={cn("size-2 shrink-0 rounded-full", statusStyle.dot)} />
  );

  const titleHeadNode = (
    <>
      {titleIconNode}
      <h3 className="truncate text-sm font-medium tracking-[-0.005em] text-foreground">
        {displayName}
      </h3>
      {String(instanceId) !== String(instance.driver) ? (
        <code className="truncate rounded bg-muted/60 px-1 py-0.5 text-[10px] text-muted-foreground">
          {instanceId}
        </code>
      ) : null}
      {statusKey === "ready" ? (
        <span className="sr-only">{statusLabel}</span>
      ) : (
        <span className="shrink-0 text-[11px] text-muted-foreground">{statusLabel}</span>
      )}
      {driverOption?.badgeLabel ? (
        <Badge variant="warning" size="sm" className="shrink-0">
          {driverOption.badgeLabel}
        </Badge>
      ) : null}
    </>
  );

  const titleTailNode = (
    <>
      {headerAction ? (
        <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center">
          {headerAction}
        </span>
      ) : null}
      {onDelete ? (
        <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  className="size-6 rounded-sm p-0 text-muted-foreground hover:text-destructive"
                  onClick={() => setRemoveAccountConfirmOpen(true)}
                  aria-label={`Remove ${displayName} account`}
                >
                  <Trash2Icon className="size-3" />
                </Button>
              }
            />
            <TooltipPopup side="top">Remove account</TooltipPopup>
          </Tooltip>
        </span>
      ) : null}
    </>
  );

  const authRowNode = (
    <p className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-[13px] leading-[1.45] text-muted-foreground">
      {hasAuthenticatedEmail ? (
        <>
          <span>Authenticated as</span>
          <ProviderAuthEmail email={authEmail} />
          {sensitiveAuthLabel ? (
            <RedactedSensitiveText
              value={sensitiveAuthLabel}
              ariaLabel="Toggle account label visibility"
              revealTooltip="Click to reveal account label"
              hideTooltip="Click to hide account label"
            />
          ) : null}
          {authenticatedDetail ? <span>· {authenticatedDetail}</span> : null}
        </>
      ) : (
        <>
          <span>{summary.headline}</span>
          <ProviderAuthEmail email={authEmail} separator prefix="Email" />
          {sensitiveAuthLabel ? (
            <RedactedSensitiveText
              value={sensitiveAuthLabel}
              ariaLabel="Toggle account label visibility"
              revealTooltip="Click to reveal account label"
              hideTooltip="Click to hide account label"
            />
          ) : null}
        </>
      )}
      {summary.detail ? <span>· {summary.detail}</span> : null}
      {modelAccessUrl ? (
        <a
          href={modelAccessUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-2"
          onClick={(event) => event.stopPropagation()}
        >
          {modelAccessLinkLabel}
          <ExternalLinkIcon className="size-3" />
        </a>
      ) : null}
    </p>
  );

  const versionCodeNode = versionLabel ? (
    <code className="text-xs text-muted-foreground">{versionLabel}</code>
  ) : null;

  return (
    <div
      className={cn("transition-colors", isExpanded ? "bg-muted/15" : "hover:bg-surface-hover/40")}
      data-expanded={isExpanded ? "true" : undefined}
    >
      <div className={ITEM_ROW_CLASSNAME}>
        <div className={ITEM_ROW_INNER_CLASSNAME}>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {titleHeadNode}
              {versionCodeNode}
              {installOffer && onRunInstall ? (
                <Popover>
                  <PopoverTrigger
                    render={
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="h-6 gap-1 rounded-sm px-1.5 text-[11px]"
                        aria-label={`Install ${displayName}`}
                      >
                        {isInstalling ? (
                          <LoaderIcon className="animate-spin" aria-hidden />
                        ) : (
                          <DownloadIcon className="size-3" aria-hidden />
                        )}
                        {isInstalling ? "Installing" : "Install"}
                      </Button>
                    }
                  />
                  <PopoverPopup
                    side="bottom"
                    align="start"
                    className="w-[min(21rem,calc(100vw-1.5rem))] [--popup-width:min(21rem,calc(100vw-1.5rem))]"
                  >
                    <div className="grid min-w-0 gap-3">
                      <div className="grid gap-0.5">
                        <p className="text-[13px] font-semibold leading-tight text-foreground">
                          Install {displayName}
                        </p>
                        <p className="text-xs leading-snug text-muted-foreground">
                          Solla Code runs this on the environment host and enables the provider once
                          installed. The CLI still needs its own sign-in afterwards.
                        </p>
                      </div>
                      {installOutcome ? (
                        <p
                          role={installOutcome.tone === "error" ? "alert" : "status"}
                          className={cn(
                            "rounded-md px-2 py-1.5 text-xs leading-snug",
                            installOutcome.tone === "error"
                              ? "border border-destructive/30 bg-destructive/5 text-destructive"
                              : "bg-muted/60 text-muted-foreground",
                          )}
                        >
                          {installOutcome.text}
                        </p>
                      ) : null}
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        className="w-full"
                        disabled={isInstalling}
                        onClick={onRunInstall}
                      >
                        {isInstalling ? <LoaderIcon className="animate-spin" /> : <DownloadIcon />}
                        {isInstalling ? "Installing" : "Install now"}
                      </Button>
                      {installOffer.installCommand ? (
                        <>
                          <div className="flex items-center gap-2 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                            <span aria-hidden className="h-px flex-1 bg-border" />
                            or, install manually using
                            <span aria-hidden className="h-px flex-1 bg-border" />
                          </div>
                          <div className="flex min-w-0 items-center gap-1 rounded-md border border-border/70 bg-muted/40 py-0.5 pr-0.5 pl-2">
                            <ScrollArea scrollFade className="h-8 min-w-0 flex-1 rounded-none">
                              <code className="flex h-full w-max items-center whitespace-nowrap pr-3 font-mono text-[11px] text-foreground">
                                {installOffer.installCommand}
                              </code>
                            </ScrollArea>
                          </div>
                        </>
                      ) : null}
                    </div>
                  </PopoverPopup>
                </Popover>
              ) : null}
              {versionAdvisory ? (
                <Popover>
                  <PopoverTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        className={cn(
                          "size-6 rounded-sm p-0",
                          versionAdvisory.emphasis === "strong"
                            ? "text-warning hover:text-warning"
                            : "text-primary hover:text-primary",
                        )}
                        aria-label={`${displayName}: update available`}
                      >
                        <ArrowUpCircleIcon className="size-3.5" />
                      </Button>
                    }
                  />
                  <PopoverPopup
                    side="bottom"
                    align="start"
                    className="w-[min(21rem,calc(100vw-1.5rem))] [--popup-width:min(21rem,calc(100vw-1.5rem))]"
                  >
                    <div className="grid min-w-0 gap-3">
                      <div className="grid gap-0.5">
                        <p className="text-[13px] font-semibold leading-tight text-foreground">
                          Update available
                        </p>
                        <p
                          className={cn(
                            "text-xs leading-snug",
                            versionAdvisory.emphasis === "strong"
                              ? "text-warning"
                              : "text-muted-foreground",
                          )}
                        >
                          {versionAdvisory.detail}
                        </p>
                      </div>
                      {updateOutcome ? (
                        <p
                          role={updateOutcome.tone === "error" ? "alert" : "status"}
                          className={cn(
                            "rounded-md px-2 py-1.5 text-xs leading-snug",
                            updateOutcome.tone === "error"
                              ? "border border-destructive/30 bg-destructive/5 text-destructive"
                              : "bg-muted/60 text-muted-foreground",
                          )}
                        >
                          {updateOutcome.text}
                        </p>
                      ) : null}
                      {onRunUpdate ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="default"
                          className="w-full"
                          disabled={isUpdating}
                          onClick={onRunUpdate}
                        >
                          {isUpdating ? <LoaderIcon className="animate-spin" /> : <DownloadIcon />}
                          {isUpdating ? "Updating" : "Update now"}
                        </Button>
                      ) : null}
                      {onRunUpdate && updateCommand ? (
                        <div className="flex items-center gap-2 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                          <span aria-hidden className="h-px flex-1 bg-border" />
                          or, update manually using
                          <span aria-hidden className="h-px flex-1 bg-border" />
                        </div>
                      ) : null}
                      {updateCommand ? (
                        <div className="flex min-w-0 items-center gap-1 rounded-md border border-border/70 bg-muted/40 py-0.5 pr-0.5 pl-2">
                          <ScrollArea scrollFade className="h-8 min-w-0 flex-1 rounded-none">
                            <code className="flex h-full w-max items-center whitespace-nowrap pr-3 font-mono text-[11px] text-foreground">
                              {updateCommand}
                            </code>
                          </ScrollArea>
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  className="size-6 shrink-0 rounded-sm p-0 text-muted-foreground hover:text-foreground"
                                  onClick={() =>
                                    copyToClipboard(updateCommand, {
                                      providerName: displayName,
                                    })
                                  }
                                  aria-label="Copy update command"
                                >
                                  <CopyIcon className="size-3" />
                                </Button>
                              }
                            />
                            <TooltipPopup side="top">Copy command</TooltipPopup>
                          </Tooltip>
                        </div>
                      ) : null}
                    </div>
                  </PopoverPopup>
                </Popover>
              ) : null}
              {titleTailNode}
            </div>
            {authRowNode}
            {updateOutcome?.tone === "error" ? (
              <p role="alert" className="text-[13px] leading-[1.45] text-destructive">
                {updateOutcome.text}
              </p>
            ) : null}
          </div>
          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
            {enabled && usage ? (
              <Button
                size="sm"
                variant="ghost"
                className={cn(
                  "h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground",
                  usageOpen && "bg-surface-hover text-foreground",
                )}
                onClick={() =>
                  setUsageOpen((open) => {
                    // One disclosure at a time: opening usage folds settings.
                    if (!open && isExpanded) onExpandedChange(false);
                    return !open;
                  })
                }
                aria-expanded={usageOpen}
                aria-controls={usageId}
                aria-label={`${usageOpen ? "Hide" : "Show"} ${displayName} usage`}
              >
                {usageBadge ?? "Usage"}
                <ChevronDownIcon
                  className={cn("size-3.5 transition-transform", usageOpen && "rotate-180")}
                />
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => {
                if (!isExpanded) setUsageOpen(false);
                onExpandedChange(!isExpanded);
              }}
              aria-expanded={isExpanded}
              aria-controls={detailsId}
              aria-label={`${isExpanded ? "Hide" : "Show"} ${displayName} settings`}
            >
              Configure
              <ChevronDownIcon
                className={cn("size-3.5 transition-transform", isExpanded && "rotate-180")}
              />
            </Button>
            <Switch
              checked={enabled}
              onCheckedChange={(checked) => updateEnabled(Boolean(checked))}
              aria-label={`Enable ${displayName}`}
            />
          </div>
        </div>
      </div>

      {enabled && usage ? (
        <Collapsible open={usageOpen} onOpenChange={setUsageOpen}>
          <CollapsibleContent>
            <div id={usageId} className="px-3 pb-4 sm:px-4">
              {usage}
            </div>
          </CollapsibleContent>
        </Collapsible>
      ) : null}

      <Collapsible open={isExpanded} onOpenChange={onExpandedChange}>
        <CollapsibleContent>
          <div id={detailsId} className="space-y-5 px-3 pb-4 pt-2 sm:px-4">
            {signInCommand ? (
              <ProviderSettingsSignIn
                command={signInCommand}
                displayName={displayName}
                driver={liveProvider?.driver ?? instance.driver}
                instanceId={instanceId}
                supportsAccountSwitch={liveProvider?.supportsAccountSwitch === true}
                signedIn={isSignedIn}
                provider={liveProvider ?? null}
              />
            ) : null}
            {apiKeyAccounts}
            <div>
              <label htmlFor={`provider-instance-${instanceId}-display-name`} className="block">
                <span className="text-xs font-medium text-foreground">Display name</span>
                <DraftInput
                  id={`provider-instance-${instanceId}-display-name`}
                  className="mt-1.5"
                  value={instance.displayName ?? ""}
                  onCommit={updateDisplayName}
                  placeholder={driverOption?.label ?? "Instance label"}
                  spellCheck={false}
                />
                <span className="mt-1 block text-xs text-muted-foreground">
                  Optional label shown in the provider list.
                </span>
              </label>
            </div>

            <div>
              <ProviderAccentColorPicker
                displayName={displayName}
                value={accentColor}
                onCommit={updateAccentColor}
                commitDelayMs={120}
                description="Used to distinguish this instance in picker rails and model lists."
              />
            </div>

            <div>
              <ProviderEnvironmentSection
                environment={instance.environment ?? []}
                onChange={updateEnvironment}
              />
            </div>

            {driverOption ? (
              <ProviderSettingsForm
                definition={driverOption}
                value={instance.config}
                idPrefix={`provider-instance-${instanceId}`}
                variant="card"
                onChange={updateConfig}
              />
            ) : null}

            {runtimeCapabilities ? (
              <div aria-label="Provider runtime capabilities">
                <div className="text-xs font-medium text-foreground">Capabilities</div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {supportedCapabilities.map((label) => (
                    <Badge key={label} variant="secondary" size="sm">
                      {label}
                    </Badge>
                  ))}
                  <Badge variant="outline" size="sm">
                    {runtimeCapabilities.modelSwitchRequiresNewThread
                      ? "Model switch starts a new thread"
                      : "Model switch stays in the session"}
                  </Badge>
                </div>
                {unsupportedCapabilities.length > 0 ? (
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    Not supported: {unsupportedCapabilities.join(", ")}
                  </p>
                ) : null}
              </div>
            ) : null}

            {driverOption !== undefined ? (
              <ProviderModelsSection
                instanceId={instanceId}
                driverKind={driverKind}
                models={modelsForDisplay}
                customModels={customModels}
                hiddenModels={hiddenModels}
                favoriteModels={favoriteModels}
                modelOrder={modelOrder}
                onChange={updateCustomModels}
                onHiddenModelsChange={onHiddenModelsChange}
                onFavoriteModelsChange={onFavoriteModelsChange}
                onModelOrderChange={onModelOrderChange}
                allowCustomModels={String(instance.driver) !== "mcpBridge"}
              />
            ) : (
              <div>
                <p className="text-xs text-muted-foreground">
                  This instance uses a driver (
                  <code className="text-foreground">{String(instance.driver)}</code>) that is not
                  shipped with the current build. Configuration values are preserved but cannot be
                  edited from this surface.
                </p>
              </div>
            )}

            {onDelete ? (
              <div>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-foreground">Remove account</div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Removes {displayName} from Solla Code. The {cliName} CLI and your other{" "}
                      {cliName} accounts are kept.
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="shrink-0"
                    onClick={() => setRemoveAccountConfirmOpen(true)}
                  >
                    Remove account…
                  </Button>
                </div>
              </div>
            ) : null}

            {uninstallPlan && onRunUninstall ? (
              <ProviderUninstallSection
                displayName={displayName}
                cliName={cliName}
                sharedAccountCount={sharedAccountCount}
                hostLabel={hostLabel ?? null}
                plan={uninstallPlan}
                outcome={uninstallOutcome}
                isUninstalling={isUninstalling}
                onRunUninstall={onRunUninstall}
              />
            ) : null}
          </div>
        </CollapsibleContent>
      </Collapsible>

      {onDelete ? (
        <AlertDialog open={removeAccountConfirmOpen} onOpenChange={setRemoveAccountConfirmOpen}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>Remove {displayName}?</AlertDialogTitle>
              <AlertDialogDescription>
                This removes the {displayName} account from Solla Code settings. The {cliName} CLI
                on {hostLabel ?? "this computer"} and your other {cliName} accounts are kept.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
              <Button
                variant="destructive"
                onClick={() => {
                  setRemoveAccountConfirmOpen(false);
                  onDelete();
                }}
              >
                Remove account
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </div>
  );
}
