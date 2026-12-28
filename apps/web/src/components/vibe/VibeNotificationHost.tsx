import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { describeVibeAttention } from "@t3tools/shared/vibeAttention";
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
  readonly isDeployPaused?: boolean;
  readonly title: string;
  readonly message: string;
}

interface DisplayedGroup {
  keys: string[];
  readonly update: (lead: VibeAttentionNotice, count: number) => void;
  readonly close: () => void;
}

function describeGroup(lead: VibeAttentionNotice, count: number) {
  const title =
    count > 1
      ? `Vibe · ${count} items need attention`
      : lead.isDeployPaused
        ? `Vibe · ${lead.projectTitle} deploy paused on usage limit`
        : lead.isUsage
          ? `Vibe · ${lead.projectTitle} paused on usage limit`
          : lead.isDeployFailure
            ? `Vibe · ${lead.projectTitle} deploy failed`
            : `Vibe · ${lead.projectTitle} needs attention`;
  const description =
    count === 1
      ? `${lead.title}: ${lead.message}`
      : `${lead.title} and ${count - 1} more need attention.`;
  return { title, description };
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

  const [displayed] = useState(() => new Set<DisplayedGroup>());
  useEffect(
    () => () => {
      for (const group of displayed) group.close();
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
          message: describeVibeAttention(item).sentence,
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
          title: failure.releaseVersion ? `Merge ${failure.releaseVersion}` : "Deploy",
          message: redactSensitiveTextInline(failure.error),
        });
      }
      for (const paused of board.pausedDeploys ?? []) {
        allNotices.push({
          key: `${environmentId}:deploy-paused:${paused.releaseId}:${paused.at}`,
          environmentId,
          projectId: board.projectId,
          projectTitle,
          isUsage: true,
          isDeployFailure: false,
          isDeployPaused: true,
          title: paused.releaseVersion ? `Merge ${paused.releaseVersion}` : "Deploy",
          message: redactSensitiveTextInline(paused.message),
        });
      }
    }

    // Reconcile before deduplication. A reconnect snapshot may only remove
    // attention, with no new notice to trigger another toast.
    const active = new Map(allNotices.map((notice) => [notice.key, notice]));
    for (const group of displayed) {
      const remaining = group.keys.flatMap((key) => active.get(key) ?? []);
      if (remaining.length === group.keys.length) continue;
      const lead = remaining[0];
      if (!lead) {
        displayed.delete(group);
        group.close();
      } else {
        group.keys = remaining.map((notice) => notice.key);
        group.update(lead, remaining.length);
      }
    }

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
      const toastProps = (notice: VibeAttentionNotice, count: number) => ({
        ...describeGroup(notice, count),
        type: notice.isUsage ? "warning" : "error",
        actionProps: {
          children: "Open board",
          onClick: () => {
            toastManager.close(toastId);
            openBoard(notice);
          },
        },
      });
      const toastId = toastManager.add({
        ...toastProps(lead, awayNotices.length),
        onClose: () => displayed.delete(group),
      });
      const group: DisplayedGroup = {
        keys: awayNotices.map((notice) => notice.key),
        update: (next, count) => toastManager.update(toastId, toastProps(next, count)),
        close: () => toastManager.close(toastId),
      };
      displayed.add(group);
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
    // Browser notifications are immutable. Replace this group's notification
    // silently and ignore close events from its previous instance.
    const tag = `vibe-attention:${lead.key}`;
    const show = (notice: VibeAttentionNotice, count: number, silent: boolean) => {
      const { title, description } = describeGroup(notice, count);
      const current = new Notification(title, {
        body: description,
        tag,
        ...(silent ? { silent: true } : {}),
      });
      current.addEventListener("click", () => {
        window.focus();
        openBoard(notice);
        current.close();
      });
      current.addEventListener("close", () => {
        if (current === notification) displayed.delete(group);
      });
      return current;
    };
    let notification = show(lead, fresh.length, false);
    const group: DisplayedGroup = {
      keys: fresh.map((notice) => notice.key),
      update: (next, count) => {
        const previous = notification;
        notification = show(next, count, true);
        previous.close();
      },
      close: () => notification.close(),
    };
    displayed.add(group);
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
