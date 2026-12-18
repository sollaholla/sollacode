import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";

import {
  collectSessionConfigOptionValues,
  findSessionConfigOption,
  type AcpSessionModeState,
} from "../AcpRuntimeModel.ts";
import type { AcpStartedState, RunLoggedRequest } from "./types.ts";

function formatConfigOptionValue(value: string | boolean): string {
  return JSON.stringify(value);
}

export function sessionConfigOptionsFromSetup(
  response:
    | {
        readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null;
      }
    | undefined,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  return response?.configOptions ?? [];
}

function configOptionCurrentValueMatches(
  configOption: EffectAcpSchema.SessionConfigOption,
  value: string | boolean,
): boolean {
  const currentValue = configOption.currentValue;
  if (configOption.type === "boolean") {
    return currentValue === value;
  }
  if (typeof currentValue !== "string") {
    return false;
  }
  return currentValue.trim() === String(value).trim();
}

export function makeConfigOptionOperations(deps: {
  readonly acp: EffectAcpClient.AcpClient["Service"];
  readonly configOptionsRef: Ref.Ref<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
  readonly modeStateRef: Ref.Ref<AcpSessionModeState | undefined>;
  readonly getStartedState: Effect.Effect<AcpStartedState, EffectAcpErrors.AcpError>;
  readonly runLoggedRequest: RunLoggedRequest;
}) {
  const { acp, configOptionsRef, modeStateRef, getStartedState, runLoggedRequest } = deps;

  const validateConfigOptionValue = (
    configId: string,
    value: string | boolean,
  ): Effect.Effect<void, EffectAcpErrors.AcpError> =>
    Effect.gen(function* () {
      const configOption = findSessionConfigOption(yield* Ref.get(configOptionsRef), configId);
      if (!configOption) {
        return;
      }
      if (configOption.type === "boolean") {
        if (typeof value === "boolean") {
          return;
        }
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected boolean`,
          data: {
            configId: configOption.id,
            expectedType: "boolean",
            receivedValue: value,
          },
        });
      }
      if (typeof value !== "string") {
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected string`,
          data: {
            configId: configOption.id,
            expectedType: "string",
            receivedValue: value,
          },
        });
      }
      const allowedValues = collectSessionConfigOptionValues(configOption);
      if (allowedValues.includes(value)) {
        return;
      }
      return yield* new EffectAcpErrors.AcpRequestError({
        code: -32602,
        errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected one of ${allowedValues.join(", ")}`,
        data: {
          configId: configOption.id,
          allowedValues,
          receivedValue: value,
        },
      });
    });

  const updateConfigOptions = (
    response:
      | EffectAcpSchema.SetSessionConfigOptionResponse
      | EffectAcpSchema.LoadSessionResponse
      | EffectAcpSchema.NewSessionResponse
      | EffectAcpSchema.ResumeSessionResponse,
  ): Effect.Effect<void> => Ref.set(configOptionsRef, sessionConfigOptionsFromSetup(response));

  const updateCurrentModeId = (modeId: string): Effect.Effect<void> =>
    Ref.update(modeStateRef, (current) =>
      current ? { ...current, currentModeId: modeId } : current,
    );

  const setConfigOption = (
    configId: string,
    value: string | boolean,
  ): Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError> =>
    validateConfigOptionValue(configId, value).pipe(
      Effect.flatMap(() => getStartedState),
      Effect.flatMap((started) =>
        Ref.get(configOptionsRef).pipe(
          Effect.flatMap((configOptions) => {
            const existing = findSessionConfigOption(configOptions, configId);
            if (existing && configOptionCurrentValueMatches(existing, value)) {
              return Effect.succeed({
                configOptions,
              } satisfies EffectAcpSchema.SetSessionConfigOptionResponse);
            }
            const requestPayload =
              typeof value === "boolean"
                ? ({
                    sessionId: started.sessionId,
                    configId,
                    type: "boolean",
                    value,
                  } satisfies EffectAcpSchema.SetSessionConfigOptionRequest)
                : ({
                    sessionId: started.sessionId,
                    configId,
                    value: String(value),
                  } satisfies EffectAcpSchema.SetSessionConfigOptionRequest);
            return runLoggedRequest(
              "session/set_config_option",
              requestPayload,
              acp.agent.setSessionConfigOption(requestPayload),
            ).pipe(Effect.tap((response) => updateConfigOptions(response)));
          }),
        ),
      ),
    );

  const setMode = (modeId: string) =>
    Ref.get(modeStateRef).pipe(
      Effect.flatMap((modeState) => {
        if (modeState?.currentModeId === modeId) {
          return Effect.succeed({} satisfies EffectAcpSchema.SetSessionModeResponse);
        }
        return setConfigOption("mode", modeId).pipe(
          Effect.tap(() => updateCurrentModeId(modeId)),
          Effect.as({} satisfies EffectAcpSchema.SetSessionModeResponse),
        );
      }),
    );

  const setModel = (model: string) =>
    getStartedState.pipe(
      Effect.flatMap((started) => setConfigOption(started.modelConfigId ?? "model", model)),
      Effect.asVoid,
    );

  const setSessionModel = (modelId: string, meta?: Record<string, unknown>) =>
    getStartedState.pipe(
      Effect.flatMap((started) => {
        const requestPayload = {
          sessionId: started.sessionId,
          modelId,
          ...(meta !== undefined ? { _meta: meta } : {}),
        } satisfies EffectAcpSchema.SetSessionModelRequest;
        return runLoggedRequest(
          "session/set_model",
          requestPayload,
          acp.agent.setSessionModel(requestPayload),
        );
      }),
    );

  return {
    setConfigOption,
    setMode,
    setModel,
    setSessionModel,
  };
}
