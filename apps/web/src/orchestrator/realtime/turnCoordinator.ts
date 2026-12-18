import type { OrchestratorVoiceProvider } from "@t3tools/contracts";

import { BARGE_IN_SUSTAIN_MS, createBargeInWindow, type BargeInWindow } from "../bargeIn";
import { decideEndOfSpeech } from "../endOfSpeech";
import { readVoiceStop } from "../farewell";
import {
  buildAnnouncementInstructions,
  buildCancelResponseFrames,
  buildDiscardResponseFrames,
  buildInterruptFrames,
  buildResponseCreateFrame,
  buildToolOutputFrame,
  buildToolReplyInstructions,
  isGrokHostedTool,
  isLikelyEchoFragment,
  isLikelyHallucinatedTranscript,
  isResponseCollisionError,
  parseRealtimeEvent,
  parseToolArguments,
} from "../realtimeProtocol";
import {
  GROK_UTTERANCE_SETTLE_MS,
  UTTERANCE_SETTLE_MS,
  shouldCommitUtterance,
  type BufferedUtterance,
  type FlushedUtterance,
} from "../utteranceCoalesce";
import { shouldPlayThinkingCue, type VoiceCue } from "../voiceCues";
import { createWorkingLatch } from "../voiceSessionLifecycle";

import {
  ANNOUNCEMENT_BATCH_MS,
  HEARD_CUE_BY_PROVIDER,
  MAX_ANNOUNCEMENTS_PER_BATCH,
  MAX_HANDLED_TOOL_CALL_IDS,
  PLAYBACK_DRAIN_GRACE_MS,
  TOOL_CALL_TIMEOUT_MS,
  TRACK_DRAIN_LIMIT_MS,
  WORKING_TONE_LIMIT_MS,
  type VoiceSessionCallbacks,
  type VoiceSessionOptions,
  type VoiceSessionState,
} from "./types";

export interface TurnCoordinatorHooks {
  readonly getState: () => VoiceSessionState;
  readonly setState: (next: VoiceSessionState) => void;
  readonly fail: (message: string) => void;
  readonly stop: () => void;
  readonly isStopped: () => boolean;
  readonly isConfigured: () => boolean;
  readonly isHalfDuplex: () => boolean;
  readonly getVoiceProvider: () => OrchestratorVoiceProvider;
  readonly isDataOpen: () => boolean;
  readonly sendFrame: (frame: Record<string, unknown>) => void;
  readonly isAssistantAudible: () => boolean;
  readonly noteActivity: () => void;
  readonly openMicrophone: () => void;
  readonly setMicrophoneEnabled: (enabled: boolean) => void;
  readonly playCue: (cue: VoiceCue) => void;
  readonly setThinkingCue: (waiting: boolean) => void;
  readonly markAudioGenerating: () => void;
  readonly playAudioDelta: (base64: string) => void;
  readonly stopPlayback: () => void;
  readonly stopXaiPlayback: () => void;
  readonly finishAudioGeneration: () => void;
  readonly queuedPlaybackMs: () => number;
  readonly clearPlaybackWatchdog: () => void;
  readonly armPlaybackWatchdog: (limitMs: number) => void;
}

export interface TurnCoordinator {
  isResponseActive(): boolean;
  isUserSpeaking(): boolean;
  isAudioPlaying(): boolean;
  pushBargeInSample(sample: { readonly mic: number; readonly assistant: number }): void;
  onPlaybackDrained(): void;
  abandonStuckWait(): void;
  handleMessage(raw: string): void;
  hush(): void;
  endAfterReply(): void;
  announce(text: string): boolean;
  resetBeforeTransportClose(): void;
  clearWorkingWatchdog(): void;
  clearAwaitingUserAnswer(): void;
  resetWorkingLatch(): void;
}

/**
 * Coordinates the realtime conversation state machine: response gating,
 * announcement batching, tool calls, utterance coalescing, continuation holds,
 * barge-in evaluation, thinking cues, and inbound protocol event dispatch.
 */
