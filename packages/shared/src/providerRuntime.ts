import { TOOL_LIFECYCLE_ITEM_TYPES, type ToolLifecycleItemType } from "@t3tools/contracts";

const TOOL_LIFECYCLE_ITEM_TYPE_SET: ReadonlySet<string> = new Set(TOOL_LIFECYCLE_ITEM_TYPES);

/** Runtime type guard for canonical tool lifecycle item types. */
export function isToolLifecycleItemType(value: string): value is ToolLifecycleItemType {
  return TOOL_LIFECYCLE_ITEM_TYPE_SET.has(value);
}
