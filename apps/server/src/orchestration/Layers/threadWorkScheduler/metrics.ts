import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Ref from "effect/Ref";

import {
  metricAttributes,
  threadRuntimeLeasesCurrent,
  threadSubscriptionsCurrent,
  threadWorkObligationOldestAgeSeconds,
  threadWorkObligationsCurrent,
  threadWorkSchedulerOldestWaitSeconds,
  threadWorkSchedulerQueueDepth,
  threadsRunningWithoutClientCurrent,
} from "../../../observability/Metrics.ts";
import type { ThreadWorkObligationRepositoryShape } from "../../../persistence/Services/ThreadWorkObligations.ts";
import type {
  RuntimeLeaseRegistryShape,
  ThreadRuntimePhase,
} from "../../../provider/Services/RuntimeLeaseRegistry.ts";
import type { ThreadSubscriptionRegistryShape } from "../../Services/ThreadSubscriptionRegistry.ts";
import { DEFAULT_METRICS_INTERVAL_MS, schedulerPriority } from "./admissions.ts";

interface GaugePoint {
  readonly key: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly value: number;
}

const updateGaugeSnapshot = (
  metric: Metric.Metric<number, unknown>,
  previous: Ref.Ref<ReadonlyMap<string, Readonly<Record<string, unknown>>>>,
  points: ReadonlyArray<GaugePoint>,
) =>
  Effect.gen(function* () {
    const prior = yield* Ref.get(previous);
    const next = new Map<string, Readonly<Record<string, unknown>>>();
    for (const point of points) {
      next.set(point.key, point.attributes);
      yield* Metric.update(
        Metric.withAttributes(metric, metricAttributes(point.attributes)),
        point.value,
      );
    }
    for (const [key, attributes] of prior) {
      if (next.has(key)) continue;
      yield* Metric.update(Metric.withAttributes(metric, metricAttributes(attributes)), 0);
    }
    yield* Ref.set(previous, next);
  });

export const makeSchedulerMetricsRefresher = (deps: {
  readonly obligations: ThreadWorkObligationRepositoryShape;
  readonly runtimeLeases: RuntimeLeaseRegistryShape;
  readonly threadSubscriptions: ThreadSubscriptionRegistryShape;
}) =>
  Effect.gen(function* () {
    const { obligations, runtimeLeases, threadSubscriptions } = deps;
    const lastMetricsAt = yield* Ref.make(Number.NEGATIVE_INFINITY);
    const obligationMetricLabels = yield* Ref.make<
      ReadonlyMap<string, Readonly<Record<string, unknown>>>
    >(new Map());
    const obligationAgeMetricLabels = yield* Ref.make<
      ReadonlyMap<string, Readonly<Record<string, unknown>>>
    >(new Map());
    const queueMetricLabels = yield* Ref.make<
      ReadonlyMap<string, Readonly<Record<string, unknown>>>
    >(new Map());
    const queueAgeMetricLabels = yield* Ref.make<
      ReadonlyMap<string, Readonly<Record<string, unknown>>>
    >(new Map());
    const runtimeMetricLabels = yield* Ref.make<
      ReadonlyMap<string, Readonly<Record<string, unknown>>>
    >(new Map());

    return (now: DateTime.Utc, nowIso: string) =>
      Effect.gen(function* () {
        const nowMs = DateTime.toEpochMillis(now);
        const last = yield* Ref.get(lastMetricsAt);
        if (nowMs >= last && nowMs - last < DEFAULT_METRICS_INTERVAL_MS) return;

        const [summaries, queueSummaries, leases, subscriptionSnapshot] = yield* Effect.all([
          obligations.summarize(),
          obligations.summarizeSchedulable(nowIso),
          runtimeLeases.listLive(),
          threadSubscriptions.snapshot,
        ]);
        const obligationPoints = summaries.map((summary) => {
          const attributes = {
            provider: summary.providerInstanceId,
            kind: summary.kind,
            state: summary.state,
          };
          return {
            key: `${summary.providerInstanceId}:${summary.kind}:${summary.state}`,
            attributes,
            value: summary.count,
          } satisfies GaugePoint;
        });
        const obligationAgePoints = summaries.map((summary) => ({
          key: `${summary.providerInstanceId}:${summary.kind}:${summary.state}`,
          attributes: {
            provider: summary.providerInstanceId,
            kind: summary.kind,
            state: summary.state,
          },
          value: Math.max(0, (nowMs - Date.parse(summary.oldestCreatedAt)) / 1_000),
        }));

        const queueGroups = new Map<
          string,
          {
            readonly provider: ProviderInstanceId;
            readonly priority: number;
            count: number;
            oldestCreatedAtMs: number;
          }
        >();
        for (const summary of queueSummaries) {
          const priority = schedulerPriority(summary.kind);
          const key = `${summary.providerInstanceId}:${priority}`;
          const createdAtMs = Date.parse(summary.oldestCreatedAt);
          const existing = queueGroups.get(key);
          if (existing === undefined) {
            queueGroups.set(key, {
              provider: summary.providerInstanceId,
              priority,
              count: summary.count,
              oldestCreatedAtMs: createdAtMs,
            });
          } else {
            existing.count += summary.count;
            existing.oldestCreatedAtMs = Math.min(existing.oldestCreatedAtMs, createdAtMs);
          }
        }
        const queuePoints = Array.from(queueGroups, ([key, group]) => ({
          key,
          attributes: { provider: group.provider, priority: group.priority },
          value: group.count,
        }));
        const queueAgePoints = Array.from(queueGroups, ([key, group]) => ({
          key,
          attributes: { provider: group.provider, priority: group.priority },
          value: Math.max(0, (nowMs - group.oldestCreatedAtMs) / 1_000),
        }));

        const runtimeCounts = new Map<ThreadRuntimePhase, number>();
        for (const { lease } of leases) {
          runtimeCounts.set(lease.phase, (runtimeCounts.get(lease.phase) ?? 0) + 1);
        }
        const runtimePoints = Array.from(runtimeCounts, ([phase, count]) => ({
          key: phase,
          attributes: { phase },
          value: count,
        }));

        yield* updateGaugeSnapshot(
          threadWorkObligationsCurrent,
          obligationMetricLabels,
          obligationPoints,
        );
        yield* updateGaugeSnapshot(
          threadWorkObligationOldestAgeSeconds,
          obligationAgeMetricLabels,
          obligationAgePoints,
        );
        yield* updateGaugeSnapshot(threadWorkSchedulerQueueDepth, queueMetricLabels, queuePoints);
        yield* updateGaugeSnapshot(
          threadWorkSchedulerOldestWaitSeconds,
          queueAgeMetricLabels,
          queueAgePoints,
        );
        yield* updateGaugeSnapshot(threadRuntimeLeasesCurrent, runtimeMetricLabels, runtimePoints);
        yield* Metric.update(
          Metric.withAttributes(threadSubscriptionsCurrent, metricAttributes({ kind: "shell" })),
          subscriptionSnapshot.shellSubscriptions,
        );
        yield* Metric.update(
          Metric.withAttributes(threadSubscriptionsCurrent, metricAttributes({ kind: "detail" })),
          subscriptionSnapshot.detailSubscriptions,
        );
        yield* Metric.update(
          threadsRunningWithoutClientCurrent,
          leases.reduce(
            (count, { lease }) =>
              subscriptionSnapshot.detailedThreadIds.has(lease.threadId) ? count : count + 1,
            0,
          ),
        );
        yield* Ref.set(lastMetricsAt, nowMs);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread-work.scheduler.metrics-refresh-failed", {
            cause: Cause.pretty(cause),
          }),
        ),
      );
  });
