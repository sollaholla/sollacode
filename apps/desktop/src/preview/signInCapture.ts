// @effect-diagnostics globalTimers:off - Runs in the guest preload, which has no Effect runtime.
import type {
  SignInAttemptSignal,
  SignInPageSignal,
  SignInUsernameSignal,
} from "./GuestProtocol.ts";

const SETTLE_MS = 1_500;
const FOLLOW_UP_SETTLE_MS = 4_000;
const USERNAME_INPUT_TYPES = new Set(["text", "email", "tel", ""]);

export interface SignInCaptureSink {
  readonly username: (signal: SignInUsernameSignal) => void;
  readonly attempt: (signal: SignInAttemptSignal) => void;
  readonly page: (signal: SignInPageSignal) => void;
}

export interface SignInCaptureHandle {
  /** Re-inspect the page after a client-side navigation. */
  readonly recheck: () => void;
}

function eventTargetOf(event: Event): EventTarget | null {
  return typeof event.composedPath === "function"
    ? (event.composedPath()[0] ?? event.target)
    : event.target;
}

function inputOf(target: EventTarget | null): HTMLInputElement | null {
  // Tag name, not instanceof: the guest's elements can come from another realm.
  const element = target as { tagName?: unknown } | null;
  return element?.tagName === "INPUT" ? (target as HTMLInputElement) : null;
}

function isVisible(element: HTMLElement): boolean {
  return element.getClientRects().length > 0 || element.offsetParent !== null;
}

function isSignInTrigger(target: EventTarget | null): boolean {
  const start = target as { closest?: (selector: string) => unknown } | null;
  return (
    typeof start?.closest === "function" &&
    start.closest("button, input[type=submit], input[type=button], [role=button]") !== null
  );
}

const USERNAME_HINT_PATTERN = /user|email|login|account|identifier|handle|phone/i;

function findVisibleUsernameValue(
  document: Document,
  passwordInput: HTMLInputElement | null,
): string {
  const scope: ParentNode = passwordInput?.form ?? document;
  const candidates = [...scope.querySelectorAll<HTMLInputElement>("input")].filter(
    (field) =>
      field !== passwordInput &&
      USERNAME_INPUT_TYPES.has(field.type) &&
      isVisible(field) &&
      field.value.trim().length > 0,
  );
  if (candidates.length === 0) return "";
  const preferred =
    candidates.find(
      (field) =>
        field.type === "email" ||
        field.autocomplete.toLowerCase().includes("username") ||
        USERNAME_HINT_PATTERN.test(`${field.name} ${field.id} ${field.placeholder}`),
    ) ?? candidates[0];
  return preferred?.value.trim() ?? "";
}

/**
 * Watch a page for a person signing in, only on trusted input and only over
 * https or a local address. Nothing is reported until the person submits, the
 * password stays in this closure until then, and scripted fills do not count.
 */
export function installSignInCapture(input: {
  readonly document: Document;
  readonly origin: () => string;
  readonly isSecure: () => boolean;
  readonly sink: SignInCaptureSink;
}): SignInCaptureHandle {
  const { document, sink } = input;
  let username = "";
  let password = "";
  let lastPasswordField: HTMLInputElement | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let followUpTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = () => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (followUpTimer !== null) {
      clearTimeout(followUpTimer);
      followUpTimer = null;
    }
  };

  const hasVisiblePasswordField = () =>
    [...document.querySelectorAll<HTMLInputElement>("input[type=password]")].some(isVisible);

  const reportPage = () => {
    settleTimer = null;
    if (!input.isSecure()) return;
    const hasPasswordField = hasVisiblePasswordField();
    if (!hasPasswordField && followUpTimer !== null) {
      clearTimeout(followUpTimer);
      followUpTimer = null;
    }
    sink.page({ origin: input.origin(), hasPasswordField });
  };
  // A timer rather than an observer: this only needs one answer after each
  // event, and must not run for as long as the page does.
  const reportPageSoon = (withFollowUp = false) => {
    clearTimers();
    settleTimer = setTimeout(reportPage, SETTLE_MS);
    if (withFollowUp) {
      followUpTimer = setTimeout(() => {
        followUpTimer = null;
        reportPage();
      }, FOLLOW_UP_SETTLE_MS);
    }
  };

  const resolveUsername = () => username || findVisibleUsernameValue(document, lastPasswordField);

  const sendUsername = () => {
    const resolved = resolveUsername();
    if (resolved.length > 0 && input.isSecure()) {
      sink.username({ origin: input.origin(), username: resolved });
    }
    return resolved;
  };

  const submit = () => {
    if (!input.isSecure()) return;
    const resolvedUsername = sendUsername();
    if (password.length === 0) {
      // Step 1 of a multi-step sign-in (email -> Next -> password on same page).
      reportPageSoon();
      return;
    }
    sink.attempt({ origin: input.origin(), username: resolvedUsername, password });
    password = "";
    reportPageSoon(true);
  };

  const handleFieldValue = (event: Event) => {
    if (!event.isTrusted) return;
    const field = inputOf(eventTargetOf(event));
    if (!field) return;
    if (field.type === "password") {
      password = field.value;
      lastPasswordField = field;
    } else if (USERNAME_INPUT_TYPES.has(field.type)) {
      username = field.value.trim();
    }
  };

  document.addEventListener("input", handleFieldValue, { capture: true, passive: true });
  document.addEventListener("change", handleFieldValue, { capture: true, passive: true });
  document.addEventListener(
    "focusin",
    (event) => {
      if (!event.isTrusted) return;
      const field = inputOf(eventTargetOf(event));
      if (!field || !isVisible(field)) return;
      if (field.type === "password") {
        lastPasswordField = field;
        reportPage();
      } else if (USERNAME_INPUT_TYPES.has(field.type) && hasVisiblePasswordField()) {
        reportPage();
      }
    },
    { capture: true, passive: true },
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.isTrusted && event.key === "Enter" && inputOf(eventTargetOf(event))) submit();
    },
    { capture: true, passive: true },
  );
  document.addEventListener(
    "click",
    (event) => {
      if (event.isTrusted && isSignInTrigger(eventTargetOf(event))) submit();
    },
    { capture: true, passive: true },
  );
  document.addEventListener(
    "submit",
    (event) => {
      if (event.isTrusted) submit();
    },
    { capture: true, passive: true },
  );
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => reportPageSoon(), { once: true });
  } else {
    reportPageSoon();
  }
  return {
    recheck: () => reportPageSoon(),
  };
}
