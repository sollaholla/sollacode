# Shared mode drift audit, 23 December 2026

Shared Backend runs many chats in one provider conversation. This audit looked for places where Solla itself could make a chat lose its request, work from old facts, receive another chat's content, or report something that did not happen. The design that came out of it is in [Shared Backend](../architecture/shared-backend.md#staying-on-the-request).

It covers what Solla sends, stores and accepts. It does not show that the model makes fewer things up: see [What this does not prove](#what-this-does-not-prove).

## How findings were reproduced

Every numbered finding was reproduced with a mock provider before anything was changed. [`sharedDrift.test.ts`](../../apps/server/src/provider/Layers/sharedDrift.test.ts) drives the real adapter, checkpoint store and receipt path through the steps below; the test names start with the finding's number. Its first version had 29 tests. On the code before the fixes, 24 of them failed as described and 5 controls passed. More tests have been added since. R4 and R9 are unused numbers.

| #   | Where                   | What happened                                                                                                       | Steps                                                                                              |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| R1  | Restart, reconnect      | Tool receipts were announced to the agent but never saved, so recovery did not know what was already done.          | Publish a receipt for an open request, then read its saved record.                                 |
| R2  | Restart                 | The goal became "Continue" and the images were gone.                                                                | Send a goal with an image, stop everything, open a new adapter on the same store, send "Continue". |
| R3  | Compaction              | Only the first chat prompted afterwards got its goal and folder back. Wake-ups carried neither those nor the rules. | Two open chats, compact, prompt one, wake the other.                                               |
| R5  | Follow-up               | A final the agent was already writing closed the request without answering the follow-up.                           | Start a reply, send a follow-up, finish the reply.                                                 |
| R6  | Several chats           | One chat's queued result was thrown away while another chat was being retried.                                      | Queue a result for a parked chat, end the turn with another chat's reply missing.                  |
| R7  | Refused prompt          | A result was lost when the provider refused the prompt that carried it.                                             | Refuse one wake-up.                                                                                |
| R8  | Reconnect, rotation     | When the conversation was replaced, idle chats carried on in the new one without their history.                     | Finish a request, end the conversation, send the chat's next message.                              |
| R10 | Account or model switch | The recorded goal was the JSON wrapper around the history.                                                          | Send a request inside a handoff.                                                                   |
| R11 | Automatic continue      | "Continue" replaced the goal, steering and receipts.                                                                | Interrupt a steered request, send Solla's own continue message.                                    |
| R12 | Cancel                  | A stop the provider refused, or that came between turns, was never mentioned again.                                 | Refuse the stop, then prompt another chat.                                                         |
| R13 | Claims                  | "Submitted" was accepted as final with no receipt for it.                                                           | Reply that a Vibe item was submitted without calling the tool.                                     |
| R14 | Next request            | A receipt from an earlier request was offered as the new request's.                                                 | Submit, finish, send a new goal, compact.                                                          |
| R15 | Cancel                  | The late result of a stopped request was credited to the chat's next one.                                           | Stop a request, start another, deliver the first one's receipt.                                    |
| R16 | Model switch            | An interrupted request lost its steering and receipts.                                                              | Steer, record a receipt, switch model, continue.                                                   |
| R17 | Every request           | Text that Solla adds around a message was saved as the goal and its limits.                                         | Send a message with the introduction attached.                                                     |
| R18 | Account switch          | The new account knew nothing of the interrupted request.                                                            | Interrupt on one account, continue on another.                                                     |
| R19 | Account switch          | A saved request on the old account could come back after newer work elsewhere.                                      | Interrupt on A, finish other work on B, restart, return to A.                                      |
| R20 | Follow-up               | Grok ends its message when a new prompt is sent. Another chat's half-written reply in it was lost.                  | Write half of one chat's reply, send another chat a follow-up, write the rest.                     |

**R5 on Antigravity.** The fix for R5 compares when a message began with when the follow-up was sent. Its first version broke Antigravity, which kept adding to one message across a follow-up: a correct answer counted as too early, was shown twice and cost an extra prompt. Antigravity now starts a new message when a follow-up replaces its prompt. Doing that when the follow-up is _sent_ would be simpler, but then an answer the first prompt is still writing counts as the follow-up's. [Tests through the real Antigravity adapter](../../apps/server/src/provider/Layers/AntigravityAdapter.test.ts) and a scripted `agy` cover both, and R20 on Antigravity.

Five smaller ones came up along the way and have tests too:

- Vibe's recovery messages replaced the goal of the item they were meant to recover.
- A question the person had already answered stayed on record as waiting.
- A request stayed marked as uncertain after its submission was recorded.
- If the provider refused a follow-up to a request that had already submitted, the next prompt left out that chat's record.
- The reminder added to a recorded submission could tell the agent to finish the chat's _next_ request, if the call had outlived its own.

### Checked and found sound

- Replies with an old request ID, an unknown chat or a mismatched pair were already dropped. The simulation below now sends them all the time.
- Events from a conversation that had been replaced were already dropped. This had no test and now has one.
- Stored evidence was already kept per chat, with [tests of its own](../../apps/server/src/mcp/SharedToolResultStore.test.ts). An image path only ever comes from the chat's own message.

## What the tests prove

- **Only its own content.** [`sharedIsolation.test.ts`](../../apps/server/src/provider/Layers/sharedIsolation.test.ts) gives every request its own mark and then sends, steers, stops, compacts, restarts, refuses, replaces and runs into usage limits in random order: 17 seeds of 160 steps. A single run over 1,200 more seeds found nothing else. No goal, steering, folder, result or receipt went out under another chat's ID, and no reply reached a chat it was not addressed to. Breaking any one of five safeguards on purpose made it fail. It does not use images.
- **Its own state after a loss.** After a compaction, restart, reconnect, account or model switch, or usage limit, the next prompt about an unfinished request carries its goal, latest steering, folder, images and receipts. Images have their own tests for a restart (R2), a compaction and a lost connection (R3).
- **History after a replaced conversation.** The adapter lets idle chats go (R8), and the [turn dispatcher](../../apps/server/src/orchestration/Layers/ProviderCommandReactor.test.ts) gives such a chat its history with the next message, but not a chat that is still in the conversation.
- **Late and stale replies.** They never appear in a chat, and a reply that predates a follow-up does not close the request.
- **Checked claims.** A Vibe submission reported without a receipt goes back to the agent once with an instruction to look first. An interrupted outcome is described as unknown until a receipt settles it.

## What this does not prove

These depend on the model, and no offline test can settle them:

- Whether the agent uses the right goal when several are in its conversation. It can still see every chat, by design.
- Whether it follows an instruction to check first, and tells the truth about what it found.
- Whether invented facts become rarer. Nobody has measured that. Doing so needs real usage and a comparison of real chats before and after.

Known gaps in what Solla can check:

- Only Vibe submissions are checked against a receipt. Most tools leave no lasting record that would settle a claim about them.
- The second final after such a check always counts, whatever it says, so that a chat can never get stuck. The first is shown as an update, never hidden.
- If a stopped agent makes a new tool call after the chat's next request has begun, the call looks like the new request's.
- A provider can accept a follow-up while the model is still finishing a step that has not read it. A reply that starts after that moment counts as an answer.
- The Antigravity tests use a scripted `agy` that ends the earlier prompt when a follow-up arrives, as the adapter's code describes. The order in which the real one writes was not measured.
- Work the person stopped is remembered until Solla restarts. Unfinished work survives a restart.

## Cost

**While nothing is lost, prompts are the same size as before.** The four [shared mode benchmarks](../../apps/server/src/provider/Layers/sharedFleetBenchmark.test.ts) give identical figures on both versions. None of them has chats coming back after a loss, so they say nothing about the two cases below.

**After a compaction or a missed stop, one prompt is larger.** Sizes are bytes of one prompt with a 380-character goal.

| Prompt                                                     | Before | After |
| ---------------------------------------------------------- | -----: | ----: |
| First request                                              |  2,924 | 2,924 |
| Ordinary wake-up                                           |    629 |   629 |
| Stop                                                       |    155 |   155 |
| First wake-up after a compaction (rules and record, once)  |    629 | 3,583 |
| First wake-up of each further chat after it (record, once) |    629 | 1,217 |
| First follow-up after those                                |  3,154 |   836 |
| Wake-up after a stop the provider missed (once)            |    629 |   784 |

**After a conversation is replaced, returning chats cost more.** This gives back part of the earlier savings. A conversation is replaced when it goes quiet after 18 requests or 256 KB. Before, chats then carried on without their history (R8), which was cheap because it was the defect. Now each brings about 3 KB: its opening request and newest messages, with a pointer to the rest. The measurement below sends 120 requests of 400 characters, each answered with 1,500. "Established" chats start with 30 earlier messages. "Read" adds up the whole conversation at every prompt.

| Fleet                               | Sent before | Sent after | Read before | Read after | Conversations before | After |
| ----------------------------------- | ----------: | ---------: | ----------: | ---------: | -------------------: | ----: |
| 20 new chats, one at a time         |       90 KB |     395 KB |      2.4 MB |     5.0 MB |                    7 |     7 |
| 20 new chats, six at a time         |      187 KB |     492 KB |      3.3 MB |     5.9 MB |                    7 |     7 |
| 4 new chats, one at a time          |       90 KB |     170 KB |      2.4 MB |     3.6 MB |                    7 |     7 |
| 20 established chats, one at a time |      757 KB |   1,075 KB |      6.7 MB |     9.5 MB |                    8 |     8 |
| 20 established chats, six at a time |      857 KB |   1,175 KB |      7.6 MB |    10.4 MB |                    8 |     8 |
| 4 established chats, one at a time  |      222 KB |     299 KB |      4.5 MB |     5.6 MB |                    7 |     7 |

These are close to the worst case. The chats only talk, while real requests also add tool output to the conversation, which is the same on both sides and makes the added share smaller. A fleet that never goes quiet keeps its conversation for up to 128 requests and pays this less often.

The first version of the fix sent the full history digest of up to 32 KB. That took the 20 established chats to 3,865 KB sent and 15 conversations instead of 8, because eight digests alone filled one. [`shortenProviderHandoffTurn`](../../apps/server/src/orchestration/ProviderHandoff.ts) replaced it. Only a chat whose last request was unfinished or stopped still brings the full digest, as it already did when it changed account.
