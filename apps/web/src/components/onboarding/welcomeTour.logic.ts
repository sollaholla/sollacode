/** The ideas the tour teaches, one per step, in the order someone meets them. */
export const WELCOME_TOUR_STEPS = [
  {
    id: "project",
    title: "Start with a folder",
    body: "Pick any folder on your computer. Your AI reads, edits, and runs commands right inside it.",
  },
  {
    id: "ask",
    title: "Ask in plain words",
    body: "Describe what you want built or fixed. Watch live edits, previews, and built-in terminals side by side.",
  },
  {
    id: "model",
    title: "Switch AIs anytime",
    body: "Mix Claude, Codex, Antigravity, and Gemini in one workspace, or share one live session across chats.",
  },
  {
    id: "vibe",
    title: "Ship on the Vibe board",
    body: "Queue tasks on your Vibe board. Agents build, review, and land clean updates while you steer.",
  },
  {
    id: "threads",
    title: "Keep chats tidy",
    body: "Each task lives in its own thread. Settle finished chats, or jump in from phone and browser.",
  },
  {
    id: "search",
    title: "Find anything fast",
    body: "Press {shortcut} to search past chats, open commands, or jump straight to any setting.",
    touchBody: "Open the menu and tap Search to jump to past chats, commands, or settings.",
  },
  {
    id: "agents",
    title: "Hands-free voice and helpers",
    body: "Talk to your voice assistant or schedule agents to handle repeat jobs and ping you when needed.",
  },
] as const;

/** The search shortcut as this computer spells it. */
export function searchShortcutLabel(platform: string): string {
  return /mac|iphone|ipad|ipod/i.test(platform) ? "⌘K" : "Ctrl K";
}

export type WelcomeTourStepId = (typeof WELCOME_TOUR_STEPS)[number]["id"];

/** Where someone stopped, so closing the app mid-tour resumes at the same spot. */
export type WelcomeProgress =
  | { readonly screen: "preferences" }
  | { readonly screen: "tour"; readonly step: number };

const WELCOME_PROGRESS_KEY = "solla:welcome-progress:v1";

export function parseWelcomeProgress(raw: string | null): WelcomeProgress {
  const match = raw === null ? null : /^tour:(\d{1,2})$/.exec(raw);
  if (match === null) return { screen: "preferences" };
  const step = Number(match[1]);
  return step < WELCOME_TOUR_STEPS.length ? { screen: "tour", step } : { screen: "preferences" };
}

export function readWelcomeProgress(): WelcomeProgress {
  try {
    return parseWelcomeProgress(window.localStorage.getItem(WELCOME_PROGRESS_KEY));
  } catch {
    return { screen: "preferences" };
  }
}

export function saveWelcomeProgress(progress: WelcomeProgress | null): void {
  try {
    if (progress === null) window.localStorage.removeItem(WELCOME_PROGRESS_KEY);
    else if (progress.screen === "tour") {
      window.localStorage.setItem(WELCOME_PROGRESS_KEY, `tour:${progress.step}`);
    } else window.localStorage.setItem(WELCOME_PROGRESS_KEY, "preferences");
  } catch {
    // Resuming is a convenience; a private window just starts over.
  }
}
