import { assert, it } from "@effect/vitest";
import { MessageId } from "@t3tools/contracts";

import {
  expectReply,
  speakWhenDone,
  speakWhileWorking,
  startCallSpeech,
  type WrittenMessage,
} from "./callSpeech.ts";

const start = Date.parse("2026-12-23T15:00:00.000Z");
const wrote = (id: string, text: string, streaming = false): WrittenMessage => ({
  id: MessageId.make(id),
  text,
  streaming,
  updatedAt: "2026-12-23T15:00:00.000Z",
});
/** The delegation hearing the chat, `ms` after it wrote. */
const after = (ms: number) => ({ delegationId: "d1", at: start + ms });

it("never says what the chat wrote before the call asked it anything", () => {
  const speech = startCallSpeech([wrote("old", "Yesterday's report is ready.")]);
  const messages = [wrote("old", "Yesterday's report is ready."), wrote("new", "Three are open.")];
  assert.strictEqual(
    speakWhileWorking(speech, messages, after(0), { step: false }),
    "Three are open.",
  );
  assert.strictEqual(speakWhenDone(speech, messages, after(0)), "");
});

it("says long text at once and keeps a short note before a step quiet", () => {
  const speech = startCallSpeech([]);
  speech.owed = false;
  const note = wrote("note", "I'll check the log now.");
  assert.strictEqual(speakWhileWorking(speech, [note], after(100), { step: true }), "");
  assert.strictEqual(speech.note, "I'll check the log now.");
  const answer = wrote("answer", "The log shows one failed upload. ".repeat(8).trim());
  assert.strictEqual(
    speakWhileWorking(speech, [note, answer], after(100), { step: true }),
    answer.text,
  );
  // The note comes back only when the work ended on it.
  assert.strictEqual(speakWhenDone(speech, [note, answer], after(100)), "");
});

it("does not read out a pile of notes written while nobody was waiting", () => {
  const speech = startCallSpeech([]);
  const asked = wrote("asked", "It's running.");
  assert.strictEqual(
    speakWhileWorking(speech, [asked], after(0), { step: false }),
    "It's running.",
  );
  const later = [asked, wrote("n1", "Reading the config."), wrote("n2", "Now the tests.")];
  expectReply(speech, later);
  assert.strictEqual(speakWhileWorking(speech, later, after(0), { step: false }), "Now the tests.");
});

it("waits for text still being written to settle, and hides code not closed yet", () => {
  const speech = startCallSpeech([]);
  const open = wrote("open", "Here is the fix:\n```ts\nconst a = 1", true);
  assert.strictEqual(speakWhileWorking(speech, [open], after(500), { step: false }), "");
  assert.strictEqual(
    speakWhileWorking(speech, [open], after(1_500), { step: false }),
    "Here is the fix: (the code is in Solla Code)",
  );
});
