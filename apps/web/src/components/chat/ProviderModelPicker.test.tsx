import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { Combobox, ComboboxListVirtualized } from "../ui/combobox";
import { ModelListRow } from "./ModelListRow";
import { resolveInitialModelPickerInstanceId } from "./ModelPickerContent";
import { ModelPickerProviderTabs } from "./ModelPickerProviderTabs";
import { canOpenModelPickerForSelection, ProviderModelPicker } from "./ProviderModelPicker";
import { describeProviderModelAccess } from "./providerModelAccess";

const instanceId = ProviderInstanceId.make("claudeAgent");
const model = {
  slug: "claude-opus-5",
  name: "Claude Opus 5",
  shortName: "Opus 5",
  isCustom: false,
  capabilities: null,
} as const;
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-08-03T12:00:00.000Z",
  models: [model],
  slashCommands: [],
  skills: [],
};

describe("ProviderModelPicker", () => {
  it("shows the next shared choice and restores the chat label when sharing is off", () => {
    const render = (shared: boolean) =>
      renderToStaticMarkup(
        <ProviderModelPicker
          activeInstanceId={instanceId}
          model={model.slug}
          sharedDisplay={
            shared
              ? {
                  title: "Claude",
                  driver: provider.driver,
                  available: true,
                  model: "Opus 5",
                  account: "Studio",
                  alternatives: [],
                  selection: {
                    instanceId,
                    model: model.slug,
                    options: [{ id: "effort", value: "high" }],
                  },
                }
              : undefined
          }
          lockedProvider={null}
          instanceEntries={deriveProviderInstanceEntries([provider])}
          modelOptionsByInstance={new Map([[instanceId, [model]]])}
          onInstanceModelChange={() => undefined}
        />,
      );
    const chip = render(true);
    expect(chip).toContain('aria-label="Provider details, Claude"');
    expect(chip).toContain('data-chat-composer-control-display="icon"');
    expect(chip).not.toMatch(/Shared|Opus 5|Studio|High|effort/i);
    expect(chip.match(/<svg/gu)).toHaveLength(1);
    expect(render(false)).not.toContain("Shared ·");
    expect(render(false)).toContain("Opus 5");
  });

  it("renders an intentional, accessible provider icon in icon-only mode", () => {
    const markup = renderToStaticMarkup(
      <ProviderModelPicker
        activeInstanceId={instanceId}
        model={model.slug}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([provider])}
        modelOptionsByInstance={new Map([[instanceId, [model]]])}
        iconOnly
        onInstanceModelChange={() => undefined}
      />,
    );

    expect(markup).toContain('data-chat-composer-control-display="icon"');
    expect(markup).toContain('aria-label="Choose model, currently Opus 5"');
    expect(markup.match(/<svg/gu)).toHaveLength(1);
  });

  it("keeps an installed provider button enabled when its startup probe fails", () => {
    const failedProvider: ServerProvider = {
      ...provider,
      status: "error",
      message: "Claude Agent CLI is installed but failed to run.",
    };
    const markup = renderToStaticMarkup(
      <ModelPickerProviderTabs
        selectedInstanceId="favorites"
        instanceEntries={deriveProviderInstanceEntries([failedProvider])}
        onSelectInstance={() => undefined}
      />,
    );
    const button = markup.match(/<button(?=[^>]*aria-label="Claude")[^>]*>/u)?.[0];

    expect(button).toBeDefined();
    expect(button).not.toContain("disabled");
  });

  it("keeps the picker enabled with a warning icon when the selected provider is unknown", () => {
    const unknownInstanceId = ProviderInstanceId.make("unknown_provider");
    const entries = deriveProviderInstanceEntries([provider]);

    const iconOnlyMarkup = renderToStaticMarkup(
      <ProviderModelPicker
        activeInstanceId={unknownInstanceId}
        model="retired-model"
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={new Map([[instanceId, [model]]])}
        unavailableLabel="Legacy Provider unavailable"
        iconOnly
        onInstanceModelChange={() => undefined}
      />,
    );
    const iconButton = iconOnlyMarkup.match(
      /<button[^>]*data-chat-provider-model-picker="true"[^>]*>/u,
    )?.[0];
    expect(iconButton).toBeDefined();
    expect(iconButton).not.toMatch(/\sdisabled(?:=|\s|>)/u);
    expect(iconButton).toContain('data-chat-provider-unavailable="true"');
    expect(iconButton).toContain(
      'aria-label="Choose provider, currently Legacy Provider unavailable"',
    );
    expect(iconOnlyMarkup.match(/<svg/gu)).toHaveLength(1);

    const fullMarkup = renderToStaticMarkup(
      <ProviderModelPicker
        activeInstanceId={unknownInstanceId}
        model="retired-model"
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={new Map([[instanceId, [model]]])}
        unavailableLabel="Legacy Provider unavailable"
        onInstanceModelChange={() => undefined}
      />,
    );
    expect(fullMarkup).toContain("Legacy Provider unavailable");
    expect(fullMarkup).not.toContain("retired-model");
  });

  it("allows opening the picker when the current provider is unknown or unavailable but another provider is enabled", () => {
    const unknownInstanceId = ProviderInstanceId.make("unknown_provider");
    const unavailableProvider: ServerProvider = {
      ...provider,
      instanceId: ProviderInstanceId.make("unavailable_provider"),
      displayName: "Unavailable",
      availability: "unavailable",
    };
    const entriesWithAlternative = deriveProviderInstanceEntries([provider, unavailableProvider]);
    const entriesWithoutAlternative = deriveProviderInstanceEntries([unavailableProvider]);

    expect(
      canOpenModelPickerForSelection({
        activeInstanceId: unknownInstanceId,
        activeProviderAvailable: false,
        instanceEntries: entriesWithAlternative,
        lockedProvider: null,
      }),
    ).toBe(true);
    expect(
      canOpenModelPickerForSelection({
        activeInstanceId: unavailableProvider.instanceId,
        activeProviderAvailable: false,
        instanceEntries: entriesWithAlternative,
        lockedProvider: null,
      }),
    ).toBe(true);
    expect(
      canOpenModelPickerForSelection({
        activeInstanceId: unavailableProvider.instanceId,
        activeProviderAvailable: false,
        instanceEntries: entriesWithoutAlternative,
        lockedProvider: null,
      }),
    ).toBe(false);
    expect(
      canOpenModelPickerForSelection({
        activeInstanceId: unknownInstanceId,
        activeProviderAvailable: false,
        instanceEntries: [],
        lockedProvider: null,
      }),
    ).toBe(false);
  });

  it("opens on a selectable provider tab instead of a missing or unavailable provider", () => {
    const unknownInstanceId = ProviderInstanceId.make("unknown_provider");
    const entries = deriveProviderInstanceEntries([provider]);

    expect(
      resolveInitialModelPickerInstanceId({
        activeInstanceId: unknownInstanceId,
        instanceEntries: entries,
        lockedProvider: null,
        hasFavorites: false,
        hasSelectableFavorites: false,
      }),
    ).toBe(instanceId);

    // Favorites pointing only at unavailable/removed instances should not trap
    // the user in an empty Favorites tab when switching away from an unknown provider.
    expect(
      resolveInitialModelPickerInstanceId({
        activeInstanceId: unknownInstanceId,
        instanceEntries: entries,
        lockedProvider: null,
        hasFavorites: true,
        hasSelectableFavorites: false,
      }),
    ).toBe(instanceId);

    expect(
      resolveInitialModelPickerInstanceId({
        activeInstanceId: unknownInstanceId,
        instanceEntries: entries,
        lockedProvider: null,
        hasFavorites: true,
        hasSelectableFavorites: true,
      }),
    ).toBe("favorites");

    const notice = describeProviderModelAccess(
      { ...provider, availability: "unavailable" },
      { canSwitchAccount: false },
    );
    expect(notice?.title).toBe("Claude unavailable");
  });
});

