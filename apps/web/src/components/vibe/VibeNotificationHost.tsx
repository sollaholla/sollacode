import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useMemo, useRef, useState } from "react";

import { isBrowserPushEnabled } from "../../browser/webPush";
import { useProjects } from "../../state/entities";
import { environmentServerConfigsAtom } from "../../state/server";
import { vibeEnvironment } from "../../state/vibe";
import { toastManager } from "../ui/toast";

const MAX_SEEN_KEYS = 1_024;

interface VibeAttentionNotice {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly isUsage: boolean;
  readonly isDeployFailure: boolean;
  readonly title: string;
  readonly message: string;
}

function EnvironmentVibeNotificationWatcher({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const projects = useProjects();
  const overviewAtom = useMemo(
    () => vibeEnvironment.overview({ environmentId, input: {} }),
    [environmentId],
  );
  const overviewResult = useAtomValue(overviewAtom);
  const overview = Option.getOrNull(AsyncResult.value(overviewResult));

  const projectTitles = useMemo(() => {
    const map = new Map<ProjectId, string>();
    for (const project of projects) {
      if (project.environmentId === environmentId) {
        map.set(project.id, project.title);
      }
    }
    return map;
  }, [environmentId, projects]);

  const [displayed] = useState(() => new Map<string, () => void>());
  useEffect(
    () => () => {
      for (const close of new Set(displayed.values())) close();
      displayed.clear();
    },
    [displayed],
  );

  const seededRef = useRef(false);
  const seenKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!overview) return;
    const allNotices: VibeAttentionNotice[] = [];
    for (const board of overview.boards) {
      const projectTitle = projectTitles.get(board.projectId) ?? "Vibe board";
      for (const item of board.attentionItems ?? []) {
        if (item.kind === "reviewer-edit-cancelled") continue;
        allNotices.push({
          key: `${environmentId}:${item.itemId}:${item.at}`,
          environmentId,
          projectId: board.projectId,
          projectTitle,
          isUsage: item.kind === "usage-limit",
          isDeployFailure: false,
          title: item.title,
          message: item.message,
        });
      }
      for (const failure of board.deployFailures ?? []) {
        allNotices.push({
          key: `${environmentId}:deploy:${failure.releaseId}:${failure.at}`,
          environmentId,
          projectId: board.projectId,
          projectTitle,
          isUsage: false,
          isDeployFailure: true,
          title: failure.releaseVersion ? `Release ${failure.releaseVersion}` : "Release deploy",
          message: redactSensitiveTextInline(failure.error),
        });
      }
    }

    // Reconcile before deduplication. A reconnect snapshot may only remove
    // attention, with no new notice to trigger another toast.
    const activeKeys = new Set(allNotices.map((notice) => notice.key));
    for (const [key, close] of displayed) {
      if (!activeKeys.has(key)) close();
    }
    const track = (notices: VibeAttentionNotice[], dismiss: () => void) => {
      const close = () => {
        for (const notice of notices) displayed.delete(notice.key);
        dismiss();
      };
      for (const notice of notices) displayed.set(notice.key, close);
    };

    if (!seededRef.current) {
      for (const notice of allNotices) {
        seenKeysRef.current.add(notice.key);
      }
      seededRef.current = true;
      return;
    }

    const fresh = allNotices.filter((notice) => !seenKeysRef.current.has(notice.key));
    if (fresh.length === 0) return;

    for (const notice of fresh) {
      seenKeysRef.current.add(notice.key);
    }
    while (seenKeysRef.current.size > MAX_SEEN_KEYS) {
      const oldest = seenKeysRef.current.values().next().value;
      if (oldest === undefined) break;
      seenKeysRef.current.delete(oldest);
    }

    const openBoard = (notice: VibeAttentionNotice) => {
      void navigate({
        to: "/vibe/$environmentId/$projectId" as never,
        params: {
          environmentId: notice.environmentId,
          projectId: notice.projectId,
        } as never,
      });
    };

    const inBackground = document.visibilityState !== "visible" || !document.hasFocus();

    if (!inBackground) {
      const awayNotices = fresh.filter((notice) => {
        const boardPath = `/vibe/${notice.environmentId}/${notice.projectId}`;
        return pathname !== boardPath && !pathname.startsWith(`${boardPath}/`);
      });
      const lead = awayNotices[0];
      if (!lead) return;
      const isUsage = lead.isUsage;
      const title =
        awayNotices.length === 1
          ? isUsage
            ? `Vibe · ${lead.projectTitle} paused on usage limit`
            : lead.isDeployFailure
              ? `Vibe · ${lead.projectTitle} deploy failed`
              : `Vibe · ${lead.projectTitle} needs attention`
          : `Vibe · ${awayNotices.length} items need attention`;
      const description =
        awayNotices.length === 1
          ? `${lead.title}: ${lead.message}`
          : `${lead.title} and ${awayNotices.length - 1} more need attention.`;
      const toastId = toastManager.add({
        type: isUsage ? "warning" : "error",
        title,
        description,
        actionProps: {
          children: "Open board",
          onClick: () => {
            toastManager.close(toastId);
            openBoard(lead);
          },
        },
      });
      track(awayNotices, () => toastManager.close(toastId));
      return;
    }

    if (
      typeof Notification === "undefined" ||
      Notification.permission !== "granted" ||
      isBrowserPushEnabled(environmentId)
    ) {
      return;
    }

    const lead = fresh[0];
    if (!lead) return;
    const title =
      fresh.length === 1
        ? lead.isUsage
          ? `Vibe · ${lead.projectTitle} paused on usage limit`
          : lead.isDeployFailure
            ? `Vibe · ${lead.projectTitle} deploy failed`
            : `Vibe · ${lead.projectTitle} needs attention`
        : `Vibe · ${fresh.length} items need attention`;
    const body =
      fresh.length === 1
        ? `${lead.title}: ${lead.message}`
        : `${lead.title} and ${fresh.length - 1} more need attention.`;
    const notification = new Notification(title, {
      body,
      tag: `vibe-attention:${environmentId}:${lead.projectId}`,
    });
    track(fresh, () => notification.close());
    notification.addEventListener("click", () => {
      window.focus();
      openBoard(lead);
      notification.close();
    });
  }, [displayed, environmentId, navigate, overview, pathname, projectTitles]);

  return null;
}

/**
 * Announces newly blocked/paused/errored Vibe board items across all connected
 * environments via clickable foreground toasts and native OS notifications.
 */
export function VibeNotificationHost() {
  const configs = useAtomValue(environmentServerConfigsAtom);
  const environmentIds = useMemo(
    () =>
      [...configs.entries()]
        .filter(([, config]) => config.vibeBoards === true)
        .map(([environmentId]) => environmentId),
    [configs],
  );
  return (
    <>
      {environmentIds.map((environmentId) => (
        <EnvironmentVibeNotificationWatcher key={environmentId} environmentId={environmentId} />
      ))}
    </>
  );
}
