import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  SIDEBAR_INBOX_GROUP_LABELS,
  SIDEBAR_INBOX_GROUP_ORDER,
  type SidebarInboxGroup,
  type SidebarThreadViewMode,
} from "@t3tools/client-runtime/state/sidebar-inbox-grouping";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import type { ProviderDescriptorLike } from "@t3tools/shared/providerDriver";
import { PlusIcon } from "lucide-react";

import { isAutoResumePendingWork } from "../../../agentMode";
import type { RowPressActivationEvent } from "../../../hooks/useScrollResilientRowPress";
import type { ProviderInstanceEntry } from "../../../providerInstances";
import { sideChatParentActivityKey, type WorkingSideChatActivity } from "../../../sideChat";
import type { SidebarProjectSnapshot } from "../../../sidebarProjectGrouping";
import type { SidebarEnvironmentServerMeta } from "../../../state/server";
import { cn } from "~/lib/utils";
import { snoozeWakeLabel, type SnoozePreset } from "../../Sidebar.snooze";
import { TooltipProvider } from "../../ui/tooltip";
import { SidebarV2DropdownSection, SidebarV2ScrollPane } from "../SidebarV2DropdownSection";
import { SidebarV2Row } from "./SidebarV2Row";
import { SETTLED_TAIL_PAGE_COUNT } from "./useSidebarV2ThreadPartition";

export interface SidebarV2ThreadsListProps {
  readonly useFullSidebarScroll: boolean;
  readonly sidebarV2ViewMode: SidebarThreadViewMode;
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly groupedActiveThreads: Readonly<Record<SidebarInboxGroup, EnvironmentThreadShell[]>>;
  readonly visibleGroupedThreads: Readonly<Record<SidebarInboxGroup, EnvironmentThreadShell[]>>;
  readonly sidebarV2GroupExpanded: Readonly<Record<SidebarInboxGroup, boolean>>;
  readonly setSidebarV2GroupExpanded: (group: SidebarInboxGroup, expanded: boolean) => void;
  readonly snoozedThreads: readonly EnvironmentThreadShell[];
  readonly snoozedShelfExpanded: boolean;
  readonly toggleSnoozedShelf: () => void;
  readonly visibleSnoozedThreads: readonly EnvironmentThreadShell[];
  readonly settledThreads: readonly EnvironmentThreadShell[];
  readonly settledShelfExpanded: boolean;
  readonly toggleSettledShelf: () => void;
  readonly visibleSettledThreads: readonly EnvironmentThreadShell[];
  readonly renderedSettledThreads: readonly EnvironmentThreadShell[];
  readonly hiddenSettledCount: number;
  readonly showMoreSettled: () => void;
  readonly clearingSettled: boolean;
  readonly clearSettledThreads: () => void;
  readonly snoozeNow: string;
  readonly totalThreadCount: number;
  readonly hasProjects: boolean;
  readonly scopedProjectGroup: SidebarProjectSnapshot | null;
  readonly openAddProjectCommandPalette: () => void;
  readonly attachListAutoAnimateRef: (node: HTMLUListElement | null) => void;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, SidebarEnvironmentServerMeta>;
  readonly routeThreadKey: string | null;
  readonly showJumpHints: boolean;
  readonly jumpLabelByKey: ReadonlyMap<string, string>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly projectCwdByKey: ReadonlyMap<string, string>;
  readonly projectDisplayNameByKey: ReadonlyMap<string, string>;
  readonly providerEntryByEnvironmentId: ReadonlyMap<
    EnvironmentId,
    Map<string, ProviderInstanceEntry>
  >;
  readonly fallbackProviderEntryByInstanceId: ReadonlyMap<string, ProviderInstanceEntry>;
  readonly allProviderDescriptors: readonly ProviderDescriptorLike[];
  readonly renamingThreadKey: string | null;
  readonly renamingTitle: string;
  readonly onRenameTitleChange: (title: string) => void;
  readonly onThreadClick: (event: RowPressActivationEvent, threadRef: ScopedThreadRef) => void;
  readonly onThreadActivate: (threadRef: ScopedThreadRef) => void;
  readonly onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onCommitRename: (
    threadRef: ScopedThreadRef,
    title: string,
    originalTitle: string,
  ) => void;
  readonly onCancelRename: () => void;
  readonly onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    hasCompletedCheckmark: boolean,
  ) => void;
  readonly onSettle: (threadRef: ScopedThreadRef) => void;
  readonly onUnsettle: (threadRef: ScopedThreadRef) => void;
  readonly onSnooze: (threadRef: ScopedThreadRef, preset: SnoozePreset) => void;
  readonly onUnsnooze: (threadRef: ScopedThreadRef) => void;
  readonly onChangeRequestState: (
    threadKey: string,
    state: "open" | "closed" | "merged" | null,
  ) => void;
  readonly onTerminalWorkingChange: (threadKey: string, working: boolean) => void;
  readonly workingSideChatsByParent: ReadonlyMap<string, WorkingSideChatActivity>;
  readonly startupResumePendingByThreadKey: Readonly<Record<string, string>>;
}

