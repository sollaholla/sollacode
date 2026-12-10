import { useAtomValue } from "@effect/atom-react";
import { useLocation, useRouter } from "@tanstack/react-router";
import { KanbanSquareIcon } from "lucide-react";
import { startTransition, useCallback, useMemo } from "react";

import { useProjects } from "../../state/entities";
import { environmentServerConfigsAtom } from "../../state/server";
import { useVibeNavigationStore } from "../../vibeStore";
import { cn } from "../../lib/utils";
import { SidebarMenuButton, useSidebar } from "../ui/sidebar";
import { navigateAfterMobileSidebarClose } from "../ui/sidebarState";

/**
 * Toggleable Vibe entry point in the sidebar (directly under All Projects in
 * v2, and beside Orchestrator in v1). Clicking it restores the last open
 * project board (or the Vibe overview if none), and clicking again returns to
 * the previous chat view.
 */
export function VibeSidebarEntry({ onNavigate }: { onNavigate?: (() => void) | undefined }) {
  const router = useRouter();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { isMobile, setOpenMobile } = useSidebar();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const projects = useProjects();
  const lastBoard = useVibeNavigationStore((state) => state.lastBoard);
  const returnPath = useVibeNavigationStore((state) => state.returnPath);
  const setReturnPath = useVibeNavigationStore((state) => state.setReturnPath);

  const hasVibeEnvironment = useMemo(() => {
    for (const config of configs.values()) {
      if (config.vibeBoards === true) return true;
    }
    return false;
  }, [configs]);

  const isActive = pathname === "/vibe" || pathname.startsWith("/vibe/");

  const closeSidebarIfMobile = useCallback(() => {
    if (onNavigate) {
      onNavigate();
    } else if (isMobile) {
      setOpenMobile(false);
    }
  }, [isMobile, onNavigate, setOpenMobile]);

  const handleToggle = useCallback(() => {
    navigateAfterMobileSidebarClose({
      isMobile: isMobile || onNavigate !== undefined,
      closeMobileSidebar: closeSidebarIfMobile,
      startTransition,
      navigate: () => {
        if (isActive) {
          const target = returnPath && !returnPath.startsWith("/vibe") ? returnPath : "/";
          void router.navigate({ to: target as never });
          return;
        }
        setReturnPath(pathname);
        const canRestoreLastBoard =
          lastBoard !== null &&
          configs.get(lastBoard.environmentId)?.vibeBoards === true &&
          projects.some(
            (project) =>
              project.environmentId === lastBoard.environmentId &&
              project.id === lastBoard.projectId,
          );
        if (canRestoreLastBoard) {
          void router.navigate({
            to: "/vibe/$environmentId/$projectId" as never,
            params: {
              environmentId: lastBoard.environmentId,
              projectId: lastBoard.projectId,
            } as never,
          });
          return;
        }
        void router.navigate({ to: "/vibe" as never });
      },
    });
  }, [
    closeSidebarIfMobile,
    configs,
    isActive,
    isMobile,
    lastBoard,
    onNavigate,
    pathname,
    projects,
    returnPath,
    router,
    setReturnPath,
  ]);

  if (!hasVibeEnvironment) return null;

  return (
    <SidebarMenuButton
      type="button"
      isActive={isActive}
      aria-pressed={isActive}
      aria-label="Vibe"
      data-testid="vibe-sidebar-entry"
      onClick={handleToggle}
      className="focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
    >
      <KanbanSquareIcon className={cn(isActive && "text-primary")} />
      <div className="flex-1 truncate text-left">Vibe</div>
    </SidebarMenuButton>
  );
}
