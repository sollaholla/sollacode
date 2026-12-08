import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ApprovalRequestId, EnvironmentId, ThreadId, VmAgentId } from "@t3tools/contracts";
import type { ContactChangeRequest } from "@t3tools/shared/contactChangeRequest";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useEffect, useMemo, useState } from "react";

import { isIosWebKit } from "../../browser/isIosWebKit";
import { derivePendingUserInputs } from "../../session-logic";
import { useThreadDetail, useThreadShells } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { Button } from "../ui/button";
import { Dialog, DialogFooter, DialogPanel, DialogPopup } from "../ui/dialog";
import { ContactChangeApprovalCard } from "./ContactChangeApprovalCard";

interface PendingContactPrompt {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly vmAgentId: VmAgentId | null;
  readonly agentsResolved: boolean;
  readonly threadTitle: string;
  readonly requestId: ApprovalRequestId;
  readonly questionId: string;
  readonly createdAt: string;
  readonly request: ContactChangeRequest;
}

const MAX_WATCHED_PENDING_THREADS = 6;
const IOS_MAX_WATCHED_PENDING_THREADS = 2;

function ThreadPendingContactWatcher(props: {
  readonly thread: EnvironmentThreadShell;
  readonly onUpdate: (threadKey: string, prompts: ReadonlyArray<PendingContactPrompt>) => void;
}) {
  const { thread, onUpdate } = props;
  const threadRef = useMemo(
    () => scopeThreadRef(thread.environmentId, thread.id),
    [thread.environmentId, thread.id],
  );
  const threadKey = scopedThreadKey(threadRef);
  const detail = useThreadDetail(threadRef);
  const agentsAtom = useMemo(
    () => vmAgentEnvironment.agents({ environmentId: thread.environmentId, input: {} }),
    [thread.environmentId],
  );
  const agentsResult = useAtomValue(agentsAtom);
  const agentsItem = Option.getOrNull(AsyncResult.value(agentsResult));
  const agentsResolved = agentsItem?.type === "snapshot" || AsyncResult.isFailure(agentsResult);
  const owningAgent = useMemo(() => {
    const agents = agentsItem?.type === "snapshot" ? agentsItem.agents : [];
    return agents.find((agent) => agent.threadId === thread.id) ?? null;
  }, [agentsItem, thread.id]);

  const prompts = useMemo<ReadonlyArray<PendingContactPrompt>>(() => {
    if (!detail) return [];
    const pending = derivePendingUserInputs(detail.activities);
    const out: PendingContactPrompt[] = [];
    for (const item of pending) {
      if (!item.contactChangeRequest) continue;
      const question = item.questions[0];
      if (!question) continue;
      out.push({
        key: `${threadKey}:${item.requestId}`,
        environmentId: thread.environmentId,
        threadId: thread.id,
        vmAgentId: owningAgent?.vmAgentId ?? null,
        agentsResolved,
        threadTitle: owningAgent?.name ?? thread.title,
        requestId: item.requestId,
        questionId: question.id,
        createdAt: item.createdAt,
        request: item.contactChangeRequest,
      });
    }
    return out;
  }, [
    agentsResolved,
    detail,
    owningAgent?.name,
    owningAgent?.vmAgentId,
    thread.environmentId,
    thread.id,
    thread.title,
    threadKey,
  ]);

  useEffect(() => {
    onUpdate(threadKey, prompts);
  }, [onUpdate, prompts, threadKey]);

  useEffect(
    () => () => {
      onUpdate(threadKey, []);
    },
    [onUpdate, threadKey],
  );

  return null;
}

/**
 * Surfaces pending agent contact-change recommendations as a modal dialog
 * anywhere in Solla Code (desktop and remote web clients) when the recommendation
 * comes from a background thread or while the user is in another view.
 */
