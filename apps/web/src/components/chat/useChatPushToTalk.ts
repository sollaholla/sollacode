import type {
  EnvironmentId,
  ModelSelection,
  ServerProvider,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { projectScriptCwd } from "@t3tools/shared/projectScripts";
import { useEffect, useRef, useState, type RefObject } from "react";

import {
  finishVoiceTranscriptionBackgroundTask,
  isBackgroundTaskActive,
  startVoiceTranscriptionBackgroundTask,
  useBackgroundTaskStore,
} from "../../backgroundTasks";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { getClientSettings } from "../../hooks/useSettings";
import { microphoneLabel, watchForSilentMicrophone } from "../../microphoneSilenceWatch";
import { resolveVoiceCuePolicy } from "../../orchestrator/voiceCues";
import { microphoneConstraints } from "../../orchestrator/voiceIsolation";
import {
  cueThenMuteSystemAudio,
  isPushToTalkReleaseEvent,
  isPushToTalkShortcut,
  isTranscriptionCancellationError,
  playRecordingStartCue,
  resolveVisiblePushToTalkStatus,
  restorePushToTalkFocus,
  shouldHandlePushToTalkForSurface,
  startRecorderWithCue,
  transcribeRecordedAudio,
} from "../../pushToTalk";
import { shouldTranscribeStoppedRecording } from "../../pushToTalkTranscription";
import {
  getSpeechRecognitionConstructor,
  shouldPreferNativeSpeechDictation,
  startNativeSpeechDictation,
  type NativeSpeechDictationSession,
} from "../../speechDictation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { Project, Thread } from "../../types";
import { createVoiceNoteDraft } from "../../voiceNote";
import { correctVoiceTranscriptWithFallback } from "../../voiceTranscriptCorrection";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "./ChatComposer";
import { useLatestRef, useIsomorphicLayoutEffect } from "~/hooks/useLatestRef";

// Leave encoder finalization headroom below the host's strict two-minute limit.
const PUSH_TO_TALK_MAX_RECORDING_MS = 119_000;

export interface PushToTalkTerminalTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly terminalId: string;
}

export type PushToTalkStatus = "recording" | "loading" | "transcribing" | "refining" | null;

export interface UseChatPushToTalkInput {
  readonly environmentId: EnvironmentId;
  readonly transcriptionOwnerKey: string;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly embeddedSideChat: boolean;
  readonly appVoiceCaptureEnabled: boolean;
  readonly activeProject: Project | null;
  readonly activeThread: Thread | null | undefined;
  readonly activeProviderAuthenticationPaused: boolean;
  readonly isRevertingCheckpoint: boolean;
  readonly isSendBusy: boolean;
  readonly isConnecting: boolean;
  readonly threadDetailLoading: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly canQueueLocalMessage: boolean;
  readonly pendingUserInputCount: number;
  readonly sendInFlightRef: RefObject<boolean>;
  readonly chatViewRootRef: RefObject<HTMLDivElement | null>;
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  readonly voiceTranscriptCorrectionEnabled: boolean;
  readonly voiceTranscriptCorrectionModelSelection: ModelSelection;
  readonly voiceTranscriptConversationContext: string;
  readonly resolveTerminalTargetRef: RefObject<
    (eventTarget: EventTarget | null) => PushToTalkTerminalTarget | null
  >;
  readonly writeTranscriptToTerminalRef: RefObject<
    (target: PushToTalkTerminalTarget, transcript: string) => Promise<void>
  >;
}

export interface ChatPushToTalkState {
  readonly visiblePushToTalkStatus: PushToTalkStatus;
  readonly visiblePushToTalkLabel: string | null;
  readonly readyVoiceTranscriptionTask:
    | ReturnType<typeof useBackgroundTaskStore.getState>["tasks"][number]
    | null;
  readonly anyBackgroundVoiceTranscriptionActive: boolean;
  readonly pushToTalkEnabledRef: RefObject<boolean>;
  readonly pushToTalkToggleRef: RefObject<() => void>;
  readonly pushToTalkCancelRef: RefObject<() => void>;
  readonly voiceNoteStream: MediaStream | null;
}

/**
 * Coordinates push-to-talk keyboard chords, microphone recording, native touch
 * speech recognition, silence warnings, local Whisper transcription, and
 * optional LLM transcript refinement for both composer voice notes and PTY dictation.
 */
