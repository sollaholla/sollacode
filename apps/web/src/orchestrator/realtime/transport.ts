import {
  OPENAI_REALTIME_CALLS_URL,
  ORCHESTRATOR_REALTIME_TOKEN_PATH,
  type OrchestratorVoiceProvider,
} from "@t3tools/contracts";
import {
  buildXaiRealtimeWebsocketUrl,
  xaiClientSecretProtocol,
} from "@t3tools/shared/orchestratorVoice";

import {
  buildSessionUpdate,
  describeNegotiationFailure,
  type RealtimeFunctionTool,
} from "../realtimeProtocol";
import {
  DISCONNECTED_GRACE_MS,
  isConnectionLostState,
  isConnectionUnstableState,
} from "../reconnect";

import { joinUrl, type RealtimeTokenResponse, type VoiceSessionOptions } from "./types";

export interface RealtimeTransportHooks {
  readonly isStopped: () => boolean;
  readonly isConfigured: () => boolean;
  readonly isHalfDuplex: () => boolean;
  readonly getVoiceProvider: () => OrchestratorVoiceProvider;
  readonly setMicrophoneEnabled: (enabled: boolean) => void;
  readonly reconcileMicrophoneFloor: () => void;
  readonly onConnectionLost: () => void;
  readonly onPeerCreated: () => void;
  readonly onRemoteStream: (stream: MediaStream) => void;
  readonly onMessage: (raw: string) => void;
  readonly armConfigureTimeout: () => void;
  readonly startPcmCapture: () => void;
  readonly onStoppedDuringNegotiation: () => void;
}

export interface RealtimeTransport {
  acquireToken(): Promise<RealtimeTokenResponse>;
  isDataOpen(): boolean;
  send(frame: Record<string, unknown>): void;
  instruct(text: string): void;
  createPeerConnection(): void;
  discardUnusedPeerConnection(): void;
  attachOutgoingTracks(stream: MediaStream): void;
  connectOpenAiWebRtc(token: RealtimeTokenResponse): Promise<void>;
  connectXaiWebsocket(token: RealtimeTokenResponse): Promise<void>;
  clearUnstableWatch(): void;
  resetConnectionState(): void;
  closeDataChannels(): void;
  closePeerAndListeners(): void;
}

/**
 * Owns token/call acquisition, OpenAI WebRTC and xAI WebSocket transports,
 * frame I/O, ICE disconnect grace timers, and document visibility recovery.
 */
