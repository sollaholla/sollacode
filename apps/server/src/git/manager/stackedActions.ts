import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import {
  GitActionProgressEvent,
  GitActionProgressPhase,
  GitManagerError,
  type GitManagerServiceError,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type GitStackedAction,
  type SourceControlWritingStyleSettings,
} from "@t3tools/contracts";
import { resolveAutoFeatureBranchName, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { getChangeRequestTerminologyForKind } from "@t3tools/shared/sourceControl";

import * as ServerSettings from "../../serverSettings.ts";
import { detectPrTemplate } from "../../sourceControl/PrTemplateDetection.ts";
import {
  conventionalCommitsTextGenerationPolicy,
  customTextGenerationPolicy,
  repositoryConventionsTextGenerationPolicy,
} from "../../textGeneration/TextGenerationPresets.ts";
import {
  formatCommitMessage,
  isCommitAction,
  limitContext,
  parseCustomCommitMessage,
  sanitizeCommitMessage,
  sanitizeProgressText,
  summarizeGitActionResult,
} from "./pullRequestHelpers.ts";
import type { PullRequestLookup } from "./pullRequestLookup.ts";
import {
  COMMIT_TIMEOUT_MS,
  type CommitAndBranchSuggestion,
  type GitActionProgressEmitter,
  type GitActionProgressPayload,
  type GitActionProgressReporter,
  type GitManagerDeps,
  type GitRunStackedActionOptions,
  type PullRequestInfo,
  type SourceControlTextGenerationSettings,
} from "./types.ts";

export function makeStackedActionRunner(
  deps: GitManagerDeps,
  prLookup: PullRequestLookup,
  invalidateStatus: (cwd: string) => Effect.Effect<void, never>,
) {
  const {
    gitCore,
    textGeneration,
    providerRegistry,
    serverSettingsService,
    fileSystem,
    path,
    tempDir,
    sourceControlProvider,
    randomUUIDv4,
  } = deps;
  const { resolveBranchHeadContext, findOpenPr, resolveBaseBranch, resolveBaseRangeRef } = prLookup;

  const readRecentCommitSubjects = (cwd: string) =>
    gitCore
      .execute({
        operation: "GitManager.readRecentCommitSubjects",
        cwd,
        args: ["log", "-n", "20", "--no-merges", "--pretty=format:%s"],
      })
      .pipe(
        Effect.map((result) =>
          result.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0),
        ),
        Effect.orElseSucceed(() => []),
      );

  const resolveStylePolicy = (cwd: string, style: SourceControlWritingStyleSettings) =>
    Effect.gen(function* () {
      switch (style.mode) {
        case "conventional_commits":
          return conventionalCommitsTextGenerationPolicy;
        case "custom":
          return customTextGenerationPolicy(
            style.customInstructions
              ? {
                  commitInstructions: style.customInstructions,
                  changeRequestInstructions: style.customInstructions,
                }
              : {},
          );
        case "repo_conventions": {
          const subjects = yield* readRecentCommitSubjects(cwd);
          if (subjects.length === 0) {
            return repositoryConventionsTextGenerationPolicy;
          }
          const examples = ["Recent commit subjects from this repository:", ...subjects].join("\n");
          return {
            ...repositoryConventionsTextGenerationPolicy,
            commitInstructions: `${repositoryConventionsTextGenerationPolicy.commitInstructions}\n\n${examples}`,
            changeRequestInstructions: `${repositoryConventionsTextGenerationPolicy.changeRequestInstructions}\n\n${examples}`,
          };
        }
      }
    });

  const createProgressEmitter = (
    input: { cwd: string; action: GitStackedAction },
    options?: GitRunStackedActionOptions,
  ) =>
    (options?.actionId === undefined
      ? randomUUIDv4(input.cwd)
      : Effect.succeed(options.actionId)
    ).pipe(
      Effect.map((actionId) => {
        const reporter = options?.progressReporter;
        const emit = (event: GitActionProgressPayload) =>
          reporter
            ? reporter.publish({
                actionId,
                cwd: input.cwd,
                action: input.action,
                ...event,
              } as GitActionProgressEvent)
            : Effect.void;

        return {
          actionId,
          emit,
        };
      }),
    );

  const buildCompletionToast = Effect.fn("buildCompletionToast")(function* (
    cwd: string,
    result: Pick<GitRunStackedActionResult, "action" | "branch" | "commit" | "push" | "pr">,
  ) {
    const terms = yield* sourceControlProvider(cwd).pipe(
      Effect.map((provider) => getChangeRequestTerminologyForKind(provider.kind)),
      Effect.orElseSucceed(() => getChangeRequestTerminologyForKind("unknown")),
    );
    const summary = summarizeGitActionResult(result, terms);
    let latestOpenPr: PullRequestInfo | null = null;
    let currentBranchIsDefault = false;
    let finalBranchContext: {
      branch: string;
      upstreamRef: string | null;
      hasUpstream: boolean;
    } | null = null;

    if (result.action !== "commit") {
      const finalStatus = yield* gitCore.statusDetails(cwd);
      if (finalStatus.branch) {
        finalBranchContext = {
          branch: finalStatus.branch,
          upstreamRef: finalStatus.upstreamRef,
          hasUpstream: finalStatus.hasUpstream,
        };
        currentBranchIsDefault = finalStatus.isDefaultBranch;
      }
    }

    const explicitResultPr =
      (result.pr.status === "created" || result.pr.status === "opened_existing") && result.pr.url
        ? {
            url: result.pr.url,
            state: "open" as const,
          }
        : null;
    const shouldLookupExistingOpenPr =
      (result.action === "commit_push" || result.action === "push") &&
      result.push.status === "pushed" &&
      result.branch.status !== "created" &&
      !currentBranchIsDefault &&
      explicitResultPr === null &&
      finalBranchContext?.hasUpstream === true;

    if (shouldLookupExistingOpenPr && finalBranchContext) {
      latestOpenPr = yield* resolveBranchHeadContext(cwd, {
        branch: finalBranchContext.branch,
        upstreamRef: finalBranchContext.upstreamRef,
      }).pipe(
        Effect.flatMap((headContext) => findOpenPr(cwd, headContext)),
        Effect.orElseSucceed(() => null),
      );
    }

    const openPr = latestOpenPr ?? explicitResultPr;

    const cta =
      result.action === "commit" && result.commit.status === "created"
        ? {
            kind: "run_action" as const,
            label: "Push",
            action: { kind: "push" as const },
          }
        : (result.action === "push" ||
              result.action === "create_pr" ||
              result.action === "commit_push" ||
              result.action === "commit_push_pr") &&
            openPr?.url &&
            (!currentBranchIsDefault ||
              result.pr.status === "created" ||
              result.pr.status === "opened_existing")
          ? {
              kind: "open_pr" as const,
              label: `View ${terms.shortLabel}`,
              url: openPr.url,
            }
          : (result.action === "push" || result.action === "commit_push") &&
              result.push.status === "pushed" &&
              !currentBranchIsDefault
            ? {
                kind: "run_action" as const,
                label: `Create ${terms.shortLabel}`,
                action: { kind: "create_pr" as const },
              }
            : {
                kind: "none" as const,
              };

    return {
      ...summary,
      cta,
    };
  });

  const resolveCommitAndBranchSuggestion = Effect.fn("resolveCommitAndBranchSuggestion")(
    function* (input: {
      cwd: string;
      branch: string | null;
      commitMessage?: string;
      /** When true, also produce a semantic feature branch name. */
      includeBranch?: boolean;
      filePaths?: readonly string[];
      settings: SourceControlTextGenerationSettings;
    }) {
      const customCommit = parseCustomCommitMessage(input.commitMessage ?? "");
      const context = yield* gitCore.prepareCommitContext(input.cwd, input.filePaths, {
        includePatch: customCommit === null,
      });
      if (!context) {
        return null;
      }

      if (customCommit) {
        return {
          subject: customCommit.subject,
          body: customCommit.body,
          ...(input.includeBranch
            ? { branch: sanitizeFeatureBranchName(customCommit.subject) }
            : {}),
          commitMessage: formatCommitMessage(customCommit.subject, customCommit.body),
        };
      }

      const policy = yield* resolveStylePolicy(input.cwd, input.settings.style);

      const generated = yield* textGeneration
        .generateCommitMessage({
          cwd: input.cwd,
          branch: input.branch,
          stagedSummary: limitContext(context.stagedSummary, 8_000),
          stagedPatch: limitContext(context.stagedPatch, 50_000),
          ...(input.includeBranch ? { includeBranch: true } : {}),
          ...(policy ? { policy } : {}),
          modelSelection: input.settings.modelSelection,
        })
        .pipe(Effect.map((result) => sanitizeCommitMessage(result)));

      return {
        subject: generated.subject,
        body: generated.body,
        ...(generated.branch !== undefined ? { branch: generated.branch } : {}),
        commitMessage: formatCommitMessage(generated.subject, generated.body),
      };
    },
  );

  const runCommitStep = Effect.fn("runCommitStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    action: "commit" | "commit_push" | "commit_push_pr",
    branch: string | null,
    commitMessage?: string,
    preResolvedSuggestion?: CommitAndBranchSuggestion,
    filePaths?: readonly string[],
    progressReporter?: GitActionProgressReporter,
    actionId?: string,
  ) {
    const emit = (event: GitActionProgressPayload) =>
      progressReporter && actionId
        ? progressReporter.publish({
            actionId,
            cwd,
            action,
            ...event,
          } as GitActionProgressEvent)
        : Effect.void;

    let suggestion: CommitAndBranchSuggestion | null | undefined = preResolvedSuggestion;
    if (!suggestion) {
      const needsGeneration = !commitMessage?.trim();
      if (needsGeneration) {
        yield* emit({
          kind: "phase_started",
          phase: "commit",
          label: "Generating commit message...",
        });
      }
      suggestion = yield* resolveCommitAndBranchSuggestion({
        cwd,
        branch,
        ...(commitMessage ? { commitMessage } : {}),
        ...(filePaths ? { filePaths } : {}),
        settings,
      });
    }
    if (!suggestion) {
      return { status: "skipped_no_changes" as const };
    }

    yield* emit({
      kind: "phase_started",
      phase: "commit",
      label: "Committing...",
    });

    let currentHookName: string | null = null;
    const commitProgress =
      progressReporter && actionId
        ? {
            onOutputLine: ({ stream, text }: { stream: "stdout" | "stderr"; text: string }) => {
              const sanitized = sanitizeProgressText(text);
              if (!sanitized) {
                return Effect.void;
              }
              return emit({
                kind: "hook_output",
                hookName: currentHookName,
                stream,
                text: sanitized,
              });
            },
            onHookStarted: (hookName: string) => {
              currentHookName = hookName;
              return emit({
                kind: "hook_started",
                hookName,
              });
            },
            onHookFinished: ({
              hookName,
              exitCode,
              durationMs,
            }: {
              hookName: string;
              exitCode: number | null;
              durationMs: number | null;
            }) => {
              if (currentHookName === hookName) {
                currentHookName = null;
              }
              return emit({
                kind: "hook_finished",
                hookName,
                exitCode,
                durationMs,
              });
            },
          }
        : null;
    const { commitSha } = yield* gitCore.commit(cwd, suggestion.subject, suggestion.body, {
      timeoutMs: COMMIT_TIMEOUT_MS,
      stage: filePaths ? { filePaths } : {},
      ...(commitProgress ? { progress: commitProgress } : {}),
    });
    if (currentHookName !== null) {
      yield* emit({
        kind: "hook_finished",
        hookName: currentHookName,
        exitCode: 0,
        durationMs: null,
      });
      currentHookName = null;
    }
    return {
      status: "created" as const,
      commitSha,
      subject: suggestion.subject,
    };
  });

  const runPrStep = Effect.fn("runPrStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    fallbackBranch: string | null,
    emit: GitActionProgressEmitter,
  ) {
    const provider = yield* sourceControlProvider(cwd);
    const terms = getChangeRequestTerminologyForKind(provider.kind);
    const details = yield* gitCore.statusDetails(cwd);
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        detail: "Cannot create a pull request from detached HEAD.",
      });
    }
    if (!details.hasUpstream) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        detail: "Current branch has not been pushed. Push before creating a PR.",
      });
    }

    const headContext = yield* resolveBranchHeadContext(cwd, {
      branch,
      upstreamRef: details.upstreamRef,
    });

    const existing = yield* findOpenPr(cwd, headContext);
    if (existing) {
      return {
        status: "opened_existing" as const,
        url: existing.url,
        number: existing.number,
        baseBranch: existing.baseRefName,
        headBranch: existing.headRefName,
        title: existing.title,
      };
    }

    const baseBranch = yield* resolveBaseBranch(cwd, branch, details.upstreamRef, headContext);
    yield* emit({
      kind: "phase_started",
      phase: "pr",
      label: `Generating ${terms.shortLabel} content...`,
    });
    const baseRangeRef = yield* resolveBaseRangeRef(cwd, baseBranch);
    const rangeContext = yield* gitCore.readRangeContext(cwd, baseRangeRef);
    const policy = yield* resolveStylePolicy(cwd, settings.style);
    const changeRequestTemplate =
      settings.style.followChangeRequestTemplates && provider.kind === "github"
        ? Option.getOrUndefined(yield* detectPrTemplate(cwd, baseRangeRef, gitCore.execute))
        : undefined;

    const generated = yield* textGeneration.generatePrContent({
      cwd,
      baseBranch,
      headBranch: headContext.headBranch,
      commitSummary: limitContext(rangeContext.commitSummary, 20_000),
      diffSummary: limitContext(rangeContext.diffSummary, 20_000),
      diffPatch: limitContext(rangeContext.diffPatch, 60_000),
      ...(changeRequestTemplate ? { changeRequestTemplate } : {}),
      ...(policy ? { policy } : {}),
      modelSelection: settings.modelSelection,
    });

    const bodyFile = path.join(
      tempDir,
      `t3code-pr-body-${process.pid}-${yield* randomUUIDv4(cwd)}.md`,
    );
    yield* fileSystem.writeFileString(bodyFile, generated.body).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "runPrStep",
            cwd,
            detail: "Failed to write pull request body temp file.",
            cause,
          }),
      ),
    );
    yield* emit({
      kind: "phase_started",
      phase: "pr",
      label: `Creating ${terms.singular}...`,
    });
    yield* provider
      .createChangeRequest({
        cwd,
        baseRefName: baseBranch,
        headSelector: headContext.preferredHeadSelector,
        title: generated.title,
        bodyFile,
      })
      .pipe(Effect.ensuring(fileSystem.remove(bodyFile).pipe(Effect.catch(() => Effect.void))));

    const created = yield* findOpenPr(cwd, headContext);
    if (!created) {
      return {
        status: "created" as const,
        baseBranch,
        headBranch: headContext.headBranch,
        title: generated.title,
      };
    }

    return {
      status: "created" as const,
      url: created.url,
      number: created.number,
      baseBranch: created.baseRefName,
      headBranch: created.headRefName,
      title: created.title,
    };
  });

  const runFeatureBranchStep = Effect.fn("runFeatureBranchStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    branch: string | null,
    commitMessage?: string,
    filePaths?: readonly string[],
  ) {
    const suggestion = yield* resolveCommitAndBranchSuggestion({
      cwd,
      branch,
      ...(commitMessage ? { commitMessage } : {}),
      ...(filePaths ? { filePaths } : {}),
      includeBranch: true,
      settings,
    });
    if (!suggestion) {
      return yield* new GitManagerError({
        operation: "runFeatureBranchStep",
        cwd,
        detail: "Cannot create a feature branch because there are no changes to commit.",
      });
    }

    const preferredBranch = suggestion.branch ?? sanitizeFeatureBranchName(suggestion.subject);
    const existingBranchNames = yield* gitCore.listLocalBranchNames(cwd);
    const resolvedBranch = resolveAutoFeatureBranchName(existingBranchNames, preferredBranch);

    yield* gitCore.createRef({ cwd, refName: resolvedBranch });
    yield* Effect.scoped(gitCore.switchRef({ cwd, refName: resolvedBranch }));

    return {
      branchStep: { status: "created" as const, name: resolvedBranch },
      resolvedCommitMessage: suggestion.commitMessage,
      resolvedCommitSuggestion: suggestion,
    };
  });

  const runStackedAction = Effect.fn("runStackedAction")(function* (
    input: GitRunStackedActionInput,
    options?: GitRunStackedActionOptions,
  ): Effect.fn.Return<GitRunStackedActionResult, GitManagerServiceError> {
    const progress = yield* createProgressEmitter(input, options);
    const currentPhase = yield* Ref.make<Option.Option<GitActionProgressPhase>>(Option.none());

    const runAction = Effect.fn("runStackedAction.runAction")(function* (): Effect.fn.Return<
      GitRunStackedActionResult,
      GitManagerServiceError
    > {
      const initialStatus = yield* gitCore.statusDetails(input.cwd);
      const wantsCommit = isCommitAction(input.action);
      const wantsPush =
        input.action === "push" ||
        input.action === "commit_push" ||
        input.action === "commit_push_pr" ||
        (input.action === "create_pr" &&
          (!initialStatus.hasUpstream || initialStatus.aheadCount > 0));
      const wantsPr = input.action === "create_pr" || input.action === "commit_push_pr";

      if (input.featureBranch && !wantsCommit) {
        return yield* new GitManagerError({
          operation: "runStackedAction",
          cwd: input.cwd,
          detail: "Feature-branch checkout is only supported for commit actions.",
        });
      }
      const phases: GitActionProgressPhase[] = [
        ...(input.featureBranch ? (["branch"] as const) : []),
        ...(wantsCommit ? (["commit"] as const) : []),
        ...(wantsPush ? (["push"] as const) : []),
        ...(wantsPr ? (["pr"] as const) : []),
      ];

      yield* progress.emit({
        kind: "action_started",
        phases,
      });

      if (!input.featureBranch && wantsPush && !initialStatus.branch) {
        return yield* new GitManagerError({
          operation: "runStackedAction",
          cwd: input.cwd,
          detail: "Cannot push from detached HEAD.",
        });
      }
      if (!input.featureBranch && wantsPr && !initialStatus.branch) {
        return yield* new GitManagerError({
          operation: "runStackedAction",
          cwd: input.cwd,
          detail: "Cannot create a pull request from detached HEAD.",
        });
      }

      let branchStep: { status: "created" | "skipped_not_requested"; name?: string };
      let commitMessageForStep = input.commitMessage;
      let preResolvedCommitSuggestion: CommitAndBranchSuggestion | undefined = undefined;

      const textGenerationSettings = yield* serverSettingsService.getSettings.pipe(
        Effect.flatMap((settings) =>
          settings.sourceControlWriterModelSelection === null
            ? Effect.succeed({
                modelSelection: ServerSettings.resolveUtilityAiModelSelection(settings),
                style: settings.sourceControlWritingStyle,
              })
            : providerRegistry.getProviders.pipe(
                Effect.map((providers) => ({
                  modelSelection: ServerSettings.resolveSourceControlWriterModelSelection(
                    settings,
                    providers,
                  ),
                  style: settings.sourceControlWritingStyle,
                })),
              ),
        ),
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation: "runStackedAction",
              cwd: input.cwd,
              detail: "Failed to get server settings.",
              cause,
            }),
        ),
      );

      if (input.featureBranch) {
        yield* Ref.set(currentPhase, Option.some("branch"));
        yield* progress.emit({
          kind: "phase_started",
          phase: "branch",
          label: "Preparing feature branch...",
        });
        const result = yield* runFeatureBranchStep(
          textGenerationSettings,
          input.cwd,
          initialStatus.branch,
          input.commitMessage,
          input.filePaths,
        );
        branchStep = result.branchStep;
        commitMessageForStep = result.resolvedCommitMessage;
        preResolvedCommitSuggestion = result.resolvedCommitSuggestion;
      } else {
        branchStep = { status: "skipped_not_requested" as const };
      }

      const currentBranch = branchStep.name ?? initialStatus.branch;
      const commitAction = isCommitAction(input.action) ? input.action : null;
      const changeRequestTerms = wantsPr
        ? yield* sourceControlProvider(input.cwd).pipe(
            Effect.map((provider) => getChangeRequestTerminologyForKind(provider.kind)),
            Effect.orElseSucceed(() => getChangeRequestTerminologyForKind("unknown")),
          )
        : null;

      const commit = commitAction
        ? yield* Ref.set(currentPhase, Option.some("commit")).pipe(
            Effect.flatMap(() =>
              runCommitStep(
                textGenerationSettings,
                input.cwd,
                commitAction,
                currentBranch,
                commitMessageForStep,
                preResolvedCommitSuggestion,
                input.filePaths,
                options?.progressReporter,
                progress.actionId,
              ),
            ),
          )
        : { status: "skipped_not_requested" as const };

      const push = wantsPush
        ? yield* progress
            .emit({
              kind: "phase_started",
              phase: "push",
              label: "Pushing...",
            })
            .pipe(
              Effect.tap(() => Ref.set(currentPhase, Option.some("push"))),
              Effect.flatMap(() => gitCore.pushCurrentBranch(input.cwd, currentBranch)),
            )
        : { status: "skipped_not_requested" as const };

      const pr = wantsPr
        ? yield* progress
            .emit({
              kind: "phase_started",
              phase: "pr",
              label: `Preparing ${changeRequestTerms?.shortLabel ?? "PR"}...`,
            })
            .pipe(
              Effect.tap(() => Ref.set(currentPhase, Option.some("pr"))),
              Effect.flatMap(() =>
                runPrStep(textGenerationSettings, input.cwd, currentBranch, progress.emit),
              ),
            )
        : { status: "skipped_not_requested" as const };

      const toast = yield* buildCompletionToast(input.cwd, {
        action: input.action,
        branch: branchStep,
        commit,
        push,
        pr,
      });

      const result = {
        action: input.action,
        branch: branchStep,
        commit,
        push,
        pr,
        toast,
      };
      yield* progress.emit({
        kind: "action_finished",
        result,
      });
      return result;
    });

    return yield* runAction().pipe(
      Effect.ensuring(invalidateStatus(input.cwd)),
      Effect.tapError((error) =>
        Effect.flatMap(Ref.get(currentPhase), (phase) =>
          progress.emit({
            kind: "action_failed",
            phase: Option.getOrNull(phase),
            message: error.message,
          }),
        ),
      ),
    );
  });

  return { runStackedAction };
}
