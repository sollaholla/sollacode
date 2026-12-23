# GPT-Live delegation transport

`liveSession.ts` implements the GPT-Live WebRTC/data-channel protocol independently of Realtime.
The shared voice-session factory selects it for `gpt-live-1`. Microphone input stays disabled until
`session.started`; no Realtime VAD or response commands cross this transport. Playback activity comes
from received audio, not text or backend generation. Stop disables capture first and waits for
`session.closed` before releasing the transport, with a bounded fallback for lost connections.

Authenticated, orchestration-scoped HTTP routes create a session using the server's OpenAI secret.
The browser receives an SDP answer and opaque session ID, never the permanent key. The server binds
the session to its authority. Session history and transcript context
are bounded. Transcript fragments alone do not start work: `session.delegation.created` triggers the
backend request and its opaque ID is retained for subsequent Live appends.

`OrchestratorLive` puts each request into the orchestrator's own thread as a `thread.turn.start`
message (`liveDelegationTask`), so no custom agent is involved. Its work id is `voice-turn:<message id>`;
`voiceWorkStatus` reads progress and completion from that thread's latest turn, the same reply rule
`workspace_consult` uses. Per-session request
IDs and ordered sequences suppress retries and stale corrections; a correction is another message,
which steers into the running turn. NDJSON streams follow the thread's domain events and end at a
terminal status. Disconnecting a reader never cancels the work. New voice sessions do not
automatically reissue earlier requests.

**Saying what the chat writes.** `voice/callSpeech.ts`, shared with agent calls, decides what is read
out and when, so an answer never waits for the turn to end:

- Text is said once it is written: 1.5 s after it stops growing, even in a message the provider keeps
  open for the whole turn, or at once when its message closes and it is long, answers a message by
  name, or is the first thing written since the person's words.
- A short closed message followed straight away by a step of work is a working note. It stays quiet
  and is only sent as progress.
- `CallSpeech` remembers how much of each message was said, so a growing message only adds its new
  text and nothing is said twice. It lasts from the words that start work until the call hears that
  work end; what the chat wrote before, or between two requests, is not an answer and is skipped.
- Only the newest delegation says anything, since the device reads only that one's stream. What an
  older one said in the 2.5 s before (`HEARD_GRACE_MS`) is said again.
- The chat's record of the call itself (`voiceTranscript` messages) is never read as a reply.

Text said on the way goes out as a `waiting-input` work event, which a device says without ending the
stream, followed by one that says where the work stands. The end of the turn says what is left, or
nothing.

Thinking appends carry progress; commentary appends carry results and questions. An append being
accepted is not evidence that audio played or that work finished. Session usage is cumulative seconds,
merged by session ID, with finality recorded only from a valid `session.closed` usage receipt. This
client ledger is separate from Realtime token estimates and backend provider usage.

The interface applies to web and Electron, including web clients connected to remote environments.