export function SidebarV2ThreadsList(props: SidebarV2ThreadsListProps) {
  const {
    activeThreads,
    allProviderDescriptors,
    attachListAutoAnimateRef,
    clearSettledThreads,
    clearingSettled,
    environmentLabelById,
    fallbackProviderEntryByInstanceId,
    groupedActiveThreads,
    hasProjects,
    hiddenSettledCount,
    jumpLabelByKey,
    onCancelRename,
    onChangeRequestState,
    onCommitRename,
    onContextMenu,
    onRenameTitleChange,
    onSettle,
    onSnooze,
    onStartRename,
    onTerminalWorkingChange,
    onThreadActivate,
    onThreadClick,
    onUnsettle,
    onUnsnooze,
    openAddProjectCommandPalette,
    primaryEnvironmentId,
    projectCwdByKey,
    projectDisplayNameByKey,
    providerEntryByEnvironmentId,
    renderedSettledThreads,
    renamingThreadKey,
    renamingTitle,
    routeThreadKey,
    scopedProjectGroup,
    serverConfigs,
    setSidebarV2GroupExpanded,
    settledShelfExpanded,
    settledThreads,
    showJumpHints,
    showMoreSettled,
    sidebarV2GroupExpanded,
    sidebarV2ViewMode,
    snoozeNow,
    snoozedShelfExpanded,
    snoozedThreads,
    startupResumePendingByThreadKey,
    toggleSettledShelf,
    toggleSnoozedShelf,
    totalThreadCount,
    useFullSidebarScroll,
    visibleGroupedThreads,
    visibleSettledThreads,
    visibleSnoozedThreads,
    workingSideChatsByParent,
  } = props;

  const renderThreadRow = (
    thread: EnvironmentThreadShell,
    section: "active" | "snoozed" | "settled",
  ) => {
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    // Settled and snoozed are the ONLY things that collapse a
    // row: every other thread is a full card. Density comes
    // from users (or the auto rules) actually parking work,
    // not from the sidebar second-guessing what still matters.
    const isCard = section === "active";
    const rowVariant = isCard ? "card" : "slim";
    return (
      <SidebarV2Row
        // Keyed per variant on purpose: when a thread settles,
        // the card fades out in place and the slim row fades
        // in at its settled position instead of one element
        // FLIP-sliding through every row in between (rows here
        // are translucent, so a crossing row reads as text
        // painted over text).
        key={`${threadKey}:${rowVariant}`}
        thread={thread}
        variant={rowVariant}
        // Snoozed rows wake; settled rows un-settle (explicit
        // settles clear the override, auto-settled rows get
        // pinned active); cards settle.
        variantAction={
          section === "snoozed" ? "unsnooze" : section === "settled" ? "unsettle" : "settle"
        }
        settlementSupported={
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSettlement ===
          true
        }
        snoozeSupported={
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSnooze === true
        }
        sharedBackendMode={serverConfigs.get(thread.environmentId)?.chatMode === "shared-backend"}
        snoozeWakeLabelText={
          section === "snoozed" && thread.snoozedUntil != null
            ? snoozeWakeLabel(thread.snoozedUntil, new Date())
            : null
        }
        // All sections: a woken thread can classify straight
        // into the settled tail (PR merged while snoozed), and
        // the wake signal must survive the trip. Still-snoozed
        // rows resolve to null on their own.
        wokeAt={threadWokeAt(thread, { now: snoozeNow })}
        isActive={routeThreadKey === threadKey}
        jumpLabel={showJumpHints ? (jumpLabelByKey.get(threadKey) ?? null) : null}
        currentEnvironmentId={primaryEnvironmentId}
        environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
        projectCwd={projectCwdByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null}
        projectTitle={
          projectDisplayNameByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
        }
        providerEntryByInstanceId={
          providerEntryByEnvironmentId.get(thread.environmentId) ??
          fallbackProviderEntryByInstanceId
        }
        fallbackProviders={allProviderDescriptors}
        onThreadClick={onThreadClick}
        onThreadActivate={onThreadActivate}
        onStartRename={onStartRename}
        onRenameTitleChange={onRenameTitleChange}
        onCommitRename={onCommitRename}
        onCancelRename={onCancelRename}
        isRenaming={renamingThreadKey === threadKey}
        renamingTitle={renamingThreadKey === threadKey ? renamingTitle : ""}
        onContextMenu={onContextMenu}
        onSettle={onSettle}
        onUnsettle={onUnsettle}
        onSnooze={onSnooze}
        onUnsnooze={onUnsnooze}
        onChangeRequestState={onChangeRequestState}
        onTerminalWorkingChange={onTerminalWorkingChange}
        sideChatActivity={
          workingSideChatsByParent.get(
            sideChatParentActivityKey(thread.environmentId, thread.id),
          ) ?? null
        }
        startupResumeStartedAt={
          // The server's own startup-resume obligation is the
          // durable signal; the local marker bridges this
          // client's dispatch and is the only signal against
          // servers that predate pendingWork.
          isAutoResumePendingWork(thread.pendingWork, "startup-resume")
            ? (thread.pendingWork?.since ?? startupResumePendingByThreadKey[threadKey] ?? null)
            : (startupResumePendingByThreadKey[threadKey] ?? null)
        }
      />
    );
  };

  const hasGroupedSections =
    sidebarV2ViewMode === "grouped" &&
    SIDEBAR_INBOX_GROUP_ORDER.some((group) => groupedActiveThreads[group].length > 0);
  let seenFirstSection = sidebarV2ViewMode === "simple" && activeThreads.length > 0;

  return (
    <>
      <TooltipProvider key="sidebar-thread-tooltips-150" delay={150} closeDelay={0} timeout={400}>
        <div className={cn("flex min-w-0 flex-col", !useFullSidebarScroll && "min-h-0 flex-1")}>
          {sidebarV2ViewMode === "simple" ? (
            activeThreads.length > 0 ? (
              <SidebarV2ScrollPane
                testId="sidebar-v2-active-scroll-pane"
                scrollable={!useFullSidebarScroll}
              >
                <ul ref={attachListAutoAnimateRef} role="list" className="flex flex-col gap-px">
                  {activeThreads.map((thread) => renderThreadRow(thread, "active"))}
                </ul>
              </SidebarV2ScrollPane>
            ) : null
          ) : hasGroupedSections ? (
            SIDEBAR_INBOX_GROUP_ORDER.map((group) => {
              const groupThreads = groupedActiveThreads[group];
              if (groupThreads.length === 0) return null;
              const isFirst = !seenFirstSection;
              seenFirstSection = true;
              const expanded = sidebarV2GroupExpanded[group];
              const pinnedCollapsed =
                !expanded && visibleGroupedThreads[group].length > 0 ? (
                  <ul role="list" className="flex flex-col gap-px">
                    {visibleGroupedThreads[group].map((thread) =>
                      renderThreadRow(thread, "active"),
                    )}
                  </ul>
                ) : undefined;
              return (
                <SidebarV2DropdownSection
                  key={`inbox-group-${group}`}
                  label={SIDEBAR_INBOX_GROUP_LABELS[group]}
                  count={groupThreads.length}
                  expanded={expanded}
                  onToggle={() => setSidebarV2GroupExpanded(group, !expanded)}
                  scrollable={!useFullSidebarScroll}
                  isFirst={isFirst}
                  toggleTestId={`sidebar-v2-group-${group}-toggle`}
                  sectionTestId={`sidebar-v2-group-${group}`}
                  pinnedCollapsedContent={pinnedCollapsed}
                >
                  <ul ref={attachListAutoAnimateRef} role="list" className="flex flex-col gap-px">
                    {groupThreads.map((thread) => renderThreadRow(thread, "active"))}
                  </ul>
                </SidebarV2DropdownSection>
              );
            })
          ) : null}

          {snoozedThreads.length > 0
            ? (() => {
                const isFirst = !seenFirstSection;
                seenFirstSection = true;
                const pinnedCollapsed =
                  !snoozedShelfExpanded && visibleSnoozedThreads.length > 0 ? (
                    <ul role="list" className="flex flex-col gap-px">
                      {visibleSnoozedThreads.map((thread) => renderThreadRow(thread, "snoozed"))}
                    </ul>
                  ) : undefined;
                return (
                  <SidebarV2DropdownSection
                    label="Snoozed"
                    count={snoozedThreads.length}
                    expanded={snoozedShelfExpanded}
                    onToggle={toggleSnoozedShelf}
                    scrollable={!useFullSidebarScroll}
                    isFirst={isFirst}
                    toggleTestId="sidebar-v2-snoozed-shelf-toggle"
                    sectionTestId="sidebar-v2-snoozed-shelf"
                    pinnedCollapsedContent={pinnedCollapsed}
                  >
                    <ul ref={attachListAutoAnimateRef} role="list" className="flex flex-col gap-px">
                      {snoozedThreads.map((thread) => renderThreadRow(thread, "snoozed"))}
                    </ul>
                  </SidebarV2DropdownSection>
                );
              })()
            : null}

          {settledThreads.length > 0
            ? (() => {
                const isFirst = !seenFirstSection;
                seenFirstSection = true;
                const pinnedCollapsed =
                  !settledShelfExpanded && renderedSettledThreads.length > 0 ? (
                    <ul role="list" className="flex flex-col gap-px">
                      {renderedSettledThreads.map((thread) => renderThreadRow(thread, "settled"))}
                    </ul>
                  ) : undefined;
                return (
                  <SidebarV2DropdownSection
                    label="Settled"
                    count={settledThreads.length}
                    expanded={settledShelfExpanded}
                    onToggle={toggleSettledShelf}
                    quiet
                    scrollable={!useFullSidebarScroll}
                    isFirst={isFirst}
                    toggleTestId="sidebar-v2-settled-shelf-toggle"
                    sectionTestId="sidebar-v2-settled-shelf"
                    pinnedCollapsedContent={pinnedCollapsed}
                    trailingAction={
                      <button
                        type="button"
                        onClick={clearSettledThreads}
                        disabled={clearingSettled}
                        data-testid="sidebar-v2-settled-shelf-clear"
                        title={`Archive all ${settledThreads.length} settled threads`}
                        className="relative inline-flex min-h-6 min-w-6 max-md:min-h-7 max-md:min-w-7 shrink-0 cursor-pointer items-center justify-center rounded-sm px-1.5 text-xs font-medium text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9 hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
                      >
                        {clearingSettled ? "Clearing…" : "Clear"}
                      </button>
                    }
                  >
                    <ul ref={attachListAutoAnimateRef} role="list" className="flex flex-col gap-px">
                      {visibleSettledThreads.map((thread) => renderThreadRow(thread, "settled"))}
                      {hiddenSettledCount > 0 ? (
                        <li className="list-none">
                          <button
                            type="button"
                            onClick={showMoreSettled}
                            className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <PlusIcon aria-hidden className="size-4 shrink-0" />
                            Show {Math.min(hiddenSettledCount, SETTLED_TAIL_PAGE_COUNT)} more
                          </button>
                        </li>
                      ) : null}
                    </ul>
                  </SidebarV2DropdownSection>
                );
              })()
            : null}
        </div>
      </TooltipProvider>
      {totalThreadCount === 0 ? (
        <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground">
          {!hasProjects ? (
            <>
              <span>No projects yet</span>
              <button
                type="button"
                onClick={openAddProjectCommandPalette}
                className="inline-flex items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-[11px] font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
              >
                <PlusIcon className="-mx-0.5 size-3" />
                Add project
              </button>
            </>
          ) : scopedProjectGroup ? (
            `No threads in ${scopedProjectGroup.displayName} yet`
          ) : (
            "No threads yet"
          )}
        </div>
      ) : null}
    </>
  );
}
