# Shared mode architecture evaluation, 24 December 2026

Shared mode exists so that running many chats does not use up a provider's limits. This
evaluation asks which single-agent design does that best. It uses no provider: every number comes
from `apps/server/src/provider/Layers/sharedArchitectureBenchmark.test.ts`.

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
