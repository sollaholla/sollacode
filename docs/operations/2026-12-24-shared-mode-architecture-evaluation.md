# Shared mode architecture evaluation, 24 December 2026

Shared mode exists so that running many chats does not use up a provider's limits. This
evaluation asks which single-agent design does that best. It uses no provider: every number comes
from [`sharedArchitectureBenchmark.test.ts`](../../apps/server/src/provider/Layers/sharedArchitectureBenchmark.test.ts).

**Result:** one shared conversation stays, but it now runs one background job at a time, lets people
join at once, starts new background work in a fresh conversation once the old one has grown, and
stops starting background work before a usage window is spent. Compared with six chats at once it
used 4% fewer weighted tokens overall and 6% fewer on the workloads with Vibe work. People waited
2 minutes instead of 44 at the 90th percentile while Vibe work ran. The bigger protection against
limits is the pacing: a small account that used to be refused was not refused at all.

## Decision rule

Written and committed before the first measurement.

A design has to pass all four gates:

1. No lost or duplicate final replies, no replies in the wrong chat, no deadlocks.
2. Never more than one model loop per provider account, except after a person's **Send now**.
3. While Vibe work runs, a person's message is first picked up within 2 minutes at the 90th
   percentile.
4. No usage-limit refusals in the sustained run with pacing on.

Among the designs that pass, the lowest weighted tokens per finished task wins.

Native sessions replace the shared conversation only if they pass the gates, save at least 15%
overall with both a 5-minute and a 60-minute prompt cache, and cost no more than 10% extra in any
single workload. If they fail only gate 3, that is recorded and the one-agent rule stays as it is.

## What was compared

| Design                | What it does                                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **Six at once**       | Shared mode as it was: one conversation, up to six active chats, a new conversation when the old one passes its byte or call budget. |
| **Focused**           | One conversation, one active background job, people join it. New background work waits for a fresh conversation after 40,000 tokens. |
| **Separate sessions** | Every chat keeps its own provider session. One session runs at a time, and the slot changes hands between turns.                     |

The first two run through the real shared conversation adapter, with its real prompts, queue,
wake-ups and rotation. Only the agent behind it is scripted. Separate sessions use the same
admission rules on a [model of the slot](../../apps/server/src/provider/testUtils/sharedArchitectureModel.ts).
A job there gives its slot away while it waits for a long process, and lines up again afterwards.
Ordinary tool calls keep the slot, because the provider carries on with the turn by itself.

Every design gets the same seeded work: the same tasks, model calls, output and tool results.

- **One deep task:** 140 steps and a 40-step follow-up in one chat.
- **4, 12 and 20 chats:** three messages each, sent a few minutes apart.
- **Vibe builds and reviews:** five items through build, review, fix and recheck, while a person writes in four chats.
- **Long waits:** eight jobs that each wait twice, 6 to 22 minutes, for a long process, while a person writes in three chats.
- **Eight hours:** nine Vibe items and 32 messages from a person in eight chats.

Turn lengths follow a week of recorded Vibe turns: 23 tool calls and 12.5 minutes on average, 26
minutes at the 90th percentile.

Tokens are weighted as in the usage ledger: uncached input 1, cache writes 1.25, cache reads 0.1,
output 4. Nobody outside a provider knows how long its cache lasts, or whether a new session finds
the instructions and tool list (22,000 tokens) in it, so each result is given four ways.

## Results

Three seeds together, 678 requests. Every request finished once, in its own chat, in all designs.

### Weighted tokens compared with six at once

Each cell reads: 60-minute cache / 5-minute cache / 60 minutes with nothing shared between
sessions / 5 minutes with nothing shared.

| Workload                | Six at once | Focused                | Separate sessions       |
| ----------------------- | ----------- | ---------------------- | ----------------------- |
| One deep task           | 10.5 M      | 0 / 0 / 0 / 0%         | 0 / 0 / 0 / 0%          |
| 4 chats                 | 4.9 M       | +4 / +4 / +6 / +6%     | −25 / −4 / −20 / +12%   |
| 12 chats                | 13.0 M      | +1 / +1 / +2 / +2%     | −33 / −11 / −27 / +10%  |
| 20 chats                | 22.5 M      | 0 / 0 / 0 / 0%         | −29 / −15 / −19 / +5%   |
| Vibe builds and reviews | 42.7 M      | −8 / −8 / −5 / −5%     | −6 / −4 / −2 / +1%      |
| Long waits              | 15.7 M      | −1 / +1 / −1 / +1%     | −18 / 0 / −10 / +14%    |
| Eight hours             | 72.5 M      | −7 / −7 / −4 / −4%     | −3 / −2 / +4 / +5%      |
| **All**                 | **181.8 M** | **−4 / −4 / −3 / −2%** | **−11 / −5 / −4 / +5%** |

### Where the tokens go

