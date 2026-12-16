import { NativeStackScreenOptions } from "../../native/StackHeader";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, InteractionManager, Platform, View, useColorScheme } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useThemeColor } from "../../lib/useThemeColor";
import { useFontFamily } from "../../lib/useFontFamily";

import { parsePerfectSlashCommand, perfectRequestMessage } from "@t3tools/shared/perfect";
import {
  parseSideChatSlashCommand,
  sideChatRequestMessage,
} from "@t3tools/shared/sollaFeatureMentions";
import { coerceSelectionForChatMode } from "@t3tools/client-runtime/state/model-selection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { ComposerEditor, type ComposerEditorHandle } from "../../components/ComposerEditor";
import {
  ComposerToolbarButton,
  ComposerToolbarRow,
  ComposerToolbarScroller,
  ComposerToolbarTrigger,
} from "../../components/ComposerToolbarTrigger";
import { AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { ComposerAttachmentStrip } from "../../components/ComposerAttachmentStrip";
import { ControlPill, ControlPillMenu } from "../../components/ControlPill";
import { ProviderIcon } from "../../components/ProviderIcon";
import { ComposerSurface } from "./ThreadComposer";

import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import { convertPastedImagesToAttachments, pickComposerImages } from "../../lib/composerImages";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";
import {
  clearComposerDraftContent,
  getComposerDraftSnapshot,
} from "../../state/use-composer-drafts";
import { useProjects } from "../../state/entities";
import { enqueueThreadOutboxMessage, removeThreadOutboxMessage } from "../../state/thread-outbox";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import { useNewTaskFlow } from "./new-task-flow-provider";
import { useNewTaskDraftMenus } from "./useNewTaskDraftMenus";
import { useNewTaskIncomingShare } from "./useNewTaskIncomingShare";
import { useCreateProjectThread } from "./use-project-actions";

export function NewTaskDraftScreen(props: {
  readonly initialProjectRef?: {
    readonly environmentId?: string;
    readonly projectId?: string;
  };
  /** Queued outbox message id when editing an existing pending task. */
  readonly pendingTaskId?: string;
  /** Durable native share inbox item to merge into this project draft. */
  readonly incomingShareId?: string;
}) {
  const projects = useProjects();
  const createProjectThread = useCreateProjectThread();
  const flow = useNewTaskFlow();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const colorScheme = useColorScheme();
  const isKeyboardVisible = useKeyboardState((state) => state.isVisible);
  const controlsBottomPadding = isKeyboardVisible ? 8 : Math.max(insets.bottom, 10);
  const { logicalProjects, selectedProject, setProject } = flow;
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const environmentConnected =
    selectedProject !== null &&
    connectedEnvironments.find(
      (environment) => environment.environmentId === selectedProject.environmentId,
    )?.connectionState === "connected";
  const promptInputRef = useRef<ComposerEditorHandle>(null);
  const loadedBranchesProjectKeyRef = useRef<string | null>(null);
  const [isComposerFocused, setIsComposerFocused] = useState(false);

  const requestedInitialProjectAvailable = Boolean(
    props.initialProjectRef?.environmentId &&
    props.initialProjectRef.projectId &&
    projects.some(
      (project) =>
        project.environmentId === props.initialProjectRef?.environmentId &&
        project.id === props.initialProjectRef?.projectId,
    ),
  );

  const {
    isImportingShare,
    isIncomingShareReady,
    isIncomingShareTransferPending,
    requestReturnToProjectPicker,
  } = useNewTaskIncomingShare({
    draftKey: flow.draftKey,
    incomingShareId: props.incomingShareId,
    initialProjectRef: props.initialProjectRef,
    requestedInitialProjectAvailable,
    selectedProject,
  });

  const appliedInitialProjectKeyRef = useRef<string | null>(null);
  useEffect(() => {
    return () => {
      appliedInitialProjectKeyRef.current = null;
    };
  }, []);

  const { beginEditingPendingTask, cancelEditingPendingTask, editingPendingTask } = flow;
  const attemptedPendingTaskIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!props.pendingTaskId || editingPendingTask?.messageId === props.pendingTaskId) {
      return;
    }
    // Attempt each pending task once: after it is delivered or deleted the
    // editing session legitimately ends, and re-running must not navigate.
    if (attemptedPendingTaskIdRef.current === props.pendingTaskId) {
      return;
    }
    attemptedPendingTaskIdRef.current = props.pendingTaskId;
    if (!beginEditingPendingTask(props.pendingTaskId)) {
      // The queued task no longer exists (sent or deleted before opening).
      navigation.dispatch(StackActions.replace("NewTask"));
    }
  }, [beginEditingPendingTask, editingPendingTask?.messageId, navigation, props.pendingTaskId]);

  useEffect(() => {
    if (!props.pendingTaskId) return;
    return () => {
      // Allow a later navigation for the same pending task to re-hydrate it.
      attemptedPendingTaskIdRef.current = null;
      cancelEditingPendingTask();
    };
  }, [props.pendingTaskId, cancelEditingPendingTask]);

  const foregroundColor = useThemeColor("--color-foreground");
  const regularFontFamily = useFontFamily("regular");
  const bodyText = useScaledTextRole("body");
  const headlineText = useScaledTextRole("headline");
  const sheetFadeOpaque = colorScheme === "dark" ? "rgba(14,14,14,0.98)" : "rgba(242,242,247,0.98)";
  const sheetFadeTransparent = colorScheme === "dark" ? "rgba(14,14,14,0)" : "rgba(242,242,247,0)";

  // A new navigation to this mounted screen delivers a fresh initialProjectRef
  // reference — treat it as a new request and let it apply again.
  const lastInitialProjectRefRef = useRef(props.initialProjectRef);

  useEffect(() => {
    // Pending-task editing owns project selection (and must not fall through
    // to the replace("NewTask") fallback while its hydration is in flight).
    if (props.pendingTaskId) {
      return;
    }
    if (lastInitialProjectRefRef.current !== props.initialProjectRef) {
      lastInitialProjectRefRef.current = props.initialProjectRef;
      appliedInitialProjectKeyRef.current = null;
    }
    const initialEnvironmentId = props.initialProjectRef?.environmentId;
    const initialProjectId = props.initialProjectRef?.projectId;
    if (initialEnvironmentId && initialProjectId) {
      const directProject =
        projects.find(
          (project) =>
            project.environmentId === initialEnvironmentId && project.id === initialProjectId,
        ) ?? null;

      if (directProject) {
        // Apply the route's project once. Re-applying on every change would
        // instantly revert environment/project switches made in the picker.
        const directProjectKey = `${directProject.environmentId}:${directProject.id}`;
        if (appliedInitialProjectKeyRef.current === directProjectKey) {
          return;
        }
        appliedInitialProjectKeyRef.current = directProjectKey;
        if (
          selectedProject?.environmentId === directProject.environmentId &&
          selectedProject.id === directProject.id
        ) {
          return;
        }
        setProject(directProject);
        return;
      }

      if (projects.length > 0) {
        // Never fall through to the flow provider's temporary first-project
        // default. Return to the picker with the share id intact so the user
        // can choose an available destination.
        requestReturnToProjectPicker();
      }
      return;
    }

    if (selectedProject) {
      return;
    }

    if (logicalProjects.length === 1) {
      setProject(logicalProjects[0]!.project);
      return;
    }

    navigation.dispatch(StackActions.replace("NewTask"));
  }, [
    logicalProjects,
    projects,
    props.initialProjectRef,
    props.incomingShareId,
    props.pendingTaskId,
    navigation,
    requestReturnToProjectPicker,
    selectedProject,
    setProject,
  ]);

  useEffect(() => {
    if (!selectedProject) {
      loadedBranchesProjectKeyRef.current = null;
      return;
    }
    const projectKey = `${selectedProject.environmentId}:${selectedProject.id}`;
    if (loadedBranchesProjectKeyRef.current === projectKey) {
      return;
    }
    loadedBranchesProjectKeyRef.current = projectKey;
    void flow.loadBranches();
  }, [flow.loadBranches, selectedProject]);

  useEffect(() => {
    // Android starts with the collapsed composer pill (like an open thread)
    // and only expands/focuses when tapped.
    if (!selectedProject || Platform.OS === "android") {
      return;
    }

    let focusFrame: ReturnType<typeof requestAnimationFrame> | null = null;
    const interaction = InteractionManager.runAfterInteractions(() => {
      focusFrame = requestAnimationFrame(() => promptInputRef.current?.focus());
    });

    return () => {
      interaction.cancel();
      if (focusFrame !== null) {
        cancelAnimationFrame(focusFrame);
      }
    };
  }, [selectedProject]);

  const {
    configurationLabel,
    environmentMenuActions,
    handleEnvironmentMenuAction,
    handleModelMenuAction,
    handleOptionsMenuAction,
    handleWorkspaceMenuAction,
    modelMenuActions,
    modelPillBadge,
    optionsMenuActions,
    selectedEnvironmentLabel,
    workspaceLabel,
    workspaceMenuActions,
  } = useNewTaskDraftMenus({ flow, isIncomingShareTransferPending });

  async function handlePickImages(): Promise<void> {
    if (isIncomingShareTransferPending) {
      return;
    }
    const result = await pickComposerImages({ existingCount: flow.attachments.length });
    if (result.images.length > 0) {
      flow.appendAttachments(result.images);
    }
  }

  const handleNativePasteImages = useCallback(
    async (uris: ReadonlyArray<string>) => {
      try {
        const images = await convertPastedImagesToAttachments({
          uris,
          existingCount: flow.attachments.length,
        });
        if (images.length > 0) {
          flow.appendAttachments(images);
        }
      } catch (error) {
        console.error("[native paste] error converting images", error);
      }
    },
    [flow],
  );

  async function handleStart(promptOverride?: string): Promise<void> {
    const selectedProject = flow.selectedProject;
    const draftKey = flow.draftKey;
    if (!selectedProject || !draftKey) {
      return;
    }
    const draft = getComposerDraftSnapshot(draftKey);
    const rawModelSelection = draft.modelSelection ?? flow.selectedModel;
    const modelSelection =
      rawModelSelection && flow.selectedEnvironmentServerConfig
        ? coerceSelectionForChatMode(rawModelSelection, {
            settings: flow.selectedEnvironmentServerConfig.settings,
            providers: flow.selectedEnvironmentServerConfig.providers,
          })
        : rawModelSelection;
    const workspaceMode = draft.workspaceSelection?.mode ?? flow.workspaceMode;
    const selectedBranchName = draft.workspaceSelection?.branch ?? flow.selectedBranchName;
    const selectedWorktreePath =
      draft.workspaceSelection?.worktreePath ?? flow.selectedWorktreePath;
    const startFromOrigin = draft.workspaceSelection?.startFromOrigin ?? flow.startFromOrigin;
    const runtimeMode = draft.runtimeMode ?? flow.runtimeMode;
    const interactionMode = draft.interactionMode ?? flow.interactionMode;
    const overrideText = promptOverride?.trim();
    const rawInitialMessageText = overrideText || draft.text.trim();

    if (
      !modelSelection ||
      rawInitialMessageText.length === 0 ||
      flow.submitting ||
      (workspaceMode === "worktree" && !selectedBranchName)
    ) {
      return;
    }

    const sideChatTask = overrideText ? null : parseSideChatSlashCommand(rawInitialMessageText);
    if (sideChatTask === "") {
      Alert.alert("Give the side chat a task", "For example: /sidechat check the failing tests");
      return;
    }
    const perfectRequest = overrideText ? null : parsePerfectSlashCommand(rawInitialMessageText);
    const initialMessageText = overrideText
      ? overrideText
      : sideChatTask !== null
        ? sideChatRequestMessage(sideChatTask)
        : perfectRequest !== null
          ? perfectRequestMessage(perfectRequest)
          : rawInitialMessageText;

    const editingPendingTask = flow.editingPendingTask;

    if (!environmentConnected) {
      // Offline: park the task in the outbox; the drain sends it when the
      // environment reconnects. Editing an existing pending task re-queues it
      // under its original identifiers.
      const metadata = editingPendingTask
        ? {
            threadId: editingPendingTask.threadId,
            commandId: editingPendingTask.commandId,
            messageId: editingPendingTask.messageId,
            createdAt: editingPendingTask.createdAt,
          }
        : makeTurnCommandMetadata();
      const message = flow.buildPendingTaskMessage(metadata, overrideText);
      if (!message) {
        return;
      }
      flow.setSubmitting(true);
      try {
        await enqueueThreadOutboxMessage(message);
      } catch (error) {
        Alert.alert(
          "Could not queue task",
          error instanceof Error ? error.message : "The task could not be saved to the outbox.",
        );
        return;
      } finally {
        flow.setSubmitting(false);
      }
      if (editingPendingTask) {
        flow.finishEditingPendingTask();
      } else {
        clearComposerDraftContent(draftKey);
      }
      navigation.getParent()?.goBack();
      return;
    }

    flow.setSubmitting(true);
    const result = await createProjectThread({
      project: selectedProject,
      modelSelection,
      envMode: workspaceMode,
      branch: selectedBranchName,
      worktreePath: workspaceMode === "worktree" ? null : selectedWorktreePath,
      startFromOrigin,
      runtimeMode,
      interactionMode,
      initialMessageText,
      initialAttachments: draft.attachments,
      ...(editingPendingTask
        ? {
            turnMetadata: {
              threadId: editingPendingTask.threadId,
              commandId: editingPendingTask.commandId,
              messageId: editingPendingTask.messageId,
              createdAt: editingPendingTask.createdAt,
            },
          }
        : {}),
    });
    flow.setSubmitting(false);

    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Alert.alert(
          "Could not start task",
          error instanceof Error ? error.message : "The task could not be started.",
        );
      }
      return;
    }

    if (editingPendingTask) {
      try {
        await removeThreadOutboxMessage(editingPendingTask);
      } catch (error) {
        console.warn("[new-task] failed to remove delivered pending task", error);
      }
      flow.finishEditingPendingTask();
    } else {
      clearComposerDraftContent(draftKey);
    }
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: String(result.value.environmentId),
        threadId: String(result.value.threadId),
      }),
    );
  }

  if (!selectedProject) {
    return (
      <View className="flex-1 bg-sheet">
        {Platform.OS === "android" ? (
          <>
            <NativeStackScreenOptions options={{ headerShown: false }} />
            <AndroidScreenHeader title="New Thread" onBack={() => navigation.goBack()} />
          </>
        ) : (
          <NativeStackScreenOptions options={{ title: "Loading task" }} />
        )}
      </View>
    );
  }

  const isAndroid = Platform.OS === "android";
  const isDarkMode = colorScheme === "dark";
  // Android expansion follows native editor focus so relayout cannot race
  // the touch gesture that opens the keyboard.
  const isExpanded = !isAndroid || isComposerFocused;
  const canStart =
    Boolean(flow.selectedProject) &&
    Boolean(flow.selectedModel) &&
    flow.prompt.trim().length > 0 &&
    isIncomingShareReady &&
    !isImportingShare &&
    !flow.submitting &&
    !(flow.workspaceMode === "worktree" && !flow.selectedBranchName);
  const promptEditor = (
    <ComposerEditor
      ref={promptInputRef}
      autoFocus={!isAndroid}
      editable={!isIncomingShareTransferPending}
      multiline
      scrollEnabled={isExpanded}
      value={flow.prompt}
      skills={flow.selectedProviderSkills}
      onChangeText={flow.setPrompt}
      onFocus={() => setIsComposerFocused(true)}
      onBlur={() => setIsComposerFocused(false)}
      onPasteImages={(uris) => void handleNativePasteImages(uris)}
      placeholder={`Describe a coding task in ${selectedProject.title}`}
      // Same collapsed centering as ThreadComposer: native vertical gravity
      // in a pill-height box.
      singleLineCentered={!isExpanded}
      contentInsetVertical={isAndroid ? 0 : undefined}
      style={
        isAndroid
          ? isExpanded
            ? { minHeight: 80, maxHeight: 160, paddingHorizontal: 4, paddingVertical: 4 }
            : { height: 36 }
          : { flex: 1, minHeight: 0 }
      }
      textStyle={
        isAndroid
          ? { ...bodyText, color: foregroundColor, fontFamily: regularFontFamily }
          : headlineText
      }
    />
  );

  const toolbarPills = (
    <>
      <ComposerToolbarButton
        icon="plus"
        onPress={() => void handlePickImages()}
        showChevron={false}
        disabled={isIncomingShareTransferPending}
      />
      <ControlPillMenu
        actions={modelMenuActions}
        onPressAction={({ nativeEvent }) => handleModelMenuAction(nativeEvent.event)}
      >
        <ComposerToolbarTrigger
          accessibilityLabel={
            modelPillBadge
              ? `${flow.selectedModelOption?.label ?? "Model"}, ${modelPillBadge.text}`
              : "Model"
          }
          badge={modelPillBadge}
          disabled={isIncomingShareTransferPending}
          iconNode={<ProviderIcon provider={flow.selectedModelOption?.providerDriver} size={16} />}
          label={flow.selectedModelOption?.label ?? "Model"}
        />
      </ControlPillMenu>
      <ControlPillMenu
        actions={optionsMenuActions}
        onPressAction={({ nativeEvent }) => handleOptionsMenuAction(nativeEvent.event)}
      >
        <ComposerToolbarTrigger
          accessibilityLabel="Configuration"
          disabled={isIncomingShareTransferPending}
          icon="slider.horizontal.3"
          label={configurationLabel}
        />
      </ControlPillMenu>
      <ControlPillMenu
        actions={environmentMenuActions}
        onPressAction={({ nativeEvent }) => handleEnvironmentMenuAction(nativeEvent.event)}
      >
        <ComposerToolbarTrigger
          accessibilityLabel="Environment"
          disabled={isIncomingShareTransferPending}
          icon="desktopcomputer"
          label={selectedEnvironmentLabel}
        />
      </ControlPillMenu>
      <ControlPillMenu
        actions={workspaceMenuActions}
        onPressAction={({ nativeEvent }) => handleWorkspaceMenuAction(nativeEvent.event)}
      >
        <ComposerToolbarTrigger
          accessibilityLabel="Workspace"
          disabled={isIncomingShareTransferPending}
          icon="point.topleft.down.curvedto.point.bottomright.up"
          label={workspaceLabel}
        />
      </ControlPillMenu>
    </>
  );

  const startButton = (
    <ComposerToolbarButton
      accessibilityLabel={
        flow.submitting ? "Starting task" : environmentConnected ? "Start task" : "Queue task"
      }
      icon={environmentConnected ? "arrow.up" : "tray.and.arrow.up"}
      onPress={() => void handleStart()}
      variant="primary"
      showChevron={false}
      disabled={!canStart}
    />
  );

  if (isAndroid) {
    // The draft is a thread that doesn't exist yet, so it mirrors the thread
    // page: in-screen header, empty feed canvas above, and the same floating
    // composer chrome as ThreadComposer (collapsed pill → expanded card).
    return (
      <View className="flex-1 bg-screen">
        <NativeStackScreenOptions options={{ headerShown: false }} />
        <AndroidScreenHeader title="New Thread" onBack={() => navigation.goBack()} />

        <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1">
          <View className="flex-1" />

          <View
            className="px-4 pt-2"
            style={{
              paddingBottom: controlsBottomPadding,
              experimental_backgroundImage: isDarkMode
                ? "linear-gradient(to bottom, rgba(0,0,0,0) 0%, rgba(0,0,0,0.85) 40%, rgba(0,0,0,0.95) 100%)"
                : "linear-gradient(to bottom, rgba(255,255,255,0) 0%, rgba(255,255,255,0.85) 40%, rgba(255,255,255,0.95) 100%)",
            }}
          >
            <ComposerSurface
              isDarkMode={isDarkMode}
              style={
                isExpanded
                  ? {
                      borderRadius: 20,
                      overflow: "hidden",
                      paddingHorizontal: 14,
                      paddingVertical: 12,
                    }
                  : {
                      borderRadius: 999,
                      overflow: "hidden",
                      flexDirection: "row",
                      alignItems: "center",
                      paddingLeft: 18,
                      paddingRight: 5,
                      paddingVertical: 5,
                    }
              }
            >
              {isExpanded && flow.attachments.length > 0 ? (
                <View className="pb-2.5">
                  <ComposerAttachmentStrip
                    attachments={flow.attachments}
                    onRemove={
                      isIncomingShareTransferPending ? () => undefined : flow.removeAttachment
                    }
                  />
                </View>
              ) : null}
              <View className={isExpanded ? undefined : "min-w-0 flex-1"}>{promptEditor}</View>
              {!isExpanded ? (
                <ControlPill
                  icon="arrow.up"
                  variant="primary"
                  disabled={!canStart}
                  onPress={() => void handleStart()}
                />
              ) : null}
            </ComposerSurface>

            {isExpanded ? (
              <ComposerToolbarRow paddingBottom={8} paddingHorizontal={0} paddingTop={8}>
                <ComposerToolbarScroller
                  fadeOpaque={isDarkMode ? "rgba(0,0,0,0.95)" : "rgba(255,255,255,0.95)"}
                  fadeTransparent={isDarkMode ? "rgba(0,0,0,0)" : "rgba(255,255,255,0)"}
                >
                  {toolbarPills}
                </ComposerToolbarScroller>
                {startButton}
              </ComposerToolbarRow>
            ) : null}
          </View>
        </KeyboardAvoidingView>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-sheet">
      <NativeStackScreenOptions options={{ title: selectedProject.title }} />

      <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1">
        <View className="min-h-0 flex-1 px-5 pt-2">{promptEditor}</View>

        <View className="border-t border-border" style={{ paddingBottom: controlsBottomPadding }}>
          {flow.attachments.length > 0 ? (
            <View className="px-4 pt-3">
              <ComposerAttachmentStrip
                attachments={flow.attachments}
                onRemove={isIncomingShareTransferPending ? () => undefined : flow.removeAttachment}
                imageSize={88}
                imageBorderRadius={20}
              />
            </View>
          ) : null}
          <ComposerToolbarRow paddingBottom={controlsBottomPadding} paddingHorizontal={6}>
            <ComposerToolbarScroller
              fadeOpaque={sheetFadeOpaque}
              fadeTransparent={sheetFadeTransparent}
            >
              {toolbarPills}
            </ComposerToolbarScroller>
            {startButton}
          </ComposerToolbarRow>
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}