describe("ModelPickerProviderTabs", () => {
  it("labels every provider chip and marks the selected one", () => {
    const codex: ServerProvider = {
      ...provider,
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
    };
    const markup = renderToStaticMarkup(
      <ModelPickerProviderTabs
        selectedInstanceId={ProviderInstanceId.make("codex")}
        instanceEntries={deriveProviderInstanceEntries([provider, codex])}
        onSelectInstance={() => undefined}
      />,
    );

    expect(markup).toMatch(/<button(?=[^>]*aria-label="Favorites")(?=[^>]*aria-pressed="false")/u);
    expect(markup).toMatch(/<button(?=[^>]*aria-label="Claude")(?=[^>]*aria-pressed="false")/u);
    expect(markup).toMatch(/<button(?=[^>]*aria-label="Codex")(?=[^>]*aria-pressed="true")/u);
    expect(markup).toContain("<span>Claude</span>");
    expect(markup).toContain("<span>Codex</span>");
  });
});

describe("ModelListRow", () => {
  const renderRow = (overrides: Partial<Parameters<typeof ModelListRow>[0]> = {}) =>
    renderToStaticMarkup(
      <Combobox inline open items={[`${instanceId}:${model.slug}`]}>
        <ComboboxListVirtualized>
          <ModelListRow
            index={0}
            model={model}
            instanceId={instanceId}
            driverKind={provider.driver}
            providerDisplayName="Claude"
            isFavorite={false}
            isSelected={false}
            showProviderIcon={false}
            onToggleFavorite={() => undefined}
            {...overrides}
          />
        </ComboboxListVirtualized>
      </Combobox>,
    );

  it("keeps a single line without the provider name inside its own provider", () => {
    const markup = renderRow();

    expect(markup).toContain("Opus 5");
    expect(markup).not.toContain(">Claude<");
    expect(markup).toContain('aria-label="Add to favorites"');
    expect(markup).not.toContain("lucide-check");
  });

  it("marks the current model with a check", () => {
    expect(renderRow({ isSelected: true })).toContain("lucide-check");
  });

  it("names the instance in mixed lists only when asked", () => {
    expect(renderRow({ showProviderIcon: true, showProviderName: true })).toContain(">Claude<");
  });

  it("replaces the favorite toggle with a lock when the model is blocked", () => {
    const markup = renderRow({ disabledReason: "Blocked by model restrictions." });

    expect(markup).toContain("lucide-lock");
    expect(markup).not.toContain("Add to favorites");
  });
});