| Design            | Cache  | New input | Read from cache | Output | Share of input from cache |
| ----------------- | ------ | --------- | --------------- | ------ | ------------------------- |
| Six at once       | 60 min | 38.9 M    | 1,111.9 M       | 5.5 M  | 96.6%                     |
| Six at once       | 5 min  | 39.3 M    | 1,111.5 M       | 5.5 M  | 96.6%                     |
| Focused           | 60 min | 41.2 M    | 1,006.5 M       | 5.4 M  | 96.1%                     |
| Focused           | 5 min  | 41.9 M    | 1,005.8 M       | 5.4 M  | 96.0%                     |
| Separate sessions | 60 min | 48.6 M    | 810.1 M         | 5.2 M  | 94.3%                     |
| Separate sessions | 5 min  | 58.5 M    | 800.2 M         | 5.2 M  | 93.2%                     |

New input is billed as a cache write here, as Claude does. Codex and others bill it as plain
uncached input. Weighted that way, Focused saves 5% overall and separate sessions save 13% with a
60-minute cache and 8% with a 5-minute one, so the decision is the same.

Reading the conversation again on every call is the largest part of the bill. Focused saves by
keeping conversations shorter. Separate sessions keep them shortest, but pay for it when a chat
returns after its cache has expired, which is what a waiting line causes.

### Calls

All model calls / calls that only keep the design going / conversations or sessions started.

| Workload                | Six at once      | Focused           | Separate sessions |
| ----------------------- | ---------------- | ----------------- | ----------------- |
| One deep task           | 556 / 10 / 3     | 556 / 10 / 3      | 556 / 10 / 3      |
| 4 chats                 | 286 / 4 / 3      | 296 / 3 / 7       | 282 / 0 / 12      |
| 12 chats                | 716 / 13 / 3     | 729 / 12 / 8      | 703 / 0 / 36      |
| 20 chats                | 1,223 / 23 / 3   | 1,227 / 24 / 5    | 1,200 / 0 / 60    |
| Vibe builds and reviews | 2,234 / 48 / 3   | 2,263 / 26 / 48   | 2,210 / 24 / 42   |
| Long waits              | 828 / 22 / 3     | 827 / 21 / 3      | 810 / 4 / 33      |
| Eight hours             | 3,786 / 84 / 3   | 3,875 / 47 / 80   | 3,742 / 40 / 78   |
| **All**                 | 9,629 / 204 / 21 | 9,773 / 143 / 154 | 9,503 / 78 / 264  |

Focused makes slightly more calls because a chat that returns to a new conversation reads its files
again. For a person with a few chats and no background work that costs 4 to 6% more tokens, the one
place where the new rules cost something.

### How long a person waits

From sending a message until the agent first acts on it, median / 90th percentile.

| Workload                     | Six at once     | Focused         | Separate sessions |
| ---------------------------- | --------------- | --------------- | ----------------- |
| One deep task                | 19 s / 21 s     | 19 s / 21 s     | 19 s / 21 s       |
| 4 chats                      | 28 s / 95 s     | 28 s / 95 s     | 5 min / 11 min    |
| 12 chats                     | 7 min / 21 min  | 7 min / 21 min  | 25 min / 37 min   |
| 20 chats                     | 31 min / 44 min | 31 min / 44 min | 47 min / 61 min   |
| Vibe builds and reviews      | 35 s / 86 s     | 31 s / 120 s    | 11 min / 48 min   |
| Long waits                   | 54 s / 9 min    | 29 s / 86 s     | 4 min / 14 min    |
| Eight hours                  | 12 min / 59 min | 25 s / 102 s    | 10 min / 33 min   |
| **The three with Vibe work** | 102 s / 44 min  | 27 s / 119 s    | 9 min / 33 min    |

A person joins the running conversation at its next model call, so what is left of the wait is the
tool that is running. Separate sessions make them wait for the whole turn in front of them.

## Decision

| Gate                               | Six at once          | Focused     | Separate sessions |
| ---------------------------------- | -------------------- | ----------- | ----------------- |
| 1. Nothing lost, mixed up or stuck | Pass                 | Pass        | Pass              |
| 2. One model loop per account      | Pass                 | Pass        | Pass              |
| 3. People within 2 minutes         | No, 44 min           | Pass, 119 s | No, 33 min        |
| 4. No refusals with pacing         | No, it had no pacing | Pass        | Not measured      |

Gates 1 and 2 were measured for the two designs that run through the real adapter. Separate sessions
pass them by construction: their model runs one turn after the other and never mixes up a reply, so
those two cells say nothing about how a real version would do.

Focused is the only design that passes. Separate sessions also miss the savings bar: 11% and 5%
where 15% was needed at both cache lifetimes. The one-agent rule stays as it is.

The conversation limit is 40,000 tokens of growth. 20,000 saved 1% more, but a person's chat then
loses its place in the conversation more often. Letting five people join, and not two, cost no more
tokens and cut the 90th percentile wait on Long waits from 404 to 43 seconds (one seed).

Background work that waits for a fresh conversation could wait forever if people never stop writing.
The first safeguard let it in after three people had gone ahead. That also happened behind every
long build, so conversations grew again: the wait rose to 126 s and the small account below was
refused twice. The shipped safeguard is a limit of 10 minutes on that one wait. It leaves all the
figures here unchanged.

