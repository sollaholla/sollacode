import {
  SCRIPT_RUN_COMMAND_PATTERN,
  type KeybindingCommand,
  type ProjectScript,
} from "@t3tools/contracts";
import { nextTerminalId } from "@t3tools/shared/terminalLabels";
import * as Schema from "effect/Schema";
export {
  buildProjectScript,
  nextProjectScriptId,
  withoutExclusiveScriptFlags,
  type ProjectScriptInput,
} from "@t3tools/shared/projectScripts";

const isScriptRunCommand = Schema.is(SCRIPT_RUN_COMMAND_PATTERN);

export const commandForProjectScript = (scriptId: string): KeybindingCommand =>
  SCRIPT_RUN_COMMAND_PATTERN.make(`script.${scriptId}.run`);

export function projectScriptIdFromCommand(command: string): string | null {
  const trimmed = command.trim();
  if (!isScriptRunCommand(trimmed)) {
    return null;
  }
  const [prefix, , suffix] = SCRIPT_RUN_COMMAND_PATTERN.parts;
  return trimmed.slice(prefix.literal.length, -suffix.literal.length);
}

export function primaryProjectScript(scripts: ReadonlyArray<ProjectScript>): ProjectScript | null {
  const regular = scripts.find((script) => !script.runOnWorktreeCreate);
  return regular ?? scripts[0] ?? null;
}

/**
 * Picks which shell tab inside the right-panel Terminal surface should run a
 * project action: reuses the active sidebar terminal when idle, otherwise
 * opens a fresh terminal tab alongside it.
 */
export function resolveProjectScriptTerminalTarget(input: {
  readonly panelActiveTerminalId: string | null;
  readonly fallbackActiveTerminalId: string | null;
  readonly knownTerminalIds: ReadonlyArray<string>;
  readonly panelTerminalIds: ReadonlyArray<string>;
  readonly runningTerminalIds: ReadonlyArray<string>;
  readonly defaultTerminalId: string;
  readonly preferNewTerminal?: boolean;
}): {
  readonly terminalId: string;
  readonly shouldCreateNewTerminal: boolean;
} {
  const baseTerminalId =
    input.panelActiveTerminalId ||
    input.fallbackActiveTerminalId ||
    input.knownTerminalIds[0] ||
    input.defaultTerminalId;
  const isBaseTerminalBusy = input.runningTerminalIds.includes(baseTerminalId);
  const shouldCreateNewTerminal = Boolean(input.preferNewTerminal) || isBaseTerminalBusy;
  const terminalId = shouldCreateNewTerminal
    ? nextTerminalId([...input.knownTerminalIds, ...input.panelTerminalIds])
    : baseTerminalId;
  return { terminalId, shouldCreateNewTerminal };
}