export function PendingContactChangeDialogHost() {
  const threads = useThreadShells();
  const pathname = useLocation({ select: (location) => location.pathname });
  const navigate = useNavigate();
  const respondToUserInput = useAtomCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });

  const maxWatchedPendingThreads = isIosWebKit()
    ? IOS_MAX_WATCHED_PENDING_THREADS
    : MAX_WATCHED_PENDING_THREADS;
  const candidateThreads = useMemo(
    () =>
      threads
        .filter((thread) => thread.hasPendingUserInput && thread.archivedAt === null)
        .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, maxWatchedPendingThreads),
    [maxWatchedPendingThreads, threads],
  );

  const [promptsByThread, setPromptsByThread] = useState<
    Readonly<Record<string, ReadonlyArray<PendingContactPrompt>>>
  >({});
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [respondingKey, setRespondingKey] = useState<string | null>(null);

  const handleWatcherUpdate = useCallback(
    (threadKey: string, prompts: ReadonlyArray<PendingContactPrompt>) => {
      setPromptsByThread((current) => {
        const prev = current[threadKey];
        if (
          prev &&
          prev.length === prompts.length &&
          prev.every(
            (entry, idx) =>
              entry.key === prompts[idx]?.key &&
              entry.vmAgentId === prompts[idx]?.vmAgentId &&
              entry.agentsResolved === prompts[idx]?.agentsResolved &&
              entry.threadTitle === prompts[idx]?.threadTitle,
          )
        ) {
          return current;
        }
        if (prompts.length === 0) {
          if (!(threadKey in current)) return current;
          const next = { ...current };
          delete next[threadKey];
          return next;
        }
        return { ...current, [threadKey]: prompts };
      });
    },
    [],
  );

  const activePrompt = useMemo(() => {
    const all = Object.values(promptsByThread)
      .flat()
      .filter((prompt) => {
        if (dismissedKeys.has(prompt.key)) return false;
        // Defer modal while on an agent route until the environment's agent snapshot resolves,
        // preventing a one-frame flash when the user is already viewing this agent's inline card.
        if (!prompt.agentsResolved && pathname.startsWith(`/agents/${prompt.environmentId}/`)) {
          return false;
        }
        // Skip the modal when the user is already viewing that thread's or agent's inline composer card.
        const directThreadPath = `/${prompt.environmentId}/${prompt.threadId}`;
        const agentPath =
          prompt.vmAgentId !== null ? `/agents/${prompt.environmentId}/${prompt.vmAgentId}` : null;
        if (
          pathname === directThreadPath ||
          pathname.startsWith(`${directThreadPath}/`) ||
          (agentPath !== null && (pathname === agentPath || pathname.startsWith(`${agentPath}/`)))
        ) {
          return false;
        }
        return true;
      })
      .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
    return all[0] ?? null;
  }, [dismissedKeys, pathname, promptsByThread]);

  const dismissPrompt = useCallback((key: string) => {
    setDismissedKeys((current) => {
      const next = new Set(current);
      next.add(key);
      return next;
    });
  }, []);

  const handleRespond = useCallback(
    async (prompt: PendingContactPrompt, answers: Record<string, string>) => {
      setRespondingKey(prompt.key);
      const result = await respondToUserInput({
        environmentId: prompt.environmentId,
        input: {
          threadId: prompt.threadId,
          requestId: prompt.requestId,
          answers,
        },
      });
      setRespondingKey((current) => (current === prompt.key ? null : current));
      if (result._tag === "Success") {
        dismissPrompt(prompt.key);
      }
    },
    [dismissPrompt, respondToUserInput],
  );

  return (
    <>
      {candidateThreads.map((thread) => (
        <ThreadPendingContactWatcher
          key={`${thread.environmentId}:${thread.id}`}
          thread={thread}
          onUpdate={handleWatcherUpdate}
        />
      ))}
      {activePrompt ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) dismissPrompt(activePrompt.key);
          }}
        >
          <DialogPopup className="w-full max-w-md min-w-0">
            <DialogPanel className="pt-5">
              <ContactChangeApprovalCard
                key={activePrompt.key}
                request={activePrompt.request}
                questionId={activePrompt.questionId}
                sourceLabel={activePrompt.threadTitle}
                isResponding={respondingKey === activePrompt.key}
                onRespond={(answers) => void handleRespond(activePrompt, answers)}
              />
            </DialogPanel>
            <DialogFooter className="justify-between">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  dismissPrompt(activePrompt.key);
                  if (activePrompt.vmAgentId !== null) {
                    void navigate({
                      to: "/agents/$environmentId/$agentId",
                      params: {
                        environmentId: activePrompt.environmentId,
                        agentId: activePrompt.vmAgentId,
                      },
                    });
                    return;
                  }
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: {
                      environmentId: activePrompt.environmentId,
                      threadId: activePrompt.threadId,
                    },
                  });
                }}
              >
                Open chat
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => dismissPrompt(activePrompt.key)}
              >
                Review later
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}
