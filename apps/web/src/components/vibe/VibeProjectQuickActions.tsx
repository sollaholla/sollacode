import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { VibeBoardDisplayStatus } from "@t3tools/client-runtime/state/vibe-board-status";
import type { EnvironmentId, ProjectId, VibeBoardUpdateInput } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  AlarmClockIcon,
  KanbanSquareIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, type ComponentProps } from "react";

import { useEnvironment } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { vibeEnvironment } from "../../state/vibe";
import { useVibeNavigationStore } from "../../vibeStore";
import { snoozeWakeDescription, type SnoozePreset } from "../Sidebar.snooze";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
} from "../ui/menu";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { usePendingActionGuard } from "./usePendingActionGuard";
import type { VibeBoardAction } from "./vibeBoardAction";
import { vibeProjectKey } from "./vibeProjectSnooze";

/** The parts of a dashboard entry its quick actions need. */
export interface VibeQuickActionProject {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly project: { readonly id: ProjectId; readonly name: string };
  /** `null` until the environment's Vibe overview has loaded. */
  readonly displayStatus: Pick<VibeBoardDisplayStatus, "isSchedulerEnabled"> | null;
}

const keyOf = (entry: VibeQuickActionProject) =>
  vibeProjectKey(entry.environmentId, entry.project.id);

/** Opens a project's board, optionally straight into one of its panels. */
export function useOpenVibeBoard() {
  const navigate = useNavigate();
  const setLastBoard = useVibeNavigationStore((state) => state.setLastBoard);
  return useCallback(
    (environmentId: EnvironmentId, projectId: ProjectId, action?: VibeBoardAction) => {
      setLastBoard({ environmentId, projectId });
      void navigate({
        to: "/vibe/$environmentId/$projectId",
        params: { environmentId, projectId },
        ...(action ? { search: { action } } : {}),
      });
    },
    [navigate, setLastBoard],
  );
}

/**
 * Board changes the dashboard makes without opening the board. Failures show a
 * toast. `onMove` runs before a snooze or wake is sent, and again with `null` if
 * it did not save, so the page can keep keyboard focus with the card.
 */
export function useVibeProjectQuickActions(
  onMove: (move: { readonly key: string; readonly to: "snoozed" | "active" } | null) => void,
) {
  const updateBoard = useAtomCommand(vibeEnvironment.updateBoard, { reportFailure: false });
  const { isPending, run } = usePendingActionGuard();

  const save = useCallback(
    async (
      { environmentId, project }: VibeQuickActionProject,
      change: Pick<VibeBoardUpdateInput, "status" | "snoozedUntil">,
      failureTitle: string,
    ) => {
      const result = await updateBoard({
        environmentId,
        input: { projectId: project.id, ...change },
      });
      if (result._tag === "Success") return true;
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: failureTitle,
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
      return false;
    },
    [updateBoard],
  );

  /** Sends the wanted status, not a toggle: a repeat must never undo a pause. */
  const setStatus = useCallback(
    (entry: VibeQuickActionProject, status: "running" | "paused") => {
      const verb = status === "paused" ? "pause" : "resume";
      void run(`status:${keyOf(entry)}`, () =>
        save(entry, { status }, `Could not ${verb} ${entry.project.name}`),
      );
    },
    [run, save],
  );

  const wake = useCallback(
    (entry: VibeQuickActionProject) => {
      void run(`snooze:${keyOf(entry)}`, async () => {
        onMove({ key: keyOf(entry), to: "active" });
        const saved = await save(
          entry,
          { snoozedUntil: null },
          `Could not unsnooze ${entry.project.name}`,
        );
        if (!saved) onMove(null);
      });
    },
    [onMove, run, save],
  );

  const snooze = useCallback(
    (entry: VibeQuickActionProject, snoozedUntil: string) => {
      void run(`snooze:${keyOf(entry)}`, async () => {
        onMove({ key: keyOf(entry), to: "snoozed" });
        const saved = await save(entry, { snoozedUntil }, `Could not snooze ${entry.project.name}`);
        if (!saved) {
          onMove(null);
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: `Snoozed until ${snoozeWakeDescription(snoozedUntil, new Date())}`,
            description: entry.project.name,
            timeout: 5_000,
            actionProps: { children: "Undo", onClick: () => wake(entry) },
          }),
        );
      });
    },
    [onMove, run, save, wake],
  );

  return {
    setStatus,
    snooze,
    wake,
    isChangingStatus: (entry: VibeQuickActionProject) => isPending(`status:${keyOf(entry)}`),
    isChangingSnooze: (entry: VibeQuickActionProject) => isPending(`snooze:${keyOf(entry)}`),
  };
}

export type VibeProjectQuickActions = ReturnType<typeof useVibeProjectQuickActions>;

/** Why board changes cannot reach this project's computer right now, or `null` when they can. */
export function useVibeProjectUnavailable(entry: VibeQuickActionProject | null): string | null {
  const phase = useEnvironment(entry?.environmentId ?? null)?.connection.phase;
  if (entry === null) return null;
  if (phase !== "connected") return `${entry.environmentLabel} is not connected`;
  return entry.displayStatus === null ? "Loading this board" : null;
}

