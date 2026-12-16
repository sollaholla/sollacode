import {
  isSharedBackendChatMode,
  resolveSharedBackendConcurrency,
  type SharedBackendSettingsLike,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  type ChatMode,
  type SharedBackendConcurrency,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import { LayersIcon, RefreshCwIcon, SlidersHorizontalIcon, Undo2Icon } from "lucide-react";

import { summarizeSharedBackendSnapshot } from "../../lib/sharedBackendPresentation";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "../CommandPalette.logic";

const CONCURRENCY_PRESETS: ReadonlyArray<SharedBackendConcurrency> = [1, 2, 4, 6, 8, 12, 16, 32];

export interface BuildSharedBackendPaletteItemsInput {
  readonly settings: SharedBackendSettingsLike | null | undefined;
  readonly snapshot: SharedBackendStatusSnapshot | null | undefined;
  readonly environmentLabel?: string | null | undefined;
  readonly onSetChatMode: (mode: ChatMode) => Promise<void>;
  readonly onSetConcurrency: (maxActiveThreads: SharedBackendConcurrency) => Promise<void>;
  readonly onRotatePools: () => Promise<void>;
}

/**
 * Builds app-wide Command Palette actions for switching Chat Mode between
 * Standard and Shared Backend, adjusting live backend concurrency, and
 * rotating active shared pools.
 */
export function buildSharedBackendPaletteItems(
  input: BuildSharedBackendPaletteItemsInput,
): ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem> {
  const isSharedBackend = isSharedBackendChatMode(input.settings);
  const currentConcurrency = resolveSharedBackendConcurrency(input.settings);
  const aggregate = summarizeSharedBackendSnapshot(input.snapshot);
  const envSuffix = input.environmentLabel ? ` (${input.environmentLabel})` : "";

  if (!isSharedBackend) {
    return [
      {
        kind: "action",
        value: "action:shared-backend:switch-to-shared",
        searchTerms: [
          "Switch to Shared Backend Mode",
          "shared backend",
          "chat mode",
          "pool",
          "cache",
          "multiplex",
        ],
        title: "Switch to Shared Backend Mode",
        description: `Share warm provider pools across chats${envSuffix}`,
        icon: <LayersIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          await input.onSetChatMode("shared-backend");
        },
      },
    ];
  }

  const items: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [
    {
      kind: "action",
      value: "action:shared-backend:switch-to-standard",
      searchTerms: [
        "Switch to Standard Chat Mode",
        "standard",
        "dedicated",
        "chat mode",
        "shared backend",
        "disable shared backend",
      ],
      title: "Switch to Standard Chat Mode",
      description: `Return to dedicated per-chat provider sessions${envSuffix}`,
      icon: <Undo2Icon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await input.onSetChatMode("standard");
      },
    },
    {
      kind: "submenu",
      value: "action:shared-backend:set-concurrency",
      searchTerms: [
        "Set Shared Backend concurrency",
        "concurrency",
        "shared backend",
        "slots",
        "parallel",
        "limit",
      ],
      title: "Set Shared Backend concurrency...",
      description: `Currently ${currentConcurrency} ${currentConcurrency === 1 ? "slot" : "slots"}${aggregate.activeThreads > 0 ? ` (${aggregate.activeThreads} active)` : ""}`,
      icon: <SlidersHorizontalIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <SlidersHorizontalIcon className={ADDON_ICON_CLASS} />,
      groups: [
        {
          value: "shared-backend-concurrency",
          label: "Backend concurrency",
          items: CONCURRENCY_PRESETS.map((preset) => ({
            kind: "action" as const,
            value: `action:shared-backend:concurrency:${preset}`,
            searchTerms: [
              `${preset}`,
              `${preset} slots`,
              "concurrency",
              "shared backend",
              preset === currentConcurrency ? "current" : "",
            ],
            title: `${preset} ${preset === 1 ? "concurrent thread" : "concurrent threads"}`,
            description:
              preset === currentConcurrency
                ? "Current limit"
                : preset > currentConcurrency
                  ? "Admits queued turns immediately"
                  : "Drains active turns gracefully",
            icon: <SlidersHorizontalIcon className={ITEM_ICON_CLASS} />,
            run: async () => {
              await input.onSetConcurrency(preset);
            },
          })),
        },
      ],
    },
    {
      kind: "action",
      value: "action:shared-backend:rotate-pools",
      searchTerms: [
        "Rotate active Shared Backend pools",
        "rotate",
        "shared backend",
        "pool",
        "context",
        "reset",
      ],
      title: "Rotate active Shared Backend pools",
      description:
        aggregate.poolCount > 0
          ? `Rotate ${aggregate.poolCount} ${aggregate.poolCount === 1 ? "active pool" : "active pools"} after current turns finish`
          : "Rotate shared sessions on active pools",
      icon: <RefreshCwIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await input.onRotatePools();
      },
    },
  ];

  return items;
}
