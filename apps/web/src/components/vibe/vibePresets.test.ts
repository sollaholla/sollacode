import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { astraModel, expectedAstra } from "../../../test/vibeCodex";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { buildVibeRolePresets } from "./vibePresets";

function makeModel(
  slug: string,
  name: string,
  efforts: ReadonlyArray<string> = [],
  isDefault = false,
): ServerProviderModel {
  return {
    slug,
    name,
    isCustom: false,
    ...(isDefault ? { isDefault: true } : {}),
    capabilities:
      efforts.length > 0
        ? {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: efforts.map((id) => ({ id, label: id })),
              },
            ],
          }
        : null,
  };
}

function makeEntry(
  driver: string,
  instanceId: string,
  displayName: string,
  models: ReadonlyArray<ServerProviderModel>,
): ProviderInstanceEntry {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driverKind: ProviderDriverKind.make(driver),
    displayName,
    isDefault: true,
    enabled: true,
    installed: true,
    status: "ready",
    models,
  } as unknown as ProviderInstanceEntry;
}

describe("buildVibeRolePresets", () => {
  it.each(["codex", "codex_team"])("selects Standard Astra for all five roles on %s", (id) => {
    const entry = makeEntry("codex", id, "Team", [
      makeModel("gpt-6-astra", "GPT-6 Astra", [], true),
      makeModel("gpt-6.3-astra-preview", "Preview"),
      astraModel,
    ]);
    const [preset] = buildVibeRolePresets([{ ...entry, isDefault: id === "codex" }]);
    const medium = expectedAstra("medium", id);
    expect(preset).toMatchObject({
      label: id === "codex" ? "Codex" : "Team",
      builder: medium,
      advisor: expectedAstra("high", id),
      reviewer: medium,
      release: medium,
      deploy: medium,
    });
  });

  it("keeps the Codex preference order without Astra and skips empty catalogs", () => {
    const entry = makeEntry("codex", "codex", "Codex", [
      makeModel("other", "Other", [], true),
      makeModel("gpt-6-astra", "GPT-6 Astra"),
    ]);
    expect(buildVibeRolePresets([entry])[0]?.builder.model).toBe("gpt-6-astra");
    expect(buildVibeRolePresets([{ ...entry, models: [] }])).toEqual([]);
  });

  it("builds the Antigravity default preset matching Gemini 4 Neon (medium / xhigh / high)", () => {
    const entries = [
      makeEntry("codex", "codex", "Codex", [
        makeModel("gpt-5.6-sol", "GPT-5.6-Sol", ["low", "medium", "high", "xhigh"], true),
      ]),
      makeEntry("claudeAgent", "claudeAgent", "Claude", [
        makeModel("claude-opus-5-5", "Claude Opus 5.5", ["low", "medium", "high", "xhigh", "max"]),
        makeModel("claude-sonnet-5", "Claude Sonnet 5", ["low", "medium", "high"], true),
      ]),
      makeEntry("antigravity", "antigravity", "Antigravity", [
        makeModel("gemini-4-neon", "Gemini 4 Neon", ["low", "medium", "high"], true),
        makeModel("gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)"),
      ]),
    ];

    const presets = buildVibeRolePresets(entries);
    expect(presets.map((preset) => preset.label)).toEqual(["Antigravity", "Claude", "Codex"]);

    const agy = presets[0]!;
    expect(agy.builder).toEqual({
      instanceId: "antigravity",
      model: "gemini-4-neon",
      options: [{ id: "effort", value: "medium" }],
    });
    expect(agy.advisor).toEqual({
      instanceId: "antigravity",
      model: "gemini-4-neon-xhigh",
    });
    expect(agy.reviewer).toEqual({
      instanceId: "antigravity",
      model: "gemini-4-neon",
      options: [{ id: "effort", value: "high" }],
    });

    const claude = presets[1]!;
    expect(claude.builder).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "medium" }],
    });
    expect(claude.advisor).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "xhigh" }],
    });
    expect(claude.reviewer).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "high" }],
    });

    expect(agy.deploy).toBeUndefined();
    expect(claude.deploy).toBeUndefined();
    const codex = presets[2]!;
    expect(codex.builder).toEqual({
      instanceId: "codex",
      model: "gpt-5.6-sol",
      options: [{ id: "effort", value: "medium" }],
    });
    expect(codex.advisor).toEqual({
      instanceId: "codex",
      model: "gpt-5.6-sol",
      options: [{ id: "effort", value: "xhigh" }],
    });
    expect(codex.reviewer).toEqual({
      instanceId: "codex",
      model: "gpt-5.6-sol",
      options: [{ id: "effort", value: "high" }],
    });
  });
});
