/** How a prompt begins when Solla resumes a builder that a restart cut short. */
export const RESTART_RESUME_LEAD = "Solla restarted while this Vibe item was in progress.";

/** Why a card needs the person when a restart ended an agent that could not resume. */
export const restartCutMessage = (role: "builder" | "advisor" | "reviewer") =>
  `Solla restarted while the ${role} was working, and it couldn't resume by itself. Choose Retry now to continue.`;
