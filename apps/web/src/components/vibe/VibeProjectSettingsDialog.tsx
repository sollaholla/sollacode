import type { ScopedProjectRef } from "@t3tools/contracts";
import { useMemo, type ComponentProps } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { selectProjectGroupingSettings } from "../../logicalProject";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { useListedProjects } from "../../state/entities";
import { useEnvironmentsWhen, usePrimaryEnvironmentId } from "../../state/environments";
import { SidebarV2ProjectSettingsDialog } from "../sidebar/v2/SidebarV2ProjectSettingsDialog";

/**
 * The sidebar's Project settings dialog, for a page that knows only which project
 * it wants. Shows the same grouped entries the sidebar would, and follows renames
 * and grouping changes while open. Keep it mounted: Remove project closes the
 * settings first, then asks for confirmation from here.
 */
export function VibeProjectSettingsDialog({
  open,
  projectRef,
  finalFocus,
  onClose,
}: {
  readonly open: boolean;
  readonly projectRef: ScopedProjectRef | null;
  readonly finalFocus: ComponentProps<typeof SidebarV2ProjectSettingsDialog>["finalFocus"];
  readonly onClose: () => void;
}) {
  const projects = useListedProjects();
  const environments = useEnvironmentsWhen(open);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);

  const target = useMemo(() => {
    if (!open || projectRef === null) return null;
    const labels = new Map(environments.map((entry) => [entry.environmentId, entry.label]));
    const groups = buildSidebarProjectSnapshots({
      projects,
      settings: projectGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) => labels.get(environmentId) ?? null,
    });
    // `memberProjects` leaves out duplicate entries for one folder; the refs keep them.
    return (
      groups.find((group) =>
        group.memberProjectRefs.some(
          (ref) =>
            ref.environmentId === projectRef.environmentId &&
            ref.projectId === projectRef.projectId,
        ),
      ) ?? null
    );
  }, [environments, open, primaryEnvironmentId, projectGroupingSettings, projectRef, projects]);

  return (
    <SidebarV2ProjectSettingsDialog
      target={target}
      onClose={onClose}
      projectGroupingSettings={projectGroupingSettings}
      finalFocus={finalFocus}
    />
  );
}