The undocumented `SOLLA_SHARED_MAX_ACTIVE` environment variable, which changed the limit of six active
chats, is gone. The limits now belong together and were measured together.

### Separate sessions had been tried before

Shared mode ran separate sessions with a slot limit for about two hours on 17 December, before the
shared conversation replaced them. No reason was recorded. This evaluation gives one: a person
waits behind the whole turn in front.

## How sure is this

The agent is a model, so three of its habits were changed to see what depends on them. Compared with
six at once, 60-minute cache, three seeds:

| If the agent…                                                   | Focused, all work | Focused, Vibe work | Person's 90th percentile |
| --------------------------------------------------------------- | ----------------- | ------------------ | ------------------------ |
| reads 15,000 tokens again after losing its history (used above) | −4%               | −6%                | 119 s                    |
| reads nothing again                                             | −9%               | −12%               | **135 s**                |
| reads 40,000 tokens again                                       | +2%               | **+1%**            | 117 s                    |
| moves two chats forward with one model call                     | +12%              | **+16%**           | **126 s**                |

**On new work the result holds.** The design was tuned on seeds 1 to 3, so it was run once more on
seeds 4 to 9, which no choice had seen. Over those 1,356 requests Focused used 4% fewer tokens
overall and 6% fewer on Vibe work with either cache lifetime, and people waited 117 s at the 90th
percentile. Six at once made them wait 51 minutes, separate sessions 27.

- **The two-minute gate is met narrowly.** It is missed by up to 15 seconds in two of these runs. The
  other designs miss it by 13 minutes or more in the same runs.
- **Six at once is cheaper if the agent works on two chats per call.** So far it doesn't. In 52 recorded
  shared conversations with about 17,500 model calls, each call used one tool, and two calls in
  total touched more than one worktree. If agents start doing that, this has to be measured again.
- **Token savings are small. Pacing is what prevents refusals.**
- Those recordings also showed why the old limits rarely applied: the conversations held 162,000
  tokens at the median, far more than the bytes Solla counts. The adapter now uses the size the
  provider reports.

The model doesn't show whether answers get better or worse, and no provider was called to check.

## Usage pacing

The Eight hours workload on an account that sells a fixed amount of weighted usage every five hours:

| Sold per five hours | Six at once, no pacing                             | Focused with pacing                               |
| ------------------- | -------------------------------------------------- | ------------------------------------------------- |
| 6 M                 | 3 refusals, 17.5 h, person's 90th percentile 3.2 h | 0 refusals, 17.2 h, person's 90th percentile 85 s |
| 9 M                 | 2 refusals, 12.5 h, person's 90th percentile 1.4 h | 0 refusals, 13.2 h, person's 90th percentile 74 s |

All 68 requests finished in every run. Background work stops starting at 75% of a window of up to six
hours, and at 90% of a longer one. Limits that rise as the reset comes closer finished about a tenth
sooner, but were refused more often, because they leave less room for a long turn that is running.
Such a turn can still pass the limit. The provider's refusal then holds the conversation as before.

A job that becomes paced just when it is next in line wakes the people behind it. The first version
didn't, and on a provider that takes one request at a time (Kimi) a person could be left waiting
beside an idle agent. The benchmark can't show this, because its agent takes new messages while it
works. `sharedFocus.test.ts` covers it.

**One agent has less room than the work asks for on a busy day.** In the recorded period, about two
background turns ran at the same time on average, with peaks of 11 to 13. A single slot makes that
work wait longer. It does not make it disappear. Spreading Vibe roles over several provider
accounts is what adds capacity.

## Speed and logs

- The usage ledger was written in full twice for every finished request, on the server's main
  thread. A copy of a real one took 3.5 ms at the median and 15 ms at the 90th percentile per write.
  It is now written at most every two seconds, and when the server stops.
- Joining, waiting and pacing send no prompts. A paced turn looks again when a reading arrives, or
  after at most five minutes.
- Local server traces were read for shared mode errors, retry loops and wake-up storms. None were
  found. Of the 194 shared turns recorded between 17 and 21 December, 24 failed, none because of a
  restart after silence.
- The same traces showed Vibe looking up project folders and repositories tens of thousands of times
  an hour. That affects every mode and is tracked separately.

## Run it again

From `apps/server`:

```bash
../../node_modules/.bin/vp test run src/provider/Layers/sharedArchitectureBenchmark.test.ts
```

That runs one seed and checks the gates. For the tables above:

```bash
SHARED_ARCHITECTURE_SEEDS=1,2,3 SHARED_ARCHITECTURE_REPORT=/tmp/shared-mode.txt \
  ../../node_modules/.bin/vp test run src/provider/Layers/sharedArchitectureBenchmark.test.ts
```

`SHARED_ARCHITECTURE_REREAD_TOKENS` and `SHARED_ARCHITECTURE_CHATS_PER_CALL` change the agent's
habits. Some of those runs fail the gates, as the table shows.
