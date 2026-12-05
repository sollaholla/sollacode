import {
  OPENAI_LIVE_VOICES,
  ORCHESTRATOR_VOICE_PROVIDERS,
  XAI_REALTIME_WEBSOCKET_URL,
  type OrchestratorVoiceProvider,
  type OrchestratorVoiceProviderCatalog,
} from "@t3tools/contracts";

export function orchestratorVoiceProviderCatalog(
  provider: string,
): OrchestratorVoiceProviderCatalog {
  return provider === "xai"
    ? ORCHESTRATOR_VOICE_PROVIDERS.xai
    : ORCHESTRATOR_VOICE_PROVIDERS.openai;
}

export function isOrchestratorVoiceProvider(value: string): value is OrchestratorVoiceProvider {
  return value === "openai" || value === "xai";
}

/** xAI custom voices are an 8-character lowercase alphanumeric id. */
export function isXaiCustomVoiceId(voice: string): boolean {
  return /^[a-z0-9]{8}$/.test(voice);
}

export function isUsableOrchestratorVoice(
  provider: OrchestratorVoiceProvider,
  voice: string,
): boolean {
  const trimmed = voice.trim();
  if (trimmed.length === 0) return false;
  const catalog = ORCHESTRATOR_VOICE_PROVIDERS[provider];
  if (catalog.voices.includes(trimmed)) return true;
  if (provider === "xai") return isXaiCustomVoiceId(trimmed);
  // OpenAI accepts account-specific names the picker does not list.
  return true;
}

/**
 * When the user switches backend, keep a model/voice that still exists and
 * otherwise land on that backend's defaults. An OpenAI model name left on Grok
 * would fail at connect time.
 */
export function resolveOrchestratorVoiceSelection(input: {
  readonly provider: OrchestratorVoiceProvider;
  readonly model: string;
  readonly voice: string;
}): { readonly model: string; readonly voice: string } {
  const catalog = ORCHESTRATOR_VOICE_PROVIDERS[input.provider];
  const model = (catalog.models as ReadonlyArray<string>).includes(input.model)
    ? input.model
    : catalog.defaultModel;
  const voice = isUsableOrchestratorVoice(input.provider, input.voice)
    ? input.voice.trim()
    : catalog.defaultVoice;
  return { model, voice };
}

/** The configured voice when GPT-Live has it, otherwise its default. */
export function liveVoiceFor(voice: string): string {
  return (OPENAI_LIVE_VOICES as readonly string[]).includes(voice) ? voice : "marin";
}

/**
 * xAI rejects bare `es` / `pt` language hints. Map the orchestrator's ISO-639-1
 * pin onto a regional BCP-47 code the Speech-to-Speech API accepts.
 */
export function xaiLanguageHint(language: string): string {
  const code = language.trim();
  if (code === "es") return "es-MX";
  if (code === "pt") return "pt-BR";
  if (code === "ar") return "ar-SA";
  return code;
}

export function buildXaiRealtimeWebsocketUrl(model: string): string {
  return `${XAI_REALTIME_WEBSOCKET_URL}?model=${encodeURIComponent(model)}`;
}

export function xaiClientSecretProtocol(token: string): string {
  return `xai-client-secret.${token}`;
}
