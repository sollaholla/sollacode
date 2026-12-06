import { encodeTerminalWrite } from "@t3tools/shared/terminalText";

import type { ThreadSnapshot } from "../events";
import {
  describeTerminalAloud,
  presentTerminalRead,
  resolveTerminalReference,
  terminalsForThread,
  type OrchestratorTerminalRecord,
} from "../terminals";
import { resolveWebTarget, supportsQuery } from "../webTargets";
import { chooseProject, readOptionalString, resolveTarget } from "./helpers";
import {
  OrchestratorToolError,
  type OrchestratorToolCall,
  type OrchestratorToolContext,
  type ToolResult,
} from "./types";

// ── Terminal resolution ──────────────────────────────────────────

type TerminalTargetResolution =
  | {
      readonly ok: true;
      readonly terminal: OrchestratorTerminalRecord;
      readonly confident: boolean;
    }
  | { readonly ok: false; readonly result: ToolResult };

async function resolveTerminalTarget(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
  action: string,
): Promise<TerminalTargetResolution> {
  const namedThread =
    typeof args.thread === "string" ||
    typeof args.threadId === "string" ||
    typeof args.title === "string";
  let thread: ThreadSnapshot | undefined;
  // Starts true because an unnamed thread is not a guess about the thread.
  let threadConfident = true;
  if (namedThread) {
    const target = resolveTarget(context, args, action);
    if (!target.ok) return target;
    thread = target.thread;
    threadConfident = target.confident;
  }

  const terminals = await context.listTerminals();
  const scoped = thread === undefined ? terminals : terminalsForThread(terminals, thread);
  const query = typeof args.terminal === "string" ? args.terminal.trim() : "";
  const resolution = resolveTerminalReference(scoped, {
    query,
    ...(thread === undefined ? {} : { threadId: thread.threadId }),
  });

  if (resolution.ok) {
    // Both resolutions were guesses or neither was. Dropping the thread's
    // confidence here was how "type yes into Nora" could execute in whichever
    // "Nora …" thread fuzzy-matched first, with the confirm gate never asked:
    // the terminal within the (wrong) thread resolved unambiguously, and that
    // was the only confidence the caller ever saw.
    return { ...resolution, confident: resolution.confident && threadConfident };
  }

  if (resolution.kind === "ambiguous") {
    const options = resolution.candidates.map((terminal) => describeTerminalAloud(terminal));
    return {
      ok: false,
      result: {
        value: {
          ok: false,
          ambiguous: true,
          heard: query,
          candidates: resolution.candidates.map((terminal) => ({
            thread: terminal.threadTitle,
            terminalId: terminal.terminalId,
            label: terminal.label,
          })),
          say: `That matches ${options.length} terminals: ${options.join("; ")}. Ask which one they mean, then call again.`,
        },
        outcome: "needs-confirmation",
        detail: `"${query || "the terminal"}" matched ${options.length} terminals`,
      },
    };
  }

  return {
    ok: false,
    result: {
      value: {
        ok: false,
        notFound: true,
        heard: query,
        say:
          scoped.length === 0
            ? thread === undefined
              ? "No terminals are open. Tell the user that rather than guessing."
              : `"${thread.title}" has no terminals open. Tell the user that rather than guessing.`
            : `Nothing is open called "${query}". The open terminals are: ${scoped.map((terminal) => describeTerminalAloud(terminal)).join("; ")}.`,
      },
      outcome: "error",
      detail: `no terminal matching "${query}"`,
    },
  };
}

// ── Browser & project tools ──────────────────────────────────────

