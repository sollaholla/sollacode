import type { DesktopPreviewColorScheme } from "@t3tools/contracts";
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  ExternalLink,
  MonitorSmartphone,
  Moon,
  MousePointerClick,
  PictureInPicture2,
  RotateCw,
  Sun,
  SunMoon,
  Terminal,
  Video,
  Wrench,
} from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { isPublicWebPreviewUrl } from "@t3tools/shared/preview";

const COLOR_SCHEME_LABELS: Record<DesktopPreviewColorScheme, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

function withShortcutHint(label: string, shortcut?: string | null): string {
  return shortcut ? `${label} (${shortcut})` : label;
}

interface Props {
  url: string;
  displayUrl?: string | undefined;
  loading: boolean;
  loadProgress: number;
  canGoBack: boolean;
  canGoForward: boolean;
  refreshDisabled: boolean;
  inputDisabled?: boolean | undefined;
  /** Bumping this value re-focuses and selects the URL input. */
  focusUrlNonce?: number | undefined;
  onBack: () => void;
  onForward: () => void;
  onRefresh: () => void;
  onSubmit: (url: string) => void;
  /** When provided, renders an "Open in browser" affordance to the right. */
  onOpenInBrowser?: (() => void) | undefined;
  onCapture?: ((record: boolean) => void) | undefined;
  onRecord?: (() => void) | undefined;
  captureDisabled?: boolean | undefined;
  recording?: boolean | undefined;
  onPictureInPicture?: (() => void) | undefined;
  pictureInPicture?: boolean | undefined;
  pictureInPictureDisabled?: boolean | undefined;
  /**
   * When provided, renders an annotation-mode toggle button to the right of
   * the URL input. Pressed while annotation mode is active (button shows in `pressed`
   * state). Disabled in `pickDisabled` mode.
   */
  onPickElement?: (() => void) | undefined;
  pickActive?: boolean | undefined;
  pickDisabled?: boolean | undefined;
  /** Optional reason string surfaced in the disabled tooltip. */
  pickDisabledReason?: string | undefined;
  pickShortcutLabel?: string | null | undefined;
  /** Promoted responsive viewport / device toolbar toggle. */
  onToggleDeviceToolbar?: (() => void) | undefined;
  deviceToolbarActive?: boolean | undefined;
  deviceToolbarDisabled?: boolean | undefined;
  deviceToolbarShortcutLabel?: string | null | undefined;
  /** Promoted guest `prefers-color-scheme` cycle control. */
  colorScheme?: DesktopPreviewColorScheme | undefined;
  onCycleColorScheme?: (() => void) | undefined;
  colorSchemeDisabled?: boolean | undefined;
  /** Promoted in-app console & network diagnostics drawer toggle. */
  onToggleDiagnostics?: (() => void) | undefined;
  diagnosticsOpen?: boolean | undefined;
  diagnosticsErrorCount?: number | undefined;
  diagnosticsDisabled?: boolean | undefined;
  diagnosticsShortcutLabel?: string | null | undefined;
  /** Promoted DevTools toggle button. */
  onToggleDevTools?: (() => void) | undefined;
  devToolsOpen?: boolean | undefined;
  devToolsDisabled?: boolean | undefined;
  devToolsShortcutLabel?: string | null | undefined;
  /**
   * Trailing slot rendered after the URL input. Used by the preview view
   * to mount the three-dot menu (hard reload, devtools, zoom, clear data).
   */
  trailingActions?: ReactNode;
}

const NOOP = () => {};

