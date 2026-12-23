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
message whose id starts with `voice-request:`, so no custom agent is involved. Its work id is `voice-turn:<message id>`;
`voiceWorkStatus` reads progress and completion from that thread's latest turn, the same reply rule
`workspace_consult` uses. Per-session request
IDs and ordered sequences suppress retries and stale corrections; a correction is another message,
which steers into the running turn. NDJSON streams follow the thread's domain events and end at a
terminal status. Disconnecting a reader never cancels the work. New voice sessions do not
automatically reissue earlier requests.

**What the fast path answers.** Before a request reaches the chat, `voice/VoiceLookups.ts` lets a
small model try it, within 12 seconds. It starts with facts read on the host (`callFacts.ts`): what
the chat is doing, which chats are at work, what this call already did. It can look things up
(`packages/shared/src/voiceLookups.ts`) and do small jobs (`voiceActions.ts`): message, start or stop
a chat, file a ticket, pause a board, change a model. Actions run through the handlers a chat's own
tools use, within the tighter of the settings now and when the session started. Stopping another
chat needs a yes, and after a lookup that returns text others wrote nothing can act any more. What
it can't finish goes to the chat, with a note of what is already done. Agent calls use the same
path, and act only when the agent's chat has full access.

**What the chat is sent.** The device posts its whole transcript each time (`liveProtocol.ts`,
bounded) and the host sends the chat only what it has not had, keyed by fragment as agent calls do
(`extractCallDelta`), in whole lines and in the order it was said:

- The first request of a session carries the rules (`voiceRequestRules`), repeated only if the
  settings change, and `earlierSpeech`: lines recorded before the session that never reached the
  chat, such as the end of a call that dropped. They are dated, and marked as over after a
  30-minute gap (`pastConversationNote`). The chat's own history is never sent back to it.
- Words count as sent once the message is accepted, so a refused one goes with the next.
- `voice-request:` messages skip the spoken-transcript digest other prompts get
  (`voiceTranscriptContext.ts`), or the chat would read every sentence twice.
- A delegation whose words have not arrived ends quietly with empty text; the device asks again once
  its transcript settles.

GPT-Live delegates once, often mid-description. What the person adds while the chat works goes to
`/api/orchestrator/live/speech` after a 4.5 s pause, or every 10 s while they keep talking, for up to
a minute after the request once it has an answer. GPT-Live's own delegation follows words by up to
four seconds and carries them instead. An addition starts nothing, asks for no reply, and is dropped
when the work is over, or when the fast path answered the request itself; the next request carries it. Agent calls don't send any: there, words may be for someone else on the call
or answer an approval.

**Where the work stands.** `workProgress` (`voice/chatNow.ts`) sends the chat's real step, its
background tasks and what holds it up, at most every 15 s, as silent progress for when the person
asks. An approval or question of the orchestrator's own chat is said once, and answered on its card.

**News of other chats** waits in the device (`callNews.ts`) until the person has heard back and the
call is quiet, then is offered in one sentence. Work asked for on this call is never held. "No other
updates" turns the rest off until the call ends (`otherNews` on a work event).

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