export async function handleOpenWebsite(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const site = typeof args.site === "string" ? args.site : "";
  const query = typeof args.query === "string" ? args.query : undefined;
  const resolution = resolveWebTarget(site, query);

  if (resolution.kind === "not-found") {
    return {
      value: {
        opened: false,
        known: resolution.known,
        say: `You cannot open "${site}". Tell the user which sites you can open — ${resolution.known.join(", ")} — and offer to search Google for it instead.`,
      },
      outcome: "error",
      detail: `no such site: ${site}`,
    };
  }

  if (resolution.kind === "ambiguous") {
    const names = resolution.candidates.map((candidate) => candidate.names[0] ?? candidate.id);
    return {
      value: {
        opened: false,
        candidates: names,
        say: `Ask which one they meant: ${names.join(" or ")}.`,
      },
      outcome: "needs-confirmation",
      detail: `ambiguous: ${names.join(", ")}`,
    };
  }

  const name = resolution.target.names[0] ?? resolution.target.id;
  await context.openWebsite(resolution.url);
  // Told nothing, the model narrates the URL. Nobody wants a URL read out.
  const droppedQuery =
    query !== undefined && query.trim().length > 0 && !supportsQuery(resolution.target);
  return {
    value: {
      opened: true,
      site: name,
      say: droppedQuery
        ? `Opened ${name}. Say that it does not support searching from here, so they will need to search once it is open.`
        : `Opened ${name}. Say so in a few words. Do not read the address out.`,
    },
    outcome: "ok",
    detail: droppedQuery ? `${name} (query not supported)` : name,
  };
}

export async function handleCreateProject(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const path = typeof args.path === "string" ? args.path.trim() : "";
  if (path.length === 0) {
    throw new OrchestratorToolError(
      "Which folder? Give its absolute path — use run_command to find it if you only have a name.",
    );
  }
  if (!path.startsWith("/") && !/^[a-zA-Z]:[\\/]/.test(path)) {
    throw new OrchestratorToolError(
      "That is not an absolute path. Find the folder first, then pass its full path.",
    );
  }
  const name = typeof args.name === "string" ? args.name.trim() : "";

  const created = await context.createProject({
    path,
    ...(name.length > 0 ? { name } : {}),
  });

  return {
    value: {
      created: true,
      project: created.title,
      say: `Say that ${created.title} is now a project, in a few words. Do not read the path out.`,
    },
    outcome: "ok",
    detail: created.title,
  };
}

export async function handleProjectInspect(
  context: OrchestratorToolContext,
  call: OrchestratorToolCall,
): Promise<ToolResult> {
  const chosen = chooseProject(context.listProjects(), call.args.project);
  if (!chosen.ok) return chosen.result;

  const action =
    call.name === "list_project_files"
      ? "list"
      : call.name === "read_project_file"
        ? "read"
        : call.name === "find_project_files"
          ? "find"
          : "search";

  const path = readOptionalString(call.args.path, "path");
  const query = readOptionalString(call.args.query, "query");
  if (action === "read" && path === undefined) {
    throw new OrchestratorToolError("A file path is required.");
  }
  if ((action === "find" || action === "search") && query === undefined) {
    throw new OrchestratorToolError("A search query is required.");
  }

  const result = await context.inspectProject({
    environmentId: chosen.project.environmentId,
    projectId: chosen.project.projectId,
    action,
    ...(path === undefined ? {} : { path }),
    ...(query === undefined ? {} : { query }),
  });
  return {
    value: { project: chosen.project.name, ...(result as Record<string, unknown>) },
    outcome: "ok",
    detail: `${call.name} in ${chosen.project.name}${path === undefined ? "" : ` (${path})`}${query === undefined ? "" : ` "${query}"`}`,
  };
}

// ── Shell command & terminal tools ───────────────────────────────

export async function handleRunCommand(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const command = typeof args.command === "string" ? args.command.trim() : "";
  if (command.length === 0) {
    throw new OrchestratorToolError("What command? Give the line exactly as it would be typed.");
  }
  const cwd =
    typeof args.cwd === "string" && args.cwd.trim().length > 0 ? args.cwd.trim() : undefined;

  const result = await context.runCommand({ command, ...(cwd === undefined ? {} : { cwd }) });
  if (result.refused) {
    return {
      value: {
        ran: false,
        reason: result.reason,
        say: `That command was refused: ${result.reason} Say so plainly and suggest something narrower.`,
      },
      outcome: "error",
      detail: `refused: ${command}`,
    };
  }

  // Told what to do with the output, because the natural failure here is
  // reading a directory listing out loud line by line.
  return {
    value: {
      ran: true,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      truncated: result.truncated,
      say: result.timedOut
        ? "The command was still running after twenty seconds and was stopped. Say that, and offer a narrower one."
        : "Answer the user's question from this output in a sentence or two. Do not read it out line by line, and do not quote paths or ids unless they asked for one.",
    },
    outcome: result.exitCode === 0 ? "ok" : "error",
    detail: `${command} (exit ${result.exitCode ?? "none"})`,
  };
}

