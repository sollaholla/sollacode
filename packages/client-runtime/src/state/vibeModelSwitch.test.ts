import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
  type VibeItem,
  type VibeItemId,
  type VibeModelRole,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeVibePausedRoles,
  describeVibeSwitchDraft,
  isVibeUsagePaused,
  vibePausedOnSameAccount,
  vibePausedSelection,
  type VibeUsagePausedItem,
} from "./vibeModelSwitch.ts";

const PAUSED_AT = "2026-12-29T10:00:00.000Z";
const NOW = Date.parse("2026-12-29T11:00:00.000Z");
const account = (id: string) => ProviderInstanceId.make(id);
const sel = (instance: string, model: string): ModelSelection => ({
  instanceId: account(instance),
  model,
});

const paused = (
  id: string,
  role: VibeModelRole,
  instance: string | null,
  model: string | null = "opus",
  fields: Partial<VibeItem> = {},
) =>
  ({
    itemId: id as VibeItemId,
    title: `Ticket ${id}`,
    status: "needs-you",
    attention: { kind: "usage-limit", message: "Out of usage.", at: PAUSED_AT },
    usagePause: { role, instanceId: instance === null ? null : account(instance), model },
    ...fields,
  }) as VibeUsagePausedItem;

const provider = (id: string, models: ReadonlyArray<string>): ServerProvider => ({
  instanceId: account(id),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: PAUSED_AT,
  models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  slashCommands: [],
  skills: [],
});

describe("tickets that ran out of usage", () => {
  const other = { itemId: "z", status: "needs-you", attention: null } as unknown as VibeItem;
  const a = paused("a", "builder", "claude");
  const b = paused("b", "reviewer", "claude", "sonnet");
  const c = paused("c", "release", "claude-2");
  const unknown = paused("d", "advisor", null, null);

  it("groups them by account, whatever role stopped, and never guesses the account", () => {
    const board = [other, a, b, c, unknown];
    expect(board.filter(isVibeUsagePaused)).toEqual([a, b, c, unknown]);
    expect(vibePausedOnSameAccount(board, a)).toEqual([a, b]);
    expect(vibePausedOnSameAccount(board, c)).toEqual([c]);
    expect(vibePausedOnSameAccount(board, unknown)).toEqual([unknown]);
  });

  it("counts the roles in words", () => {
    expect(describeVibePausedRoles([c, a, paused("e", "builder", "claude")])).toBe(
      "2 Builders and 1 Merge Agent",
    );
  });

  it("starts the pickers from what the chat ran on, or from the role's model when unknown", () => {
    const builder = { ...sel("codex", "gpt-6"), options: [{ id: "effort", value: "high" }] };
    const boardDefaults = {
      builderModelSelection: builder,
      reviewerModelSelection: null,
      advisorModelSelection: null,
    };
    const start = (item: VibeUsagePausedItem) =>
      vibePausedSelection({ item, boardDefaults, projectDefault: null });
    expect(start(a)).toEqual(sel("claude", "opus"));
    // The account moved since, and the effort still belongs to the model.
    expect(start(paused("f", "builder", "codex-2", "gpt-6"))).toEqual({
      ...builder,
      instanceId: account("codex-2"),
    });
    expect(start(paused("g", "builder", null, null))).toEqual(builder);
    expect(start(unknown)).toBeNull();
  });
});

describe("describeVibeSwitchDraft", () => {
  const claude = provider("claude", ["opus", "sonnet"]);
  const second = provider("claude-2", ["opus", "sonnet"]);
  const third = provider("claude-3", ["opus"]);
  const reading = (target: ServerProvider, usedPercent: number, reportedAt: string) => ({
    provider: target,
    windows: [{ key: "week", label: "Week", usedPercent, resetAt: NOW + 1_000 }],
    reportedAt,
  });
  const view = (
    draft: ModelSelection,
    summaries: ReadonlyArray<ReturnType<typeof reading>>,
    items = [paused("a", "builder", "claude")],
  ) =>
    describeVibeSwitchDraft({
      providers: [claude, second, third],
      summaries,
      labelOf: (entry) => String(entry.instanceId),
      nowMs: NOW,
      items,
      start: sel("claude", "opus"),
      draft,
    });
  const left = (shown: ReturnType<typeof view>) =>
    shown.providers.map((option) => `${option.label} ${option.percentLeft}`);

  it("shows what is left on every account, with the spent ones last", () => {
    const shown = view(sel("claude-2", "opus"), [
      reading(claude, 97, "2026-12-29T09:59:00.000Z"),
      reading(second, 100, PAUSED_AT),
    ]);
    // The third account does not say, so it is not passed off as a full one.
    expect(left(shown)).toEqual(["claude-3 null", "claude 0", "claude-2 0"]);
    expect(shown.spent).toBe(true);
  });

  it("counts what a ticket stopped on as spent, but not the account's other models", () => {
    const shown = view(sel("claude", "opus"), [reading(claude, 60, "2026-12-29T09:00:00.000Z")]);
    expect(shown.models.map(({ model, percentLeft }) => [model, percentLeft])).toEqual([
      ["opus", 0],
      ["sonnet", 40],
    ]);
    expect(shown.spent).toBe(true);
    expect(view(sel("claude", "sonnet"), []).spent).toBe(false);
    // Nobody can tell which model it was, so none of them is offered as fine.
    const any = view(sel("claude", "sonnet"), [], [paused("a", "builder", "claude", null)]);
    expect(any.spent).toBe(true);
  });

  it("believes the provider again once it reports after the stop", () => {
    const shown = view(sel("claude", "opus"), [reading(claude, 5, "2026-12-29T10:30:00.000Z")]);
    expect(left(shown)[0]).toBe("claude 95");
    expect(shown.spent).toBe(false);
  });
});