export function createRealtimeTransport(
  options: VoiceSessionOptions,
  hooks: RealtimeTransportHooks,
): RealtimeTransport {
  let peer: RTCPeerConnection | null = null;
  let channel: RTCDataChannel | null = null;
  let socket: WebSocket | null = null;
  /** An agent call's instructions, and what it was told since (see `instruct`). */
  let callInstructions: { base: string; notes: string[] } | null = null;
  let callTools: ReadonlyArray<RealtimeFunctionTool> = [];
  // True once the peer has actually reached "connected". Until then there is no
  // connection to lose, and a state change is a negotiation problem rather than
  // a drop — see the connectionstatechange handler.
  let established = false;
  // Held while `disconnected` is being given a chance to recover.
  let unstableTimer: ReturnType<typeof setTimeout> | null = null;

  const clearUnstableWatch = () => {
    if (unstableTimer === null) return;
    clearTimeout(unstableTimer);
    unstableTimer = null;
  };

  const isDataOpen = () => socket?.readyState === WebSocket.OPEN || channel?.readyState === "open";

  const send = (frame: Record<string, unknown>) => {
    const payload = JSON.stringify(frame);
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(payload);
      return;
    }
    if (channel?.readyState === "open") {
      channel.send(payload);
    }
  };

  /**
   * Hands the floor back before the page is suspended.
   *
   * Half duplex closes the microphone while the assistant is audible, and the
   * decision to reopen it is made by the level meter — which runs on
   * `requestAnimationFrame` and therefore *stops entirely* when the phone
   * locks. Lock the phone while an answer is playing, which is the ordinary
   * case, and the microphone is left closed with the only thing that would have
   * reopened it no longer running. Unlock and talk, and nothing reaches the
   * server: voice looks live and hears nothing.
   *
   * While hidden the echo protection cannot function anyway — there are no
   * levels to protect against with — so a closed microphone protects nothing
   * and costs everything. The event-driven path (`speaking-started` /
   * `speaking-stopped`) keeps working over the data channel and stays in
   * charge; this only makes sure the meter's decision is not left latched.
   */
  const onPageHidden = () => {
    // A disconnect grace timer scheduled while visible can expire immediately
    // when a throttled page wakes, before ICE gets a chance to report recovery.
    // Visibility recovery below starts a fresh grace window if it is still
    // needed.
    clearUnstableWatch();
    if (!hooks.isConfigured() || !hooks.isHalfDuplex()) return;
    hooks.setMicrophoneEnabled(true);
  };

  /**
   * Recovers a session the platform suspended while the app was in the
   * background.
   *
   * Coming back to a connection that is really gone is exactly a drop, so it is
   * reported as one and the existing reconnect path takes it from there —
   * including the rising cue that means "you can talk now".
   *
   * Which states count is the whole of it, and getting that wrong is worse than
   * not checking at all. `disconnected` is transient *by specification*, and it
   * is what an unlocking phone reports for a second or two while ICE re-runs
   * its checks; reporting a drop on sight of it tore down sessions that were
   * about to recover on their own. This defers to the same grace the connection
   * handler uses rather than keeping a second opinion about it.
   */
  const onPageVisible = () => {
    if (socket !== null) {
      if (socket.readyState !== WebSocket.OPEN) hooks.onConnectionLost();
      return;
    }
    const connection = peer;
    if (connection === null) return;
    const peerState = connection.connectionState;
    if (peerState === undefined) return;
    hooks.reconcileMicrophoneFloor();
    if (isConnectionLostState(peerState)) {
      hooks.onConnectionLost();
      return;
    }
    if (!isConnectionUnstableState(peerState)) return;
    if (unstableTimer !== null) return;
    unstableTimer = setTimeout(() => {
      unstableTimer = null;
      if (hooks.isStopped() || connection.connectionState === "connected") return;
      hooks.onConnectionLost();
    }, DISCONNECTED_GRACE_MS);
  };

  /**
   * Recovers a session the platform suspended while the app was in the
   * background.
   *
   * Locking a phone suspends the page and the WebRTC connection with it. The
   * screen wake lock stops the screen *timing out*, but it cannot stop someone
   * deliberately locking the device, and nothing in the platform keeps a voice
   * session alive once that happens. What the user saw was an orb that still
   * looked live answering nothing, and the only way out was stopping and
   * starting voice by hand.
   *
   * Coming back to a connection that is no longer up is exactly a drop, so it
   * is reported as one and the existing reconnect path takes it from there —
   * including the rising cue that means "you can talk now", which is the part
   * that makes a silent recovery legible.
   */
  const handleVisibilityChange = () => {
    if (hooks.isStopped() || typeof document === "undefined") return;
    if (document.hidden) {
      onPageHidden();
      return;
    }
    onPageVisible();
  };

  const fetchToken = async (): Promise<RealtimeTokenResponse> => {
    const response = await fetch(joinUrl(options.httpBaseUrl, ORCHESTRATOR_REALTIME_TOKEN_PATH), {
      method: "POST",
      ...(options.bearerToken === null
        ? { credentials: "include" as const }
        : { headers: { authorization: `Bearer ${options.bearerToken}` } }),
    });

    if (!response.ok) {
      // The server sends a plain-text reason for the cases the user can act on
      // — 409 disabled or unconfigured, 402 out of credits — and says nothing
      // revealing for the rest. Show what it sent rather than replacing every
      // failure with one sentence that fits none of them.
      const detail = (await response.text().catch(() => "")).trim();
      const actionable = response.status === 409 || response.status === 402;
      throw new Error(
        actionable && detail.length > 0 ? detail : "Could not start a voice session.",
      );
    }

    return (await response.json()) as RealtimeTokenResponse;
  };

  const callInstructionsText = () =>
    callInstructions === null
      ? ""
      : [callInstructions.base, ...callInstructions.notes].join("\n").slice(0, 24_000);

  /** An agent call's start: Grok Voice over a WebSocket, with the call's own instructions. */
  const startCall = async (
    call: NonNullable<VoiceSessionOptions["realtimeCall"]>,
  ): Promise<RealtimeTokenResponse> => {
    const started = await call.start();
    callInstructions = { base: started.instructions, notes: [] };
    callTools = started.tools;
    return {
      value: started.value,
      model: started.model,
      voice: started.voice,
      provider: "xai",
      transport: "websocket",
    };
  };

  const connectXaiWebsocket = async (token: RealtimeTokenResponse) => {
    const url = token.realtimeUrl ?? buildXaiRealtimeWebsocketUrl(token.model);
    const ws = new WebSocket(url, [xaiClientSecretProtocol(token.value)]);
    socket = ws;
    hooks.startPcmCapture();

    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        if (hooks.isStopped()) {
          ws.close();
          resolve();
          return;
        }
        established = true;
        send(
          buildSessionUpdate({
            authority: options.authority,
            confirmDestructiveActions: options.confirmDestructiveActions,
            language: options.language,
            model: token.model,
            provider: "xai",
            voice: token.voice,
            ...(options.recentHistory !== undefined
              ? { recentHistory: options.recentHistory }
              : {}),
            ...(callInstructions !== null
              ? { call: { instructions: callInstructionsText(), tools: callTools } }
              : {}),
          }) as unknown as Record<string, unknown>,
        );
        hooks.armConfigureTimeout();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error("Could not connect to Grok Voice."));
      };
      const cleanup = () => {
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("error", onError);
      };
      ws.addEventListener("open", onOpen);
      ws.addEventListener("error", onError);
    });

    ws.addEventListener("message", (event: MessageEvent<string | Blob | ArrayBuffer>) => {
      if (typeof event.data !== "string") return;
      hooks.onMessage(event.data);
    });
    ws.addEventListener("close", () => {
      if (hooks.isStopped() || !established) return;
      hooks.onConnectionLost();
    });
  };

  const createPeerConnection = () => {
    const connection = new RTCPeerConnection();
    peer = connection;
    // Registered per session and removed with it, so a stopped session cannot
    // be resurrected by the user unlocking their phone later.
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    hooks.onPeerCreated();

    // A dropped connection is silent from the user's side: the microphone
    // stays open and they keep talking to something that cannot hear them.
    // Surfacing it is what makes an automatic reconnect possible at all.
    connection.onconnectionstatechange = () => {
      if (hooks.isStopped()) return;
      const peerState = connection.connectionState;
      if (peerState === undefined) return;

      if (peerState === "connected") {
        established = true;
        clearUnstableWatch();
        return;
      }

      // A connection that has never been up has not *dropped*. Reporting a
      // negotiation failure here is what broke starting a session outright:
      // this handler called stop(), which set the `stopped` latch, so the
      // in-flight await in start() threw and its catch read the latch as
      // "cancelled by the user" — swallowing the error. The session went
      // quietly back to idle with nothing shown. A setup failure belongs to
      // start()'s own error path, which reports it.
      if (!established) return;

      // Transient by specification: ICE reports `disconnected` whenever
      // connectivity checks lapse, and on a phone it usually comes back
      // within a second or two. Give it that chance before tearing anything
      // down — but keep watching, because sometimes it does not.
      if (isConnectionUnstableState(peerState)) {
        // Backgrounding commonly emits `disconnected` *after* the visibility
        // event. A timer created here would be throttled while hidden and can
        // fire immediately on unlock, before ICE has had a chance to recover.
        // The visibility handler starts a fresh, full grace window on return.
        if (typeof document !== "undefined" && document.hidden) {
          clearUnstableWatch();
          return;
        }
        if (unstableTimer !== null) return;
        unstableTimer = setTimeout(() => {
          unstableTimer = null;
          if (hooks.isStopped() || connection.connectionState === "connected") return;
          hooks.onConnectionLost();
        }, DISCONNECTED_GRACE_MS);
        return;
      }

      clearUnstableWatch();
      if (!isConnectionLostState(peerState)) return;
      hooks.onConnectionLost();
    };
    connection.ontrack = (event) => {
      if (hooks.isStopped()) return;
      const [stream] = event.streams;
      if (stream) {
        hooks.onRemoteStream(stream);
      }
    };
  };

  const attachOutgoingTracks = (stream: MediaStream) => {
    const connection = peer;
    if (connection === null) return;
    for (const track of stream.getAudioTracks()) {
      // Muted until the session is configured; see openMicrophone.
      track.enabled = false;
      connection.addTrack(track, stream);
    }
  };

  const connectOpenAiWebRtc = async (token: RealtimeTokenResponse) => {
    const connection = peer;
    if (connection === null) return;
    const dataChannel = connection.createDataChannel("oai-events");
    channel = dataChannel;
    dataChannel.addEventListener("open", () => {
      send(
        buildSessionUpdate({
          authority: options.authority,
          confirmDestructiveActions: options.confirmDestructiveActions,
          language: options.language,
          // Decides whether a `reasoning` block is legal for this model.
          model: token.model,
          provider: hooks.getVoiceProvider(),
          voice: token.voice,
          ...(options.recentHistory !== undefined ? { recentHistory: options.recentHistory } : {}),
        }) as unknown as Record<string, unknown>,
      );
      // Stay muted, and stay out of "listening", until the server confirms it
      // took the configuration.
      hooks.armConfigureTimeout();
    });
    dataChannel.addEventListener("message", (event: MessageEvent<string>) => {
      hooks.onMessage(event.data);
    });

    const offer = await connection.createOffer();
    if (hooks.isStopped()) {
      hooks.onStoppedDuringNegotiation();
      return;
    }
    await connection.setLocalDescription(offer);

    const answer = await fetch(
      `${OPENAI_REALTIME_CALLS_URL}?model=${encodeURIComponent(token.model)}`,
      {
        method: "POST",
        body: offer.sdp ?? "",
        headers: {
          Authorization: `Bearer ${token.value}`,
          "Content-Type": "application/sdp",
        },
      },
    );
    if (hooks.isStopped()) {
      hooks.onStoppedDuringNegotiation();
      return;
    }

    if (!answer.ok) {
      // The body says what is actually wrong. Discarding it made a spent
      // account indistinguishable from a flaky network.
      const body = await answer.text().catch(() => "");
      throw new Error(describeNegotiationFailure(answer.status, body, hooks.getVoiceProvider()));
    }

    await connection.setRemoteDescription({
      type: "answer",
      sdp: await answer.text(),
    });
    if (hooks.isStopped()) {
      hooks.onStoppedDuringNegotiation();
      return;
    }
  };

  return {
    acquireToken: () => (options.realtimeCall ? startCall(options.realtimeCall) : fetchToken()),
    isDataOpen,
    send,
    // Agent calls only: the session's instructions grow by the note, so the
    // voice knows it from now on without saying anything.
    instruct: (text) => {
      if (callInstructions === null || !hooks.isConfigured()) return;
      callInstructions.notes = [...callInstructions.notes, text.trim()].slice(-20);
      send({ type: "session.update", session: { instructions: callInstructionsText() } });
    },
    createPeerConnection,
    discardUnusedPeerConnection: () => {
      if (peer !== null) {
        peer.close();
        peer = null;
      }
    },
    attachOutgoingTracks,
    connectOpenAiWebRtc,
    connectXaiWebsocket,
    clearUnstableWatch,
    resetConnectionState: () => {
      clearUnstableWatch();
      established = false;
    },
    closeDataChannels: () => {
      if (socket !== null) {
        socket.close();
        socket = null;
      }
      channel?.close();
      channel = null;
    },
    closePeerAndListeners: () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      peer?.close();
      peer = null;
    },
  };
}
