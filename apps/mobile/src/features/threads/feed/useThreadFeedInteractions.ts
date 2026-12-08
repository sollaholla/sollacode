import { type LegendListRef } from "@legendapp/list/react-native";
import {
  repliesByMessageId,
  repliesSignature,
} from "@t3tools/client-runtime/state/message-replies";
import type { MessageId, ThreadId, TurnId } from "@t3tools/contracts";
import { buildEditedMessageLinks, editedMessagesSignature } from "@t3tools/shared/messageEdit";
import * as Haptics from "expo-haptics";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

import { useLatestRef } from "../../../hooks/useLatestRef";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import {
  deriveThreadFeedPresentation,
  type ThreadFeedEntry,
  type ThreadFeedLatestTurn,
} from "../../../lib/threadActivity";
import {
  collectThreadFeedImages,
  threadImageGallery,
  type ThreadImageGallery,
  type ThreadImageGalleryOpener,
} from "../threadImageGallery";
import type { FeedMessage } from "./threadFeedMessageChrome";

export function useThreadFeedInteractions(input: {
  readonly threadId: ThreadId;
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  readonly latestTurn: ThreadFeedLatestTurn | null;
  readonly activeWorkStartedAt: string | null;
  readonly backgroundWork: { readonly count: number; readonly startedAt: string } | null;
  readonly listRef: RefObject<LegendListRef | null>;
}) {
  const { activeWorkStartedAt, backgroundWork, feed, latestTurn, listRef, threadId } = input;

  const copyFeedbackTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const foldSettleFrameRef = useRef<number | null>(null);
  const foldSettleSecondFrameRef = useRef<number | null>(null);
  const disclosureAnchorKeyRef = useRef<string | null>(null);
  const previousLatestTurnRef = useRef(latestTurn);
  const [disclosureToggleSettling, setDisclosureToggleSettling] = useState(false);
  const [interactionState, setInteractionState] = useState<{
    readonly copiedRowId: string | null;
    readonly expandedWorkGroups: Record<string, boolean>;
    readonly expandedWorkRows: Record<string, boolean>;
    readonly expandedTurnIds: ReadonlySet<TurnId>;
  }>({
    copiedRowId: null,
    expandedWorkGroups: {},
    expandedWorkRows: {},
    expandedTurnIds: new Set(),
  });
  const { copiedRowId, expandedWorkGroups, expandedWorkRows, expandedTurnIds } = interactionState;
  const [openGallery, setOpenGallery] = useState<ThreadImageGallery | null>(null);
  // Images found to be gone or undecodable: rows hide them and are sized
  // without them, and the gallery leaves them out.
  const [unavailableImages, setUnavailableImages] = useState<ReadonlySet<string>>(() => new Set());
  const markImageUnavailable = useCallback(
    (imageId: string) =>
      setUnavailableImages((previous) =>
        previous.has(imageId) ? previous : new Set(previous).add(imageId),
      ),
    [],
  );

  // Rebuilt only when a reply arrives: replies are posted whole and never
  // stream, so streamed text elsewhere keeps the same map and the rows still.
  const feedMessages = feed.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
  const replySignature = repliesSignature(feedMessages);
  const [repliesCache, setRepliesCache] = useState<{
    readonly signature: string;
    readonly byTarget: ReadonlyMap<string, ReadonlyArray<FeedMessage>>;
  }>(() => ({
    signature: replySignature,
    byTarget: repliesByMessageId(feedMessages),
  }));
  let repliesByTarget = repliesCache.byTarget;
  if (repliesCache.signature !== replySignature) {
    const next = { signature: replySignature, byTarget: repliesByMessageId(feedMessages) };
    setRepliesCache(next);
    repliesByTarget = next.byTarget;
  }
  const editsSig = editedMessagesSignature(feedMessages);
  const [editsCache, setEditsCache] = useState<{
    readonly signature: string;
    readonly byOriginal: ReadonlyMap<string, ReadonlyArray<FeedMessage>>;
  }>(() => ({
    signature: editsSig,
    byOriginal: buildEditedMessageLinks(feedMessages).editsByOriginalId,
  }));
  let editsByOriginalId = editsCache.byOriginal;
  if (editsCache.signature !== editsSig) {
    const next = {
      signature: editsSig,
      byOriginal: buildEditedMessageLinks(feedMessages).editsByOriginalId,
    };
    setEditsCache(next);
    editsByOriginalId = next.byOriginal;
  }
  const [originalVersionForEditId, setOriginalVersionForEditId] = useState<MessageId | null>(null);
  const onToggleOriginalVersion = useCallback((editId: MessageId) => {
    setOriginalVersionForEditId((current) => (current === editId ? null : editId));
  }, []);
  const [openRepliesFor, setOpenRepliesFor] = useState<string | null>(null);
  const [editingMessage, setEditingMessage] = useState<{
    readonly messageId: MessageId;
    readonly originalText: string;
  } | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<MessageId | null>(null);
  const highlightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (highlightTimeoutRef.current !== null) {
        clearTimeout(highlightTimeoutRef.current);
      }
    };
  }, []);

  const expandedWorkGroupIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [groupId, expanded] of Object.entries(expandedWorkGroups)) {
      if (expanded) {
        ids.add(groupId);
      }
    }
    return ids;
  }, [expandedWorkGroups]);

  const presentedFeed = useMemo(
    () =>
      deriveThreadFeedPresentation(
        feed,
        latestTurn,
        expandedTurnIds,
        expandedWorkGroupIds,
        activeWorkStartedAt,
        backgroundWork,
      ),
    [activeWorkStartedAt, backgroundWork, expandedTurnIds, expandedWorkGroupIds, feed, latestTurn],
  );
  const presentedFeedRef = useLatestRef(presentedFeed);

  const terminalAssistantMessageIds = useMemo(() => {
    const terminalIdsByTurn = new Map<TurnId, string>();
    for (const entry of feed) {
      if (entry.type === "message" && entry.message.role === "assistant" && entry.message.turnId) {
        terminalIdsByTurn.set(entry.message.turnId, entry.message.id);
      }
    }
    return new Set(terminalIdsByTurn.values());
  }, [feed]);

  const unsettledTurnId =
    latestTurn && (latestTurn.completedAt === null || latestTurn.state === "running")
      ? latestTurn.turnId
      : null;

  // Pressing Stop leaves that turn expanded; a turn the person's own message
  // cut short is kept open by `deriveThreadFeedPresentation` instead.
  useEffect(() => {
    const previous = previousLatestTurnRef.current;
    previousLatestTurnRef.current = latestTurn;
    if (
      previous?.state === "running" &&
      latestTurn?.turnId === previous.turnId &&
      latestTurn.state === "interrupted"
    ) {
      const turnId = latestTurn.turnId;
      setInteractionState((current) => ({
        ...current,
        expandedTurnIds: new Set(current.expandedTurnIds).add(turnId),
      }));
    }
  }, [latestTurn]);

  useEffect(() => {
    return () => {
      if (copyFeedbackTimeoutRef.current) {
        clearTimeout(copyFeedbackTimeoutRef.current);
      }
      if (foldSettleFrameRef.current !== null) {
        cancelAnimationFrame(foldSettleFrameRef.current);
      }
      if (foldSettleSecondFrameRef.current !== null) {
        cancelAnimationFrame(foldSettleSecondFrameRef.current);
      }
    };
  }, []);

  const suspendEndScrollMaintenanceForDisclosure = useCallback((anchorKey: string | null) => {
    disclosureAnchorKeyRef.current = anchorKey;
    setDisclosureToggleSettling(true);
    if (foldSettleFrameRef.current !== null) {
      cancelAnimationFrame(foldSettleFrameRef.current);
    }
    if (foldSettleSecondFrameRef.current !== null) {
      cancelAnimationFrame(foldSettleSecondFrameRef.current);
    }
    foldSettleFrameRef.current = requestAnimationFrame(() => {
      foldSettleSecondFrameRef.current = requestAnimationFrame(() => {
        disclosureAnchorKeyRef.current = null;
        setDisclosureToggleSettling(false);
        foldSettleFrameRef.current = null;
        foldSettleSecondFrameRef.current = null;
      });
    });
  }, []);

  const shouldRestoreVisibleContentPosition = useCallback((entry: ThreadFeedEntry) => {
    const disclosureAnchorKey = disclosureAnchorKeyRef.current;
    return disclosureAnchorKey === null || entry.id === disclosureAnchorKey;
  }, []);

  const maintainVisibleContentPosition = useMemo(
    () => ({
      data: true,
      size: true,
      preferRestorePosition: (entry: ThreadFeedEntry) => entry.type === "message",
      shouldRestorePosition: shouldRestoreVisibleContentPosition,
    }),
    [shouldRestoreVisibleContentPosition],
  );

  const onCopyWorkRow = useCallback((rowId: string, value: string) => {
    copyTextWithHaptic(value, {
      target: "thread-work-row",
      feedback: "selection",
    });
    setInteractionState((current) => ({ ...current, copiedRowId: rowId }));
    if (copyFeedbackTimeoutRef.current) {
      clearTimeout(copyFeedbackTimeoutRef.current);
    }
    copyFeedbackTimeoutRef.current = setTimeout(() => {
      setInteractionState((current) =>
        current.copiedRowId === rowId ? { ...current, copiedRowId: null } : current,
      );
      copyFeedbackTimeoutRef.current = null;
    }, 1200);
  }, []);

  const onToggleWorkGroup = useCallback(
    (groupId: string) => {
      suspendEndScrollMaintenanceForDisclosure(`work-toggle:${groupId}`);
      setInteractionState((current) => ({
        ...current,
        expandedWorkGroups: {
          ...current.expandedWorkGroups,
          [groupId]: !(current.expandedWorkGroups[groupId] ?? false),
        },
      }));
    },
    [suspendEndScrollMaintenanceForDisclosure],
  );

  const onToggleWorkRow = useCallback(
    (rowId: string) => {
      suspendEndScrollMaintenanceForDisclosure(rowId);
      setInteractionState((current) => ({
        ...current,
        expandedWorkRows: {
          ...current.expandedWorkRows,
          [rowId]: !(current.expandedWorkRows[rowId] ?? false),
        },
      }));
    },
    [suspendEndScrollMaintenanceForDisclosure],
  );

  const onEnsureWorkRowExpanded = useCallback(
    (rowId: string) => {
      suspendEndScrollMaintenanceForDisclosure(rowId);
      setInteractionState((current) => {
        if (current.expandedWorkRows[rowId]) return current;
        return {
          ...current,
          expandedWorkRows: {
            ...current.expandedWorkRows,
            [rowId]: true,
          },
        };
      });
    },
    [suspendEndScrollMaintenanceForDisclosure],
  );

  const onExpandFoldedForSearch = useCallback(
    (turnIds: readonly TurnId[], workGroupIds: readonly string[]) => {
      if (turnIds.length === 0 && workGroupIds.length === 0) return;
      suspendEndScrollMaintenanceForDisclosure(null);
      setInteractionState((current) => {
        const nextTurns = new Set(current.expandedTurnIds);
        let turnsChanged = false;
        for (const turnId of turnIds) {
          if (!nextTurns.has(turnId)) {
            nextTurns.add(turnId);
            turnsChanged = true;
          }
        }
        const nextWorkGroups = { ...current.expandedWorkGroups };
        let groupsChanged = false;
        for (const groupId of workGroupIds) {
          if (!nextWorkGroups[groupId]) {
            nextWorkGroups[groupId] = true;
            groupsChanged = true;
          }
        }
        if (turnIds.length > 0) {
          for (const entry of feedRef.current) {
            if (entry.type === "activity-group" && !nextWorkGroups[entry.id]) {
              nextWorkGroups[entry.id] = true;
              groupsChanged = true;
            }
          }
        }
        if (!turnsChanged && !groupsChanged) return current;
        return {
          ...current,
          ...(turnsChanged ? { expandedTurnIds: nextTurns } : {}),
          ...(groupsChanged ? { expandedWorkGroups: nextWorkGroups } : {}),
        };
      });
    },
    [suspendEndScrollMaintenanceForDisclosure],
  );

  const onToggleTurnFold = useCallback(
    (turnIds: readonly TurnId[]) => {
      // The row is keyed by its first turn.
      suspendEndScrollMaintenanceForDisclosure(`turn-fold:${turnIds[0]}`);
      setInteractionState((current) => {
        const next = new Set(current.expandedTurnIds);
        const allOpen = turnIds.every((turnId) => next.has(turnId));
        for (const turnId of turnIds) {
          if (allOpen) next.delete(turnId);
          else next.add(turnId);
        }
        return { ...current, expandedTurnIds: next };
      });
    },
    [suspendEndScrollMaintenanceForDisclosure],
  );

  // Read when an image is opened rather than on every streamed row, so the
  // gallery costs nothing until someone taps an image.
  const feedRef = useRef(feed);
  useLayoutEffect(() => {
    feedRef.current = feed;
  }, [feed]);
  const imageGallery = useMemo<ThreadImageGalleryOpener>(
    () => ({
      galleryFor: (pressed) =>
        threadImageGallery(
          collectThreadFeedImages(feedRef.current, threadId),
          pressed,
          unavailableImages,
        ),
      open: setOpenGallery,
      unavailable: unavailableImages,
      markUnavailable: markImageUnavailable,
    }),
    [markImageUnavailable, threadId, unavailableImages],
  );

  const onScrollToMessage = useCallback(
    (targetMessageId: MessageId) => {
      const index = presentedFeedRef.current.findIndex(
        (entry) => entry.type === "message" && entry.message.id === targetMessageId,
      );
      if (index < 0) return;
      void Haptics.selectionAsync();
      listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.35 });
      setHighlightedMessageId(targetMessageId);
      if (highlightTimeoutRef.current !== null) {
        clearTimeout(highlightTimeoutRef.current);
      }
      highlightTimeoutRef.current = setTimeout(() => {
        setHighlightedMessageId((current) => (current === targetMessageId ? null : current));
        highlightTimeoutRef.current = null;
      }, 1_600);
    },
    [listRef],
  );

  return {
    copiedRowId,
    expandedWorkRows,
    disclosureToggleSettling,
    openGallery,
    setOpenGallery,
    unavailableImages,
    markImageUnavailable,
    repliesByTarget,
    editsByOriginalId,
    originalVersionForEditId,
    onToggleOriginalVersion,
    openRepliesFor,
    setOpenRepliesFor,
    editingMessage,
    setEditingMessage,
    highlightedMessageId,
    presentedFeed,
    presentedFeedRef,
    terminalAssistantMessageIds,
    unsettledTurnId,
    maintainVisibleContentPosition,
    onCopyWorkRow,
    onToggleWorkGroup,
    onToggleWorkRow,
    onEnsureWorkRowExpanded,
    onExpandFoldedForSearch,
    onToggleTurnFold,
    imageGallery,
    onScrollToMessage,
  };
}
