import { describe, expect, it, vi } from "@effect/vitest";
import {
  ApprovalRequestId,
  EnvironmentId,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type PreviewAutomationStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as ActionApprovalBroker from "../actionApproval/ActionApprovalBroker.ts";
import { credentialRequestOrigin, handleCredentialRequest } from "./handlers.ts";
import * as CredentialRequestPrompt from "./prompt.ts";
import { credentialRequestQuestion } from "./prompt.ts";

describe("credentialRequestOrigin", () => {
  it("files a login under the page's exact origin", () => {
    expect(credentialRequestOrigin("https://app.example.com/login?next=/")).toBe(
      "https://app.example.com",
    );
    expect(credentialRequestOrigin("http://localhost:5173/login")).toBe("http://localhost:5173");
  });

  it("refuses places a secret must not be offered", () => {
    expect(credentialRequestOrigin(null)).toBeNull();
    expect(credentialRequestOrigin("http://app.example.com/login")).toBeNull();
    expect(credentialRequestOrigin("about:blank")).toBeNull();
    expect(credentialRequestOrigin("not a url")).toBeNull();
  });
});

describe("credentialRequestQuestion", () => {
  // Clients drop a question with no options, which would hide the card.
  it("always carries an option", () => {
    for (const mode of ["password", "code", "person", "passkey"] as const) {
      const question = credentialRequestQuestion({
        origin: "https://app.example.com",
        mode,
        reason: "Acme needs a login",
      });
      expect(question.options.length).toBeGreaterThan(0);
      expect(question.question).toContain("app.example.com");
      expect(question.question).toContain("Acme needs a login");
    }
  });
});

describe("handleCredentialRequest Google session nudge", () => {
  const threadId = ThreadId.make("thread-google-nudge");
  const baseStatus = (
    overrides: Partial<PreviewAutomationStatus> = {},
  ): PreviewAutomationStatus => ({
    available: true,
    visible: true,
    tabId: PreviewTabId.make("tab-1"),
    url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=acme",
    title: "Sign in - Google Accounts",
    loading: false,
    googleSessionPresent: true,
    ...overrides,
  });

  const makeHarness = (options: {
    status: () => PreviewAutomationStatus;
    turnId?: TurnId | null;
    credentials?: ReadonlyArray<unknown>;
  }) => {
    let nextRequest = 0;
    const promptRequest = vi.fn(() =>
      Effect.succeed(ApprovalRequestId.make(`credential-request:${++nextRequest}`)),
    );
    const provide = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        | McpInvocationContext.McpInvocationContext
        | PreviewAutomationBroker.PreviewAutomationBroker
        | ProjectionSnapshotQuery
        | CredentialRequestPrompt.CredentialRequestPrompt
        | ActionApprovalBroker.ActionApprovalBroker
      >,
    ) =>
      effect.pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-1"),
          threadId,
          providerSessionId: "session-1",
          providerInstanceId: ProviderInstanceId.make("codex-1"),
          capabilities: new Set(["preview"] as const),
          issuedAt: 0,
        }),
        Effect.provideService(
          PreviewAutomationBroker.PreviewAutomationBroker,
          PreviewAutomationBroker.PreviewAutomationBroker.of({
            connect: () => Effect.die("unused"),
            focusHost: () => Effect.die("unused"),
            respond: () => Effect.die("unused"),
            manageCredentials: () => Effect.die("unused"),
            mediaHostFor: () => undefined,
            mediaRoutingChanges: undefined as never,
            invoke: ({ operation }) => {
              if (operation === "status") {
                return Effect.succeed(options.status() as never);
              }
              if (operation === "credentialList") {
                return Effect.succeed({ credentials: options.credentials ?? [] } as never);
              }
              return Effect.die(`unexpected operation: ${operation}`);
            },
          }),
        ),
        Effect.provideService(
          ProjectionSnapshotQuery,
          ProjectionSnapshotQuery.of({
            getThreadShellById: () =>
              Effect.succeed(
                Option.some({
                  id: threadId,
                  session: { activeTurnId: options.turnId ?? TurnId.make("turn-1") },
                  latestTurn: null,
                } as never),
              ),
          } as never),
        ),
        Effect.provideService(
          CredentialRequestPrompt.CredentialRequestPrompt,
          CredentialRequestPrompt.CredentialRequestPrompt.of({
            request: promptRequest,
          }),
        ),
        Effect.provide(ActionApprovalBroker.layer),
      );
    const run = (calls: ReadonlyArray<Parameters<typeof handleCredentialRequest>[0]>) =>
      provide(Effect.forEach(calls, (input) => handleCredentialRequest(input)));
    return { run, provide, promptRequest };
  };

  it.effect(
    "nudges on the first Google sign-in request when a Google session cookie is present",
    () =>
      Effect.gen(function* () {
        const { run, promptRequest } = makeHarness({ status: () => baseStatus() });
        const [result] = yield* run([{ kind: "person", reason: "Sign in to Acme with Google." }]);
        expect(result).toMatchObject({
          status: "try_existing_session",
          origin: "https://accounts.google.com",
          mode: "person",
        });
        expect(result?.message).toContain("already has a signed-in Google session");
        expect(result?.message).toContain("retryAfterFailure true");
        expect(promptRequest).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "nudges on a third-party Continue with Google login page and falls back cleanly on retry",
    () =>
      Effect.gen(function* () {
        let current = baseStatus({
          url: "https://app.example.com/login",
          title: "Acme Login",
        });
        const { provide, promptRequest } = makeHarness({ status: () => current });

        const [first, second] = yield* provide(
          Effect.gen(function* () {
            const nudge = yield* handleCredentialRequest({
              kind: "person",
              reason: "Continue with Google to sign in to Acme.",
            });
            current = baseStatus({
              url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=acme",
              title: "Sign in - Google Accounts",
            });
            const fallback = yield* handleCredentialRequest({
              kind: "person",
              reason: "Finish signing in with Google.",
            });
            return [nudge, fallback] as const;
          }),
        );

        expect(first.status).toBe("try_existing_session");
        expect(second.status).toBe("pending");
        expect(promptRequest).toHaveBeenCalledTimes(1);
      }),
  );

  it.effect("escalates immediately when retryAfterFailure is true", () =>
    Effect.gen(function* () {
      const { run, promptRequest } = makeHarness({ status: () => baseStatus() });
      const [result] = yield* run([
        {
          kind: "person",
          reason: "Clicking through Google sign-in did not complete.",
          retryAfterFailure: true,
        },
      ]);
      expect(result?.status).toBe("pending");
      expect(promptRequest).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect(
    "escalates immediately on password, 2FA, challenge URL, or human verification gates",
    () =>
      Effect.gen(function* () {
        const challengeHarness = makeHarness({
          status: () => baseStatus({ url: "https://accounts.google.com/v3/signin/challenge/pwd" }),
        });
        const [challengeResult] = yield* challengeHarness.run([
          { kind: "person", reason: "Sign in with Google." },
        ]);
        expect(challengeResult?.status).toBe("pending");
        expect(challengeHarness.promptRequest).toHaveBeenCalledTimes(1);

        const verificationHarness = makeHarness({
          status: () =>
            baseStatus({
              humanVerification: {
                state: "human_verification_required",
                kind: "full-page-challenge",
                code: null,
                detectedAt: "2026-12-15T00:00:00.000Z",
                url: "https://accounts.google.com/o/oauth2/v2/auth",
                retryCount: 0,
                retryAvailable: false,
                message: "Complete human verification",
                compatibilityCheckUrl: "https://debug.challenges.cloudflare.com/",
                feedbackUrl:
                  "https://developers.cloudflare.com/turnstile/troubleshooting/feedback-reports/",
                diagnostic: {
                  browserProduct: null,
                  browserVersion: null,
                  browserUserAgent: null,
                  embeddedBrowser: true,
                  headedBrowser: true,
                  automationAvailable: false,
                  cdpAttached: false,
                  viewportMode: null,
                  colorSchemeOverride: null,
                  userAgentOverride: null,
                  canvasOverride: null,
                  webglOverride: null,
                  extensionsEnabled: null,
                  proxyOrVpn: null,
                  cfMitigated: null,
                  responseStatusCode: null,
                  challengesCloudflareReachable: null,
                  rayId: null,
                  qrIdentifier: null,
                  systemClockIso: "2026-12-15T00:00:00.000Z",
                  systemClockCorrect: null,
                },
              },
            }),
        });
        const [verificationResult] = yield* verificationHarness.run([
          { kind: "person", reason: "Sign in with Google." },
        ]);
        expect(verificationResult?.status).toBe("pending");
        expect(verificationHarness.promptRequest).toHaveBeenCalledTimes(1);

        const twoFactorHarness = makeHarness({ status: () => baseStatus() });
        const [twoFactorResult] = yield* twoFactorHarness.run([
          { kind: "person", reason: "Google requires 2FA phone approval on your device." },
        ]);
        expect(twoFactorResult?.status).toBe("pending");
        expect(twoFactorHarness.promptRequest).toHaveBeenCalledTimes(1);
      }),
  );

  it.effect(
    "escalates directly when no Google session cookie is present or on non-Google logins",
    () =>
      Effect.gen(function* () {
        const signedOutHarness = makeHarness({
          status: () => baseStatus({ googleSessionPresent: undefined }),
        });
        const [signedOutResult] = yield* signedOutHarness.run([
          { kind: "person", reason: "Sign in with Google." },
        ]);
        expect(signedOutResult?.status).toBe("pending");
        expect(signedOutHarness.promptRequest).toHaveBeenCalledTimes(1);

        const nonGoogleHarness = makeHarness({
          status: () =>
            baseStatus({
              url: "https://app.example.com/login",
              title: "Acme Login",
              googleSessionPresent: true,
            }),
        });
        const [nonGoogleResult] = yield* nonGoogleHarness.run([
          { kind: "password", reason: "Sign in to Acme with password." },
        ]);
        expect(nonGoogleResult?.status).toBe("pending");
        expect(nonGoogleHarness.promptRequest).toHaveBeenCalledTimes(1);

        const totpHarness = makeHarness({
          status: () =>
            baseStatus({
              url: "https://app.example.com/2fa",
              title: "Two-factor verification",
              googleSessionPresent: true,
            }),
        });
        const [totpResult] = yield* totpHarness.run([
          { kind: "code", reason: "Enter the 6-digit Google Authenticator code." },
        ]);
        expect(totpResult?.status).toBe("pending");
        expect(totpHarness.promptRequest).toHaveBeenCalledTimes(1);
      }),
  );
});