export function useChatPushToTalk(input: UseChatPushToTalkInput): ChatPushToTalkState {
  const {
    environmentId,
    transcriptionOwnerKey,
    composerDraftTarget,
    embeddedSideChat,
    appVoiceCaptureEnabled,
    activeProject,
    activeThread,
    activeProviderAuthenticationPaused,
    isRevertingCheckpoint,
    isSendBusy,
    isConnecting,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    pendingUserInputCount,
    sendInFlightRef,
    chatViewRootRef,
    composerRef,
    voiceTranscriptCorrectionEnabled,
    voiceTranscriptCorrectionModelSelection,
    voiceTranscriptConversationContext,
    resolveTerminalTargetRef,
    writeTranscriptToTerminalRef,
  } = input;

  const correctVoiceTranscript = useAtomCommand(serverEnvironment.correctVoiceTranscript, {
    reportFailure: false,
  });

  const [pushToTalkStatus, setPushToTalkStatus] = useState<PushToTalkStatus>(null);
  const [voiceNoteStream, setVoiceNoteStream] = useState<MediaStream | null>(null);

  // Every transcription phase must read as busy, not just the two the worker
  // reports progress for. The composer gates submission on this value, so a
  // phase that resolved to `null` here let Enter land a message mid-turn.
  const backgroundPushToTalkStatus = useBackgroundTaskStore((store) => {
    const task = store.tasks.find(
      (candidate) =>
        candidate.kind === "voice-transcription" &&
        candidate.ownerKey === transcriptionOwnerKey &&
        isBackgroundTaskActive(candidate.status),
    );
    return task?.status === "loading" ||
      task?.status === "transcribing" ||
      task?.status === "refining"
      ? task.status
      : null;
  });

  const readyVoiceTranscriptionTask = useBackgroundTaskStore(
    (store) =>
      store.tasks.find(
        (candidate) =>
          candidate.kind === "voice-transcription" &&
          candidate.ownerKey === transcriptionOwnerKey &&
          candidate.status === "ready" &&
          candidate.transcript !== null,
      ) ?? null,
  );

  const anyBackgroundVoiceTranscriptionActive = useBackgroundTaskStore((store) =>
    store.tasks.some(
      (candidate) =>
        candidate.kind === "voice-transcription" && isBackgroundTaskActive(candidate.status),
    ),
  );

  const visiblePushToTalkStatus = resolveVisiblePushToTalkStatus(
    pushToTalkStatus,
    backgroundPushToTalkStatus,
  );

  const visiblePushToTalkLabel =
    visiblePushToTalkStatus === "recording"
      ? "Recording voice note… release to attach"
      : visiblePushToTalkStatus === "loading"
        ? "Loading local transcription model…"
        : visiblePushToTalkStatus === "transcribing"
          ? "Transcribing…"
          : visiblePushToTalkStatus === "refining"
            ? "Refining transcription…"
            : null;

  const pushToTalkStatusRef = useLatestRef(pushToTalkStatus);
  const pushToTalkEnabledRef = useRef(false);
  const pushToTalkToggleRef = useRef<() => void>(() => undefined);
  const pushToTalkCancelRef = useRef<() => void>(() => undefined);
  const pushToTalkTerminalTargetRef = useRef<PushToTalkTerminalTarget | null>(null);

  const voiceTranscriptCorrectionConfig = {
    enabled: voiceTranscriptCorrectionEnabled,
    cwd:
      activeProject === null
        ? ""
        : projectScriptCwd({
            project: { cwd: activeProject.workspaceRoot },
            worktreePath: activeThread?.worktreePath ?? null,
          }),
    conversationContext: voiceTranscriptConversationContext,
    modelSelection: voiceTranscriptCorrectionModelSelection,
  };
  const voiceTranscriptCorrectionRef = useLatestRef(voiceTranscriptCorrectionConfig);

  useIsomorphicLayoutEffect(() => {
    pushToTalkEnabledRef.current =
      appVoiceCaptureEnabled &&
      !anyBackgroundVoiceTranscriptionActive &&
      (pushToTalkTerminalTargetRef.current !== null || pendingUserInputCount === 0) &&
      Boolean(activeThread) &&
      !activeProviderAuthenticationPaused &&
      !isRevertingCheckpoint &&
      !isSendBusy &&
      !isConnecting &&
      !threadDetailLoading &&
      (!activeEnvironmentUnavailable || canQueueLocalMessage) &&
      !sendInFlightRef.current;
  });

  useEffect(() => {
    if (!appVoiceCaptureEnabled) {
      pushToTalkToggleRef.current = () => undefined;
      pushToTalkCancelRef.current = () => undefined;
      setPushToTalkStatus(null);
      return;
    }

    let held = false;
    let disposed = false;
    let recorder: MediaRecorder | null = null;
    let stream: MediaStream | null = null;
    /** Set instead of `recorder` when the browser transcribes for us. */
    let nativeDictation: NativeSpeechDictationSession | null = null;
    let chunks: Blob[] = [];
    let recordingTimeout: number | null = null;
    let focusRestoreFrame: number | null = null;
    let focusRestoreTarget: HTMLElement | null = null;
    let focusRestoreToComposer = false;
    let recordingTimedOut = false;
    let recordingStartedAt = 0;
    let systemAudioMuteRequested = false;
    /** Set by Cancel: the recording stops and is thrown away. */
    let discardRecording = false;
    /** Stops the check that warns when the microphone sends only silence. */
    let stopSilenceWatch: (() => void) | null = null;

    const endSilenceWatch = () => {
      stopSilenceWatch?.();
      stopSilenceWatch = null;
    };

    const clearRecordingTimeout = () => {
      if (recordingTimeout === null) return;
      window.clearTimeout(recordingTimeout);
      recordingTimeout = null;
    };

    const restoreHeldFocus = () => {
      const target = focusRestoreTarget;
      const shouldFallbackToComposer = focusRestoreToComposer;
      focusRestoreTarget = null;
      focusRestoreToComposer = false;
      if (focusRestoreFrame !== null) window.cancelAnimationFrame(focusRestoreFrame);
      focusRestoreFrame = window.requestAnimationFrame(() => {
        focusRestoreFrame = null;
        if (disposed) return;
        restorePushToTalkFocus(target, () => {
          if (shouldFallbackToComposer) composerRef.current?.focusAtEnd();
        });
      });
    };

    const reportError = (title: string, description: string) => {
      if (!disposed) setPushToTalkStatus(null);
      toastManager.add(stackedThreadToast({ type: "error", title, description }));
    };

    const restoreSystemAudio = () => {
      if (!systemAudioMuteRequested) return;
      systemAudioMuteRequested = false;
      void window.desktopBridge
        ?.setVoiceCaptureSystemAudioMuted({ owner: "dictation", muted: false })
        .catch(() => undefined);
    };

    const deliverVoiceTranscript = (transcript: string) => {
      const terminalTarget = pushToTalkTerminalTargetRef.current;
      pushToTalkTerminalTargetRef.current = null;
      if (!transcript) {
        reportError("No speech detected", "Hold the shortcut while speaking, then release it.");
        return;
      }
      if (terminalTarget !== null) {
        void writeTranscriptToTerminalRef.current(terminalTarget, transcript);
      }
    };

    const startNativeDictation = (): boolean => {
      const create = getSpeechRecognitionConstructor();
      if (
        create === undefined ||
        !shouldPreferNativeSpeechDictation({
          hasDesktopBridge: window.desktopBridge !== undefined,
          hasCoarsePointer: window.matchMedia?.("(pointer: coarse)").matches === true,
          hasRecognizer: true,
        })
      ) {
        return false;
      }
      try {
        nativeDictation = startNativeSpeechDictation({
          create: () => new create(),
          lang: navigator.language?.trim() || "en-US",
        });
      } catch {
        nativeDictation = null;
        return false;
      }
      if (!disposed) setPushToTalkStatus("recording");
      return true;
    };

    const startRecording = async () => {
      if (
        !pushToTalkEnabledRef.current ||
        // A terminal target types raw text into a PTY, so it does not need a
        // provider the way a composer send does.
        (pushToTalkTerminalTargetRef.current === null &&
          !composerRef.current?.getSendContext().providerAvailable) ||
        recorder ||
        pushToTalkStatusRef.current !== null ||
        typeof MediaRecorder === "undefined" ||
        !navigator.mediaDevices?.getUserMedia
      ) {
        if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
          reportError(
            "Push-to-talk is unavailable",
            "This browser does not expose microphone recording APIs.",
          );
        }
        // Nothing started, so the next tap starts again rather than stopping.
        if (!recorder) held = false;
        return;
      }

      if (pushToTalkTerminalTargetRef.current !== null && startNativeDictation()) return;

      try {
        const nextStream = await navigator.mediaDevices.getUserMedia({
          // Shared with the realtime session: the two asked for the same three
          // constraints independently, which is exactly how they drift.
          audio: microphoneConstraints(),
        });
        if (disposed || !held) {
          nextStream.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = nextStream;
        chunks = [];
        recorder = new MediaRecorder(nextStream);
        recorder.addEventListener("dataavailable", (event) => {
          if (event.data.size > 0) chunks.push(event.data);
        });
        recorder.addEventListener(
          "stop",
          () => {
            clearRecordingTimeout();
            endSilenceWatch();
            restoreSystemAudio();
            const audio = new Blob(chunks, { type: recorder?.mimeType || "audio/webm" });
            recorder = null;
            stream?.getTracks().forEach((track) => track.stop());
            stream = null;
            if (!disposed) {
              setPushToTalkStatus(null);
              setVoiceNoteStream(null);
            }
            const reachedRecordingLimit = recordingTimedOut;
            recordingTimedOut = false;
            if (discardRecording) {
              discardRecording = false;
              pushToTalkTerminalTargetRef.current = null;
              return;
            }
            if (
              !shouldTranscribeStoppedRecording({
                audioByteLength: audio.size,
                reachedRecordingLimit,
              })
            ) {
              setPushToTalkStatus(null);
              return;
            }
            if (reachedRecordingLimit) {
              toastManager.add(
                stackedThreadToast({
                  type: "info",
                  title: "Two-minute recording limit reached",
                  description: "Your recording is ready to attach.",
                }),
              );
            }
            if (pushToTalkTerminalTargetRef.current === null) {
              const note = createVoiceNoteDraft(audio, Date.now() - recordingStartedAt);
              useComposerDraftStore.getState().addImage(composerDraftTarget, note);
              if (!disposed) composerRef.current?.focusAtEnd();
              return;
            }
            const transcriptionTaskId =
              startVoiceTranscriptionBackgroundTask(transcriptionOwnerKey);
            if (transcriptionTaskId === null) {
              reportError(
                "Voice transcription already in progress",
                "Finish or cancel the active transcription before recording in another chat.",
              );
              return;
            }
            void transcribeRecordedAudio(audio, (progress) => {
              useBackgroundTaskStore.getState().updateTask(transcriptionTaskId, {
                status: progress.status,
                progress:
                  progress.status === "loading"
                    ? Math.max(5, progress.progress ?? 5)
                    : Math.max(15, progress.progress ?? 50),
              });
            })
              .then((transcript) => {
                const correction = voiceTranscriptCorrectionRef.current;
                return correctVoiceTranscriptWithFallback({
                  ...correction,
                  transcript,
                  onRefining: () => {
                    useBackgroundTaskStore.getState().updateTask(transcriptionTaskId, {
                      status: "refining",
                      progress: 90,
                    });
                  },
                  request: async (requestInput) => {
                    const result = await correctVoiceTranscript({
                      environmentId,
                      input: requestInput,
                    });
                    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                    return result.value.transcript;
                  },
                });
              })
              .then(deliverVoiceTranscript)
              .catch((cause) => {
                if (isTranscriptionCancellationError(cause)) return;
                reportError(
                  "Transcription failed",
                  cause instanceof Error
                    ? cause.message
                    : "The local Whisper model could not transcribe this recording.",
                );
              })
              .finally(() => {
                finishVoiceTranscriptionBackgroundTask(transcriptionTaskId);
              });
          },
          { once: true },
        );
        const desktopBridge = window.desktopBridge;
        if (
          !startRecorderWithCue(recorder, () => {
            const clientSettings = getClientSettings();
            return cueThenMuteSystemAudio({
              playCue: () => playRecordingStartCue(resolveVoiceCuePolicy(clientSettings)),
              muteSystemAudio:
                desktopBridge !== undefined && clientSettings.pushToTalkMutesSystemAudio
                  ? () =>
                      desktopBridge
                        .setVoiceCaptureSystemAudioMuted({ owner: "dictation", muted: true })
                        .catch(() => false)
                  : null,
              recordingActive: () => !disposed && recorder?.state === "recording",
              noteMuteRequested: () => {
                systemAudioMuteRequested = true;
              },
              restoreSystemAudio,
            });
          })
        ) {
          throw new Error("The microphone recorder did not enter the recording state.");
        }
        recordingStartedAt = Date.now();
        setPushToTalkStatus("recording");
        stopSilenceWatch = watchForSilentMicrophone(nextStream, () => {
          const label = microphoneLabel(nextStream);
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: "Your microphone isn't sending any sound",
              description: `${label ? `"${label}"` : "The microphone"} is recording silence. Check it is plugged in, unmuted and chosen as the input in your system sound settings, then record again.`,
            }),
          );
        });
        if (pushToTalkTerminalTargetRef.current === null) setVoiceNoteStream(nextStream);
        recordingTimeout = window.setTimeout(() => {
          if (recorder?.state !== "recording") return;
          recordingTimedOut = true;
          held = false;
          restoreHeldFocus();
          restoreSystemAudio();
          recorder.stop();
        }, PUSH_TO_TALK_MAX_RECORDING_MS);
      } catch (cause) {
        clearRecordingTimeout();
        endSilenceWatch();
        restoreSystemAudio();
        if (recorder?.state !== "recording") {
          recorder = null;
          stream?.getTracks().forEach((track) => track.stop());
          stream = null;
          held = false;
          setVoiceNoteStream(null);
        }
        reportError(
          "Microphone access failed",
          cause instanceof Error ? cause.message : "Solla Code could not access the microphone.",
        );
      }
    };

    const beginHolding = (terminalTarget: PushToTalkTerminalTarget | null = null) => {
      if (held) return;
      if (focusRestoreFrame !== null) {
        window.cancelAnimationFrame(focusRestoreFrame);
        focusRestoreFrame = null;
      }
      focusRestoreTarget =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      focusRestoreToComposer = terminalTarget === null;
      pushToTalkTerminalTargetRef.current = terminalTarget;
      held = true;
      void startRecording();
    };

    const endHolding = () => {
      const wasHeld = held;
      held = false;
      if (wasHeld) restoreHeldFocus();
      restoreSystemAudio();
      if (pushToTalkStatusRef.current === "recording" && !disposed) {
        setPushToTalkStatus(null);
      }
      const dictation = nativeDictation;
      if (dictation !== null) {
        nativeDictation = null;
        void dictation
          .stop()
          .then((transcript) => {
            if (transcript.trim().length === 0) {
              reportError(
                "No speech detected",
                "Hold the microphone while speaking, then release it to send.",
              );
              return;
            }
            deliverVoiceTranscript(transcript);
          })
          .catch((cause: unknown) => {
            reportError(
              "Dictation failed",
              cause instanceof Error ? cause.message : "The browser could not transcribe speech.",
            );
          });
        return;
      }
      if (recorder?.state === "recording") recorder.stop();
    };

    pushToTalkToggleRef.current = () => (held ? endHolding() : beginHolding());
    pushToTalkCancelRef.current = () => {
      // Only a running recorder delivers a stop to discard; one still waiting
      // for the microphone is simply abandoned when `held` clears.
      if (recorder?.state === "recording") discardRecording = true;
      endHolding();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof Node ? event.target : document.activeElement;
      const targetElement = target instanceof Element ? target : document.activeElement;
      if (
        !shouldHandlePushToTalkForSurface({
          embeddedSideChat,
          targetWithinOwnSurface: Boolean(target && chatViewRootRef.current?.contains(target)),
          targetWithinEmbeddedSideChat: Boolean(
            targetElement?.closest('[data-embedded-side-chat="true"]'),
          ),
        })
      ) {
        return;
      }
      if (!isPushToTalkShortcut(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      beginHolding(resolveTerminalTargetRef.current(event.target));
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (!held || !isPushToTalkReleaseEvent(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      endHolding();
    };

    const stopForPageDeparture = () => {
      endHolding();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") stopForPageDeparture();
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", stopForPageDeparture);
    window.addEventListener("pagehide", stopForPageDeparture);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      disposed = true;
      setPushToTalkStatus(null);
      setVoiceNoteStream(null);
      pushToTalkToggleRef.current = () => undefined;
      pushToTalkCancelRef.current = () => undefined;
      const recordingWasActive = recorder?.state === "recording";
      endHolding();
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", stopForPageDeparture);
      window.removeEventListener("pagehide", stopForPageDeparture);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearRecordingTimeout();
      endSilenceWatch();
      if (focusRestoreFrame !== null) window.cancelAnimationFrame(focusRestoreFrame);
      if (!recordingWasActive) stream?.getTracks().forEach((track) => track.stop());
      restoreSystemAudio();
    };
  }, [
    appVoiceCaptureEnabled,
    chatViewRootRef,
    composerDraftTarget,
    composerRef,
    correctVoiceTranscript,
    embeddedSideChat,
    environmentId,
    resolveTerminalTargetRef,
    transcriptionOwnerKey,
    writeTranscriptToTerminalRef,
  ]);

  return {
    visiblePushToTalkStatus,
    visiblePushToTalkLabel,
    readyVoiceTranscriptionTask,
    anyBackgroundVoiceTranscriptionActive,
    pushToTalkEnabledRef,
    pushToTalkToggleRef,
    pushToTalkCancelRef,
    voiceNoteStream,
  };
}

export type { ServerProvider };