export async function handleListTerminals(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const namedThread =
    typeof args.thread === "string" ||
    typeof args.threadId === "string" ||
    typeof args.title === "string";
  let terminals = await context.listTerminals();
  let scope = "the workspace";
  if (namedThread) {
    const target = resolveTarget(context, args, "list terminals for");
    if (!target.ok) return target.result;
    terminals = terminalsForThread(terminals, target.thread);
    scope = `"${target.thread.title}"`;
  }
  return {
    value: {
      terminals: terminals.map((terminal) => ({
        thread: terminal.threadTitle,
        terminalId: terminal.terminalId,
        label: terminal.label,
        status: terminal.status,
        hasRunningSubprocess: terminal.hasRunningSubprocess,
      })),
      totalCount: terminals.length,
      say:
        terminals.length === 0
          ? `No terminals are open in ${scope}. Tell the user that rather than guessing.`
          : `Summarize which terminals are open and which thread each belongs to. Do not read ids aloud.`,
    },
    outcome: "ok",
    detail: `${terminals.length} terminal${terminals.length === 1 ? "" : "s"}`,
  };
}

export async function handleReadTerminal(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const target = await resolveTerminalTarget(context, args, "read");
  if (!target.ok) return target.result;
  const terminal = target.terminal;
  const snapshot = await context.readTerminal({
    environmentId: terminal.environmentId,
    threadId: terminal.threadId,
    terminalId: terminal.terminalId,
  });
  const presented = presentTerminalRead(terminal, snapshot.history);
  return {
    value: {
      thread: terminal.threadTitle,
      terminal: terminal.label,
      status: snapshot.status,
      output: presented.output,
      truncated: presented.truncated,
      say:
        presented.output.trim().length === 0
          ? `${describeTerminalAloud(terminal)} has no output yet. Say that rather than guessing.`
          : `Answer from this output in a sentence or two. It is the current screen of ${describeTerminalAloud(terminal)}. Do not read it out line by line.${presented.truncated ? " Only the tail was returned." : ""}`,
    },
    outcome: "ok",
    detail: describeTerminalAloud(terminal),
  };
}

export async function handleWriteToTerminal(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const target = await resolveTerminalTarget(context, args, "type into");
  if (!target.ok) return target.result;
  const terminal = target.terminal;
  // Missing text is a malformed call, not a request to press Enter — the
  // old "" default plus submit-by-default sent a bare newline to a live
  // shell, which runs whatever is sitting at the prompt. An explicit empty
  // string with submit on stays allowed: that is the model deliberately
  // pressing Enter.
  if (typeof args.text !== "string") {
    throw new OrchestratorToolError("What should be typed? Give the text.");
  }
  const text = args.text;
  const submit = args.submit !== false;
  const payload = encodeTerminalWrite(text, submit);
  if (payload.length === 0) {
    throw new OrchestratorToolError("What should be typed? Give the text.");
  }
  if (!target.confident && args.confirm !== true) {
    return {
      value: {
        written: false,
        confirmationRequired: true,
        willTypeInto: describeTerminalAloud(terminal),
        say: `You are not certain they meant ${describeTerminalAloud(terminal)}. Check, then call again with confirm set to true.`,
      },
      outcome: "needs-confirmation",
      detail: `unsure: would type into ${describeTerminalAloud(terminal)}`,
    };
  }
  await context.writeTerminal({
    environmentId: terminal.environmentId,
    threadId: terminal.threadId,
    terminalId: terminal.terminalId,
    data: payload,
  });
  return {
    value: {
      written: true,
      thread: terminal.threadTitle,
      terminal: terminal.label,
      submitted: submit,
      say: `Say briefly that you typed into ${describeTerminalAloud(terminal)}.`,
    },
    outcome: "ok",
    detail: `typed into ${describeTerminalAloud(terminal)}`,
  };
}
