/**
 * Asking an agent to set up a project action: the Add Action dialog's AI tab
 * and the composer's `/action <what it should do>` both send this message, and
 * the agent saves the action with the `project_actions` tool.
 */
export function projectActionRequestMessage(request: string): string {
  return [
    `Create a project action: ${request.trim()}`,
    "",
    "Use the project_actions tool: list the existing actions, then add this one, or update an existing action if it already covers this. Look at the project first (package.json scripts, README, Makefile and the like) so the command works from the project root. Give it a short name and a fitting icon, set previewUrl if it serves a page, and only mark it as the setup action or the check if I asked for that. Don't run it. Then tell me what you saved.",
    "If you don't have the project_actions tool, tell me the name and command to add under Actions → Add action instead.",
  ].join("\n");
}

const ACTION_COMMAND = /^\/action(?:\s+([\s\S]*))?$/i;

/** The request in `/action <request>`, "" for a bare `/action`, or null for other text. */
export function parseActionSlashCommand(text: string): string | null {
  const match = ACTION_COMMAND.exec(text.trim());
  if (!match) return null;
  return (match[1] ?? "").trim();
}