/** Where a quick-actions menu opened, and what to focus again when it closes. */
export interface VibeProjectMenuRequest {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** The finger or mouse position, or the card's menu button. */
  readonly anchor: { readonly x: number; readonly y: number } | HTMLElement;
  readonly opener: HTMLElement;
}

/**
 * The dashboard's one quick-actions menu. It lives outside the cards: portal
 * events bubble through React parents, so inside a card its presses would reach
 * that card, and it would unmount with a card that a snooze moves away.
 */
export function VibeProjectQuickActionsMenu({
  open,
  request,
  entry,
  snoozed,
  presets,
  actions,
  finalFocus,
  onOpenSettings,
  onClose,
}: {
  readonly open: boolean;
  readonly request: VibeProjectMenuRequest | null;
  /** The live entry the menu is for, so its labels follow the board. */
  readonly entry: VibeQuickActionProject | null;
  readonly snoozed: boolean;
  /** Snooze choices, or `null` when the project's computer cannot store a snooze. */
  readonly presets: ReadonlyArray<SnoozePreset> | null;
  readonly actions: VibeProjectQuickActions;
  readonly finalFocus: ComponentProps<typeof MenuPopup>["finalFocus"];
  readonly onOpenSettings: () => void;
  readonly onClose: () => void;
}) {
  const openBoard = useOpenVibeBoard();
  const unavailable = useVibeProjectUnavailable(entry);

  // Lifting the finger that held the card open sends a late mousedown and click,
  // however long it rested. Only a press that starts after opening may dismiss.
  const pressedSinceOpenRef = useRef(false);
  useEffect(() => {
    if (!open) return;
    pressedSinceOpenRef.current = false;
    const onPointerDown = () => {
      pressedSinceOpenRef.current = true;
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [open, request]);

  if (request === null || entry === null) return null;
  const { environmentId, project } = entry;
  const { anchor } = request;
  const atPoint = !(anchor instanceof HTMLElement);
  const running = entry.displayStatus?.isSchedulerEnabled ?? true;
  const go = (action?: VibeBoardAction) => openBoard(environmentId, project.id, action);

  return (
    // React events from the popup and its backdrop bubble here. Without this, a
    // second right-click or Android's own long-press menu would open on top.
    <div className="contents" onContextMenu={(event) => event.preventDefault()}>
      <Menu
        open={open}
        onOpenChange={(nextOpen, details) => {
          if (nextOpen) return;
          if (details.reason === "outside-press" && !pressedSinceOpenRef.current) {
            details.cancel();
            return;
          }
          onClose();
        }}
      >
        <MenuPopup
          align={atPoint ? "start" : "end"}
          anchor={
            atPoint
              ? { getBoundingClientRect: () => new DOMRect(anchor.x, anchor.y, 0, 0) }
              : anchor
          }
          aria-label={`Quick actions for ${project.name}`}
          className="w-60"
          data-testid="vibe-project-quick-actions"
          finalFocus={finalFocus}
        >
          <MenuItem onClick={() => go()}>
            <KanbanSquareIcon aria-hidden="true" />
            Open board
          </MenuItem>
          <MenuItem onClick={() => go("new-request")}>
            <PlusIcon aria-hidden="true" />
            New request
          </MenuItem>
          <MenuItem onClick={onOpenSettings}>
            <SlidersHorizontalIcon aria-hidden="true" />
            Project settings
          </MenuItem>
          <MenuSeparator />
          <MenuGroup>
            {unavailable === null ? null : (
              <MenuGroupLabel className="wrap-anywhere">{unavailable}</MenuGroupLabel>
            )}
            <MenuItem
              disabled={unavailable !== null || actions.isChangingStatus(entry)}
              onClick={() => actions.setStatus(entry, running ? "paused" : "running")}
            >
              {running ? <PauseIcon aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}
              {running ? "Pause" : "Resume"}
            </MenuItem>
            {snoozed ? (
              <MenuItem
                disabled={unavailable !== null || actions.isChangingSnooze(entry)}
                onClick={() => actions.wake(entry)}
              >
                <AlarmClockIcon aria-hidden="true" />
                Unsnooze
              </MenuItem>
            ) : null}
          </MenuGroup>
          {!snoozed && presets !== null ? (
            <>
              <MenuSeparator />
              <MenuGroup>
                <MenuGroupLabel>Snooze</MenuGroupLabel>
                {presets.map((preset) => (
                  <MenuItem
                    key={preset.id}
                    disabled={unavailable !== null || actions.isChangingSnooze(entry)}
                    onClick={() => actions.snooze(entry, preset.snoozedUntil)}
                  >
                    {preset.label}
                    <MenuShortcut className="tracking-normal">{preset.whenLabel}</MenuShortcut>
                  </MenuItem>
                ))}
              </MenuGroup>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
    </div>
  );
}
