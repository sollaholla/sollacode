export const RESUME_PROMPT =
  "Please resume your current task using the context provided and pick up exactly where you left off.";

const LEGACY_RESUME_PROMPT = "resume";

/**
 * Claude Code's own line after a restarted session ("No response requested."),
 * or a model's copy of it. It is never an answer, so clients leave it out.
 */
export function isClaudeNoResponseLine(message: {
  readonly role: string;
  readonly text: string;
  readonly streaming?: boolean;
}): boolean {
  return (
    message.role === "assistant" &&
    message.streaming !== true &&
    message.text.trim() === "No response requested."
  );
}

/** True for app-authored resume prompts, including already-persisted legacy turns. */
export function isResumePrompt(text: string): boolean {
  return text === RESUME_PROMPT || text === LEGACY_RESUME_PROMPT;
}
