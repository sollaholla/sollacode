import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_ORCHESTRATOR_VOICE_PROVIDER,
  ORCHESTRATOR_VOICE_PROVIDERS,
} from "./orchestratorVoice.ts";

describe("orchestrator voice provider contracts", () => {
  it("defaults to OpenAI and advertises voice capabilities on every backend", () => {
    expect(DEFAULT_ORCHESTRATOR_VOICE_PROVIDER).toBe("openai");
    for (const catalog of Object.values(ORCHESTRATOR_VOICE_PROVIDERS)) {
      expect(catalog.capabilities.voice).toBe(true);
      expect(catalog.capabilities.ephemeralClientSecrets).toBe(true);
      expect(catalog.models.length).toBeGreaterThan(0);
      expect(catalog.voices.length).toBeGreaterThan(0);
    }
    expect(ORCHESTRATOR_VOICE_PROVIDERS.xai.capabilities.transport).toBe("websocket");
    expect(ORCHESTRATOR_VOICE_PROVIDERS.openai.capabilities.transport).toBe("webrtc");
  });
});
