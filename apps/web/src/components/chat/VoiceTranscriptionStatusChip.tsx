import { LoaderCircleIcon, MicIcon } from "lucide-react";

import { cancelActiveTranscription } from "../../pushToTalk";
import { cancelActiveVoiceTranscriptCorrection } from "../../voiceTranscriptCorrection";

export type VoiceTranscriptionStatus = "recording" | "loading" | "transcribing" | "refining";

const COMPACT_LABELS: Record<VoiceTranscriptionStatus, string> = {
  recording: "Listening…",
  loading: "Loading…",
  transcribing: "Transcribing…",
  refining: "Refining…",
};

const MINIMAL_LABELS: Record<VoiceTranscriptionStatus, string> = {
  recording: "Live",
  loading: "Loading",
  transcribing: "Text",
  refining: "Refine",
};

/**
 * Composer status chip for push-to-talk dictation.
 *
 * While recording it is a passive "listening" indicator. Once the recording
 * stops it becomes a cancel button for the transcription and the optional
 * correction pass that follows it. Three label widths let the composer status
 * rail collapse the chip as space runs out.
 */
export function VoiceTranscriptionStatusChip({
  status,
  label,
}: {
  readonly status: VoiceTranscriptionStatus;
  readonly label: string | null;
}) {
  const recording = status === "recording";
  return (
    <button
      aria-label={recording ? (label ?? undefined) : `${label} Cancel voice transcription.`}
      className="chat-composer-status-chip pointer-events-auto flex items-center gap-1.5 rounded-full border border-border bg-background/95 px-2.5 py-1 text-xs font-medium text-muted-foreground  disabled:cursor-default"
      data-chat-composer-status-chip="voice"
      disabled={recording}
      onClick={() => {
        cancelActiveTranscription();
        cancelActiveVoiceTranscriptCorrection();
      }}
      role="status"
      aria-live="polite"
      title={recording ? undefined : "Cancel voice transcription"}
      type="button"
    >
      {recording ? (
        <MicIcon aria-hidden className="size-3" />
      ) : (
        <LoaderCircleIcon aria-hidden className="size-3 animate-spin" />
      )}
      <span aria-hidden className="chat-composer-status-label-full">
        {label}
      </span>
      <span aria-hidden className="chat-composer-status-label-compact">
        {COMPACT_LABELS[status]}
      </span>
      <span aria-hidden className="chat-composer-status-label-minimal">
        {MINIMAL_LABELS[status]}
      </span>
      {recording ? null : (
        <span aria-hidden className="text-base leading-none text-foreground/75">
          ×
        </span>
      )}
    </button>
  );
}
