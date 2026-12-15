#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  DEFAULT_DYNAMIC_SCALE_SCHEDULE,
  formatExperimentSummary,
  parseScaleSchedule,
  runSharedBackendExperiment,
} from "./harness.ts";

function printHelp(): void {
  process.stdout.write(
    [
      "Usage: node experiments/agy-shared-backend/src/cli.ts [options]",
      "",
      "Options:",
      "  --suite <name>           Workload suite: 'standard' or 'stress' (default: standard)",
      "                           'stress' runs 8 distinct single-HTML mini-browsers, 9 multi-turn",
      "                           follow-ups, and 6 adversarial prompt-injection/confuser attacks.",
      "  --threads <n>            Number of distinct threads to run (1-20, default: 20)",
      "  --concurrency <n>        Initial max active threads (default: 2)",
      "  --scale-schedule <spec>  Dynamic scaling schedule 'afterCompleted:limit,...' or 'none'",
      "                           (default: '4:6,12:2,16:4')",
      "  --arrival-mode <mode>    'burst' (all queued upfront) or 'staggered' (default: burst)",
      "  --model <family>         AGY model family (default: gemini-4-neon)",
      "  --effort <level>         Thinking level: low|medium|high|xhigh (default: medium)",
      "  --baseline-sample <n>    Also run N isolated single-thread sessions for token comparison (default: 0)",
      "  --report <path>          Write full JSON experiment report to path",
      "  --sandbox-dir <path>     Use explicit sandbox directory (auto-created temp dir by default)",
      "  --keep-sandbox           Keep auto-created sandbox directory after run",
      "  --help                   Show this help message",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const { values } = NodeUtil.parseArgs({
    options: {
      suite: { type: "string" },
      threads: { type: "string" },
      concurrency: { type: "string" },
      "scale-schedule": { type: "string" },
      "arrival-mode": { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      "baseline-sample": { type: "string" },
      report: { type: "string" },
      "sandbox-dir": { type: "string" },
      "keep-sandbox": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  if (values.help) {
    printHelp();
    return;
  }

  const suite = values.suite === "stress" ? "stress" : "standard";
  const threadCount = values.threads !== undefined ? Number(values.threads) : 20;
  const initialConcurrency = values.concurrency !== undefined ? Number(values.concurrency) : 2;
  const scaleSchedule =
    values["scale-schedule"] !== undefined
      ? parseScaleSchedule(values["scale-schedule"])
      : DEFAULT_DYNAMIC_SCALE_SCHEDULE;
  const arrivalMode = values["arrival-mode"] === "staggered" ? "staggered" : "burst";
  const modelFamily = values.model ?? "gemini-4-neon";
  const effort =
    values.effort === "low" ||
    values.effort === "medium" ||
    values.effort === "high" ||
    values.effort === "xhigh"
      ? values.effort
      : "medium";
  const baselineSampleSize =
    values["baseline-sample"] !== undefined ? Number(values["baseline-sample"]) : 0;

  const report = await runSharedBackendExperiment({
    suite,
    threadCount,
    initialConcurrency,
    scaleSchedule,
    arrivalMode,
    modelFamily,
    effort,
    baselineSampleSize,
    ...(values["sandbox-dir"] !== undefined ? { sandboxDir: values["sandbox-dir"] } : {}),
    keepSandbox: values["keep-sandbox"],
  });

  process.stdout.write(`\n${formatExperimentSummary(report)}\n`);

  if (values.report) {
    const outPath = NodePath.resolve(values.report);
    NodeFS.mkdirSync(NodePath.dirname(outPath), { recursive: true });
    NodeFS.writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
    process.stdout.write(`Saved report to ${outPath}\n`);
  }

  const ok = report.audit.passed && report.backend.subagentToolCallsAllowed === 0;
  process.exitCode = ok ? 0 : 1;
}

main().catch((err) => {
  process.stderr.write(`Experiment failed: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exitCode = 1;
});