export function createTurnCoordinator(
  options: VoiceSessionOptions,
  callbacks: VoiceSessionCallbacks,
  hooks: TurnCoordinatorHooks,
): TurnCoordinator {
  // ── Response gate ──────────────────────────────────────────────
  // Exactly one `response.create` may be in flight. The API accepts a second
  // one as soon as the first finishes, so a turn that called four tools — and
  // the instructions demand `list_threads` before answering anything about
  // current state — used to queue four replies and the orchestrator answered
  // the same question four times over, rephrasing itself each round.
  let responseActive = false;
  let responseRequested = false;
  // Set by endAfterReply: close as soon as the current reply is out.
  let endWhenReplyFinishes = false;
  let pendingReplyRequested = false;
  /**
   * Tool calls that have been handed off and not yet answered.
   *
   * Counted rather than flagged: a turn can make several at once, and the
   * waiting tone has to keep sounding until the last of them comes back.
   */
  let toolCallsInFlight = 0;
  /**
   * Realtime providers may report one function call through more than one
   * completion event shape. The call id is the provider's idempotency key: a
   * duplicate must never execute its side effect again (especially settings
   * updates, which create an agent-facing marker message).
   */
  const handledToolCallIds = new Set<string>();
  /** Last value handed to `onWorkingChange`, so it only fires on a change. */
  const workingLatch = createWorkingLatch(callbacks.onWorkingChange);
  let announcementBatchTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingAnnouncements: Array<string> = [];
  const pendingAnnouncementKeys = new Set<string>();
  let omittedAnnouncementCount = 0;
  // True between output_audio_buffer.started and .stopped — i.e. while the user
  // can still hear the previous answer, which outlasts `response.done`.
  let audioPlaying = false;
  let flushWhenAudioDrains = false;
  /**
   * True while a reply is held back because the user's transcript trailed off
   * mid-thought. Cleared when they carry on, or when the grace elapses.
   */
  let awaitingContinuation = false;
  let continuationTimer: ReturnType<typeof setTimeout> | null = null;
  /** Stops a second hold on the same turn — see `decideEndOfSpeech`. */
  let heldForContinuation = false;
  // True between speech_started and speech_stopped: the user is mid-utterance.
  let userSpeaking = false;
  // VAD has closed this utterance. Used so a late Grok transcript does not
  // play the "heard you" click after the floor is already down.
  let speechStoppedThisUtterance = false;
  let pendingUserUtterance: BufferedUtterance | null = null;
  let lastCommittedUserUtterance: FlushedUtterance | null = null;
  let utteranceFlushTimer: ReturnType<typeof setTimeout> | null = null;
  // Open only while a possible barge-in is being judged; the meter tick feeds it.
  let bargeInWindow: BargeInWindow | null = null;
  let bargeInTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * True from the moment the user's turn is accepted until their answer is
   * audible (or the turn ends without one).
   *
   * This — not `isBusy()` — is what the waiting tone is gated on. Background
   * work makes the session busy too, and beeping through a thread finishing
   * would turn housekeeping into an alarm.
   */
  let awaitingUserAnswer = false;
  /** Guards the first-word click so it fires once per utterance, not per word. */
  let heardCuePlayedThisUtterance = false;
  /** See {@link WORKING_TONE_LIMIT_MS}. */
  let workingWatchdog: ReturnType<typeof setTimeout> | null = null;

  /**
   * Reconciles the waiting tone with the current state.
   *
   * Called from every transition that can change the answer rather than having
   * each one start or stop the loop itself: scattered start/stop calls are how
   * a tone gets left running after the state it described has passed.
   */
  const syncThinkingCue = () => {
    const waiting = shouldPlayThinkingCue({
      awaitingUserAnswer,
      assistantAudible: hooks.isAssistantAudible(),
      userSpeaking,
      // A tool call in flight, or a reply queued behind one: the assistant
      // owns the floor even though nothing is coming out of the speaker.
      assistantWorking: toolCallsInFlight > 0 || pendingReplyRequested,
    });
    // Reported even when there is no cue player — the visual signal must not
    // depend on whether audio could be initialised.
    workingLatch.report(waiting);
    if (waiting) {
      if (workingWatchdog === null) {
        workingWatchdog = setTimeout(giveUpStuckWait, WORKING_TONE_LIMIT_MS);
      }
    } else if (workingWatchdog !== null) {
      clearTimeout(workingWatchdog);
      workingWatchdog = null;
    }
    hooks.setThinkingCue(waiting);
  };

  /**
   * Gives the floor back after a wait that never ended.
   *
   * Every flag here is one that only something else was ever going to clear, so
   * clearing them is the whole point: whatever was awaited is not coming, and
   * the session's job now is to be usable again rather than accurate about a
   * turn nobody can finish. The microphone is reopened too — on half duplex it
   * may have been closed for a reply that never arrived, which is the version of
   * this that leaves someone talking to a session that cannot hear them.
   */
  const abandonStuckWait = () => {
    workingWatchdog = null;
    awaitingUserAnswer = false;
    pendingReplyRequested = false;
    responseRequested = false;
    responseActive = false;
    toolCallsInFlight = 0;
    syncThinkingCue();
    if (hooks.isConfigured() && !hooks.isStopped()) hooks.setMicrophoneEnabled(true);
    if (hooks.getState() !== "error" && !audioPlaying) hooks.setState("listening");
  };

  /**
   * The watchdog's version of giving up: the wait is abandoned *and said so*.
   *
   * From the user's ear "pulse, then silence" is identical to "the answer is
   * about to play"; the knock is what makes the silence after it mean "the
   * floor is yours" rather than "keep waiting". Only the timeout plays it —
   * the other abandonment (a suspended microphone) is announced as `deaf` by
   * its own path, and two knocks back to back would say two things went wrong.
   */
  const giveUpStuckWait = () => {
    hooks.playCue("dropped");
    abandonStuckWait();
  };

  /**
   * Whether the model is mid-thought and must not be spoken over.
   *
   * Tool calls count. Between the response that *made* a tool call finishing
   * and the reply that follows it, no response is active and none is requested
   * — so a world event arriving in that window used to fire a `response.create`
   * straight into the middle of the agent's work. Two responses then raced: the
   * announcement and the reply to the tool output, which is how the same answer
   * came out twice and why an internal event read as an interruption rather
   * than something waiting its turn.
   */
  const isBusy = () => responseActive || responseRequested || toolCallsInFlight > 0;

  const sendResponseRequest = (instructions?: string) => {
    responseRequested = true;
    hooks.sendFrame(buildResponseCreateFrame(instructions));
  };

  /** Ask the model to answer what is already in the conversation. */
  const requestReply = () => {
    if (isBusy()) {
      // Several tool results in one turn collapse into a single reply.
      pendingReplyRequested = true;
      return;
    }
    // Instructed, not bare. Left to itself this response opened with the same
    // acknowledgement the model had just said before the tool call — audible
    // twice, even though the transcript deduplicated the second copy.
    sendResponseRequest(
      options.realtimeCall?.toolReplyInstructions ?? buildToolReplyInstructions(),
    );
  };

  const drainAnnouncements = (): string => {
    const lines = [...pendingAnnouncements];
    if (omittedAnnouncementCount > 0) {
      lines.push(
        `${omittedAnnouncementCount} additional update${omittedAnnouncementCount === 1 ? "" : "s"} arrived; mention the backlog briefly without listing it.`,
      );
    }
    pendingAnnouncements.length = 0;
    pendingAnnouncementKeys.clear();
    omittedAnnouncementCount = 0;
    return lines.join(" ");
  };

  const clearAnnouncements = () => {
    pendingAnnouncements.length = 0;
    pendingAnnouncementKeys.clear();
    omittedAnnouncementCount = 0;
  };

  /**
   * Ask the model to volunteer something the user did not ask about.
   *
   * Queued while the user is mid-utterance, not just while the model is busy.
   * `isBusy()` only knows about responses, so a thread finishing while someone
   * was halfway through a sentence started the announcement immediately and
   * talked straight over them. News can always wait; a sentence cannot be
   * un-interrupted.
   */
  const requestAnnouncement = (text: string) => {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    const key = trimmed.replace(/\s+/g, " ").toLocaleLowerCase();
    if (pendingAnnouncementKeys.has(key)) return;
    pendingAnnouncementKeys.add(key);
    if (pendingAnnouncements.length < MAX_ANNOUNCEMENTS_PER_BATCH) {
      pendingAnnouncements.push(trimmed);
    } else {
      omittedAnnouncementCount += 1;
    }
    if (isBusy() || userSpeaking || awaitingContinuation) return;

    // Every event used to become its own spoken response the instant it
    // arrived, so a handful of transitions landing together — a thread
    // finishing, another wanting approval — came out as several separate
    // utterances, each one a fresh interruption. They are gathered for a beat
    // first and said as one instead. A pathological burst is summarized rather
    // than copied wholesale into the model context; the wait is short enough
    // to be invisible for a single event, which is the common case.
    if (announcementBatchTimer !== null) return;
    announcementBatchTimer = setTimeout(() => {
      announcementBatchTimer = null;
      if (pendingAnnouncements.length === 0) return;
      // Conditions can change during the wait — the user may have started
      // talking — so this re-checks rather than assuming what it saw before.
      if (isBusy() || userSpeaking || awaitingContinuation) return;
      const batched = drainAnnouncements();
      sendResponseRequest(buildAnnouncementInstructions(batched));
    }, ANNOUNCEMENT_BATCH_MS);
  };

  const flushPendingResponse = () => {
    // Answering the user outranks volunteering news. Anything still queued
    // rides the next completion rather than being dropped, so simultaneous
    // events are merged into one utterance instead of talking over each other.
    if (pendingReplyRequested) {
      pendingReplyRequested = false;
      sendResponseRequest(
        options.realtimeCall?.toolReplyInstructions ?? buildToolReplyInstructions(),
      );
      return;
    }
    if (pendingAnnouncements.length > 0) {
      const text = drainAnnouncements();
      sendResponseRequest(buildAnnouncementInstructions(text));
    }
  };

  /** One transition for WebRTC buffer events and Grok's local PCM queue. */
  const onPlaybackDrained = () => {
    hooks.clearPlaybackWatchdog();
    if (!audioPlaying) return;
    audioPlaying = false;
    // The "let me check that…" pause begins exactly here. Nothing else
    // re-evaluates the tone on the way out of audible speech.
    syncThinkingCue();
    if (hooks.isHalfDuplex() && hooks.isConfigured()) hooks.setMicrophoneEnabled(true);
    if (endWhenReplyFinishes && !responseActive) {
      endWhenReplyFinishes = false;
      callbacks.onEndedByVoice?.();
      hooks.stop();
      return;
    }
    if (hooks.getState() !== "error") hooks.setState("listening");
    if (flushWhenAudioDrains) {
      flushWhenAudioDrains = false;
      flushPendingResponse();
    }
  };

  const clearContinuationHold = () => {
    if (continuationTimer !== null) {
      clearTimeout(continuationTimer);
      continuationTimer = null;
    }
    awaitingContinuation = false;
  };

  const clearUtteranceFlush = () => {
    if (utteranceFlushTimer === null) return;
    clearTimeout(utteranceFlushTimer);
    utteranceFlushTimer = null;
  };

  /**
   * Closes the user's floor after one committed transcript.
   *
   * Kept as one transition because the sound and waiting state describe the
   * same fact: the utterance landed and an answer is now owed. In particular,
   * a continuation timeout must not request a reply without making this
   * transition, or the longest intentional pause is also the least legible.
   */
  const acceptCommittedUserTurn = () => {
    if (awaitingUserAnswer) return;
    hooks.playCue("accepted");
    awaitingUserAnswer = true;
    syncThinkingCue();
  };

  /**
   * Decides whether the just-transcribed utterance was actually finished.
   *
   * The server has already created a response by the time the transcript
   * arrives — `create_response` fires off the VAD, which cannot read. So an
   * unfinished-sounding turn is handled by cancelling that response and waiting;
   * if the user carries on, their continuation is answered as one turn, and if
   * they do not, the grace expires and the reply is requested anyway so the
   * conversation cannot hang.
   *
   * Cancel-only: nothing of the user's is playing, and clearing the output
   * buffer would cut off anything that is.
   */
  const handleUtteranceEnd = (text: string) => {
    const decision = decideEndOfSpeech({ text, waitedAlready: heldForContinuation });
    if (decision.kind === "discard") {
      // A noise opened the turn and the server already started answering it.
      // Cancel that and say nothing: the correct reply to a door closing is
      // silence, not "I didn't catch that".
      heldForContinuation = false;
      clearContinuationHold();
      awaitingUserAnswer = false;
      syncThinkingCue();
      // Discard, not protect: this response is the answer to a noise, so its
      // audio is exactly what must not be heard.
      hooks.stopXaiPlayback();
      for (const frame of buildDiscardResponseFrames()) hooks.sendFrame(frame);
      responseRequested = false;
      callbacks.onNoiseIgnored?.();
      return;
    }
    if (decision.kind === "answer") {
      heldForContinuation = false;
      clearContinuationHold();
      // The turn is closed and accepted: this is the "heard you" moment. The
      // thinking loop runs from here until the answer is audible, so a long
      // tool call sounds like work rather than a dead session.
      acceptCommittedUserTurn();
      // Server VAD is supposed to create the reply. Grok often transcribes
      // without ever sending speech_started/stopped, so nobody is answering
      // unless we ask.
      if (!speechStoppedThisUtterance && !isBusy()) requestReply();
      return;
    }
    // Held for a continuation — deliberately silent. A beep here would be the
    // session announcing it is waiting, over someone still mid-thought.
    awaitingUserAnswer = false;
    syncThinkingCue();
    heldForContinuation = true;
    awaitingContinuation = true;
    // Same: the reply being held back is the one whose audio has to stop. Left
    // to play, its opening words came out, and the reply that eventually
    // answered the finished sentence opened with the same ones.
    hooks.stopXaiPlayback();
    for (const frame of buildDiscardResponseFrames()) hooks.sendFrame(frame);
    responseRequested = false;
    if (continuationTimer !== null) clearTimeout(continuationTimer);
    continuationTimer = setTimeout(() => {
      continuationTimer = null;
      awaitingContinuation = false;
      // They trailed off and left it there. Answer what was said rather than
      // leaving an open microphone and no reply. `requestReply` owns the busy
      // case: it queues behind real work instead of silently abandoning the
      // answer this acknowledgement promises.
      if (userSpeaking) return;
      acceptCommittedUserTurn();
      requestReply();
    }, decision.graceMs);
  };

  const commitUserUtterance = (pending: BufferedUtterance) => {
    if (isLikelyHallucinatedTranscript(pending.text, options.language)) return;
    // Silent reasoning and tool work are not echo. Filtering throughout the
    // whole response lifecycle dropped legitimate short commands such as
    // "open settings" while the assistant was making no sound at all.
    if (isLikelyEchoFragment(pending.text, hooks.isAssistantAudible())) return;
    if (
      !shouldCommitUtterance({
        pending,
        lastCommitted: lastCommittedUserUtterance,
        nowMs: Date.now(),
      })
    ) {
      return;
    }
    lastCommittedUserUtterance = { ...pending, atMs: Date.now() };
    hooks.noteActivity();
    callbacks.onTranscript?.({ role: "user", text: pending.text });
    handleUtteranceEnd(pending.text);
  };

  const scheduleUserUtteranceFlush = () => {
    clearUtteranceFlush();
    utteranceFlushTimer = setTimeout(
      () => {
        utteranceFlushTimer = null;
        const pending = pendingUserUtterance;
        if (pending === null || userSpeaking) return;
        pendingUserUtterance = null;
        commitUserUtterance(pending);
      },
      hooks.getVoiceProvider() === "xai" ? GROK_UTTERANCE_SETTLE_MS : UTTERANCE_SETTLE_MS,
    );
  };

  const noteUserTranscript = (text: string, itemId?: string) => {
    const pending = itemId === undefined ? { text } : { text, itemId };
    // OpenAI emits one completed event per turn. Grok Voice emits several —
    // partials, then the same finished line again — so only that backend
    // waits for the utterance to settle.
    if (hooks.getVoiceProvider() !== "xai") {
      commitUserUtterance(pending);
      return;
    }
    pendingUserUtterance = pending;
    if (userSpeaking) {
      clearUtteranceFlush();
      return;
    }
    scheduleUserUtteranceFlush();
  };

  const closeBargeInWindow = () => {
    if (bargeInTimer !== null) {
      clearTimeout(bargeInTimer);
      bargeInTimer = null;
    }
    bargeInWindow = null;
  };

  /**
   * What to send to silence a reply. A finished one has nothing left to cancel,
   * and the server reports a cancel of nothing as an error; on Grok the audio
   * left is all local, already stopped, so the server has nothing to do at all.
   */
  const cutReplyFrames = (generating: boolean): ReadonlyArray<Record<string, unknown>> => {
    if (generating) return buildInterruptFrames();
    return hooks.getVoiceProvider() === "xai" ? [] : [{ type: "output_audio_buffer.clear" }];
  };

  /**
   * Called when the server reports input speech while the assistant is talking.
   *
   * The server has been told not to interrupt on its own, so nothing has been
   * cancelled yet. Watch the microphone for a moment: if the sound sustains it
   * is someone talking and the response is cut; if it decays — a cup, a
   * keyboard, a door — the orchestrator simply keeps speaking, which is what it
   * should have been doing all along.
   */
  const considerBargeIn = () => {
    // Opted out: the orchestrator finishes its sentence no matter what the room
    // does. On a phone speaker its own voice returns through the microphone,
    // and no amount of level analysis is completely reliable against that.
    if (options.interruptWhileSpeaking === false) return;
    // A reply usually finishes generating long before it finishes playing (Grok
    // by many seconds), so the part still being heard counts as speaking too.
    if ((!responseActive && !audioPlaying) || bargeInTimer !== null) return;
    const window = createBargeInWindow();
    bargeInWindow = window;
    bargeInTimer = setTimeout(() => {
      bargeInTimer = null;
      bargeInWindow = null;
      if (!responseActive && !audioPlaying) return;
      if (!window.verdict()) {
        // Speech has gaps, and the server will not report the start of this
        // speech again: while they are still talking, keep judging. A noise
        // decays well before the server reports the end of it.
        if (userSpeaking) considerBargeIn();
        else callbacks.onNoiseIgnored?.();
        return;
      }
      const generating = responseActive;
      hooks.stopXaiPlayback();
      for (const frame of cutReplyFrames(generating)) hooks.sendFrame(frame);
      // The gate has to reopen here: a cancelled response still emits
      // `response.done`, but clearing eagerly keeps a cancel that races with
      // completion from stranding the session mute.
      responseRequested = false;
    }, BARGE_IN_SUSTAIN_MS);
  };

  const handleToolCall = async (callId: string, name: string, argumentsJson: string) => {
    if (handledToolCallIds.has(callId)) return;
    handledToolCallIds.add(callId);
    if (handledToolCallIds.size > MAX_HANDLED_TOOL_CALL_IDS) {
      const oldest = handledToolCallIds.values().next().value;
      if (oldest !== undefined) handledToolCallIds.delete(oldest);
    }
    toolCallsInFlight += 1;
    syncThinkingCue();
    try {
      // Bounded, because a tool call in flight now holds back announcements and
      // keeps the waiting tone running. Without a ceiling one hung request —
      // an unreachable environment, a request that never settles — would wedge
      // the whole session silently, with the tone pulsing over it forever.
      const result = await Promise.race([
        callbacks.onToolCall({ name, args: parseToolArguments(argumentsJson) }),
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error("That took too long.")), TOOL_CALL_TIMEOUT_MS);
        }),
      ]);
      hooks.sendFrame(buildToolOutputFrame({ callId, output: result }));
    } catch (cause) {
      // Report the failure back into the conversation so the model can tell the
      // user, rather than silently leaving the call unanswered and hanging.
      hooks.sendFrame(
        buildToolOutputFrame({
          callId,
          output: { error: cause instanceof Error ? cause.message : "tool failed" },
        }),
      );
    }
    toolCallsInFlight = Math.max(0, toolCallsInFlight - 1);
    // One reply per batch of tool calls, not one per call.
    requestReply();
    // After `requestReply`, so the queued-reply case keeps the tone running
    // rather than dropping it for the gap before the answer starts.
    syncThinkingCue();
  };

  const endAfterReply = (): void => {
    if (hooks.getState() === "idle") return;
    // Nothing is being said, so there is no farewell to wait for. A reply
    // can be finished generating and still be playing: that one is waited for.
    if (!responseActive && !responseRequested && !audioPlaying) {
      callbacks.onEndedByVoice?.();
      hooks.stop();
      return;
    }
    endWhenReplyFinishes = true;
  };

  const handleMessage = (raw: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    const voiceProvider = hooks.getVoiceProvider();
    const event = parseRealtimeEvent(parsed, voiceProvider);
    switch (event.kind) {
      case "user-transcript":
        // Grok Voice emits several completed transcripts for one spoken turn.
        // Buffer here and commit once the utterance settles, or one "hello"
        // becomes four user messages and four model replies.
        noteUserTranscript(event.text, event.itemId);
        return;
      case "assistant-transcript": {
        const { stop: voiceStopped, words } = readVoiceStop(event.text);
        if (words) callbacks.onTranscript?.({ role: "assistant", text: words });
        if (voiceStopped) endAfterReply();
        return;
      }
      case "tool-call":
        if (voiceProvider === "xai" && isGrokHostedTool(event.name)) return;
        void handleToolCall(event.callId, event.name, event.argumentsJson);
        return;
      case "session-configured":
        // The language pin and instructions are live; the microphone can open.
        // The `mic-open` cue plays inside `openMicrophone` itself.
        hooks.openMicrophone();
        return;
      case "user-transcript-delta":
        // The first words of this utterance came back as text: the system can
        // demonstrably hear them. Once only — a click per word would be a
        // typewriter — and reset when the next utterance begins. Never after
        // the VAD has closed the floor, where it would read as "you cannot
        // talk anymore". Providers whose event ordering makes that guard a
        // coin flip get no click at all — see HEARD_CUE_BY_PROVIDER.
        if (
          HEARD_CUE_BY_PROVIDER[voiceProvider] === "first-delta" &&
          !heardCuePlayedThisUtterance &&
          !speechStoppedThisUtterance
        ) {
          heardCuePlayedThisUtterance = true;
          hooks.playCue("heard");
        }
        hooks.noteActivity();
        // Keep the latest cumulative text so a missing `completed` still
        // commits what they said when the VAD closes the turn.
        if (event.text.length > 0) {
          pendingUserUtterance =
            event.itemId === undefined
              ? { text: event.text }
              : { text: event.text, itemId: event.itemId };
          // Grok's documented order is speech_stopped, then the first
          // `.updated` delta. Flushing only on VAD stop left pending empty,
          // and a missing `.completed` then never registered the utterance —
          // the orb stayed on "listening". Commit once they have paused.
          if (voiceProvider === "xai") {
            if (userSpeaking) clearUtteranceFlush();
            else scheduleUserUtteranceFlush();
          }
        }
        return;
      case "user-speech-started":
        userSpeaking = true;
        speechStoppedThisUtterance = false;
        heardCuePlayedThisUtterance = false;
        clearUtteranceFlush();
        hooks.noteActivity();
        // They have the floor again; nothing should be sounding under them.
        awaitingUserAnswer = false;
        syncThinkingCue();
        // They carried on: this is the rest of the thought, so stop waiting and
        // let the combined turn be answered when it genuinely ends.
        clearContinuationHold();
        considerBargeIn();
        return;
      case "user-speech-stopped":
        userSpeaking = false;
        speechStoppedThisUtterance = true;
        hooks.noteActivity();
        if (pendingUserUtterance !== null) scheduleUserUtteranceFlush();
        // Anything queued while they were talking goes out now that they have
        // stopped — but only if nothing else is in flight, and never while a
        // reply is being held for a continuation. Without this an announcement
        // that arrived mid-sentence could sit in the queue indefinitely when the
        // turn produced no response of its own to ride out on.
        if (!isBusy() && !awaitingContinuation && pendingAnnouncements.length > 0) {
          flushPendingResponse();
        }
        // Otherwise only an end marker; the barge-in verdict is timed off the
        // level window, and this fires a full silence-duration later.
        return;
      case "speaking-started":
        hooks.noteActivity();
        audioPlaying = true;
        // The answer is arriving, so the wait is over and the tone stops. Set
        // before syncing: the gate reads `assistantAudible()`, which this drives.
        awaitingUserAnswer = false;
        syncThinkingCue();
        // Close the microphone for the duration rather than trying to tell the
        // echo apart from the user afterwards.
        if (hooks.isHalfDuplex()) hooks.setMicrophoneEnabled(false);
        hooks.setState("speaking");
        return;
      case "assistant-audio-done":
        hooks.finishAudioGeneration();
        return;
      case "speaking-stopped":
        onPlaybackDrained();
        return;
      case "response-started":
        hooks.markAudioGenerating();
        // A response that begins while the previous one is still audible, and
        // that nothing here asked for, is the server answering something it
        // heard during playback — in practice the orchestrator's own voice
        // returning through a phone speaker. Both reported mobile symptoms come
        // from letting it run: it re-answers the question already being
        // answered, which reads as the assistant rewording the same point, and
        // its audio cuts over the tail of the sentence still playing.
        //
        // `interrupt_response: false` stops the server cancelling the first
        // response, but `create_response: true` still spawns this second one.
        // Cancelling it here is the only place that distinction can be made,
        // and it holds whatever the device is — unlike closing the microphone,
        // which depends on recognising the device as echo-prone first.
        if (hooks.isAssistantAudible() && !responseRequested && pendingAnnouncements.length === 0) {
          // Cancel only — the audio still playing belongs to the response being
          // protected, so clearing the output buffer would cut it off.
          for (const frame of buildCancelResponseFrames()) hooks.sendFrame(frame);
          callbacks.onNoiseIgnored?.();
          return;
        }
        responseRequested = false;
        responseActive = true;
        // Tool output sent *before* this response began is already visible to
        // it, so a reply queued by a second tool call in the same batch would
        // answer the same question twice. That is the repeated-answer bug: two
        // tools in one turn produced one reply here and an identical one from
        // the flush on completion. A tool call made *during* this response sets
        // the flag again afterwards, which is the case that must still queue.
        pendingReplyRequested = false;
        return;
      case "response-finished":
        if (event.usage !== undefined) callbacks.onUsage?.(event.usage);
        hooks.noteActivity();
        responseActive = false;
        responseRequested = false;
        // Nothing more is coming for this turn — including the case where it
        // produced no audio at all, which would otherwise leave the tone
        // pulsing over a finished conversation.
        awaitingUserAnswer = false;
        syncThinkingCue();
        closeBargeInWindow();
        // Nothing is playing, so the microphone may reopen immediately.
        if (hooks.isHalfDuplex() && hooks.isConfigured() && !audioPlaying) {
          hooks.setMicrophoneEnabled(true);
        }
        // `response.done` means the server finished generating, not that the
        // user finished hearing it: audio already handed to the output buffer
        // is still playing. Starting the next response here truncated the tail
        // of the current one, which is why a queued announcement arriving mid
        // answer cut the sentence in half. Wait for the buffer to drain.
        if (audioPlaying) {
          if (pendingReplyRequested || pendingAnnouncements.length > 0) {
            flushWhenAudioDrains = true;
          }
          // It does mean no *further* audio is coming for this response, which
          // is the only thing the PCM queue was waiting to be told. It used to
          // learn that solely from `response.output_audio.done`, so a response
          // that ended without one — cancelled, errored, or with a stray delta
          // after it that reset the flag — left a queue that drained to empty
          // and then sat there, mic shut, on "Speaking" for good.
          if (voiceProvider === "xai") {
            hooks.finishAudioGeneration();
          } else {
            // No queue to measure on the media-track transport; only a ceiling.
            hooks.armPlaybackWatchdog(TRACK_DRAIN_LIMIT_MS);
          }
          return;
        }
        // The user asked to be left alone and has now heard the reply that said
        // so. Closing before this point would have cut the goodbye in half.
        if (endWhenReplyFinishes) {
          endWhenReplyFinishes = false;
          callbacks.onEndedByVoice?.();
          hooks.stop();
          return;
        }
        if (hooks.getState() !== "error") hooks.setState("listening");
        flushPendingResponse();
        return;
      case "error":
        // A rejected request never produces `response.created`, so clear the
        // in-flight flag or the gate would close forever and the orchestrator
        // would go mute.
        responseRequested = false;
        // In-band error events are not session death: the API reports benign
        // conditions this way (a response.create colliding with an active
        // response, a rejected frame), and the audio/data channel stays live.
        // Latching "error" here would strand a working session in a state the
        // UI treats as terminal. Report it; let connection failures surface
        // through the negotiation path instead.
        if (hooks.isDataOpen()) {
          // A collision is the user talking over a reply that was already
          // being generated. It is not a fault and there is nothing for them
          // to dismiss — say "that did not land" in the only register that
          // works mid-conversation, and leave the error channel for faults.
          if (isResponseCollisionError(event.message)) {
            hooks.playCue("dropped");
            callbacks.onNoiseIgnored?.();
            return;
          }
          callbacks.onError?.(event.message);
        } else {
          hooks.fail(event.message);
        }
        return;
      case "assistant-audio-delta":
        // OpenAI delivers audio on the WebRTC track; Grok sends PCM on the socket.
        if (voiceProvider !== "xai") return;
        hooks.markAudioGenerating();
        hooks.playAudioDelta(event.audio);
        if (!audioPlaying) {
          hooks.noteActivity();
          audioPlaying = true;
          awaitingUserAnswer = false;
          syncThinkingCue();
          if (hooks.isHalfDuplex()) hooks.setMicrophoneEnabled(false);
          hooks.setState("speaking");
        }
        // Pushed out by every chunk that arrives, so only a queue that stops
        // draining ever reaches it.
        hooks.armPlaybackWatchdog(hooks.queuedPlaybackMs() + PLAYBACK_DRAIN_GRACE_MS);
        return;
      case "ignored":
        return;
    }
  };

  return {
    isResponseActive: () => responseActive,
    isUserSpeaking: () => userSpeaking,
    isAudioPlaying: () => audioPlaying,
    pushBargeInSample: (sample) => {
      bargeInWindow?.push(sample);
    },
    onPlaybackDrained,
    abandonStuckWait,
    handleMessage,
    hush: () => {
      if (!responseActive && !audioPlaying) return;
      hooks.stopPlayback();
      for (const frame of cutReplyFrames(responseActive)) hooks.sendFrame(frame);
      responseRequested = false;
      closeBargeInWindow();
      // Anything queued was going to be spoken next; being told to be quiet
      // means that too, not just the sentence in progress.
      clearAnnouncements();
      pendingReplyRequested = false;
      audioPlaying = false;
      flushWhenAudioDrains = false;
      hooks.clearPlaybackWatchdog();
      // Cancelling clears the output buffer, which may not emit a stop event.
      if (hooks.isHalfDuplex() && hooks.isConfigured()) hooks.setMicrophoneEnabled(true);
      if (hooks.getState() !== "error") hooks.setState("listening");
    },
    endAfterReply,
    // Returns whether the text was actually accepted. Callers used to treat
    // this as fire-and-forget, then mark the announcement delivered — and the
    // silent no-op below meant "delivered" while the user heard nothing.
    announce: (text) => {
      const currentState = hooks.getState();
      if (currentState !== "listening" && currentState !== "speaking") return false;
      // Through the same gate as tool replies: announcing over an in-flight
      // response is the other way duplicate speech got queued up.
      requestAnnouncement(text);
      return true;
    },
    resetBeforeTransportClose: () => {
      closeBargeInWindow();
      userSpeaking = false;
      responseActive = false;
      responseRequested = false;
      pendingReplyRequested = false;
      // The session is going away; nothing will come back to decrement it, and a
      // stale count would keep the waiting tone running into the next session.
      toolCallsInFlight = 0;
      if (announcementBatchTimer !== null) {
        clearTimeout(announcementBatchTimer);
        announcementBatchTimer = null;
      }
      clearAnnouncements();
      audioPlaying = false;
      flushWhenAudioDrains = false;
      clearUtteranceFlush();
      pendingUserUtterance = null;
      lastCommittedUserUtterance = null;
    },
    clearWorkingWatchdog: () => {
      if (workingWatchdog !== null) {
        clearTimeout(workingWatchdog);
        workingWatchdog = null;
      }
    },
    clearAwaitingUserAnswer: () => {
      awaitingUserAnswer = false;
    },
    resetWorkingLatch: () => {
      // The "working" report is stateful on the consumer side: stopping mid tool
      // call left the last report as true, and the next session's closure starts
      // its own dedupe at false — so nobody would ever say false again, and the
      // orb went on telling the user they could not speak.
      workingLatch.reset();
    },
  };
}