export function PreviewChromeRow({
  url,
  displayUrl,
  loading,
  loadProgress,
  canGoBack,
  canGoForward,
  refreshDisabled,
  inputDisabled,
  focusUrlNonce,
  onBack,
  onForward,
  onRefresh,
  onSubmit,
  onOpenInBrowser,
  onCapture,
  onRecord,
  captureDisabled,
  recording,
  onPictureInPicture,
  pictureInPicture,
  pictureInPictureDisabled,
  onPickElement,
  pickActive,
  pickDisabled,
  pickDisabledReason,
  pickShortcutLabel,
  onToggleDeviceToolbar,
  deviceToolbarActive,
  deviceToolbarDisabled,
  deviceToolbarShortcutLabel,
  colorScheme = "system",
  onCycleColorScheme,
  colorSchemeDisabled,
  onToggleDiagnostics,
  diagnosticsOpen,
  diagnosticsErrorCount = 0,
  diagnosticsDisabled,
  diagnosticsShortcutLabel,
  onToggleDevTools,
  devToolsOpen,
  devToolsDisabled,
  devToolsShortcutLabel,
  trailingActions,
}: Props) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [draft, setDraft] = useState(url);
  const [inputFocused, setInputFocused] = useState(false);
  const showOpenInBrowser = Boolean(onOpenInBrowser) && isPublicWebPreviewUrl(url) && !inputFocused;

  useEffect(() => {
    if (focusUrlNonce == null) return;
    const node = inputRef.current;
    if (!node) return;
    node.focus();
  }, [focusUrlNonce]);

  const submit = (event?: FormEvent | KeyboardEvent) => {
    event?.preventDefault();
    const next = draft.trim();
    if (next.length === 0) return;
    onSubmit(next);
    inputRef.current?.blur();
  };

  return (
    <div className="relative @container/preview-chrome">
      <form
        onSubmit={submit}
        className="surface-subheader gap-1 max-md:gap-1 pointer-coarse:gap-1 px-2"
        data-surface-subheader
      >
        <div
          className="flex shrink-0 items-center gap-0.5 max-md:gap-0.5 pointer-coarse:gap-0.5"
          role="group"
          aria-label="Navigation"
        >
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="max-md:size-11 pointer-coarse:size-11"
                  onClick={canGoBack ? onBack : NOOP}
                  disabled={!canGoBack}
                  aria-label="Back"
                  type="button"
                />
              }
            >
              <ArrowLeft />
            </TooltipTrigger>
            <TooltipPopup>Back</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="max-md:size-11 pointer-coarse:size-11"
                  onClick={canGoForward ? onForward : NOOP}
                  disabled={!canGoForward}
                  aria-label="Forward"
                  type="button"
                />
              }
            >
              <ArrowRight />
            </TooltipTrigger>
            <TooltipPopup>Forward</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="max-md:size-11 pointer-coarse:size-11"
                  onClick={refreshDisabled ? NOOP : onRefresh}
                  disabled={refreshDisabled}
                  aria-label={loading ? "Stop" : "Refresh"}
                  type="button"
                />
              }
            >
              <RotateCw className={cn(loading && "animate-spin")} />
            </TooltipTrigger>
            <TooltipPopup>{loading ? "Loading…" : "Refresh"}</TooltipPopup>
          </Tooltip>
        </div>

        <InputGroup
          variant="ghost"
          className="group/address h-11 min-w-24 flex-1 rounded-md sm:h-7 pointer-coarse:h-11"
        >
          <Tooltip>
            <TooltipTrigger
              render={
                <InputGroupInput
                  ref={inputRef}
                  value={inputFocused ? draft : (displayUrl ?? url)}
                  className="min-w-0 truncate"
                  onChange={(event) => setDraft(event.target.value)}
                  onFocus={() => {
                    setDraft(url);
                    setInputFocused(true);
                    queueMicrotask(() => inputRef.current?.select());
                  }}
                  onBlur={() => {
                    setInputFocused(false);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") submit(event);
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setDraft(url);
                      inputRef.current?.blur();
                    }
                  }}
                  aria-label="Browser address or search"
                  placeholder="Search or enter URL"
                  spellCheck={false}
                  disabled={inputDisabled}
                  data-preview-url-input
                  size="sm"
                />
              }
            />
            {!inputFocused && displayUrl ? <TooltipPopup>{url}</TooltipPopup> : null}
          </Tooltip>
          {showOpenInBrowser ? (
            <InputGroupAddon align="inline-end" className="shrink-0">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="max-md:size-11 pointer-coarse:size-11"
                      onClick={onOpenInBrowser}
                      aria-label="Open in system browser"
                      type="button"
                    />
                  }
                >
                  <ExternalLink />
                </TooltipTrigger>
                <TooltipPopup>Open in system browser</TooltipPopup>
              </Tooltip>
            </InputGroupAddon>
          ) : null}
        </InputGroup>

        <div
          className="flex shrink-0 items-center gap-0.5 max-md:gap-0.5 pointer-coarse:gap-0.5"
          role="group"
          aria-label="Developer tools"
        >
          {onPickElement ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant={pickActive ? "secondary" : "ghost"}
                    size="icon-xs"
                    className="max-md:size-11 pointer-coarse:size-11"
                    onClick={onPickElement}
                    disabled={pickDisabled}
                    aria-label={pickActive ? "Cancel annotation" : "Annotate preview"}
                    aria-pressed={pickActive ? "true" : "false"}
                    type="button"
                  />
                }
              >
                <MousePointerClick className={cn(pickActive && "text-primary")} />
              </TooltipTrigger>
              <TooltipPopup>
                {pickDisabled && pickDisabledReason
                  ? pickDisabledReason
                  : pickActive
                    ? "Cancel annotation (Esc)"
                    : withShortcutHint(
                        "Inspect & annotate elements, regions, and drawings",
                        pickShortcutLabel,
                      )}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {onToggleDeviceToolbar ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant={deviceToolbarActive ? "secondary" : "ghost"}
                    size="icon-xs"
                    onClick={onToggleDeviceToolbar}
                    disabled={deviceToolbarDisabled}
                    aria-label={deviceToolbarActive ? "Hide device toolbar" : "Show device toolbar"}
                    aria-pressed={deviceToolbarActive ? "true" : "false"}
                    type="button"
                    className="hidden @[430px]/preview-chrome:inline-flex"
                  />
                }
              >
                <MonitorSmartphone className={cn(deviceToolbarActive && "text-primary")} />
              </TooltipTrigger>
              <TooltipPopup>
                {withShortcutHint(
                  deviceToolbarActive
                    ? "Hide responsive viewport bar"
                    : "Responsive viewport & device presets",
                  deviceToolbarShortcutLabel,
                )}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {onCycleColorScheme ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant={colorScheme !== "system" ? "secondary" : "ghost"}
                    size="icon-xs"
                    onClick={onCycleColorScheme}
                    disabled={colorSchemeDisabled}
                    aria-label={`Color scheme: ${COLOR_SCHEME_LABELS[colorScheme]}`}
                    type="button"
                    className="hidden @[500px]/preview-chrome:inline-flex"
                  />
                }
              >
                {colorScheme === "light" ? (
                  <Sun className="text-amber-700 dark:text-amber-400" />
                ) : colorScheme === "dark" ? (
                  <Moon className="text-primary" />
                ) : (
                  <SunMoon />
                )}
              </TooltipTrigger>
              <TooltipPopup>
                Appearance: {COLOR_SCHEME_LABELS[colorScheme]} (click to cycle)
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {onToggleDiagnostics ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant={diagnosticsOpen ? "secondary" : "ghost"}
                    size="icon-xs"
                    onClick={onToggleDiagnostics}
                    disabled={diagnosticsDisabled}
                    aria-label={
                      diagnosticsErrorCount > 0
                        ? `${diagnosticsOpen ? "Hide" : "Show"} console and network (${diagnosticsErrorCount} ${diagnosticsErrorCount === 1 ? "error" : "errors"})`
                        : diagnosticsOpen
                          ? "Hide console and network"
                          : "Show console and network"
                    }
                    aria-pressed={diagnosticsOpen ? "true" : "false"}
                    type="button"
                    className="relative max-md:size-11 pointer-coarse:size-11"
                  />
                }
              >
                <Terminal className={cn(diagnosticsOpen && "text-primary")} />
                {diagnosticsErrorCount > 0 ? (
                  // A small dot, like the recording one: the count is in the
                  // tooltip and the label. A numbered badge covered the icon.
                  <span
                    data-preview-diagnostics-badge
                    className="pointer-events-none absolute right-0.5 top-0.5 size-1.5 rounded-full bg-destructive"
                  />
                ) : null}
              </TooltipTrigger>
              <TooltipPopup>
                {withShortcutHint(
                  `${diagnosticsOpen ? "Hide console & network drawer" : "Console & network drawer"}${
                    diagnosticsErrorCount > 0
                      ? ` · ${diagnosticsErrorCount > 99 ? "99+" : diagnosticsErrorCount} ${diagnosticsErrorCount === 1 ? "error" : "errors"}`
                      : ""
                  }`,
                  diagnosticsShortcutLabel,
                )}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {onToggleDevTools ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant={devToolsOpen ? "secondary" : "ghost"}
                    size="icon-xs"
                    onClick={onToggleDevTools}
                    disabled={devToolsDisabled}
                    aria-label={devToolsOpen ? "Close DevTools" : "Open DevTools"}
                    aria-pressed={devToolsOpen ? "true" : "false"}
                    type="button"
                    className="hidden @[500px]/preview-chrome:inline-flex"
                  />
                }
              >
                <Wrench className={cn(devToolsOpen && "text-primary")} />
              </TooltipTrigger>
              <TooltipPopup>
                {withShortcutHint(
                  devToolsOpen ? "Close DevTools" : "Open DevTools",
                  devToolsShortcutLabel,
                )}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {onCapture ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant={!onRecord && recording ? "secondary" : "ghost"}
                    size="icon-xs"
                    onClick={(event) => onCapture(onRecord ? false : event.shiftKey)}
                    aria-label={!onRecord && recording ? "Stop recording" : "Capture screenshot"}
                    type="button"
                    className="relative hidden @[430px]/preview-chrome:inline-flex max-md:size-11 pointer-coarse:size-11"
                    disabled={captureDisabled}
                  />
                }
              >
                <Camera className={cn(!onRecord && recording && "text-destructive")} />
                {!onRecord && recording ? (
                  <span className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-destructive" />
                ) : null}
              </TooltipTrigger>
              <TooltipPopup>
                {onRecord
                  ? "Capture screenshot"
                  : recording
                    ? "Stop recording"
                    : "Screenshot · Shift-click to record"}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {onRecord ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant={recording ? "secondary" : "ghost"}
                    size="icon-xs"
                    onClick={onRecord}
                    aria-label={recording ? "Stop recording" : "Record preview"}
                    aria-pressed={recording ? "true" : "false"}
                    type="button"
                    className={cn(
                      "relative max-md:size-11 pointer-coarse:size-11",
                      !recording && "hidden @[430px]/preview-chrome:inline-flex",
                    )}
                    disabled={captureDisabled}
                  />
                }
              >
                <Video className={cn(recording && "text-destructive")} />
                {recording ? (
                  <span
                    data-preview-recording-dot
                    className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-destructive"
                  />
                ) : null}
              </TooltipTrigger>
              <TooltipPopup>{recording ? "Stop recording" : "Record video"}</TooltipPopup>
            </Tooltip>
          ) : null}
          {onPictureInPicture ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant={pictureInPicture ? "secondary" : "ghost"}
                    size="icon-xs"
                    onClick={onPictureInPicture}
                    aria-label={
                      pictureInPicture ? "Close floating preview" : "Float preview over chat"
                    }
                    aria-pressed={pictureInPicture ? "true" : "false"}
                    type="button"
                    className={cn(
                      !pictureInPicture && "hidden @[430px]/preview-chrome:inline-flex",
                    )}
                    disabled={pictureInPictureDisabled}
                  />
                }
              >
                <PictureInPicture2 className={cn(pictureInPicture && "text-primary")} />
              </TooltipTrigger>
              <TooltipPopup>
                {pictureInPicture ? "Close floating preview" : "Float preview over chat"}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {trailingActions}
        </div>
      </form>
      {loadProgress > 0 ? (
        <div
          aria-hidden
          className="pointer-events-none absolute bottom-0 left-0 z-10 h-0.5 rounded-r-full bg-primary transition-all duration-150 ease-out"
          style={{
            width: `${loadProgress}%`,
            boxShadow: "0 0 6px 1px var(--color-ring)",
          }}
        />
      ) : null}
    </div>
  );
}
